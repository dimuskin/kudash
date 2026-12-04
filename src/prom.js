import { readFile } from 'node:fs/promises';
import path from 'node:path';

// Instant queries against the cluster's own Prometheus (kube-prometheus-stack:
// kube-state-metrics, cadvisor, node-exporter). Local series carry no
// `cluster` label — that is only added on remote-write.
//
// Each query returns a small vector (only series above a floor), so the slow
// loop stays cheap. Names double as fixture names: mock/prom/<name>.json.
export const PROM_QUERIES = {
  // Firing alerts, minus the always-on plumbing ones.
  alerts: 'ALERTS{alertstate="firing",alertname!~"Watchdog|InfoInhibitor"}',
  // Container restarts over the last hour (survives pod deletion, unlike restartCount).
  restarts1h: 'sum by (namespace, pod, container) (increase(kube_pod_container_status_restarts_total[1h])) > 0.5',
  // Share of CFS periods throttled over 5 min.
  throttling:
    'sum by (namespace, pod, container) (increase(container_cpu_cfs_throttled_periods_total{container!=""}[5m]))' +
    ' / sum by (namespace, pod, container) (increase(container_cpu_cfs_periods_total{container!=""}[5m])) > 0.05',
  // RSS / memory limit, 5-min average. Not the working set: it includes
  // active page cache, which the kernel reclaims before an OOM kill — an
  // Elasticsearch pod sits at 90%+ working set while its RSS is at 55%.
  memoryVsLimit:
    'max by (namespace, pod, container) (avg_over_time(container_memory_rss{container!="",container!="POD"}[5m]))' +
    ' / max by (namespace, pod, container) (kube_pod_container_resource_limits{resource="memory"} > 0) > 0.5',
  // Volume fill from kubelet. For local PVs this is the whole filesystem the
  // directory lives on, not the PV's declared capacity.
  pvcUsed: 'max by (namespace, persistentvolumeclaim) (kubelet_volume_stats_used_bytes)',
  pvcCapacity: 'max by (namespace, persistentvolumeclaim) (kubelet_volume_stats_capacity_bytes)',
  pvcAvail: 'max by (namespace, persistentvolumeclaim) (kubelet_volume_stats_available_bytes)',
  pvcInodes: 'max by (namespace, persistentvolumeclaim) (kubelet_volume_stats_inodes_used / kubelet_volume_stats_inodes > 0)',
  // Growth in bytes/second, least-squares over the window (deriv). 7d smooths
  // daily ILM / retention sawtooth for the forecast; 24h shows what is
  // happening now.
  pvcGrowth7d: 'max by (namespace, persistentvolumeclaim) (deriv(kubelet_volume_stats_used_bytes[7d]))',
  pvcGrowth24h: 'max by (namespace, persistentvolumeclaim) (deriv(kubelet_volume_stats_used_bytes[24h]))',
  // Real filesystems per node (instance = <node IP>:9100).
  fsSize: 'node_filesystem_size_bytes{fstype=~"ext[234]|xfs|btrfs|zfs",mountpoint!~"/boot.*"}',
  fsAvail: 'node_filesystem_avail_bytes{fstype=~"ext[234]|xfs|btrfs|zfs",mountpoint!~"/boot.*"}',
  // CPU a node is busy with (node-exporter, instance = <node IP>:9100) and what its
  // pods use (cAdvisor, by node): the difference is the kernel, network and disks.
  nodeBusy: 'sum by (instance) (rate(node_cpu_seconds_total{mode!~"idle|iowait|steal"}[2m]))',
  nodePodCpu: 'sum by (node) (rate(container_cpu_usage_seconds_total{container!="",container!="POD"}[2m]))',
};

// Range queries for the detail panels: time windows and their step.
export const RANGES = { '1h': [3600, 30], '6h': [6 * 3600, 120], '24h': [86400, 300], '7d': [7 * 86400, 1800] };

