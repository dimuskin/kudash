// Network tab charts, from Prometheus: what goes through the nodes, which
// namespaces send it, what the ingress controller answers, what DNS answers,
// and packets the nodes drop. Every chart is optional: a metric that is not
// scraped simply leaves its chart out.
//
//   nodes   node_exporter, physical interfaces only (no veth / CNI / Azure VF /
//           tunnel devices: a tunnel's bytes also cross the card, they would
//           be counted twice);
//   byNs    cAdvisor pod network sent, summed per namespace; hostNetwork pods
//           are left out (they report the whole host's interfaces);
//   ingress ingress-nginx (nginx_ingress_controller_requests) or Traefik
//           (traefik_entrypoint_requests_total), per status class;
//   dns     CoreDNS responses per rcode;
//   drops   node_exporter drops and errors, in + out.
//
// Values are rounded to 4 significant digits: the charts and their labels show
// 2–3, and the full 17-digit floats were most of the response.

export const VIRTUAL_DEV = 'lo|veth.*|lxc.*|cali.*|cilium.*|cni.*|flannel.*|vxlan.*|docker.*|br-.*|kube-ipvs.*|nodelocaldns|genev.*|tunl.*|azv.*|enP.*|wg.*|tun.*|tap.*|virbr.*|kube-bridge|weave.*|antrea.*';

const TOP_NS = 6;

// hostNetwork pods → a pod!~ matcher: DaemonSet pods by their DaemonSet's name prefix
// (short, stable across restarts), the rest by full name.
export function hostNetworkMatcher(pods) {
  const prefixes = new Set();
  const names = new Set();
  for (const p of pods ?? []) {
    if (!p.spec?.hostNetwork) continue;
    const ds = p.metadata?.ownerReferences?.find((o) => o.kind === 'DaemonSet');
    if (ds) prefixes.add(`${ds.name}-[a-z0-9]{5}`);
    else names.add(p.metadata.name);
  }
  const all = [...prefixes, ...[...names].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\\\$&'))];
  return all.length ? `,pod!~"${all.join('|')}"` : '';
}

// Keep the n biggest series (by average), fold the rest into "other".
export function topN(series, n, labelOf) {
  const avg = (pts) => (pts.length ? pts.reduce((s, p) => s + (p.v ?? 0), 0) / pts.length : 0);
  const sorted = [...series].sort((a, b) => avg(b.points) - avg(a.points));
  const top = sorted.slice(0, n).map((s) => ({ key: labelOf(s), points: s.points }));
  const rest = sorted.slice(n);
  if (rest.length) {
    const byT = new Map();
    for (const s of rest) for (const p of s.points) byT.set(p.t, (byT.get(p.t) ?? 0) + (p.v ?? 0));
    top.push({ key: `${rest.length} other`, points: [...byT].sort((a, b) => a[0] - b[0]).map(([t, v]) => ({ t, v })), other: true });
  }
  return top;
}

const TOP_NODES = 5;

export const round4 = (v) => (v == null || !Number.isFinite(v) ? v : Number(v.toPrecision(4)));
const roundPoints = (pts) => pts.map((p) => ({ t: p.t, v: round4(p.v) }));
const roundSeries = (list) => list.map((s) => ({ ...s, points: roundPoints(s.points) }));

export async function buildNetCharts(prom, { span, step, rawPods, nodeByIp = new Map() }) {
  const end = Math.floor(Date.now() / 1000 / step) * step;
  const start = end - span;
  const w = `${Math.max(120, step * 4)}s`;
  const dev = `device!~"${VIRTUAL_DEV}"`;
  const notHost = hostNetworkMatcher(rawPods);
  const r = (expr) => prom.queryRange(expr, start, end, step).catch(() => null);
  const has = async (metric) => ((await prom.instant(`count(${metric})`).catch(() => [])) ?? []).length > 0;

  const [ingressNginx, traefik] = await Promise.all([has('nginx_ingress_controller_requests'), has('traefik_entrypoint_requests_total')]);
  const ingressExpr = ingressNginx
    ? `sum by (class) (label_replace(rate(nginx_ingress_controller_requests[${w}]), "class", "\${1}xx", "status", "(.).."))`
    : traefik
      ? `sum by (class) (label_replace(rate(traefik_entrypoint_requests_total[${w}]), "class", "\${1}xx", "code", "(.).."))`
      : null;

  const [rx, tx, perNode, nsTx, ing, dns, drops, errs] = await Promise.all([
    r(`sum(rate(node_network_receive_bytes_total{${dev}}[${w}]))`),
    r(`sum(rate(node_network_transmit_bytes_total{${dev}}[${w}]))`),
    // In + out per node (instance = <node IP>:9100).
    r(`sum by (instance) (rate(node_network_receive_bytes_total{${dev}}[${w}])) + sum by (instance) (rate(node_network_transmit_bytes_total{${dev}}[${w}]))`),
    r(`sum by (namespace) (rate(container_network_transmit_bytes_total{namespace!=""${notHost}}[${w}]))`),
    ingressExpr ? r(ingressExpr) : null,
    r(`sum by (rcode) (rate(coredns_dns_responses_total[${w}]))`),
    r(`sum(rate(node_network_receive_drop_total{${dev}}[${w}])) + sum(rate(node_network_transmit_drop_total{${dev}}[${w}]))`),
    r(`sum(rate(node_network_receive_errs_total{${dev}}[${w}])) + sum(rate(node_network_transmit_errs_total{${dev}}[${w}]))`),
  ]);
  const first = (x) => roundPoints(x?.[0]?.points ?? []);
  const rcodeOrder = ['NOERROR', 'NXDOMAIN', 'SERVFAIL', 'REFUSED'];
  return {
    start: start * 1000,
    end: end * 1000,
    step: step * 1000,
    nodes: rx?.length || tx?.length
      ? {
          rx: first(rx),
          tx: first(tx),
          // Busiest TOP_NODES by in + out, the rest folded into "other".
          perNode: roundSeries(
            topN(perNode ?? [], TOP_NODES, (s) => {
              const ip = String(s.labels.instance ?? '').replace(/:\d+$/, '');
              return nodeByIp.get(ip) ?? s.labels.instance ?? '?';
            }),
          ),
        }
      : null,
    // Sent only: that is the chart ("Out by namespace").
    byNs: nsTx?.length ? { tx: roundSeries(topN(nsTx, TOP_NS, (s) => s.labels.namespace)) } : null,
    ingress: ing?.length ? { source: ingressNginx ? 'ingress-nginx' : 'Traefik', series: ing.map((s) => ({ key: s.labels.class || 'no code', points: roundPoints(s.points) })).sort((a, b) => a.key.localeCompare(b.key)) } : null,
    dns: dns?.length
      ? [
          ...rcodeOrder.map((k) => dns.find((s) => s.labels.rcode === k)).filter(Boolean).map((s) => ({ key: s.labels.rcode, points: roundPoints(s.points) })),
          ...roundSeries(topN(dns.filter((s) => !rcodeOrder.includes(s.labels.rcode)), 0, (s) => s.labels.rcode)),
        ].filter((s) => s.points.length)
      : null,
    drops: drops?.length || errs?.length ? { drops: first(drops), errs: first(errs) } : null,
    hostNetworkExcluded: Boolean(notHost),
  };
}
