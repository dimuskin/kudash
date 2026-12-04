import { selectorMatches } from './related.js';
import { ts } from './units.js';

// What is tied to one node beyond its own resources, for the node drawer:
//
//   - drain check: what would move, whether it fits, what will not move
//     (local / zonal volumes, StatefulSets), single replicas that blink, and
//     PodDisruptionBudgets that block the drain outright;
//   - what lives here: data on the node (local PVs, hostPath), load-balancer
//     endpoints, control-plane members, hostNetwork / hostPort pods;
//   - volumes attached vs the per-node limit (CSINode);
//   - node image and kubelet version vs the control plane;
//   - kubelet heartbeat (its Lease in kube-node-lease);
//   - OOM kills and evictions in the dashboard's event window.

const list = (x) => x?.items ?? [];
const nsName = (o) => `${o.metadata?.namespace ?? ''}/${o.metadata?.name}`;

// Node image labels by distribution (the version you upgrade).
const IMAGE_LABELS = [
  ['kubernetes.azure.com/node-image-version', 'AKS node image'],
  ['eks.amazonaws.com/nodegroup-image', 'EKS AMI'],
  ['cloud.google.com/gke-os-distribution', 'GKE OS'],
  ['node.kubernetes.io/instance-type', null],
];

// Host paths that are the host's own config / runtime / devices, not app data
// left on the node (cloud config, sockets, logs, kubelet dirs).
const SYSTEM_HOST_PATH = /^\/(etc|run|var\/run|sys|proc|dev|boot|lib|lib64|usr|bin|sbin|var\/log|var\/lib\/(kubelet|docker|containerd|cni|calico|cilium|dockershim|kube-proxy)|opt\/cni|tmp)(\/|$)/;

const minor = (v) => {
  const m = /^v?(\d+)\.(\d+)/.exec(v ?? '');
  return m ? Number(m[1]) * 1000 + Number(m[2]) : null;
};

