import { buildImpact } from './impact.js';
import { buildNetwork } from './network.js';
import { buildStorage } from './storage.js';
import { buildWiring } from './wiring.js';
import { buildSecurity } from './security.js';
import { policyIssues, workloadBadges } from './related.js';
import { namespaceCounts } from './namespace.js';
import { buildChanges } from './changes.js';
import { cpuCores, memBytes, ts } from './units.js';
import { autopilotAdjustment, detectAutopilot, isBalloonPod } from './autopilot.js';

// raw API/Prometheus responses → what the page renders. Pure apart from the
// `since` tracker (first time a condition was seen), which the server keeps
// across cycles; tests pass a fresh one.

export const SYSTEM_NAMESPACES = new Set(['kube-system', 'kube-public', 'kube-node-lease']);
const TERMINAL = new Set(['Succeeded', 'Failed']);
const BAD_WAITING = new Set(['CrashLoopBackOff', 'ImagePullBackOff', 'ErrImagePull', 'CreateContainerConfigError', 'CreateContainerError', 'InvalidImageName', 'RunContainerError']);
// Node conditions where True is bad: kubelet's own plus node-problem-detector's.
const BAD_NODE_CONDITION = /Pressure$|^NetworkUnavailable$|Problem$|Deadlock$|^ReadonlyFilesystem$|Corrupt|^Frequent/;
const SEV_ORDER = { critical: 0, warning: 1, info: 2 };

/** Remembers when a condition (by key) was first seen; forgets keys not seen in a round. */
export function createSinceTracker() {
  let current = new Map();
  let next = new Map();
  return {
    mark(key, now) {
      const t = current.get(key) ?? next.get(key) ?? now;
      next.set(key, t);
      return t;
    },
    endRound() {
      current = next;
      next = new Map();
    },
  };
}

const list = (x) => x?.items ?? [];
const nsName = (o) => `${o.metadata?.namespace ?? ''}/${o.metadata?.name}`;
const cond = (obj, type) => obj?.status?.conditions?.find((c) => c.type === type);
const plural = (n, w, pl = `${w}s`) => `${n} ${n === 1 ? w : pl}`;
const fmtAgo = (ms) => {
  if (ms == null) return '?';
  const m = Math.round(ms / 60_000);
  if (m < 90) return `${m}m`;
  const hrs = ms / 3600_000;
  return hrs < 48 ? `${hrs.toFixed(hrs < 10 ? 1 : 0)}h` : `${Math.round(hrs / 24)}d`;
};

// Managed clusters (AKS, EKS, GKE, Karpenter) have no node roles but node
// pools: pods are pinned to pools by selectors, so a pool is the unit that
// matters (where pods can move, what a node failure affects).
const POOL_LABELS = ['kubernetes.azure.com/agentpool', 'agentpool', 'eks.amazonaws.com/nodegroup', 'alpha.eksctl.io/nodegroup-name', 'cloud.google.com/gke-nodepool', 'karpenter.sh/nodepool', 'node.kubernetes.io/pool', 'nodepool'];
export function nodePool(n) {
  const l = n.metadata?.labels ?? {};
  for (const k of POOL_LABELS) if (l[k]) return l[k];
  return null;
}

export function nodeRole(n) {
  const l = n.metadata?.labels ?? {};
  if ('node-role.kubernetes.io/control-plane' in l || 'node-role.kubernetes.io/master' in l) return 'control-plane';
  return nodePool(n) ?? 'worker';
}

function nodeRoles(n) {
  return Object.keys(n.metadata?.labels ?? {})
    .filter((k) => k.startsWith('node-role.kubernetes.io/'))
    .map((k) => k.slice('node-role.kubernetes.io/'.length))
    .sort();
}

/** kubectl's STATUS column, roughly, plus a tone. */
export function podStatus(p, now) {
  const st = p.status ?? {};
  if (p.metadata?.deletionTimestamp) return { text: 'Terminating', tone: 'info' };
  if (st.reason && st.phase === 'Failed') return { text: st.reason, tone: st.reason === 'Evicted' ? 'warning' : 'critical' };
  const inits = st.initContainerStatuses ?? [];
  for (const c of inits) {
    if (c.state?.terminated?.exitCode === 0) continue;
    if (c.state?.waiting?.reason && c.state.waiting.reason !== 'PodInitializing') return { text: `Init:${c.state.waiting.reason}`, tone: BAD_WAITING.has(c.state.waiting.reason) ? 'critical' : 'info' };
    if (c.state?.terminated) return { text: `Init:${c.state.terminated.reason ?? 'Error'}`, tone: 'critical' };
    if (c.state?.running) return { text: `Init:${inits.indexOf(c)}/${inits.length}`, tone: 'info' };
  }
  const cs = st.containerStatuses ?? [];
  const waiting = cs.find((c) => BAD_WAITING.has(c.state?.waiting?.reason)) ?? cs.find((c) => c.state?.waiting?.reason);
  if (waiting) {
    const r = waiting.state.waiting.reason;
    return { text: r, tone: BAD_WAITING.has(r) ? 'critical' : 'info' };
  }
  if (st.phase === 'Pending') {
    const sch = cond(p, 'PodScheduled');
    if (sch?.status === 'False') return { text: sch.reason === 'Unschedulable' ? 'Unschedulable' : 'Pending', tone: 'warning' };
    return { text: 'Pending', tone: 'info' };
  }
  if (st.phase === 'Succeeded') return { text: 'Completed', tone: 'none' };
  if (st.phase === 'Failed') {
    const term = cs.find((c) => c.state?.terminated)?.state.terminated;
    return { text: term?.reason ?? 'Failed', tone: 'critical' };
  }
  if (st.phase === 'Running') {
    const terminated = cs.find((c) => c.state?.terminated && c.state.terminated.exitCode !== 0);
    if (terminated) return { text: terminated.state.terminated.reason ?? 'Error', tone: 'critical' };
    const ready = cond(p, 'Ready');
    if (ready?.status !== 'True') {
      // A pod just starting is not a problem yet.
      const since = ts(ready?.lastTransitionTime) ?? ts(st.startTime);
      return { text: 'NotReady', tone: since != null && now - since > 2 * 60_000 ? 'warning' : 'info' };
    }
    return { text: 'Running', tone: 'ok' };
  }
  return { text: st.phase ?? 'Unknown', tone: 'none' };
}

