import { ts } from './units.js';

// Everything in the cluster that refers to one workload, or that it refers to:
//
//   Ingress host / path → (LB) → Service → Workload → PVC → PV → StorageClass
//   + HPA, PodDisruptionBudget, NetworkPolicy, ServiceMonitor / PodMonitor,
//     Secrets / ConfigMaps / ServiceAccount (from the wiring model), nodes.
//
// Matching goes by the pod template's labels, so a workload scaled to zero
// still finds its PDB, policies and monitors. Names and settings only.

const list = (x) => x?.items ?? [];
const nsName = (o) => `${o.metadata?.namespace ?? ''}/${o.metadata?.name}`;
const cond = (o, type) => o?.status?.conditions?.find((c) => c.type === type);

const RAW_LIST = { Deployment: 'deployments', StatefulSet: 'statefulsets', DaemonSet: 'daemonsets', Job: 'jobs', CronJob: 'cronjobs', Pod: 'pods' };

/** metav1.LabelSelector: matchLabels + matchExpressions. An empty selector matches everything. */
export function selectorMatches(sel, labels = {}) {
  if (!sel) return false;
  for (const [k, v] of Object.entries(sel.matchLabels ?? {})) if (labels[k] !== v) return false;
  for (const e of sel.matchExpressions ?? []) {
    const has = Object.hasOwn(labels, e.key);
    const vals = e.values ?? [];
    if (e.operator === 'In' && !(has && vals.includes(labels[e.key]))) return false;
    if (e.operator === 'NotIn' && has && vals.includes(labels[e.key])) return false;
    if (e.operator === 'Exists' && !has) return false;
    if (e.operator === 'DoesNotExist' && has) return false;
  }
  return true;
}

/** Prometheus-operator namespaceSelector: { any } | { matchNames }; default: the monitor's own namespace. */
function nsSelected(sel, own, ns) {
  if (sel?.any) return true;
  if (sel?.matchNames?.length) return sel.matchNames.includes(ns);
  return own === ns;
}

export function podLabelsOf(kind, obj) {
  if (!obj) return {};
  if (kind === 'Pod') return obj.metadata?.labels ?? {};
  if (kind === 'CronJob') return obj.spec?.jobTemplate?.spec?.template?.metadata?.labels ?? {};
  return obj.spec?.template?.metadata?.labels ?? {};
}

// ---- per-object summaries ----

export function hpaSummary(h) {
  const sp = h.spec ?? {};
  const st = h.status ?? {};
  const active = cond(h, 'ScalingActive');
  const able = cond(h, 'AbleToScale');
  const limited = cond(h, 'ScalingLimited');
  const metrics = (sp.metrics ?? []).map((m) => {
    const t = m.resource ?? m.containerResource ?? m.pods ?? m.object ?? m.external ?? {};
    const name = t.name ?? t.metric?.name ?? m.type;
    const target = t.target ?? {};
    const goal = target.averageUtilization != null ? `${target.averageUtilization}%` : (target.averageValue ?? target.value ?? '');
    const cur = (st.currentMetrics ?? []).find((c) => c.type === m.type && ((c.resource ?? c.containerResource ?? c.pods ?? c.object ?? c.external)?.name ?? (c.pods ?? c.object ?? c.external)?.metric?.name) === name);
    const cv = cur ? (cur.resource ?? cur.containerResource ?? cur.pods ?? cur.object ?? cur.external)?.current : null;
    const now = cv ? (cv.averageUtilization != null ? `${cv.averageUtilization}%` : (cv.averageValue ?? cv.value ?? '')) : null;
    return { type: m.type, name, target: String(goal), current: now == null ? null : String(now) };
  });
  // Older autoscaling/v1-style CPU target.
  if (!metrics.length && sp.targetCPUUtilizationPercentage != null) metrics.push({ type: 'Resource', name: 'cpu', target: `${sp.targetCPUUtilizationPercentage}%`, current: st.currentCPUUtilizationPercentage != null ? `${st.currentCPUUtilizationPercentage}%` : null });
  const problem = active?.status === 'False' ? `not scaling: ${active.message ?? active.reason}` : able?.status === 'False' ? `cannot scale: ${able.message ?? able.reason}` : null;
  const atMax = st.currentReplicas != null && sp.maxReplicas != null && st.currentReplicas >= sp.maxReplicas;
  return {
    key: nsName(h),
    name: h.metadata.name,
    target: `${sp.scaleTargetRef?.kind}/${h.metadata.namespace}/${sp.scaleTargetRef?.name}`,
    min: sp.minReplicas ?? 1,
    max: sp.maxReplicas ?? null,
    current: st.currentReplicas ?? null,
    desired: st.desiredReplicas ?? null,
    metrics,
    lastScale: ts(st.lastScaleTime),
    atMax,
    limited: limited?.status === 'True' ? (limited.message ?? limited.reason) : null,
    problem,
    tone: problem ? 'warning' : atMax ? 'info' : 'ok',
  };
}