export function buildNodeInfo(name, nodeObj, raw, model, { events = [], now = Date.now(), windowHours = 6 } = {}) {
  const imp = model.impact?.nodes.find((x) => x.node === name) ?? null;
  const rawPods = list(raw.pods).filter((p) => p.spec?.nodeName === name && !['Succeeded', 'Failed'].includes(p.status?.phase));
  const podKeys = new Set(rawPods.map(nsName));

  // ---- drain ----
  const pdbs = list(raw.poddisruptionbudgets)
    .filter((b) => (b.status?.disruptionsAllowed ?? 0) === 0 && (b.status?.expectedPods ?? 0) > 0 && Object.keys(b.spec?.selector ?? {}).length)
    .map((b) => ({ b, pods: rawPods.filter((p) => p.metadata.namespace === b.metadata.namespace && selectorMatches(b.spec.selector, p.metadata.labels ?? {})).map((p) => p.metadata.name) }))
    .filter((x) => x.pods.length)
    .map(({ b, pods }) => ({ key: nsName(b), pods, rule: b.spec.minAvailable != null ? `minAvailable ${b.spec.minAvailable}` : `maxUnavailable ${b.spec.maxUnavailable}` }));
  // A drain is not a failure: evicted StatefulSet pods are recreated elsewhere
  // too. Only a volume bound to this node (local PV) or to its zone (no other
  // node there) keeps a pod from moving.
  const pinnedWhy = new Set(['local-pv', 'zonal-volume']);
  const stuck = (imp?.stuck ?? []).filter((s) => pinnedWhy.has(s.why)).map((s) => ({ key: s.key, why: s.why, pvcs: s.pvcs ?? [], pods: s.pods ?? [] }));
  // Workloads with all their ready replicas here blink while they move.
  const gaps = (imp?.down ?? []).filter((d) => !pinnedWhy.has(d.why)).map((d) => d.key);
  const hostPathPods = rawPods
    .filter((p) => !p.metadata.ownerReferences?.some((o) => o.kind === 'DaemonSet'))
    .map((p) => ({ key: nsName(p), paths: (p.spec?.volumes ?? []).filter((v) => v.hostPath && !SYSTEM_HOST_PATH.test(v.hostPath.path)).map((v) => v.hostPath.path) }))
    .filter((x) => x.paths.length);
  // Room: every non-DaemonSet pod that can move (StatefulSets included), vs free requests on the other nodes of the pool.
  const pinnedPods = new Set(stuck.flatMap((s) => s.pods));
  const movable = (model.pods ?? []).filter((p) => p.node === name && !p.terminal && p.workload?.kind !== 'DaemonSet' && !pinnedPods.has(p.name));
  const need = { cpu: movable.reduce((s, p) => s + (p.cpu?.request ?? 0), 0), mem: movable.reduce((s, p) => s + (p.mem?.request ?? 0), 0) };
  const r0 = imp?.reschedule;
  const resched = r0 ? { pods: movable.length, need, free: r0.free, targets: r0.targets, fits: need.cpu <= r0.free.cpu && need.mem <= r0.free.mem } : null;
  const drain = {
    pdbs,
    gaps,
    stuck,
    hostPathPods,
    reschedule: resched,
    daemonPods: imp?.daemonPods ?? rawPods.filter((p) => p.metadata.ownerReferences?.some((o) => o.kind === 'DaemonSet')).length,
    verdict: pdbs.length ? 'blocked' : stuck.length || hostPathPods.length ? 'data' : resched && !resched.fits ? 'no-room' : gaps.length ? 'gap' : 'ok',
  };

  // ---- what lives here ----
  const localVolumes = (model.storage?.pvcs ?? []).filter((v) => v.node === name).map((v) => ({ key: v.key, capacity: v.capacity ?? v.requested, usedPct: v.fs?.usedPct ?? null, users: [...new Set(v.usedBy.map((u) => u.workload).filter(Boolean))] }));
  const lbs = (imp?.lbs ?? []).map((l) => ({ key: l.key, name: l.name, total: l.total, onlyHere: l.down, hosts: l.hosts?.length ?? 0 }));
  const controlPlane = imp?.controlPlane ?? [];
  const hostNet = rawPods
    .filter((p) => p.spec?.hostNetwork || (p.spec?.containers ?? []).some((c) => (c.ports ?? []).some((x) => x.hostPort)))
    .map((p) => ({ key: nsName(p), hostNetwork: Boolean(p.spec?.hostNetwork), hostPorts: (p.spec?.containers ?? []).flatMap((c) => (c.ports ?? []).filter((x) => x.hostPort).map((x) => `${x.hostPort}/${x.protocol ?? 'TCP'}`)), daemon: Boolean(p.metadata.ownerReferences?.some((o) => o.kind === 'DaemonSet')) }));

  // ---- attached volumes vs limit ----
  const attached = (nodeObj?.status?.volumesAttached ?? []).length;
  const csi = list(raw.csinodes).find((c) => c.metadata.name === name);
  const limits = (csi?.spec?.drivers ?? []).filter((d) => d.allocatable?.count != null).map((d) => ({ driver: d.name, max: d.allocatable.count }));
  const volumes = { attached, inUse: (nodeObj?.status?.volumesInUse ?? []).length, limits, known: raw.csinodes != null };

  // ---- versions ----
  const labels = nodeObj?.metadata?.labels ?? {};
  const kubelet = nodeObj?.status?.nodeInfo?.kubeletVersion ?? null;
  const server = raw.version?.gitVersion ?? null;
  const skew = minor(server) != null && minor(kubelet) != null ? minor(server) - minor(kubelet) : null;
  const image = IMAGE_LABELS.filter(([, label]) => label).map(([k, label]) => (labels[k] ? { label, value: labels[k] } : null)).find(Boolean) ?? null;
  // Other nodes of the same pool on a newer image: this one lags behind.
  const peers = (model.nodes ?? []).filter((n) => n.name !== name && n.role === (model.nodes.find((m) => m.name === name)?.role));
  const versions = { kubelet, server, skew, image, os: nodeObj?.status?.nodeInfo?.osImage ?? null, peers: peers.length };

  // ---- heartbeat ----
  const lease = list(raw.leases).find((l) => l.metadata.name === name);
  const renew = ts(lease?.spec?.renewTime);
  const heartbeat = lease ? { renewedAgoMs: renew != null ? now - renew : null, durationS: lease.spec?.leaseDurationSeconds ?? null } : null;

  // ---- OOM kills and evictions ----
  const since = now - windowHours * 3600_000;
  const recent = (e) => (e.last ?? e.first ?? 0) >= since;
  const nodeEvents = events.filter((e) => recent(e) && ((e.kind === 'Node' && e.name === name) || e.host === name));
  const sum = (xs) => xs.reduce((s, e) => s + (e.count ?? 1), 0);
  const oomEvents = nodeEvents.filter((e) => /OOM/i.test(e.reason));
  const evictions = nodeEvents.filter((e) => e.reason === 'Evicted' || e.reason === 'EvictionThresholdMet' || /evict/i.test(e.reason));
  const oomPods = (model.pods ?? []).filter((p) => p.node === name && p.lastTermination?.reason === 'OOMKilled' && (p.lastTermination.at ?? 0) >= since).map((p) => ({ key: `${p.namespace}/${p.name}`, container: p.lastTermination.container, at: p.lastTermination.at }));
  const trouble = {
    windowHours,
    oomKills: sum(oomEvents) || oomPods.length,
    oomPods,
    evictions: sum(evictions),
    evicted: [...new Set(evictions.filter((e) => e.kind === 'Pod').map((e) => `${e.namespace}/${e.name}`))],
    reasons: [...new Set([...oomEvents, ...evictions].map((e) => e.reason))],
  };

  return { drain, lives: { localVolumes, lbs, controlPlane, hostNet }, volumes, versions, heartbeat, trouble, podsHere: podKeys.size };
}