function containerResources(spec) {
  let cpuReq = 0;
  let memReq = 0;
  let cpuLim = 0;
  let memLim = 0;
  let cpuLimAll = true;
  let memLimAll = true;
  for (const c of spec?.containers ?? []) {
    const r = c.resources ?? {};
    cpuReq += cpuCores(r.requests?.cpu) ?? 0;
    memReq += memBytes(r.requests?.memory) ?? 0;
    const cl = cpuCores(r.limits?.cpu);
    const ml = memBytes(r.limits?.memory);
    if (cl == null) cpuLimAll = false;
    else cpuLim += cl;
    if (ml == null) memLimAll = false;
    else memLim += ml;
  }
  // Init containers run before the others: the effective request is the max.
  for (const c of spec?.initContainers ?? []) {
    if (c.restartPolicy === 'Always') {
      // Sidecar (native): runs alongside.
      cpuReq += cpuCores(c.resources?.requests?.cpu) ?? 0;
      memReq += memBytes(c.resources?.requests?.memory) ?? 0;
      continue;
    }
    cpuReq = Math.max(cpuReq, cpuCores(c.resources?.requests?.cpu) ?? 0);
    memReq = Math.max(memReq, memBytes(c.resources?.requests?.memory) ?? 0);
  }
  return { cpuReq, memReq, cpuLim: cpuLimAll ? cpuLim : null, memLim: memLimAll ? memLim : null };
}

function parseReadyz(text) {
  if (typeof text !== 'string') return null;
  const checks = [];
  for (const line of text.split('\n')) {
    const m = /^\[([+-])\]([^\s]+)\s*(.*)$/.exec(line.trim());
    if (m) checks.push({ name: m[2], ok: m[1] === '+', message: m[3] });
  }
  return { ok: /check passed/.test(text) && checks.every((c) => c.ok), failed: checks.filter((c) => !c.ok), total: checks.length };
}

function promMap(rows) {
  const m = new Map();
  for (const r of rows ?? []) m.set(`${r.labels.namespace}/${r.labels.pod}/${r.labels.container}`, r.value);
  return m;
}

// ---------------------------------------------------------------------------