export function pdbSummary(p) {
  const sp = p.spec ?? {};
  const st = p.status ?? {};
  const expected = st.expectedPods ?? 0;
  const allowed = st.disruptionsAllowed ?? 0;
  const blocks = expected > 0 && allowed === 0;
  return {
    key: nsName(p),
    name: p.metadata.name,
    namespace: p.metadata.namespace,
    rule: sp.minAvailable != null ? `minAvailable ${sp.minAvailable}` : sp.maxUnavailable != null ? `maxUnavailable ${sp.maxUnavailable}` : 'no rule',
    allowed,
    healthy: st.currentHealthy ?? null,
    desiredHealthy: st.desiredHealthy ?? null,
    expected,
    blocks,
    tone: blocks ? 'warning' : 'ok',
  };
}

export function netpolSummary(n) {
  const sp = n.spec ?? {};
  const types = sp.policyTypes ?? (sp.egress ? ['Ingress', 'Egress'] : ['Ingress']);
  const peers = (rules, side) =>
    (rules ?? []).flatMap((r) =>
      (r[side] ?? []).map((p) => {
        if (p.ipBlock) return `${p.ipBlock.cidr}${p.ipBlock.except?.length ? ` except ${p.ipBlock.except.join(', ')}` : ''}`;
        const parts = [];
        if (p.namespaceSelector) parts.push(Object.keys(p.namespaceSelector).length ? `ns ${labelText(p.namespaceSelector)}` : 'all namespaces');
        if (p.podSelector) parts.push(Object.keys(p.podSelector).length ? `pods ${labelText(p.podSelector)}` : 'all pods');
        return parts.join(' · ') || 'any';
      }),
    );
  const ports = (rules) => [...new Set((rules ?? []).flatMap((r) => (r.ports ?? []).map((p) => `${p.port ?? 'any'}/${p.protocol ?? 'TCP'}`)))];
  return {
    key: nsName(n),
    name: n.metadata.name,
    types,
    podSelector: Object.keys(sp.podSelector ?? {}).length ? labelText(sp.podSelector) : 'all pods in namespace',
    ingress: types.includes('Ingress') ? { rules: (sp.ingress ?? []).length, from: peers(sp.ingress, 'from'), ports: ports(sp.ingress) } : null,
    egress: types.includes('Egress') ? { rules: (sp.egress ?? []).length, to: peers(sp.egress, 'to'), ports: ports(sp.egress) } : null,
  };
}

function labelText(sel) {
  return [...Object.entries(sel.matchLabels ?? {}).map(([k, v]) => `${k}=${v}`), ...(sel.matchExpressions ?? []).map((e) => `${e.key} ${e.operator}${e.values?.length ? ` (${e.values.join(',')})` : ''}`)].join(', ') || '(all)';
}

/** Cluster-level issues: PDBs that block draining, HPAs that cannot scale. */
export function policyIssues(raw) {
  const issues = [];
  // Grouped: a chart default (minAvailable 1 on one replica) tends to repeat across namespaces.
  const blocking = list(raw.poddisruptionbudgets).map(pdbSummary).filter((p) => p.blocks);
  if (blocking.length) {
    const single = blocking.filter((p) => p.expected === 1);
    issues.push({
      severity: 'warning',
      source: 'workloads',
      title: blocking.length === 1 ? `PodDisruptionBudget ${blocking[0].key} allows no disruption` : `${blocking.length} PodDisruptionBudgets allow no disruption`,
      detail: blocking.map((p) => `${p.key} (${p.rule}, ${p.healthy ?? 0}/${p.expected} healthy)`).join(' · '),
      hint: `A node drain (upgrade, autoscaler scale-down) waits on these pods until it times out.${single.length ? ` ${single.length === blocking.length ? 'All' : single.length} of them guard a single pod with minAvailable ≥ 1: run 2 replicas or use maxUnavailable 1.` : ''}`,
    });
  }
  for (const h of list(raw.horizontalpodautoscalers).map(hpaSummary)) {
    if (h.problem) issues.push({ severity: 'warning', source: 'workloads', title: `HPA ${h.key} ${h.problem.split(':')[0]}`, detail: `${h.problem} · target ${h.target}`, hint: 'Usually missing metrics (metrics-server / adapter) or a target without resource requests.' });
  }
  return issues;
}

