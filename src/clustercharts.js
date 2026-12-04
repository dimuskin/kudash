// Overview charts from Prometheus: what the cluster did over 1h / 6h / 24h /
// 7d, beyond the 3h the in-memory metrics-server history holds. Queries and
// the assembly of their results are here (pure, tested); the server runs them.

import { VIRTUAL_DEV } from './netcharts.js';

/** win: rate window, e.g. "120s"; restartWin: window per point for restarts. */
export function clusterQueries(win, restartWin) {
  const busy = `node_cpu_seconds_total{mode!~"idle|iowait|steal"}`;
  // Requests of pods that hold them: scheduled (node set) and Pending or Running.
  // kube-state-metrics keeps exporting requests for Succeeded / Failed pods, and
  // an unschedulable pod's requests are on no node (one asking for 500 GiB would
  // put "requested" far above allocatable).
  const live = `on (namespace, pod) group_left () (max by (namespace, pod) (kube_pod_status_phase{phase=~"Pending|Running"}) == 1)`;
  return {
    cpuUsed: `sum(rate(${busy}[${win}]))`,
    cpuReq: `sum(kube_pod_container_resource_requests{resource="cpu",node!=""} * ${live})`,
    cpuAlloc: `sum(kube_node_status_allocatable{resource="cpu"})`,
    memUsed: `sum(node_memory_MemTotal_bytes - node_memory_MemAvailable_bytes)`,
    memReq: `sum(kube_pod_container_resource_requests{resource="memory",node!=""} * ${live})`,
    memAlloc: `sum(kube_node_status_allocatable{resource="memory"})`,
    nodeCpu: `sum by (instance) (rate(${busy}[${win}]))`,
    pending: `sum(kube_pod_status_phase{phase="Pending"})`,
    restarts: `sum(increase(kube_pod_container_status_restarts_total[${restartWin}]))`,
    // Node traffic on physical interfaces (same filter as the Network tab: no pod / CNI / tunnel devices).
    netRx: `sum(rate(node_network_receive_bytes_total{device!~"${VIRTUAL_DEV}"}[${win}]))`,
    netTx: `sum(rate(node_network_transmit_bytes_total{device!~"${VIRTUAL_DEV}"}[${win}]))`,
  };
}

const avg = (pts) => {
  const vs = pts.filter((p) => p.v != null && Number.isFinite(p.v));
  return vs.length ? vs.reduce((s, p) => s + p.v, 0) / vs.length : 0;
};
const first = (rows) => rows?.[0]?.points ?? [];

/**
 * results: { name → [{labels, points:[{t,v}]}] } (a failed query is missing)
 * nodeByIp: Map(ip → node name) — node-exporter's instance is "<ip>:<port>"
 */
export function assembleClusterCharts(results, { nodeByIp = new Map(), topNodes = 3 } = {}) {
  const line = (key, label, rows, color) => ({ key, label, color, values: first(rows) });
  const has = (k) => Array.isArray(results[k]);

  const cpu = [has('cpuUsed') && line('used', 'used', results.cpuUsed, '--series-1'), has('cpuReq') && line('req', 'requested', results.cpuReq, '--series-2'), has('cpuAlloc') && line('alloc', 'allocatable', results.cpuAlloc, '--critical')].filter(Boolean);
  const mem = [has('memUsed') && line('used', 'used', results.memUsed, '--series-3'), has('memReq') && line('req', 'requested', results.memReq, '--series-2'), has('memAlloc') && line('alloc', 'allocatable', results.memAlloc, '--critical')].filter(Boolean);

  // Busiest nodes by average over the window, the rest summed as "other".
  const perNode = (results.nodeCpu ?? []).map((r) => {
    const ip = String(r.labels.instance ?? '').replace(/:\d+$/, '');
    return { name: nodeByIp.get(ip) ?? r.labels.instance ?? '?', points: r.points, avg: avg(r.points) };
  });
  perNode.sort((a, b) => b.avg - a.avg);
  const colors = ['--series-1', '--series-2', '--series-3'];
  const nodes = perNode.slice(0, topNodes).map((n, i) => ({ key: n.name, label: n.name, color: colors[i] ?? '--accent', values: n.points }));
  const rest = perNode.slice(topNodes);
  if (rest.length) {
    const sum = new Map();
    for (const n of rest) for (const p of n.points) sum.set(p.t, (sum.get(p.t) ?? 0) + (p.v ?? 0));
    nodes.push({ key: 'other', label: `other ${rest.length}`, color: '--neutral', values: [...sum.entries()].sort((a, b) => a[0] - b[0]).map(([t, v]) => ({ t, v })) });
  }

  const pods = [has('pending') && line('pending', 'pending', results.pending, '--warning'), has('restarts') && line('restarts', 'restarts', results.restarts, '--critical')].filter(Boolean);
  // Restart counts from increase() are fractional (extrapolation); round for display.
  for (const s of pods) if (s.key === 'restarts') s.values = s.values.map((p) => ({ t: p.t, v: Math.round(p.v) }));

  const net = [has('netRx') && line('rx', 'in', results.netRx, '--series-1'), has('netTx') && line('tx', 'out', results.netTx, '--series-2')].filter((x) => x && x.values.length);

  return { cpu, mem, nodes, pods, net };
}
