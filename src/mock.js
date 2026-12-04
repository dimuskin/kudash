// Mock mode only. Turns static fixtures (scripts/capture.js) into a "live"
// cluster:
// - every RFC 3339 timestamp is shifted by (now − capturedAt), so ages,
//   "pending for", event times stay as they were at capture;
// - metrics-server usage moves on a slow wave plus a ripple, a pure function
//   of time, so history can be backfilled by asking for the past;
// - with KUBE_MOCK_TROUBLE=1, a few problems are injected so every Attention
//   rule has something to show.

let meta = null;
export function setMockMeta(m) {
  meta = m;
}

const P1 = 3 * 3600;
const P2 = 11 * 60;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

function hash(str) {
  let h = 2166136261;
  for (const c of str) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return (h >>> 0) / 2 ** 32;
}
function wave(t, phase) {
  return 0.3 * Math.sin((2 * Math.PI * (t + phase)) / P1) + 0.12 * Math.sin((2 * Math.PI * (t + phase)) / P2);
}

function shiftTimes(v, shiftMs) {
  if (typeof v === 'string') return ISO.test(v) ? new Date(Date.parse(v) + shiftMs).toISOString().replace(/\.000Z$/, 'Z') : v;
  if (Array.isArray(v)) return v.map((x) => shiftTimes(x, shiftMs));
  if (v && typeof v === 'object') {
    for (const k of Object.keys(v)) v[k] = shiftTimes(v[k], shiftMs);
  }
  return v;
}

// "523m" × 1.2 → "628m"; keeps the unit so the parser sees what it saw live.
function scaleQty(q, f) {
  const m = /^(\d+(?:\.\d+)?)([a-zA-Z]*)$/.exec(String(q));
  if (!m) return q;
  return `${Math.max(0, Math.round(Number(m[1]) * f))}${m[2]}`;
}

export function evolveFixture(name, data, at, config = {}) {
  if (!meta) return data;
  const shift = at - meta.capturedAt;
  const t = at / 1000;
  shiftTimes(data, shift);

  if (name === 'nodeMetrics' || name === 'podMetrics') {
    for (const it of data.items ?? []) {
      const key = `${it.metadata?.namespace ?? ''}/${it.metadata?.name}`;
      const ph = hash(key) * P1;
      const f = 1 + wave(t, ph);
      const fm = 1 + wave(t, ph) * 0.25; // memory moves less than CPU
      it.timestamp = new Date(at).toISOString();
      if (it.usage) Object.assign(it.usage, { cpu: scaleQty(it.usage.cpu, f), memory: scaleQty(it.usage.memory, fm) });
      for (const c of it.containers ?? []) if (c.usage) Object.assign(c.usage, { cpu: scaleQty(c.usage.cpu, f), memory: scaleQty(c.usage.memory, fm) });
    }
  }

  if (config.mockTrouble) injectTrouble(name, data, at);
  return data;
}

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');

function injectTrouble(name, data, at) {
  const items = data.items ?? [];
  if (name === 'pods') {
    // A crash-looping container: restarts every ~5 min since an hour ago.
    const victim = items.find((p) => p.metadata.namespace !== 'kube-system' && p.status?.phase === 'Running' && p.status.containerStatuses?.length);
    if (victim) {
      const cs = victim.status.containerStatuses[0];
      cs.ready = false;
      cs.restartCount = 12 + Math.floor((at / 1000) / 300) % 1000;
      cs.state = { waiting: { reason: 'CrashLoopBackOff', message: `back-off 5m0s restarting failed container=${cs.name}` } };
      cs.lastState = { terminated: { reason: 'Error', exitCode: 1, startedAt: iso(at - 70_000), finishedAt: iso(at - 60_000) } };
      victim.status.conditions = (victim.status.conditions ?? []).map((c) => (c.type === 'Ready' || c.type === 'ContainersReady' ? { ...c, status: 'False', lastTransitionTime: iso(at - 3600_000) } : c));
    }
    // An OOMKilled restart 20 min ago on another pod.
    const oom = items.filter((p) => p.status?.phase === 'Running' && p.status.containerStatuses?.length)[3];
    if (oom) {
      const cs = oom.status.containerStatuses[0];
      cs.restartCount += 1;
      cs.lastState = { terminated: { reason: 'OOMKilled', exitCode: 137, startedAt: iso(at - 7200_000), finishedAt: iso(at - 1200_000) } };
    }
    // A pod that can't be scheduled.
    const tmpl = items.find((p) => p.metadata.ownerReferences?.[0]?.kind === 'ReplicaSet');
    if (tmpl) {
      const p = structuredClone(tmpl);
      p.metadata.name = `${tmpl.metadata.name.replace(/-[^-]+$/, '')}-pend1`;
      p.metadata.uid = 'mock-pending-pod';
      p.metadata.creationTimestamp = iso(at - 25 * 60_000);
      p.spec.nodeName = undefined;
      p.status = {
        phase: 'Pending',
        qosClass: tmpl.status?.qosClass,
        conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message: '0/7 nodes are available: 3 node(s) had untolerated taint {node-role.kubernetes.io/control-plane: true}, 4 Insufficient memory.', lastTransitionTime: iso(at - 25 * 60_000) }],
      };
      items.push(p);
    }
  }
  if (name === 'events') {
    const add = (reason, message, kind, ns, nm, ago) =>
      items.push({ kind: 'Event', metadata: { uid: `mock-${reason}-${nm}`, namespace: ns, name: `${nm}.mock` }, type: 'Warning', reason, message, involvedObject: { kind, namespace: ns, name: nm }, count: 7, firstTimestamp: iso(at - ago), lastTimestamp: iso(at - 30_000), source: { component: 'kubelet' } });
    add('BackOff', 'Back-off restarting failed container', 'Pod', 'default', 'mock-crashloop', 3600_000);
    add('FailedScheduling', '0/7 nodes are available: 4 Insufficient memory.', 'Pod', 'default', 'mock-pending', 1500_000);
  }
  if (name === 'deployments') {
    const d = items.find((x) => (x.spec?.replicas ?? 0) >= 1 && x.metadata.namespace !== 'kube-system');
    if (d) {
      d.status.readyReplicas = Math.max(0, (d.spec.replicas ?? 1) - 1);
      d.status.availableReplicas = d.status.readyReplicas;
      d.status.unavailableReplicas = 1;
      d.status.conditions = [
        { type: 'Available', status: d.status.readyReplicas ? 'True' : 'False', reason: 'MinimumReplicasUnavailable', lastTransitionTime: iso(at - 40 * 60_000) },
        { type: 'Progressing', status: 'False', reason: 'ProgressDeadlineExceeded', message: `ReplicaSet "${d.metadata.name}-7d9f" has timed out progressing.`, lastTransitionTime: iso(at - 30 * 60_000) },
      ];
    }
  }
  if (name === 'nodes') {
    const n = items.find((x) => !x.metadata.labels?.['node-role.kubernetes.io/control-plane']);
    const c = n?.status?.conditions?.find((x) => x.type === 'MemoryPressure');
    if (c) Object.assign(c, { status: 'True', reason: 'KubeletHasInsufficientMemory', message: 'kubelet has insufficient memory available', lastTransitionTime: iso(at - 8 * 60_000) });
  }
}