const TEMPLATE = { Deployment: (o) => o.spec?.template?.spec, StatefulSet: (o) => o.spec?.template?.spec, DaemonSet: (o) => o.spec?.template?.spec, Job: (o) => o.spec?.template?.spec, CronJob: (o) => o.spec?.jobTemplate?.spec?.template?.spec };

/**
 * Short badges for every workload's tile, cheap enough for each refresh:
 * what it is (exposed by Ingress, keeps data in PVCs, autoscaled) and what
 * needs a look (one replica, data on one node, a PDB that blocks drains,
 * recent OOM kills, containers without a memory limit).
 * Each badge: { id, label, tone: 'warning' | 'none', title }.
 */
export function workloadBadges(raw, { workloads, pods, network, storage, now = Date.now(), oomWindowHours = 6 }) {
  const out = new Map();
  const rawObj = new Map();
  for (const [kind, k] of Object.entries(RAW_LIST)) if (kind !== 'Pod') for (const o of list(raw[k])) rawObj.set(`${kind}/${nsName(o)}`, o);

  // Ingress hosts per workload: route → service → workloads.
  const hostsOf = new Map();
  const svcWl = new Map((network?.services ?? []).map((s) => [s.key, s.workloads ?? []]));
  for (const r of network?.routes ?? []) for (const k of svcWl.get(r.service) ?? []) (hostsOf.get(k) ?? hostsOf.set(k, new Set()).get(k)).add(r.host);
  // PVCs per workload (pods that mount them).
  const pvcsOf = new Map();
  for (const v of storage?.pvcs ?? []) for (const k of new Set(v.usedBy.map((u) => u.workload).filter(Boolean))) (pvcsOf.get(k) ?? pvcsOf.set(k, []).get(k)).push(v);
  const hpas = list(raw.horizontalpodautoscalers);
  const pdbs = list(raw.poddisruptionbudgets).filter((p) => Object.keys(p.spec?.selector ?? {}).length);
  const podsOf = new Map();
  for (const p of pods ?? []) {
    const k = `${p.workload?.kind}/${p.namespace}/${p.workload?.name}`;
    (podsOf.get(k) ?? podsOf.set(k, []).get(k)).push(p);
  }
  const since = now - oomWindowHours * 3600_000;

  for (const w of workloads) {
    const key = `${w.kind}/${w.namespace}/${w.name}`;
    const obj = rawObj.get(key);
    const labels = podLabelsOf(w.kind, obj);
    const b = [];
    const hpa = hpas.find((x) => x.metadata.namespace === w.namespace && x.spec?.scaleTargetRef?.kind === w.kind && x.spec?.scaleTargetRef?.name === w.name);

    // ---- needs a look ----
    // An ECK node set is one StatefulSet per tier; Elasticsearch replicates across them itself.
    const eck = obj?.metadata?.ownerReferences?.some((o) => o.kind === 'Elasticsearch');
    if ((w.kind === 'Deployment' || w.kind === 'StatefulSet') && w.desired === 1 && !eck && !(hpa && (hpa.spec?.minReplicas ?? 1) > 1))
      b.push({ id: 'single', label: '1 replica', tone: 'warning', title: 'One replica: it is down while its pod restarts, moves on a node drain or its node fails.' });
    const vols = pvcsOf.get(key) ?? [];
    const local = vols.filter((v) => v.node);
    if (local.length) b.push({ id: 'localpv', label: 'local PV', tone: 'warning', title: `Data on one node's disk (${[...new Set(local.map((v) => v.node))].join(', ')}): the pod cannot move off it; the data is lost with the node.\n${local.map((v) => v.key).join('\n')}` });
    const blocking = pdbs.filter((p) => p.metadata.namespace === w.namespace && (p.status?.expectedPods ?? 0) > 0 && (p.status?.disruptionsAllowed ?? 0) === 0 && selectorMatches(p.spec.selector, labels));
    if (blocking.length) b.push({ id: 'pdb', label: 'PDB blocks', tone: 'warning', title: `PodDisruptionBudget ${blocking.map(nsName).join(', ')} allows no eviction now: a node drain hangs on this pod.` });
    const oom = (podsOf.get(key) ?? []).filter((p) => p.lastTermination?.reason === 'OOMKilled' && (p.lastTermination.at ?? 0) >= since);
    if (oom.length) b.push({ id: 'oom', label: 'OOM', tone: 'warning', title: `OOMKilled in the last ${oomWindowHours}h:\n${oom.map((p) => `${p.name} (${p.lastTermination.container})`).join('\n')}` });
    const noLimit = (TEMPLATE[w.kind]?.(obj)?.containers ?? []).filter((c) => c.resources?.limits?.memory == null).map((c) => c.name);
    if (noLimit.length) b.push({ id: 'nolimit', label: 'no limits', tone: 'warning', title: `No memory limit on ${noLimit.join(', ')}: it can take all of its node's memory.` });

    // ---- what it is ----
    // Scaled to zero: no pods to match, so match Services by the pod template's labels.
    if (!hostsOf.has(key) && Object.keys(labels).length)
      for (const s of list(raw.services))
        if (s.metadata.namespace === w.namespace && s.spec?.selector && Object.keys(s.spec.selector).length && selectorMatches({ matchLabels: s.spec.selector }, labels))
          for (const r of network?.routes ?? []) if (r.service === nsName(s)) (hostsOf.get(key) ?? hostsOf.set(key, new Set()).get(key)).add(r.host);
    const hosts = [...(hostsOf.get(key) ?? [])];
    if (hosts.length) b.push({ id: 'ing', label: 'ING', tone: 'none', title: `Exposed by Ingress: ${hosts.slice(0, 8).join(', ')}${hosts.length > 8 ? ` +${hosts.length - 8} more` : ''}` });
    if (vols.length > local.length) b.push({ id: 'pvc', label: 'PVC', tone: 'none', title: `Keeps data in ${vols.length} persistent volume(s): ${vols.map((v) => v.name).join(', ')}` });
    if (hpa) b.push({ id: 'hpa', label: `HPA ${hpa.spec?.minReplicas ?? 1}–${hpa.spec?.maxReplicas ?? '?'}`, tone: 'none', title: `Autoscaled by ${nsName(hpa)} between ${hpa.spec?.minReplicas ?? 1} and ${hpa.spec?.maxReplicas} replicas (now ${hpa.status?.currentReplicas ?? '?'}).` });

    out.set(key, b);
  }
  return out;
}

