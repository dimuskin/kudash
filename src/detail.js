import { cpuCores, memBytes, ts } from './units.js';

// Detail panels (click-only): one fresh object from the API server plus what
// the dashboard already holds (lists, events, metrics) → what the drawer
// renders. Pure; the server does the fetching. Everything passed in is
// already sanitized (see sanitize.js): env values are gone, args masked.

const cond = (obj, type) => obj?.status?.conditions?.find((c) => c.type === type);
const conditions = (obj) =>
  (obj?.status?.conditions ?? []).map((c) => ({ type: c.type, status: c.status, reason: c.reason ?? null, message: c.message ?? null, since: ts(c.lastTransitionTime) ?? ts(c.lastUpdateTime) }));

export function probeText(p) {
  if (!p) return null;
  let what = '?';
  if (p.httpGet) what = `HTTP${p.httpGet.scheme === 'HTTPS' ? 'S' : ''} GET :${p.httpGet.port}${p.httpGet.path ?? '/'}`;
  else if (p.tcpSocket) what = `TCP :${p.tcpSocket.port}`;
  else if (p.grpc) what = `gRPC :${p.grpc.port}${p.grpc.service ? ` ${p.grpc.service}` : ''}`;
  else if (p.exec) what = `exec ${(p.exec.command ?? []).join(' ')}`;
  const t = [
    p.initialDelaySeconds ? `delay ${p.initialDelaySeconds}s` : null,
    `every ${p.periodSeconds ?? 10}s`,
    `timeout ${p.timeoutSeconds ?? 1}s`,
    `fail after ${p.failureThreshold ?? 3}`,
  ].filter(Boolean);
  return `${what} · ${t.join(', ')}`;
}

export function envSource(e) {
  const v = e.valueFrom;
  if (!v) return e.valueHidden ? 'value (hidden)' : 'empty';
  if (v.secretKeyRef) return `secret ${v.secretKeyRef.name}/${v.secretKeyRef.key}${v.secretKeyRef.optional ? ' (optional)' : ''}`;
  if (v.configMapKeyRef) return `configMap ${v.configMapKeyRef.name}/${v.configMapKeyRef.key}`;
  if (v.fieldRef) return `field ${v.fieldRef.fieldPath}`;
  if (v.resourceFieldRef) return `resource ${v.resourceFieldRef.resource}`;
  return Object.keys(v)[0] ?? '?';
}

export function volumeText(v) {
  const type = Object.keys(v).find((k) => k !== 'name');
  const s = v[type] ?? {};
  const detail = {
    configMap: s.name,
    secret: s.secretName,
    persistentVolumeClaim: `${s.claimName}${s.readOnly ? ' (ro)' : ''}`,
    emptyDir: [s.medium, s.sizeLimit && `limit ${s.sizeLimit}`].filter(Boolean).join(', ') || 'node disk',
    hostPath: s.path,
    projected: (s.sources ?? []).map((x) => Object.keys(x)[0]).join(', '),
    csi: s.driver,
    downwardAPI: `${s.items?.length ?? 0} items`,
    ephemeral: s.volumeClaimTemplate?.spec?.storageClassName ?? 'ephemeral PVC',
  }[type];
  return { name: v.name, type: type ?? '?', detail: detail ?? '' };
}

function resources(r = {}) {
  return {
    cpuReq: cpuCores(r.requests?.cpu),
    memReq: memBytes(r.requests?.memory),
    cpuLim: cpuCores(r.limits?.cpu),
    memLim: memBytes(r.limits?.memory),
  };
}

function containerSpec(c, init = false) {
  return {
    name: c.name,
    init,
    sidecar: init && c.restartPolicy === 'Always',
    image: c.image,
    pullPolicy: c.imagePullPolicy ?? null,
    command: c.command ?? null,
    args: c.args ?? null,
    ports: (c.ports ?? []).map((p) => `${p.containerPort}/${p.protocol ?? 'TCP'}${p.name ? ` (${p.name})` : ''}`),
    resources: resources(c.resources),
    probes: { liveness: probeText(c.livenessProbe), readiness: probeText(c.readinessProbe), startup: probeText(c.startupProbe) },
    env: (c.env ?? []).map((e) => ({ name: e.name, source: envSource(e) })),
    envFrom: (c.envFrom ?? []).map((x) => (x.secretRef ? `secret ${x.secretRef.name}` : x.configMapRef ? `configMap ${x.configMapRef.name}` : '?') + (x.prefix ? ` (prefix ${x.prefix})` : '')),
    mounts: (c.volumeMounts ?? []).map((m) => ({ name: m.name, path: m.mountPath, readOnly: Boolean(m.readOnly), subPath: m.subPath ?? null })),
    securityContext: c.securityContext
      ? {
          runAsNonRoot: c.securityContext.runAsNonRoot ?? null,
          runAsUser: c.securityContext.runAsUser ?? null,
          readOnlyRootFilesystem: c.securityContext.readOnlyRootFilesystem ?? null,
          privileged: c.securityContext.privileged ?? null,
          allowPrivilegeEscalation: c.securityContext.allowPrivilegeEscalation ?? null,
        }
      : null,
  };
}