// Label values come from object names that exist in the model (DNS-1123),
// but escape anyway: a quote or backslash must never end the selector.
export const q = (v) => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
// For =~ selectors: regex-escape first, then string-escape.
export const reEscape = (v) => q(String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

const toPoints = (values) => (values ?? []).map(([t, v]) => ({ t: t * 1000, v: Number(v) }));

function hash(str) {
  let h = 2166136261;
  for (const c of str) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return (h >>> 0) / 2 ** 32;
}

// Mock: a smooth series around each hinted series' current value.
function synth(hint, start, end, step) {
  return (hint?.series ?? []).map((s) => {
    const ph = hash(JSON.stringify(s.labels)) * 10800;
    // cpu swings, memory drifts, requests / allocatable / counts stay flat.
    const amp = { mem: 0.08, flat: 0 }[hint.kind] ?? 0.35;
    const points = [];
    for (let t = start; t <= end; t += step) {
      // The 11-minute ripple only where the step can show it; at 30m steps it aliases into noise.
      const ripple = step < 300 ? amp * 0.4 * Math.sin((2 * Math.PI * (t + ph)) / 660) : 0;
      const w = amp * Math.sin((2 * Math.PI * (t + ph)) / 10800) + ripple;
      points.push({ t: t * 1000, v: Math.max(0, (s.base ?? 0) * (1 + w)) });
    }
    return { labels: s.labels, points };
  });
}

export function createPromClient(config) {
  if (config.mockDir) {
    return {
      enabled: true,
      query: async (name) => {
        try {
          return JSON.parse(await readFile(path.join(config.mockDir, 'prom', `${name}.json`), 'utf8'));
        } catch (err) {
          if (err.code === 'ENOENT') throw new Error(`no fixture prom/${name}.json`);
          throw err;
        }
      },
      queryRange: async (_expr, start, end, step, hint) => synth(hint, start, end, step),
      instant: async () => [],
      describe: () => `mock fixtures in ${config.mockDir}/prom/`,
    };
  }
  if (!config.promUrl) return { enabled: false, query: async () => [], queryRange: async () => [], instant: async () => [], describe: () => 'not configured' };

  async function instant(expr) {
    const ctl = AbortSignal.timeout(config.requestTimeoutMs);
    const res = await fetch(`${config.promUrl}/api/v1/query?query=${encodeURIComponent(expr)}`, { signal: ctl, headers: { Accept: 'application/json' } });
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`HTTP ${res.status}: non-JSON response`);
    }
    if (!res.ok || body.status !== 'success') throw new Error(`HTTP ${res.status}: ${body.error ?? text.slice(0, 200)}`);
    // [{ metric: {...}, value: [ts, "v"] }] → [{ labels, value }]
    return (body.data?.result ?? []).map((r) => ({ labels: r.metric, value: Number(r.value?.[1]) }));
  }

  async function range(expr, start, end, step) {
    const ctl = AbortSignal.timeout(config.requestTimeoutMs);
    const qs = new URLSearchParams({ query: expr, start: String(start), end: String(end), step: String(step) });
    const res = await fetch(`${config.promUrl}/api/v1/query_range?${qs}`, { signal: ctl, headers: { Accept: 'application/json' } });
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`HTTP ${res.status}: non-JSON response`);
    }
    if (!res.ok || body.status !== 'success') throw new Error(`HTTP ${res.status}: ${body.error ?? text.slice(0, 200)}`);
    return (body.data?.result ?? []).map((r) => ({ labels: r.metric, points: toPoints(r.values) }));
  }

  // Active alerts with annotations (summary, runbook) and activeAt; ALERTS{} has neither.
  async function alerts() {
    const ctl = AbortSignal.timeout(config.requestTimeoutMs);
    const res = await fetch(`${config.promUrl}/api/v1/alerts`, { signal: ctl, headers: { Accept: 'application/json' } });
    const body = await res.json().catch(() => null);
    if (!res.ok || body?.status !== 'success') throw new Error(`HTTP ${res.status}`);
    return (body.data?.alerts ?? []).filter((a) => a.state === 'firing').map((a) => ({ labels: a.labels, annotations: a.annotations ?? {}, activeAt: a.activeAt }));
  }

  return {
    enabled: true,
    alerts,
    query: (name) => instant(PROM_QUERIES[name]),
    // An ad-hoc instant query (node drawer: what the host spends outside pods).
    instant: (expr) => instant(expr),
    queryRange: (expr, start, end, step) => range(expr, start, end, step),
    describe: () => config.promUrl,
  };
}
