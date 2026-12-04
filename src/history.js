import { cpuCores, memBytes, ts } from './units.js';

// In-memory history of the fast loop: metrics-server usage per node and for
// the cluster, pod phase counts, and container restarts. This is what the
// sparklines and "restarts in the last hour" use when Prometheus is not
// configured (and the sparklines use it always — it is 20s-fresh). Lost on
// restart; HISTORY_MINUTES long.

const RESTART_KEEP_MS = 24 * 3600_000;

export function createHistory({ historyMinutes = 180 } = {}) {
  const points = [];
  // container key → last restartCount seen
  const lastCount = new Map();
  // { t, namespace, pod, container, delta, reason }
  const restarts = [];
  let firstAt = null;

  function recordRestarts(pods, at) {
    const seen = new Set();
    for (const p of pods?.items ?? []) {
      const ns = p.metadata?.namespace;
      const pod = p.metadata?.name;
      for (const cs of [...(p.status?.initContainerStatuses ?? []), ...(p.status?.containerStatuses ?? [])]) {
        const key = `${p.metadata?.uid}/${cs.name}`;
        seen.add(key);
        const n = cs.restartCount ?? 0;
        const prev = lastCount.get(key);
        const reason = cs.lastState?.terminated?.reason ?? '';
        if (prev == null) {
          // First sight (dashboard start, or a new pod): we don't know when
          // earlier restarts happened, except the last one.
          const fin = ts(cs.lastState?.terminated?.finishedAt);
          if (n > 0 && fin != null && at - fin < RESTART_KEEP_MS) restarts.push({ t: fin, namespace: ns, pod, container: cs.name, delta: 1, reason });
        } else if (n > prev) {
          restarts.push({ t: at, namespace: ns, pod, container: cs.name, delta: n - prev, reason });
        }
        lastCount.set(key, n);
      }
    }
    for (const k of lastCount.keys()) if (!seen.has(k)) lastCount.delete(k);
    while (restarts.length && restarts[0].t < at - RESTART_KEEP_MS) restarts.shift();
    restarts.sort((a, b) => a.t - b.t);
  }

  return {
    record({ nodeMetrics, podMetrics, pods }, at = Date.now()) {
      firstAt ??= at;
      const p = { t: at, nodes: {} };
      if (nodeMetrics) {
        let cpu = 0;
        let mem = 0;
        for (const n of nodeMetrics.items ?? []) {
          const c = cpuCores(n.usage?.cpu) ?? 0;
          const m = memBytes(n.usage?.memory) ?? 0;
          p.nodes[n.metadata.name] = { cpu: c, mem: m };
          cpu += c;
          mem += m;
        }
        p.cpu = cpu;
        p.mem = mem;
      }
      if (pods) {
        const phases = {};
        for (const x of pods.items ?? []) phases[x.status?.phase ?? 'Unknown'] = (phases[x.status?.phase ?? 'Unknown'] ?? 0) + 1;
        p.pending = phases.Pending ?? 0;
        p.running = phases.Running ?? 0;
        recordRestarts(pods, at);
      }
      if (podMetrics) p.podsWithMetrics = podMetrics.items?.length ?? 0;
      points.push(p);
      const cutoff = at - historyMinutes * 60_000;
      while (points.length && points[0].t < cutoff) points.shift();
    },
    points: (since = 0) => points.filter((p) => p.t >= since),
    /** [{t, namespace, pod, container, delta, reason}] since `since`. */
    restartsSince: (since) => restarts.filter((r) => r.t >= since),
    /** ms of history we have; restart counts before that are unknown. */
    coveredMs: (now = Date.now()) => (firstAt == null ? 0 : now - firstAt),
  };
}