/**
 * Everything related to one workload.
 * key: "Kind/ns/name"; obj: the workload object (fresh, for template labels);
 * raw: the cached lists; model: the built model (network, storage, wiring, impact, pods).
 */
export function buildRelated(key, obj, raw, model) {
  const [kind, ns, name] = key.split('/');
  obj ??= list(raw[RAW_LIST[kind]]).find((o) => o.metadata.namespace === ns && o.metadata.name === name);
  const labels = podLabelsOf(kind, obj);
  const net = model.network ?? {};

  // ---- network: services selecting the workload, ingress paths to them, LBs ----
  const services = (net.services ?? []).filter((s) => s.workloads.includes(key));
  const svcKeys = new Set(services.map((s) => s.key));
  const routes = (net.routes ?? []).filter((r) => svcKeys.has(r.service));
  const hosts = [...new Set(routes.map((r) => r.host))].map((h) => (net.hosts ?? []).find((x) => x.host === h)).filter(Boolean);
  const lbKeys = new Set([...services.filter((s) => s.type === 'LoadBalancer').map((s) => s.key), ...hosts.map((h) => h.lb).filter(Boolean)]);
  const lbs = (net.lbs ?? []).filter((l) => lbKeys.has(l.key));
  const certificates = (net.certificates ?? []).filter((c) => hosts.some((h) => h.cert?.key === c.key));

  // ---- storage ----
  const pvcs = (model.storage?.pvcs ?? []).filter((v) => v.usedBy.some((u) => u.workload === key) || (kind === 'StatefulSet' && v.namespace === ns && (obj?.spec?.volumeClaimTemplates ?? []).some((t) => v.name.startsWith(`${t.metadata.name}-${name}-`))));

  // ---- configuration (wiring) ----
  const w = model.wiring;
  const wl = w?.workloads.find((x) => x.key === key);
  const objByKey = new Map((w?.objects ?? []).map((o) => [`${o.kind}|${o.key}`, o]));
  const config = wl ? [...wl.refs.map((r) => objByKey.get(`${r.kind}|${r.key}`)), objByKey.get(`serviceAccount|${wl.sa}`)].filter(Boolean) : [];

  // ---- policies ----
  const inNs = (o) => o.metadata.namespace === ns;
  const hpas = list(raw.horizontalpodautoscalers).filter((h) => inNs(h) && h.spec?.scaleTargetRef?.kind === kind && h.spec?.scaleTargetRef?.name === name).map(hpaSummary);
  const pdbs = list(raw.poddisruptionbudgets).filter((p) => inNs(p) && selectorMatches(p.spec?.selector, labels) && Object.keys(p.spec?.selector ?? {}).length).map(pdbSummary);
  const netpols = list(raw.networkpolicies).filter((n) => inNs(n) && selectorMatches(n.spec?.podSelector ?? {}, labels)).map(netpolSummary);

  // ---- monitoring: ServiceMonitors over its Services, PodMonitors over its pods ----
  const rawSvc = new Map(list(raw.services).map((s) => [nsName(s), s]));
  const monitors = [];
  for (const m of list(raw.servicemonitors)) {
    const hit = [...svcKeys].filter((k) => nsSelected(m.spec?.namespaceSelector, m.metadata.namespace, ns) && selectorMatches(m.spec?.selector, rawSvc.get(k)?.metadata?.labels ?? {}));
    if (hit.length) monitors.push({ kind: 'ServiceMonitor', key: nsName(m), via: hit, ports: (m.spec?.endpoints ?? []).map((e) => `${e.port ?? e.targetPort ?? '?'}${e.path ? e.path : ''}${e.interval ? ` every ${e.interval}` : ''}`) });
  }
  for (const m of list(raw.podmonitors)) {
    if (nsSelected(m.spec?.namespaceSelector, m.metadata.namespace, ns) && selectorMatches(m.spec?.selector, labels)) monitors.push({ kind: 'PodMonitor', key: nsName(m), via: [], ports: (m.spec?.podMetricsEndpoints ?? []).map((e) => `${e.port ?? e.targetPort ?? '?'}${e.path ?? ''}`) });
  }
  // Only meaningful where the operator's monitors are in use at all.
  const monitoringUsed = raw.servicemonitors != null || raw.podmonitors != null;

  // ---- nodes (with the failure-impact verdict if the model has it) ----
  const pods = (model.pods ?? []).filter((p) => p.namespace === ns && `${p.workload?.kind}/${p.namespace}/${p.workload?.name}` === key);
  const nodes = [...new Set(pods.map((p) => p.node).filter(Boolean))].sort();

  return {
    key,
    labels,
    services: services.map((s) => ({ key: s.key, type: s.type, ports: s.ports, endpoints: s.endpoints, externalIPs: s.externalIPs, headless: s.headless, ingresses: s.ingresses })),
    routes: routes.map((r) => ({ host: r.host, path: r.path, ingress: r.ingress, service: r.service, lb: r.lb, state: r.state })),
    hosts: hosts.map((h) => ({ host: h.host, lb: h.lb, tls: h.tls, cert: h.cert, tlsSource: h.tlsSource, served: h.served ? { daysLeft: h.served.daysLeft, hostnameOk: h.served.hostnameOk, chainOk: h.served.chainOk, error: h.served.error ?? null, issuer: h.served.issuer ?? null } : null, access: h.access })),
    lbs: lbs.map((l) => ({ key: l.key, externalIPs: l.externalIPs, endpoints: l.endpoints, lb: l.lb })),
    certificates: certificates.map((c) => ({ key: c.key, ready: c.ready, reason: c.reason, notAfter: c.notAfter, issuer: c.issuer })),
    pvcs: pvcs.map((v) => ({ key: v.key, phase: v.phase, class: v.class, volumeName: v.volumeName, capacity: v.capacity ?? v.requested, usedPct: v.fs?.usedPct ?? null, node: v.node, zone: v.zone, daysToFull: v.daysToFull })),
    config: config.map((o) => ({ kind: o.kind, key: o.key, name: o.name, users: o.users.length, source: o.source ? { kind: o.source.kind, store: o.source.store, ready: o.source.ready, items: o.source.items.length } : null, identity: o.identity ? o.identity.label : null })),
    hpas,
    pdbs,
    netpols,
    netpolsKnown: raw.networkpolicies != null,
    monitors,
    monitoringUsed,
    nodes,
  };
}