function stateOf(cs) {
  const [kind, s] = Object.entries(cs?.state ?? {})[0] ?? ['unknown', {}];
  return { kind, reason: s.reason ?? null, message: s.message ?? null, since: ts(s.startedAt) ?? ts(s.finishedAt) ?? null, exitCode: s.exitCode ?? null };
}

function podSpecParts(spec = {}) {
  return {
    containers: [...(spec.initContainers ?? []).map((c) => containerSpec(c, true)), ...(spec.containers ?? []).map((c) => containerSpec(c))],
    volumes: (spec.volumes ?? []).map(volumeText),
    scheduling: {
      nodeSelector: spec.nodeSelector ?? null,
      tolerations: (spec.tolerations ?? []).map((t) => `${t.key ?? '*'}${t.operator === 'Exists' ? '' : `=${t.value ?? ''}`}:${t.effect ?? '*'}${t.tolerationSeconds != null ? ` (${t.tolerationSeconds}s)` : ''}`),
      affinity: spec.affinity ? Object.keys(spec.affinity) : [],
      topologySpread: (spec.topologySpreadConstraints ?? []).map((t) => `${t.topologyKey} maxSkew ${t.maxSkew} ${t.whenUnsatisfiable}`),
      priorityClass: spec.priorityClassName ?? null,
      serviceAccount: spec.serviceAccountName ?? null,
      hostNetwork: Boolean(spec.hostNetwork),
      restartPolicy: spec.restartPolicy ?? null,
      terminationGracePeriod: spec.terminationGracePeriodSeconds ?? null,
    },
  };
}

export function eventsFor(events, match) {
  return events.filter(match).slice(0, 200);
}

// ---------------------------------------------------------------------------

export function buildPodDetail(pod, { summary, usage, events = [], charts = null, now = Date.now() } = {}) {
  const st = pod.status ?? {};
  const statuses = new Map([...(st.initContainerStatuses ?? []), ...(st.containerStatuses ?? [])].map((c) => [c.name, c]));
  const parts = podSpecParts(pod.spec);
  const usageByContainer = new Map((usage?.containers ?? []).map((c) => [c.name, { cpu: cpuCores(c.usage?.cpu), mem: memBytes(c.usage?.memory) }]));
  const containers = parts.containers.map((c) => {
    const cs = statuses.get(c.name);
    const lt = cs?.lastState?.terminated;
    return {
      ...c,
      ready: cs?.ready ?? false,
      started: cs?.started ?? null,
      restarts: cs?.restartCount ?? 0,
      state: cs ? stateOf(cs) : { kind: 'waiting', reason: 'not started', since: null },
      lastTermination: lt ? { reason: lt.reason ?? null, exitCode: lt.exitCode ?? null, startedAt: ts(lt.startedAt), finishedAt: ts(lt.finishedAt), message: lt.message ?? null } : null,
      imageID: cs?.imageID ? cs.imageID.replace(/^.*@/, '') : null,
      usage: usageByContainer.get(c.name) ?? null,
    };
  });
  return {
    kind: 'pod',
    namespace: pod.metadata.namespace,
    name: pod.metadata.name,
    summary,
    phase: st.phase ?? null,
    reason: st.reason ?? null,
    message: st.message ?? null,
    node: pod.spec?.nodeName ?? null,
    podIP: st.podIP ?? null,
    hostIP: st.hostIP ?? null,
    qos: st.qosClass ?? null,
    createdAt: ts(pod.metadata.creationTimestamp),
    startedAt: ts(st.startTime),
    deletionAt: ts(pod.metadata.deletionTimestamp),
    labels: pod.metadata.labels ?? {},
    owners: (pod.metadata.ownerReferences ?? []).map((o) => `${o.kind}/${o.name}`),
    containers,
    conditions: conditions(pod),
    volumes: parts.volumes,
    scheduling: parts.scheduling,
    events,
    charts,
    raw: pod,
    ageMs: now - (ts(pod.metadata.creationTimestamp) ?? now),
  };
}

