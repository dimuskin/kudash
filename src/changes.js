import { ts } from './units.js';

// "What changed in the last hour" for Simple mode: the first question on call.
//
//   nodes joined / left / stopped responding / came back;
//   Deployments that rolled out a new version (a ReplicaSet created in the
//   window, with its image tag); StatefulSet / DaemonSet pods recreated;
//   new workloads; HPA scaling; container restarts; OOM kills and evictions.
//
// Each item: { at, kind, text, tone: 'info' | 'warning' | 'critical' | 'ok', ref }.
// "Left" needs the dashboard's own history (node names seen in the window),
// so it only covers the time the dashboard has been running.

const list = (x) => x?.items ?? [];
const nsName = (o) => `${o.metadata?.namespace ?? ''}/${o.metadata?.name}`;
const tagOf = (image) => {
  if (!image) return null;
  const at = image.indexOf('@');
  if (at >= 0) return image.slice(at + 1, at + 20);
  const last = image.split('/').pop();
  return last.includes(':') ? last.split(':').pop() : 'latest';
};

export function buildChanges(raw, { nodes = [], pods = [], workloads = [], events = [], nodesSeen = null, now = Date.now(), windowMs = 3600_000, coveredMs = Infinity } = {}) {
  const from = now - windowMs;
  const out = [];
  const add = (at, kind, text, tone = 'info', ref = null) => {
    if (at != null && at >= from && at <= now + 60_000) out.push({ at, kind, text, tone, ref });
  };

  // ---- nodes ----
  for (const n of nodes) {
    const created = now - (n.ageMs ?? Infinity);
    add(created, 'node', `Node ${n.name} joined the cluster${n.role && n.role !== 'worker' ? ` (${n.role})` : ''}`, 'info', { kind: 'node', key: n.name });
    // Ready flipped within the window (and not just because it was created).
    if (n.readySince != null && n.readySince - created > 120_000)
      add(n.readySince, 'node', n.ready ? `Node ${n.name} is responding again` : `Node ${n.name} stopped responding`, n.ready ? 'ok' : 'critical', { kind: 'node', key: n.name });
  }
  if (nodesSeen) {
    const here = new Set(nodes.map((n) => n.name));
    for (const [name, lastAt] of nodesSeen) if (!here.has(name)) add(lastAt, 'node', `Node ${name} left the cluster`, 'warning');
  }

  // ---- workloads ----
  const wlAge = new Map(workloads.map((w) => [`${w.kind}/${w.namespace}/${w.name}`, w]));
  for (const w of workloads) {
    if (w.kind === 'Job' || w.kind === 'Pod' || w.kind === 'Static') continue;
    add(now - w.ageMs, 'workload', `New ${w.kind} ${w.namespace}/${w.name}`, 'info', { kind: 'workload', key: `${w.kind}/${w.namespace}/${w.name}` });
  }
  // Deployments: a ReplicaSet created in the window is a new version (or a rollback).
  for (const rs of list(raw.replicasets)) {
    const owner = rs.metadata.ownerReferences?.find((o) => o.kind === 'Deployment');
    if (!owner) continue;
    const at = ts(rs.metadata.creationTimestamp);
    const key = `Deployment/${rs.metadata.namespace}/${owner.name}`;
    const w = wlAge.get(key);
    if (!w || now - w.ageMs >= (at ?? 0) - 60_000) continue; // the Deployment itself is new: already listed
    const images = (rs.spec?.template?.spec?.containers ?? []).map((c) => tagOf(c.image)).filter(Boolean);
    const state = w.tone === 'critical' || w.tone === 'warning' ? 'warning' : w.problem === 'rolling out' ? 'info' : 'ok';
    add(at, 'rollout', `${owner.name} (${rs.metadata.namespace}): new version${images.length ? ` ${[...new Set(images)].join(', ')}` : ''}${state === 'warning' ? ' — not healthy' : state === 'info' ? ' — rolling out' : ''}`, state, { kind: 'workload', key });
  }
  // StatefulSets / DaemonSets: pods recreated in the window (a rollout or restarts by the controller).
  const recreated = new Map();
  for (const p of pods) {
    if (!p.workload || !['StatefulSet', 'DaemonSet'].includes(p.workload.kind) || p.terminal) continue;
    const created = now - p.ageMs;
    const key = `${p.workload.kind}/${p.namespace}/${p.workload.name}`;
    const w = wlAge.get(key);
    if (created < from || !w || now - w.ageMs >= from) continue;
    const g = recreated.get(key) ?? recreated.set(key, { at: created, n: 0, w }).get(key);
    g.n++;
    g.at = Math.max(g.at, created);
  }
  for (const [key, g] of recreated) add(g.at, 'rollout', `${g.w.name} (${g.w.namespace}): ${g.n} pod${g.n === 1 ? '' : 's'} recreated`, 'info', { kind: 'workload', key });

  // ---- autoscaling ----
  for (const hpa of list(raw.horizontalpodautoscalers)) {
    const at = ts(hpa.status?.lastScaleTime);
    add(at, 'scale', `${hpa.spec?.scaleTargetRef?.name} (${hpa.metadata.namespace}) scaled to ${hpa.status?.currentReplicas ?? '?'} copies by its autoscaler`, 'info');
  }

  // ---- events: OOM kills, evictions (grouped) ----
  const recent = events.filter((e) => (e.last ?? e.first ?? 0) >= from);
  const ooms = recent.filter((e) => /OOM/i.test(e.reason));
  const evict = recent.filter((e) => e.reason === 'Evicted');
  if (ooms.length) add(Math.max(...ooms.map((e) => e.last ?? e.first)), 'event', `${ooms.reduce((s, e) => s + (e.count ?? 1), 0)} out-of-memory kill(s)${ooms.length <= 3 ? `: ${[...new Set(ooms.map((e) => e.name))].join(', ')}` : ''}`, 'warning');
  if (evict.length) add(Math.max(...evict.map((e) => e.last ?? e.first)), 'event', `${evict.length} pod(s) evicted (node under pressure)`, 'warning');

  // ---- restarts (one line) ----
  const restarted = pods.filter((p) => p.restarts1h > 0).sort((a, b) => b.restarts1h - a.restarts1h);
  if (restarted.length) {
    const total = restarted.reduce((s, p) => s + p.restarts1h, 0);
    out.push({ at: now, kind: 'restarts', text: `${total} container restart${total === 1 ? '' : 's'} in ${restarted.length} pod${restarted.length === 1 ? '' : 's'}${coveredMs < windowMs ? ' (since the dashboard started)' : ''}: ${restarted.slice(0, 3).map((p) => `${p.workload?.name ?? p.name} ×${p.restarts1h}`).join(', ')}${restarted.length > 3 ? ', …' : ''}`, tone: total >= 5 ? 'warning' : 'info', ref: null, summary: true });
  }

  // Several new workloads in one namespace within 15 minutes are one change (a release, a new tier).
  const news = out.filter((x) => x.kind === 'workload');
  const byNs = new Map();
  for (const x of news) {
    const [, kind, ns, name] = /^New (\S+) ([^/]+)\/(.+)$/.exec(x.text) ?? [];
    if (!ns) continue;
    (byNs.get(ns) ?? byNs.set(ns, []).get(ns)).push({ x, kind, name });
  }
  for (const [ns, xs] of byNs) {
    if (xs.length < 3) continue;
    const span = Math.max(...xs.map((y) => y.x.at)) - Math.min(...xs.map((y) => y.x.at));
    if (span > 15 * 60_000) continue;
    for (const y of xs) out.splice(out.indexOf(y.x), 1);
    const kinds = [...new Set(xs.map((y) => y.kind))];
    out.push({ at: Math.max(...xs.map((y) => y.x.at)), kind: 'workload', text: `${xs.length} new ${kinds.length === 1 ? `${kinds[0]}s` : 'workloads'} in ${ns}: ${xs.slice(0, 4).map((y) => y.name).join(', ')}${xs.length > 4 ? ', …' : ''}`, tone: 'info', ref: { kind: 'namespace', key: ns } });
  }

  out.sort((a, b) => b.at - a.at);
  return { windowMs, coveredMs: Math.min(coveredMs, windowMs), items: out };
}