export function buildModel(raw, { now = Date.now(), config = {}, since = createSinceTracker(), restartsSince = () => [], historyCoveredMs = Infinity, events = [], sourceErrors = {}, promEnabled = false, nodesSeen = null } = {}) {
  const cfg = {
    podPendingMinutes: 5,
    restartsWarn: 3,
    rolloutStuckMinutes: 10,
    nodeRequestsWarnPercent: 90,
    memoryLimitWarnPercent: 90,
    throttlingInfoPercent: 25,
    diskWarnPercent: 85,
    ...config,
  };
  const issues = [];
  const issue = (severity, source, title, detail, extra = {}) => issues.push({ severity, source, title, detail, ...extra });

  // ---- ownership: pod → ReplicaSet → Deployment, Job → CronJob ----
  const owners = new Map(); // "Kind/ns/name" → {kind, name}
  for (const rs of list(raw.replicasets)) {
    const o = rs.metadata.ownerReferences?.find((x) => x.controller);
    if (o) owners.set(`ReplicaSet/${nsName(rs)}`, { kind: o.kind, name: o.name });
  }
  for (const j of list(raw.jobs)) {
    const o = j.metadata.ownerReferences?.find((x) => x.controller);
    if (o) owners.set(`Job/${nsName(j)}`, { kind: o.kind, name: o.name });
  }
  function workloadOf(p) {
    const o = p.metadata?.ownerReferences?.find((x) => x.controller) ?? p.metadata?.ownerReferences?.[0];
    if (!o) return { kind: 'Pod', name: p.metadata.name };
    if (o.kind === 'Node') return { kind: 'Static', name: p.metadata.name };
    const up = owners.get(`${o.kind}/${p.metadata.namespace}/${o.name}`);
    if (o.kind === 'ReplicaSet') return up ?? { kind: 'ReplicaSet', name: o.name };
    if (o.kind === 'Job') return up ?? { kind: 'Job', name: o.name };
    return { kind: o.kind, name: o.name };
  }

  // ---- metrics ----
  const podUsage = new Map();
  for (const m of list(raw.podMetrics)) {
    let cpu = 0;
    let mem = 0;
    for (const c of m.containers ?? []) {
      cpu += cpuCores(c.usage?.cpu) ?? 0;
      mem += memBytes(c.usage?.memory) ?? 0;
    }
    podUsage.set(nsName(m), { cpu, mem });
  }
  const nodeUsage = new Map(list(raw.nodeMetrics).map((m) => [m.metadata.name, { cpu: cpuCores(m.usage?.cpu), mem: memBytes(m.usage?.memory) }]));
  const prom = {
    restarts: promMap(raw.prom?.restarts1h),
    throttling: promMap(raw.prom?.throttling),
    memVsLimit: promMap(raw.prom?.memoryVsLimit),
  };

  // ---- restarts in the last hour ----
  // Prometheus knows the full hour (also for pods already gone); our own
  // history only since the dashboard started, but it is 20s-fresh while
  // Prometheus lags by a scrape and its increase() needs two samples. Per pod,
  // the larger of the two wins.
  const restarts1h = new Map(); // ns/pod → n
  const restartsExact = Boolean(raw.prom?.restarts1h) || historyCoveredMs >= 3600_000;
  const fromProm = new Map();
  for (const r of raw.prom?.restarts1h ?? []) {
    const k = `${r.labels.namespace}/${r.labels.pod}`;
    fromProm.set(k, (fromProm.get(k) ?? 0) + Math.round(r.value));
  }
  const fromOwn = new Map();
  for (const r of restartsSince(now - 3600_000)) fromOwn.set(`${r.namespace}/${r.pod}`, (fromOwn.get(`${r.namespace}/${r.pod}`) ?? 0) + r.delta);
  for (const k of new Set([...fromProm.keys(), ...fromOwn.keys()])) restarts1h.set(k, Math.max(fromProm.get(k) ?? 0, fromOwn.get(k) ?? 0));

  // ---- pods ----
  const autopilot = detectAutopilot(raw);
  const pods = list(raw.pods).map((p) => {
    const key = nsName(p);
    const status = podStatus(p, now);
    const cs = p.status?.containerStatuses ?? [];
    const res = containerResources(p.spec);
    const use = podUsage.get(key);
    const lastTerm = cs
      .map((c) => ({ c: c.name, ...c.lastState?.terminated }))
      .filter((t) => t.finishedAt)
      .sort((a, b) => ts(b.finishedAt) - ts(a.finishedAt))[0];
    let worstMem = null;
    let worstThrottle = null;
    for (const c of p.spec?.containers ?? []) {
      const mk = `${key}/${c.name}`;
      const mv = prom.memVsLimit.get(mk);
      if (mv != null && (worstMem == null || mv > worstMem.value)) worstMem = { container: c.name, value: mv };
      const tv = prom.throttling.get(mk);
      if (tv != null && (worstThrottle == null || tv > worstThrottle.value)) worstThrottle = { container: c.name, value: tv };
    }
    return {
      uid: p.metadata.uid,
      namespace: p.metadata.namespace,
      name: p.metadata.name,
      node: p.spec?.nodeName ?? null,
      phase: p.status?.phase ?? 'Unknown',
      status: status.text,
      tone: status.tone,
      ready: `${cs.filter((c) => c.ready).length}/${p.spec?.containers?.length ?? cs.length}`,
      restarts: cs.reduce((s, c) => s + (c.restartCount ?? 0), 0),
      restarts1h: restarts1h.get(key) ?? 0,
      lastTermination: lastTerm ? { container: lastTerm.c, reason: lastTerm.reason, exitCode: lastTerm.exitCode, at: ts(lastTerm.finishedAt) } : null,
      ageMs: now - (ts(p.metadata.creationTimestamp) ?? now),
      startedAt: ts(p.status?.startTime),
      qos: p.status?.qosClass ?? null,
      workload: workloadOf(p),
      system: SYSTEM_NAMESPACES.has(p.metadata.namespace),
      cpu: { usage: use?.cpu ?? null, request: res.cpuReq, limit: res.cpuLim },
      mem: { usage: use?.mem ?? null, request: res.memReq, limit: res.memLim },
      memVsLimit: worstMem,
      throttling: worstThrottle,
      images: (p.spec?.containers ?? []).map((c) => c.image),
      noMemLimit: (p.spec?.containers ?? []).filter((c) => memBytes(c.resources?.limits?.memory) == null).map((c) => c.name),
      pendingSince: p.status?.phase === 'Pending' ? (ts(cond(p, 'PodScheduled')?.lastTransitionTime) ?? ts(p.metadata.creationTimestamp)) : null,
      schedulingMessage: cond(p, 'PodScheduled')?.status === 'False' ? cond(p, 'PodScheduled').message : null,
      waitingMessage: cs.find((c) => c.state?.waiting?.message)?.state.waiting.message ?? null,
      hostNetwork: Boolean(p.spec?.hostNetwork),
      terminal: TERMINAL.has(p.status?.phase),
      // GKE Autopilot balloon pod: spare capacity, not load (see autopilot.js).
      placeholder: isBalloonPod(p),
    };
  });

  // ---- nodes ----
  const promFs = new Map(); // "ip|mount" → {size, avail}
  for (const r of raw.prom?.fsSize ?? []) {
    const k = `${String(r.labels.instance).replace(/:\d+$/, '')}|${r.labels.mountpoint}`;
    promFs.set(k, { ...promFs.get(k), mount: r.labels.mountpoint, device: r.labels.device, size: r.value });
  }
  for (const r of raw.prom?.fsAvail ?? []) {
    const k = `${String(r.labels.instance).replace(/:\d+$/, '')}|${r.labels.mountpoint}`;
    promFs.set(k, { ...promFs.get(k), avail: r.value });
  }

  // Node CPU outside pods: node-exporter busy minus cAdvisor pod CPU (Prometheus),
  // else metrics-server node usage minus the sum of its pods (rougher).
  const busyByIp = new Map((raw.prom?.nodeBusy ?? []).map((r) => [String(r.labels.instance).replace(/:\d+$/, ''), r.value]));
  const podCpuByNode = new Map((raw.prom?.nodePodCpu ?? []).map((r) => [r.labels.node, r.value]));
  const nodes = list(raw.nodes).map((n) => {
    const name = n.metadata.name;
    const ip = n.status?.addresses?.find((a) => a.type === 'InternalIP')?.address ?? null;
    const onNodeAll = pods.filter((p) => p.node === name && !p.terminal);
    const onNode = onNodeAll.filter((p) => !p.placeholder);
    const held = onNodeAll.filter((p) => p.placeholder);
    const sum = (f) => onNode.reduce((s, p) => s + (f(p) ?? 0), 0);
    const ready = cond(n, 'Ready');
    const conditions = (n.status?.conditions ?? []).map((c) => ({ type: c.type, status: c.status, reason: c.reason, message: c.message, since: ts(c.lastTransitionTime), bad: c.type === 'Ready' ? c.status !== 'True' : c.status === 'True' && BAD_NODE_CONDITION.test(c.type) }));
    // Only conditions known to mean trouble: distributions add their own
    // (RKE2: EtcdIsVoter=True is normal).
    const pressure = conditions.filter((c) => c.type !== 'Ready' && c.bad);
    const use = nodeUsage.get(name);
    const alloc = { cpu: cpuCores(n.status?.allocatable?.cpu), mem: memBytes(n.status?.allocatable?.memory), pods: Number(n.status?.allocatable?.pods) || null };
    const disks = [...promFs.entries()]
      .filter(([k]) => ip && k.startsWith(`${ip}|`))
      .map(([, v]) => ({ ...v, usedPct: v.size ? ((v.size - (v.avail ?? 0)) / v.size) * 100 : null }))
      .sort((a, b) => a.mount.localeCompare(b.mount));
    const ni = n.status?.nodeInfo ?? {};
    const labels = n.metadata.labels ?? {};
    return {
      name,
      role: nodeRole(n),
      pool: nodePool(n),
      roles: nodeRoles(n),
      zone: labels['topology.kubernetes.io/zone'] ?? labels['failure-domain.beta.kubernetes.io/zone'] ?? null,
      instanceType: labels['node.kubernetes.io/instance-type'] ?? null,
      ip,
      ready: ready?.status === 'True',
      readySince: ts(ready?.lastTransitionTime),
      conditions,
      pressure,
      unschedulable: Boolean(n.spec?.unschedulable),
      taints: (n.spec?.taints ?? []).map((t) => `${t.key}${t.value ? `=${t.value}` : ''}:${t.effect}`),
      kubelet: ni.kubeletVersion ?? null,
      os: ni.osImage ?? null,
      kernel: ni.kernelVersion ?? null,
      runtime: ni.containerRuntimeVersion ?? null,
      arch: ni.architecture ?? null,
      ageMs: now - (ts(n.metadata.creationTimestamp) ?? now),
      cpu: { usage: use?.cpu ?? null, requests: sum((p) => p.cpu.request), limits: sum((p) => p.cpu.limit), allocatable: alloc.cpu, capacity: cpuCores(n.status?.capacity?.cpu) },
      mem: { usage: use?.mem ?? null, requests: sum((p) => p.mem.request), limits: sum((p) => p.mem.limit), allocatable: alloc.mem, capacity: memBytes(n.status?.capacity?.memory) },
      pods: { count: onNode.length, max: alloc.pods },
      // Requests of Autopilot balloon pods on this node (spare capacity), not in requests above.
      held: held.length ? { pods: held.length, cpu: held.reduce((s, p) => s + p.cpu.request, 0), mem: held.reduce((s, p) => s + p.mem.request, 0) } : null,
      podList: onNode.map((p) => ({ namespace: p.namespace, name: p.name, status: p.status, tone: p.tone, cpu: p.cpu.request, mem: p.mem.request })),
      disks,
      host: (() => {
        const busy = ip ? busyByIp.get(ip) : undefined;
        const podCpu = podCpuByNode.get(name);
        if (busy != null && podCpu != null) return { source: 'prometheus', busy, pods: podCpu, outside: Math.max(0, busy - podCpu) };
        if (use?.cpu != null && onNode.some((p) => p.cpu.usage != null)) {
          const podsUse = onNodeAll.reduce((s, p) => s + (p.cpu.usage ?? 0), 0);
          return { source: 'metrics-server', busy: use.cpu, pods: podsUse, outside: Math.max(0, use.cpu - podsUse) };
        }
        return null;
      })(),
    };
  });
  // Control plane first, then pools / workers by name.
  const roleRank = (r) => (r === 'control-plane' ? 0 : 1);
  nodes.sort((a, b) => roleRank(a.role) - roleRank(b.role) || a.role.localeCompare(b.role) || a.name.localeCompare(b.name));

  // ---- workloads ----
  const podsByWorkload = new Map();
  for (const p of pods) {
    const k = `${p.workload.kind}/${p.namespace}/${p.workload.name}`;
    if (!podsByWorkload.has(k)) podsByWorkload.set(k, []);
    podsByWorkload.get(k).push(p);
  }
  const images = (spec) => (spec?.containers ?? []).map((c) => c.image);
  const workloads = [];
  const wl = (kind, o, x) => {
    const ps = podsByWorkload.get(`${kind}/${nsName(o)}`) ?? [];
    workloads.push({
      kind,
      namespace: o.metadata.namespace,
      name: o.metadata.name,
      ageMs: now - (ts(o.metadata.creationTimestamp) ?? now),
      system: SYSTEM_NAMESPACES.has(o.metadata.namespace),
      pods: ps.length,
      restarts1h: ps.reduce((s, p) => s + p.restarts1h, 0),
      cpuUsage: ps.some((p) => p.cpu.usage != null) ? ps.reduce((s, p) => s + (p.cpu.usage ?? 0), 0) : null,
      memUsage: ps.some((p) => p.mem.usage != null) ? ps.reduce((s, p) => s + (p.mem.usage ?? 0), 0) : null,
      // Requests of its live pods (what the scheduler reserves now).
      cpuRequests: ps.filter((p) => !p.terminal).reduce((s, p) => s + (p.cpu.request ?? 0), 0),
      memRequests: ps.filter((p) => !p.terminal).reduce((s, p) => s + (p.mem.request ?? 0), 0),
      tone: 'ok',
      problem: null,
      autopilot: autopilot ? autopilotAdjustment(o) : null,
      ...x,
    });
    return workloads.at(-1);
  };

  for (const d of list(raw.deployments)) {
    const desired = d.spec?.replicas ?? 1;
    const s = d.status ?? {};
    const w = wl('Deployment', d, {
      desired,
      ready: s.readyReplicas ?? 0,
      updated: s.updatedReplicas ?? 0,
      available: s.availableReplicas ?? 0,
      images: images(d.spec?.template?.spec),
      paused: Boolean(d.spec?.paused),
    });
    const prog = cond(d, 'Progressing');
    const short = desired > 0 && w.available < desired;
    const t = short ? since.mark(`deploy-short/${nsName(d)}`, now) : null;
    if (prog?.status === 'False' && prog.reason === 'ProgressDeadlineExceeded') {
      Object.assign(w, { tone: w.available === 0 && desired > 0 ? 'critical' : 'warning', problem: 'rollout stuck (progress deadline exceeded)' });
    } else if (short && w.available === 0 && now - t >= 2 * 60_000) {
      Object.assign(w, { tone: 'critical', problem: 'no replicas available' });
    } else if (short && now - t >= cfg.rolloutStuckMinutes * 60_000) {
      Object.assign(w, { tone: 'warning', problem: `${w.available}/${desired} available for ${fmtAgo(now - t)}` });
    } else if (short || w.updated < desired) {
      Object.assign(w, { tone: 'info', problem: 'rolling out' });
    }
    w.progressMessage = prog?.status === 'False' ? prog.message : null;
  }
  for (const o of list(raw.statefulsets)) {
    const desired = o.spec?.replicas ?? 1;
    const s = o.status ?? {};
    const w = wl('StatefulSet', o, { desired, ready: s.readyReplicas ?? 0, updated: s.updatedReplicas ?? 0, available: s.availableReplicas ?? s.readyReplicas ?? 0, images: images(o.spec?.template?.spec) });
    const short = desired > 0 && w.ready < desired;
    const t = short ? since.mark(`sts-short/${nsName(o)}`, now) : null;
    if (short && w.ready === 0 && now - t >= 2 * 60_000) Object.assign(w, { tone: 'critical', problem: 'no replicas ready' });
    else if (short && now - t >= cfg.rolloutStuckMinutes * 60_000) Object.assign(w, { tone: 'warning', problem: `${w.ready}/${desired} ready for ${fmtAgo(now - t)}` });
    // Not currentRevision vs updateRevision: with updateStrategy OnDelete (ECK)
    // currentRevision stays stale after every pod was replaced.
    else if (short || w.updated < desired) Object.assign(w, { tone: 'info', problem: 'rolling out' });
  }
  for (const o of list(raw.daemonsets)) {
    const s = o.status ?? {};
    const desired = s.desiredNumberScheduled ?? 0;
    const w = wl('DaemonSet', o, { desired, ready: s.numberReady ?? 0, updated: s.updatedNumberScheduled ?? 0, available: s.numberAvailable ?? 0, images: images(o.spec?.template?.spec), misscheduled: s.numberMisscheduled ?? 0 });
    const short = w.ready < desired;
    const t = short ? since.mark(`ds-short/${nsName(o)}`, now) : null;
    if (short && now - t >= cfg.rolloutStuckMinutes * 60_000) Object.assign(w, { tone: 'warning', problem: `${w.ready}/${desired} ready for ${fmtAgo(now - t)}` });
    else if (short || w.updated < desired) Object.assign(w, { tone: 'info', problem: 'rolling out' });
  }

  // Jobs: the newest one per CronJob decides its state.
  const jobsByCron = new Map();
  const jobState = (j) => {
    if (cond(j, 'Complete')?.status === 'True') return 'succeeded';
    if (cond(j, 'Failed')?.status === 'True') return 'failed';
    return (j.status?.active ?? 0) > 0 ? 'running' : 'pending';
  };
  for (const j of list(raw.jobs)) {
    const own = owners.get(`Job/${nsName(j)}`);
    const info = {
      name: j.metadata.name,
      state: jobState(j),
      start: ts(j.status?.startTime) ?? ts(j.metadata.creationTimestamp),
      end: ts(j.status?.completionTime) ?? ts(cond(j, 'Failed')?.lastTransitionTime),
      failMessage: cond(j, 'Failed')?.message ?? cond(j, 'Failed')?.reason ?? null,
    };
    if (own?.kind === 'CronJob') {
      const k = `${j.metadata.namespace}/${own.name}`;
      if (!jobsByCron.has(k)) jobsByCron.set(k, []);
      jobsByCron.get(k).push(info);
      continue;
    }
    const w = wl('Job', j, { desired: j.spec?.completions ?? 1, ready: j.status?.succeeded ?? 0, updated: null, available: null, images: images(j.spec?.template?.spec), state: info.state, lastRun: info.start });
    if (info.state === 'failed') {
      const recent = info.end != null && now - info.end < 24 * 3600_000;
      Object.assign(w, { tone: recent ? 'warning' : 'info', problem: `failed${info.end ? ` ${fmtAgo(now - info.end)} ago` : ''}`, failMessage: info.failMessage });
    } else if (info.state === 'running') Object.assign(w, { tone: 'info', problem: null });
  }
  for (const c of list(raw.cronjobs)) {
    const jobs = (jobsByCron.get(nsName(c)) ?? []).sort((a, b) => (b.start ?? 0) - (a.start ?? 0));
    const last = jobs[0];
    const w = wl('CronJob', c, {
      desired: null,
      ready: null,
      updated: null,
      available: null,
      images: images(c.spec?.jobTemplate?.spec?.template?.spec),
      schedule: c.spec?.schedule,
      suspended: Boolean(c.spec?.suspend),
      lastSchedule: ts(c.status?.lastScheduleTime),
      lastSuccess: ts(c.status?.lastSuccessfulTime),
      lastJob: last ?? null,
      active: c.status?.active?.length ?? 0,
    });
    if (last?.state === 'failed') Object.assign(w, { tone: 'warning', problem: `last run failed${last.end ? ` ${fmtAgo(now - last.end)} ago` : ''}`, failMessage: last.failMessage });
    else if (w.suspended) Object.assign(w, { tone: 'none', problem: 'suspended' });
  }
  workloads.sort((a, b) => a.namespace.localeCompare(b.namespace) || a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));

  // ---- namespaces ----
  const nsAgg = new Map();
  for (const n of list(raw.namespaces)) nsAgg.set(n.metadata.name, { name: n.metadata.name, phase: n.status?.phase, pods: 0, cpuReq: 0, memReq: 0, cpuUsage: 0, memUsage: 0, system: SYSTEM_NAMESPACES.has(n.metadata.name) });
  for (const p of pods) {
    if (p.terminal || p.placeholder) continue;
    if (!nsAgg.has(p.namespace)) nsAgg.set(p.namespace, { name: p.namespace, pods: 0, cpuReq: 0, memReq: 0, cpuUsage: 0, memUsage: 0, system: p.system });
    const a = nsAgg.get(p.namespace);
    a.pods++;
    a.cpuReq += p.cpu.request;
    a.memReq += p.mem.request;
    a.cpuUsage += p.cpu.usage ?? 0;
    a.memUsage += p.mem.usage ?? 0;
  }
  const namespaces = [...nsAgg.values()].sort((a, b) => b.memReq - a.memReq);

  // ---- API server ----
  const readyz = parseReadyz(raw.readyz);

  // =========================== issues ===========================
  if (readyz && !readyz.ok) issue('critical', 'apiserver', 'API server not ready', readyz.failed.map((c) => `${c.name} ${c.message}`).join('; ') || 'readyz check failed');

  for (const n of nodes) {
    const ref = { kind: 'node', key: n.name };
    if (!n.ready) issue('critical', 'nodes', `Node ${n.name} is NotReady`, `since ${fmtAgo(now - (n.readySince ?? now))} ago · ${n.conditions.find((c) => c.type === 'Ready')?.message ?? ''}`, { ref, hint: `${n.pods.count} pods were scheduled there.` });
    for (const c of n.pressure) issue('warning', 'nodes', `${c.type} on ${n.name}`, `${c.message ?? c.reason ?? ''} · since ${fmtAgo(now - (c.since ?? now))} ago`, { ref, hint: c.type === 'DiskPressure' || c.type === 'MemoryPressure' ? 'The kubelet evicts pods while this lasts.' : undefined });
    if (n.unschedulable) issue('info', 'nodes', `${n.name} is cordoned`, 'No new pods are scheduled there.', { ref });
    // Autopilot sizes nodes to requests and adds one when a pod does not fit: full is normal there.
    for (const [res, label] of autopilot ? [] : [['cpu', 'CPU'], ['mem', 'memory']]) {
      const pct = n[res].allocatable ? (n[res].requests / n[res].allocatable) * 100 : null;
      if (pct != null && pct >= cfg.nodeRequestsWarnPercent) issue('warning', 'nodes', `${n.name}: ${label} requests at ${Math.round(pct)}% of allocatable`, 'New pods with requests will not fit on this node.', { ref });
    }
    if (n.pods.max && n.pods.count >= 0.9 * n.pods.max)
      issue(n.pods.count >= n.pods.max ? 'critical' : 'warning', 'nodes', `${n.name}: ${n.pods.count} of ${n.pods.max} pod slots used`, `${n.pods.max - n.pods.count} left. New pods will not be scheduled here once it is full, whatever CPU and memory are free.`, {
        ref,
        hint: "The node's max-pods (kubelet). On EKS it follows the instance type's network interfaces (prefix delegation raises it); on AKS it is set per node pool; elsewhere the kubelet default is 110.",
      });
    for (const d of n.disks) {
      // (filesystem fill per node; nodes without node-exporter data are reported once, below)
      if (d.usedPct != null && d.usedPct >= cfg.diskWarnPercent) issue(d.usedPct >= 95 ? 'critical' : 'warning', 'nodes', `${n.name}: ${d.mount} ${Math.round(d.usedPct)}% full`, `${d.device ?? ''}`, { ref });
    }
  }

  // node-exporter missing on some nodes: their disks are invisible (fill, the Storage map).
  if (raw.prom?.fsSize?.length) {
    const blind = nodes.filter((n) => !n.disks.length);
    if (blind.length) {
      issue('info', 'nodes', `No node-exporter data for ${plural(blind.length, 'node')} of ${nodes.length}`, blind.map((n) => n.name).join(', '), {
        hint: 'Their disk usage is unknown. Usually the node-exporter DaemonSet’s nodeSelector or tolerations keep it off those nodes (e.g. a node pool added later).',
      });
    }
  }

  // Pod problems are grouped by workload + reason, so one broken Deployment is one line.
  const groups = new Map();
  const addPod = (severity, reason, p, detail) => {
    const k = `${severity}|${reason}|${p.namespace}|${p.workload.kind}|${p.workload.name}`;
    if (!groups.has(k)) groups.set(k, { severity, reason, pods: [], detail, p });
    groups.get(k).pods.push(p);
  };
  for (const p of pods) {
    if (p.terminal && p.status !== 'Evicted') continue;
    const crit = p.tone === 'critical' && p.phase !== 'Failed';
    if (crit) addPod('critical', p.status, p, p.waitingMessage ?? (p.lastTermination ? `last exit: ${p.lastTermination.reason ?? '?'} (code ${p.lastTermination.exitCode ?? '?'})` : ''));
    else if (p.status === 'Evicted') addPod('info', 'Evicted', p, 'Evicted pods stay until deleted.');
    else if (p.phase === 'Pending' && p.pendingSince != null && now - p.pendingSince >= cfg.podPendingMinutes * 60_000) addPod('warning', `Pending ${fmtAgo(now - p.pendingSince)}`, p, p.schedulingMessage ?? p.waitingMessage ?? '');
    else if (p.tone === 'warning' && p.status === 'NotReady') addPod('warning', 'NotReady', p, 'Running but failing its readiness probe.');
    if (!crit && p.restarts1h >= cfg.restartsWarn) addPod('warning', `${p.restarts1h} restarts in 1h`, p, p.lastTermination ? `last exit: ${p.lastTermination.reason ?? '?'} (code ${p.lastTermination.exitCode ?? '?'})` : '');
    if (p.lastTermination?.reason === 'OOMKilled' && p.lastTermination.at != null && now - p.lastTermination.at < 3600_000) addPod('warning', 'OOMKilled', p, `container ${p.lastTermination.container} hit its memory limit ${fmtAgo(now - p.lastTermination.at)} ago`);
    if (p.memVsLimit && p.memVsLimit.value * 100 >= cfg.memoryLimitWarnPercent) addPod('warning', `memory at ${Math.round(p.memVsLimit.value * 100)}% of limit`, p, `container ${p.memVsLimit.container}: RSS, 5-minute average — page cache not counted; close to OOMKilled`);
    if (p.throttling && p.throttling.value * 100 >= cfg.throttlingInfoPercent) addPod('info', `CPU throttled ${Math.round(p.throttling.value * 100)}%`, p, `container ${p.throttling.container}: share of CPU periods throttled over 5 min — its CPU limit is too low for its load`);
  }
  for (const g of groups.values()) {
    const { p } = g;
    const what = p.workload.kind === 'Pod' || p.workload.kind === 'Static' ? `${p.namespace}/${p.name}` : `${p.workload.kind.toLowerCase()} ${p.namespace}/${p.workload.name}`;
    const n = g.pods.length;
    issue(g.severity, 'pods', `${what}: ${g.reason}`, `${n > 1 ? `${n} pods (${g.pods.slice(0, 3).map((x) => x.name).join(', ')}${n > 3 ? ', …' : ''}). ` : ''}${g.detail ?? ''}`, { ref: { kind: 'pod', key: `${p.namespace}/${p.name}` } });
  }

  for (const w of workloads) {
    if (!w.problem || w.tone === 'info' || w.tone === 'none' || w.tone === 'ok') continue;
    issue(w.tone, 'workloads', `${w.kind.toLowerCase()} ${w.namespace}/${w.name}: ${w.problem}`, w.progressMessage ?? w.failMessage ?? (w.desired != null ? `${w.ready}/${w.desired} ready, ${w.updated ?? '?'} up to date` : ''), { ref: { kind: 'workload', key: `${w.kind}/${w.namespace}/${w.name}` } });
  }

  // Autopilot: containers that asked for no requests run on (and are billed for) the defaults.
  const onDefaults = workloads.filter((w) => w.autopilot?.defaulted.length);
  if (onDefaults.length) {
    const req = (w) => pods.filter((p) => !p.terminal && p.namespace === w.namespace && p.workload.kind === w.kind && p.workload.name === w.name);
    const sumP = (f) => onDefaults.reduce((s, w) => s + req(w).reduce((a, p) => a + (f(p) ?? 0), 0), 0);
    const cpuReq = sumP((p) => p.cpu.request);
    const memReq = sumP((p) => p.mem.request);
    const cpuUse = sumP((p) => p.cpu.usage);
    const memUse = sumP((p) => p.mem.usage);
    issue('info', 'workloads', `${plural(onDefaults.length, 'workload')} run on Autopilot's default requests`, `${onDefaults.map((w) => `${w.namespace}/${w.name}`).slice(0, 8).join(', ')}${onDefaults.length > 8 ? ', …' : ''} · together ${cpuReq.toFixed(1)} CPU / ${(memReq / 2 ** 30).toFixed(0)} GiB requested${podUsage.size ? `, ${cpuUse < 0.1 ? `${Math.round(cpuUse * 1000)}m` : cpuUse.toFixed(2)} CPU / ${(memUse / 2 ** 30).toFixed(1)} GiB used` : ''}`, {
      hint: "Their containers set no requests, so Autopilot gave each the default (0.5 CPU / 2 GiB on the default class), and Autopilot bills by requests. Setting small explicit requests lowers the bill (Autopilot still applies its minimums).",
    });
  }

  const noLimit = pods.filter((p) => !p.terminal && p.noMemLimit.length);
  if (noLimit.length) {
    const ns = [...new Set(noLimit.map((p) => p.namespace))];
    issue('info', 'pods', `${plural(noLimit.length, 'pod')} without a memory limit`, `in ${ns.slice(0, 6).join(', ')}${ns.length > 6 ? ', …' : ''}. Such a pod can use all of its node's memory.`, { filter: 'nolimit' });
  }

  // ---- network: ingress → LB → controller → service → workload ----
  const network = buildNetwork(raw, { pods, workloads, dns: raw.dns ?? null, now, certWarnDays: cfg.certWarnDays ?? 14 });
  issues.push(...network.issues);
  delete network.issues;

  // ---- storage: PVCs, PVs, classes, volume fill and growth ----
  const storage = buildStorage(raw, { nodes, pods, events, now, cfg });
  issues.push(...storage.issues);
  delete storage.issues;

  // ---- workload wiring: secrets, config maps, service accounts and their sources ----
  const wiring = buildWiring(raw, { workloads, pods });
  issues.push(...wiring.issues);
  issues.push(...policyIssues(raw));
  // ---- RBAC: who may do what in the API ----
  const security = buildSecurity(raw, { wiring });
  issues.push(...security.issues);
  delete security.issues;
  const badges = workloadBadges(raw, { workloads, pods, network, storage, now, oomWindowHours: cfg.eventsHistoryHours ?? 6 });
  for (const w of workloads) {
    w.badges = badges.get(`${w.kind}/${w.namespace}/${w.name}`) ?? [];
    const ap = w.autopilot;
    if (ap?.defaulted.length)
      w.badges.unshift({ id: 'apdefault', label: 'AP default', tone: 'warning', title: `No requests set: GKE Autopilot gave ${ap.defaulted.join(', ')} its defaults (${ap.requests.filter((r) => ap.defaulted.includes(r.container)).map((r) => `${r.cpu ?? '?'} CPU / ${r.memory ?? '?'}`).join(', ')}), and bills for them.` });
    else if (ap?.raised.length)
      w.badges.unshift({ id: 'apraised', label: 'AP adjusted', tone: 'none', title: `GKE Autopilot changed the requests (minimums / CPU:memory ratio):\n${ap.raised.map((r) => `${r.container}: ${r.from.cpu ?? '—'} / ${r.from.memory ?? '—'} → ${r.to.cpu ?? '—'} / ${r.to.memory ?? '—'}`).join('\n')}` });
  }
  delete wiring.issues;

  // ---- node failure impact (hypothetical: what breaks if a node dies) ----
  const impact = buildImpact({ nodes, pods, workloads, network, storage });
  if (impact.sameNode.length) {
    issue('info', 'nodes', `${plural(impact.sameNode.length, 'workload')} with all replicas on one node`, impact.sameNode.map((x) => `${x.key.split('/').slice(1).join('/')} (${x.replicas} on ${x.nodes[0]})`).join(', '), {
      hint: 'Losing that node takes every replica at once. Fine when the app replicates across nodes itself (e.g. an Elasticsearch node set per host); otherwise add pod anti-affinity or topology spread.',
    });
  }

  // When each finding was first seen (numbers in titles change — "Pending 6m", "91% full" — so they are masked).
  // A finding that was already there when the dashboard started has `sinceStart`: its real start is earlier.
  for (const i of issues) {
    i.since = since.mark(`issue|${i.severity}|${i.title.replace(/\d+(\.\d+)?/g, '#')}`, now);
    i.sinceStart = historyCoveredMs !== Infinity && now - i.since >= historyCoveredMs - 60_000;
  }
  issues.sort((a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity] || a.title.localeCompare(b.title));

  // ---- Prometheus alerts ----
  // The subject is the object the alert is about. kube-state-metrics alerts
  // also carry pod=<the kube-state-metrics pod> (the scrape target), so object
  // labels (deployment, daemonset, …) win over pod.
  const metaKey = (l) => JSON.stringify(Object.entries(l).filter(([k]) => k !== '__name__' && k !== 'alertstate').sort(([a], [b]) => a.localeCompare(b)));
  const meta = new Map((raw.prom?.alertsMeta ?? []).map((m) => [metaKey(m.labels), m]));
  const wlKeys = new Set(workloads.map((w) => `${w.kind}/${w.namespace}/${w.name}`));
  const subjectOf = (l) => {
    const ns = l.namespace ?? null;
    for (const [label, kind] of [['horizontalpodautoscaler', 'HPA'], ['poddisruptionbudget', 'PDB'], ['daemonset', 'DaemonSet'], ['statefulset', 'StatefulSet'], ['deployment', 'Deployment'], ['cronjob', 'CronJob'], ['job_name', 'Job'], ['persistentvolumeclaim', 'PVC']]) {
      if (!l[label]) continue;
      const key = `${kind}/${ns}/${l[label]}`;
      const ref = wlKeys.has(key) ? { kind: 'workload', key } : kind === 'PVC' ? { kind: 'pvc', key: `${ns}/${l[label]}` } : null;
      return { kind, namespace: ns, name: l[label], ref };
    }
    if (l.pod) {
      // Some custom rules drop the namespace label: find the pod by name when that is unambiguous.
      const hits = pods.filter((p) => p.name === l.pod && (!ns || p.namespace === ns));
      const p = hits.length === 1 ? hits[0] : null;
      return { kind: 'Pod', namespace: ns ?? p?.namespace ?? null, name: l.pod, container: l.container ?? null, ref: p ? { kind: 'pod', key: `${p.namespace}/${p.name}` } : null };
    }
    if (l.node) return { kind: 'Node', namespace: null, name: l.node, ref: nodes.some((n) => n.name === l.node) ? { kind: 'node', key: l.node } : null };
    if (l.instance || l.job || ns) return { kind: l.instance ? 'instance' : l.job ? 'job' : 'namespace', namespace: ns, name: l.instance ?? l.job ?? ns, ref: null };
    return null;
  };
  const alerts = (raw.prom?.alerts ?? [])
    .map((a) => {
      const m = meta.get(metaKey(a.labels));
      const subject = subjectOf(a.labels);
      return {
        name: a.labels.alertname,
        severity: a.labels.severity ?? 'none',
        namespace: a.labels.namespace ?? null,
        target: subject?.name ?? null,
        container: a.labels.container ?? null,
        subject,
        summary: m?.annotations.summary ?? m?.annotations.message ?? null,
        description: m?.annotations.description ?? null,
        runbook: m?.annotations.runbook_url ?? null,
        since: m?.activeAt ? ts(m.activeAt) : null,
        labels: a.labels,
      };
    })
    .sort((a, b) => (SEV_ORDER[a.severity] ?? 3) - (SEV_ORDER[b.severity] ?? 3) || a.name.localeCompare(b.name));

  // ---- cluster ----
  const live = pods.filter((p) => !p.terminal);
  const phases = {};
  for (const p of pods) phases[p.phase] = (phases[p.phase] ?? 0) + 1;
  const sumN = (f) => nodes.reduce((s, n) => s + (f(n) ?? 0), 0);
  const worst = issues.some((i) => i.severity === 'critical') ? 'red' : issues.some((i) => i.severity === 'warning') ? 'yellow' : 'green';
  const warnEvents1h = events.filter((e) => e.type === 'Warning' && (e.last ?? 0) >= now - 3600_000);

  const cluster = {
    name: config.clusterName || null,
    version: raw.version?.gitVersion ?? null,
    status: list(raw.nodes).length ? worst : 'unknown',
    apiReady: readyz ? readyz.ok : null,
    apiChecks: readyz?.total ?? null,
    nodes: { total: nodes.length, ready: nodes.filter((n) => n.ready).length, cordoned: nodes.filter((n) => n.unschedulable).length, byRole: nodes.reduce((m, n) => ({ ...m, [n.role]: (m[n.role] ?? 0) + 1 }), {}), pools: nodes.some((n) => n.pool) },
    pods: { total: pods.length, live: live.length, phases, problems: pods.filter((p) => p.tone === 'critical' || p.tone === 'warning').length },
    cpu: { usage: nodeUsage.size ? sumN((n) => n.cpu.usage) : null, requests: sumN((n) => n.cpu.requests), limits: sumN((n) => n.cpu.limits), allocatable: sumN((n) => n.cpu.allocatable) },
    mem: { usage: nodeUsage.size ? sumN((n) => n.mem.usage) : null, requests: sumN((n) => n.mem.requests), limits: sumN((n) => n.mem.limits), allocatable: sumN((n) => n.mem.allocatable) },
    restarts1h: [...restarts1h.values()].reduce((s, n) => s + n, 0),
    restartsExact,
    warningEvents1h: warnEvents1h.length,
    namespaces: nsAgg.size,
    workloads: {
      total: workloads.length,
      problems: workloads.filter((w) => w.tone === 'critical' || w.tone === 'warning').length,
      byKind: workloads.reduce((m, w) => ({ ...m, [w.kind]: (m[w.kind] ?? 0) + 1 }), {}),
    },
    alerts: alerts.length,
    promEnabled,
    autopilot,
    held: nodes.some((n) => n.held) ? { pods: sumN((n) => n.held?.pods), cpu: sumN((n) => n.held?.cpu), mem: sumN((n) => n.held?.mem) } : null,
  };

  // Per-namespace object counts and age, for the Namespaces tab.
  const nsCounts = namespaceCounts(raw, { workloads, pods, network, storage, wiring });
  const nsMeta = new Map(list(raw.namespaces).map((n) => [n.metadata.name, n]));
  for (const n of namespaces) {
    n.counts = nsCounts.get(n.name) ?? {};
    const o = nsMeta.get(n.name);
    n.ageMs = o ? now - (ts(o.metadata.creationTimestamp) ?? now) : null;
    const mine = issues.filter((i) => (i.ref?.key ?? '').includes(`${n.name}/`) || (i.ref?.kind !== 'node' && `${i.title} ${i.detail ?? ''}`.includes(`${n.name}/`)));
    n.issues = mine.length;
    n.issueTone = mine.some((i) => i.severity === 'critical') ? 'critical' : mine.some((i) => i.severity === 'warning') ? 'warning' : mine.length ? 'info' : null;
  }
  // ---- what changed in the last hour (Simple mode) ----
  const changes = buildChanges(raw, { nodes, pods, workloads, events, nodesSeen, now, coveredMs: historyCoveredMs });
  return { changes, cluster, nodes, pods, workloads, namespaces, issues, alerts, events, network, storage, impact, wiring, security, sourceErrors };
}