export function buildNodeDetail(node, { summary, pods = [], events = [], charts = null, now = Date.now() } = {}) {
  const st = node.status ?? {};
  const cap = st.capacity ?? {};
  const alloc = st.allocatable ?? {};
  const sum = (f) => pods.reduce((s, p) => s + (f(p) ?? 0), 0);
  const resourcesTable = [
    { resource: 'cpu', capacity: cpuCores(cap.cpu), allocatable: cpuCores(alloc.cpu), requests: sum((p) => p.cpu.request), limits: sum((p) => p.cpu.limit), usage: summary?.cpu.usage ?? null, unit: 'cores' },
    { resource: 'memory', capacity: memBytes(cap.memory), allocatable: memBytes(alloc.memory), requests: sum((p) => p.mem.request), limits: sum((p) => p.mem.limit), usage: summary?.mem.usage ?? null, unit: 'bytes' },
    { resource: 'pods', capacity: Number(cap.pods) || null, allocatable: Number(alloc.pods) || null, requests: pods.length, limits: null, usage: null, unit: 'count' },
    { resource: 'ephemeral-storage', capacity: memBytes(cap['ephemeral-storage']), allocatable: memBytes(alloc['ephemeral-storage']), requests: null, limits: null, usage: null, unit: 'bytes' },
  ];
  const images = (st.images ?? [])
    .map((i) => ({ name: (i.names ?? []).find((n) => !n.includes('@sha256')) ?? i.names?.[0] ?? '?', size: i.sizeBytes ?? 0 }))
    .sort((a, b) => b.size - a.size);
  return {
    kind: 'node',
    name: node.metadata.name,
    summary,
    createdAt: ts(node.metadata.creationTimestamp),
    labels: node.metadata.labels ?? {},
    taints: (node.spec?.taints ?? []).map((t) => ({ key: t.key, value: t.value ?? null, effect: t.effect })),
    unschedulable: Boolean(node.spec?.unschedulable),
    podCIDRs: node.spec?.podCIDRs ?? (node.spec?.podCIDR ? [node.spec.podCIDR] : []),
    providerID: node.spec?.providerID ?? null,
    addresses: (st.addresses ?? []).map((a) => ({ type: a.type, address: a.address })),
    nodeInfo: st.nodeInfo ?? {},
    resources: resourcesTable,
    conditions: conditions(node),
    pods: pods.map((p) => ({ namespace: p.namespace, name: p.name, status: p.status, tone: p.tone, restarts: p.restarts, cpu: p.cpu, mem: p.mem, qos: p.qos, workload: p.workload, ageMs: p.ageMs })),
    images: images.slice(0, 15),
    imageCount: images.length,
    imageBytes: images.reduce((s, i) => s + i.size, 0),
    events,
    charts,
    ageMs: now - (ts(node.metadata.creationTimestamp) ?? now),
  };
}

export function buildWorkloadDetail(obj, { kind, summary, pods = [], replicasets = [], jobs = [], events = [], charts = null, now = Date.now() } = {}) {
  const spec = obj.spec ?? {};
  const st = obj.status ?? {};
  const tmplSpec = kind === 'CronJob' ? spec.jobTemplate?.spec?.template?.spec : spec.template?.spec;
  const parts = podSpecParts(tmplSpec);
  const selector = spec.selector?.matchLabels ? Object.entries(spec.selector.matchLabels).map(([k, v]) => `${k}=${v}`).join(', ') : null;

  const out = {
    kind: 'workload',
    workloadKind: kind,
    namespace: obj.metadata.namespace,
    name: obj.metadata.name,
    summary,
    createdAt: ts(obj.metadata.creationTimestamp),
    labels: obj.metadata.labels ?? {},
    selector,
    conditions: conditions(obj),
    containers: parts.containers,
    volumes: parts.volumes,
    scheduling: parts.scheduling,
    pods: pods.map((p) => ({ namespace: p.namespace, name: p.name, status: p.status, tone: p.tone, ready: p.ready, restarts: p.restarts, restarts1h: p.restarts1h, node: p.node, cpu: p.cpu, mem: p.mem, ageMs: p.ageMs })),
    events,
    charts,
    ageMs: now - (ts(obj.metadata.creationTimestamp) ?? now),
  };

  if (kind === 'Deployment') {
    const s = spec.strategy ?? {};
    out.strategy = s.type === 'RollingUpdate' ? `RollingUpdate (maxSurge ${s.rollingUpdate?.maxSurge ?? '25%'}, maxUnavailable ${s.rollingUpdate?.maxUnavailable ?? '25%'})` : (s.type ?? 'RollingUpdate');
    out.replicas = { desired: spec.replicas ?? 1, ready: st.readyReplicas ?? 0, updated: st.updatedReplicas ?? 0, available: st.availableReplicas ?? 0, unavailable: st.unavailableReplicas ?? 0 };
    out.paused = Boolean(spec.paused);
    out.progressDeadline = spec.progressDeadlineSeconds ?? 600;
    const current = obj.metadata.annotations?.['deployment.kubernetes.io/revision'];
    out.history = replicasets
      .map((rs) => ({
        name: rs.metadata.name,
        revision: Number(rs.metadata.annotations?.['deployment.kubernetes.io/revision']) || null,
        images: (rs.spec?.template?.spec?.containers ?? []).map((c) => c.image),
        desired: rs.spec?.replicas ?? 0,
        ready: rs.status?.readyReplicas ?? 0,
        createdAt: ts(rs.metadata.creationTimestamp),
        current: rs.metadata.annotations?.['deployment.kubernetes.io/revision'] === current,
      }))
      .sort((a, b) => (b.revision ?? 0) - (a.revision ?? 0));
  } else if (kind === 'StatefulSet') {
    const u = spec.updateStrategy ?? {};
    out.strategy = `${u.type ?? 'RollingUpdate'}${u.rollingUpdate?.partition ? ` (partition ${u.rollingUpdate.partition})` : ''}`;
    out.replicas = { desired: spec.replicas ?? 1, ready: st.readyReplicas ?? 0, updated: st.updatedReplicas ?? 0, available: st.availableReplicas ?? st.readyReplicas ?? 0, current: st.currentReplicas ?? null };
    out.serviceName = spec.serviceName ?? null;
    out.podManagementPolicy = spec.podManagementPolicy ?? 'OrderedReady';
    out.revisions = { current: st.currentRevision ?? null, update: st.updateRevision ?? null };
    out.volumeClaimTemplates = (spec.volumeClaimTemplates ?? []).map((v) => ({ name: v.metadata?.name, size: v.spec?.resources?.requests?.storage ?? null, storageClass: v.spec?.storageClassName ?? '(default)', accessModes: v.spec?.accessModes ?? [] }));
    out.pvcRetention = spec.persistentVolumeClaimRetentionPolicy ?? null;
  } else if (kind === 'DaemonSet') {
    const u = spec.updateStrategy ?? {};
    out.strategy = `${u.type ?? 'RollingUpdate'}${u.rollingUpdate?.maxUnavailable != null ? ` (maxUnavailable ${u.rollingUpdate.maxUnavailable})` : ''}`;
    out.replicas = { desired: st.desiredNumberScheduled ?? 0, ready: st.numberReady ?? 0, updated: st.updatedNumberScheduled ?? 0, available: st.numberAvailable ?? 0, misscheduled: st.numberMisscheduled ?? 0 };
  } else if (kind === 'CronJob') {
    out.schedule = spec.schedule;
    out.timeZone = spec.timeZone ?? null;
    out.suspended = Boolean(spec.suspend);
    out.concurrencyPolicy = spec.concurrencyPolicy ?? 'Allow';
    out.historyLimits = { successful: spec.successfulJobsHistoryLimit ?? 3, failed: spec.failedJobsHistoryLimit ?? 1 };
    out.lastSchedule = ts(st.lastScheduleTime);
    out.lastSuccess = ts(st.lastSuccessfulTime);
    out.jobs = jobs.map((j) => jobRow(j)).sort((a, b) => (b.start ?? 0) - (a.start ?? 0));
  } else if (kind === 'Job') {
    out.job = jobRow(obj);
    out.backoffLimit = spec.backoffLimit ?? 6;
    out.completions = spec.completions ?? 1;
    out.parallelism = spec.parallelism ?? 1;
  }
  return out;
}

function jobRow(j) {
  const st = j.status ?? {};
  const failed = cond(j, 'Failed')?.status === 'True';
  const complete = cond(j, 'Complete')?.status === 'True';
  const start = ts(st.startTime) ?? ts(j.metadata.creationTimestamp);
  const end = ts(st.completionTime) ?? (failed ? ts(cond(j, 'Failed')?.lastTransitionTime) : null);
  return {
    name: j.metadata.name,
    state: complete ? 'succeeded' : failed ? 'failed' : (st.active ?? 0) > 0 ? 'running' : 'pending',
    start,
    end,
    durationMs: start != null && end != null ? end - start : null,
    succeeded: st.succeeded ?? 0,
    failed: st.failed ?? 0,
    message: failed ? (cond(j, 'Failed')?.message ?? cond(j, 'Failed')?.reason ?? null) : null,
  };
}
