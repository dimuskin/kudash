// Ingress panel charts, from the ingress controller's own Prometheus metrics:
// requests per second by response class, response time (p50 / p95), bytes,
// and which status codes it answered over the range.
//
//   Traefik        traefik_router_* — one router per ingress rule/path. Its
//                  ingress-nginx provider names them
//                    <ns>-<len(ns)>-<name>-<len(name)>-rule-<i>-path-<j>[-tls]@kubernetesingressnginx
//                  and its plain Kubernetes Ingress provider
//                    <ns>-<name>-<host, non-alnum → '-'>…@kubernetes
//                  A router shows up only after its first request. Router
//                  metrics need metrics.prometheus.addRoutersLabels, which is
//                  off by default (k3s, the Traefik chart); then the fallback
//                  is traefik_service_* for the ingress's backend Services,
//                    <ns>-<svc>-<port name or number>@kubernetes[ingressnginx]
//                  which also counts other routes to the same Service.
//   ingress-nginx  nginx_ingress_controller_* with namespace / ingress labels. A
//                  ServiceMonitor without honorLabels renames the ingress's
//                  namespace to exported_namespace (namespace is then the
//                  controller's own), so both are tried.

const QUANTILES = [0.5, 0.95];

/** The router =~ regex for an ingress (Traefik). Already escaped for a PromQL string. */
export function traefikRouterRegex(ns, name, hosts, reEscape) {
  const alts = [`${reEscape(`${ns}-${ns.length}-${name}-${name.length}-rule-`)}.*@kubernetesingressnginx`];
  for (const hst of hosts ?? []) if (hst && hst !== '*') alts.push(`${reEscape(`${ns}-${name}-${hst.replace(/[^a-zA-Z0-9]+/g, '-')}`)}.*@kubernetes`);
  return alts.join('|');
}

/** The service =~ regex for an ingress's backends ({service: 'ns/name', port}), or null. */
export function traefikServiceRegex(backends, reEscape) {
  const alts = [];
  for (const b of backends ?? []) {
    if (!b?.service) continue;
    const [ns, svc] = b.service.split('/');
    alts.push(`${reEscape(`${ns}-${svc}-${b.port ?? ''}`)}${b.port == null ? '[^@]*' : ''}@kubernetes`);
    // ingress-nginx compat provider: <ns>-<len>-<ingress>-<len>-<svc>-<len>-<port>-<len>
    const port = b.port == null ? '[^@]*' : reEscape(`${b.port}-${String(b.port).length}`);
    alts.push(`${reEscape(`${ns}-${ns.length}-`)}.+${reEscape(`-${svc}-${svc.length}-`)}${port}@kubernetesingressnginx`);
  }
  return alts.length ? [...new Set(alts)].join('|') : null;
}

// Traefik service metrics for a regex, under both label names (exported_service
// when the ServiceMonitor has no honorLabels).
const traefikServiceSpecs = (sv) =>
  sv
    ? ['service', 'exported_service'].map((lbl) => ['Traefik', {
        basis: 'service',
        requests: `traefik_service_requests_total{${lbl}=~"${sv}"}`,
        codeLabel: 'code',
        duration: `traefik_service_request_duration_seconds_bucket{${lbl}=~"${sv}"}`,
        bytesIn: `traefik_service_requests_bytes_total{${lbl}=~"${sv}"}`,
        bytesOut: `traefik_service_responses_bytes_total{${lbl}=~"${sv}"}`,
      }])
    : [];

// ingress-nginx for one ingress (by: { ingress }) or one Service (by: { service }).
const nginxSpec = (nsLabel, ns, by, q) => {
  const n = `${nsLabel}="${q(ns)}",${Object.entries(by).map(([k, v]) => `${k}="${q(v)}"`).join(',')}`;
  return {
    requests: `nginx_ingress_controller_requests{${n}}`,
    codeLabel: 'status',
    duration: `nginx_ingress_controller_request_duration_seconds_bucket{${n}}`,
    bytesIn: `nginx_ingress_controller_request_size_sum{${n}}`,
    bytesOut: `nginx_ingress_controller_response_size_sum{${n}}`,
  };
};

// Candidate metric sets, in the order they are tried: [product, spec].
function sources(ns, name, hosts, backends, { q, reEscape }) {
  const r = `router=~"${traefikRouterRegex(ns, name, hosts, reEscape)}"`;
  const sv = traefikServiceRegex(backends, reEscape);
  const nginx = (nsLabel) => {
    const n = `${nsLabel}="${q(ns)}",ingress="${q(name)}"`;
    return {
      requests: `nginx_ingress_controller_requests{${n}}`,
      codeLabel: 'status',
      duration: `nginx_ingress_controller_request_duration_seconds_bucket{${n}}`,
      bytesIn: `nginx_ingress_controller_request_size_sum{${n}}`,
      bytesOut: `nginx_ingress_controller_response_size_sum{${n}}`,
    };
  };
  return [
    ['Traefik', {
      requests: `traefik_router_requests_total{${r}}`,
      codeLabel: 'code',
      duration: `traefik_router_request_duration_seconds_bucket{${r}}`,
      bytesIn: `traefik_router_requests_bytes_total{${r}}`,
      bytesOut: `traefik_router_responses_bytes_total{${r}}`,
    }],
    ['ingress-nginx', nginx('exported_namespace')],
    ['ingress-nginx', nginx('namespace')],
    // Last: per backend Service, when Traefik has no router labels.
    ...traefikServiceSpecs(sv),
  ];
}

/**
 * Traffic the ingress controllers send to one Service (its Service drawer):
 * Traefik service metrics (by port name and number, both providers), then
 * ingress-nginx by its service label. Same result shape as ingressTraffic.
 */
export async function serviceTraffic(prom, { ns, name, ports = [], span, step, range, q, reEscape }) {
  const backends = ports.flatMap((p) => [p.name, p.port].filter((x) => x != null && x !== '').map((port) => ({ service: `${ns}/${name}`, port })));
  // ingress-nginx: with honorLabels namespace / service; without, both are renamed to exported_*.
  const order = [...traefikServiceSpecs(traefikServiceRegex(backends, reEscape)), ['ingress-nginx', nginxSpec('exported_namespace', ns, { exported_service: name }, q)], ['ingress-nginx', nginxSpec('namespace', ns, { service: name }, q)]];
  return trafficFrom(prom, order, { span, step, range });
}

/**
 * prom: client; product: who serves it ('Traefik' | 'ingress-nginx' | other / null → try both).
 * Returns null when no controller metrics exist for this ingress.
 */
export async function ingressTraffic(prom, { ns, name, hosts, backends = [], product, span, step, range, q, reEscape }) {
  const all = sources(ns, name, hosts, backends, { q, reEscape });
  // The product that serves it first (stable sort keeps the rest in order).
  const order = [...all].sort((a, b) => (b[0] === product) - (a[0] === product));
  return trafficFrom(prom, order, { span, step, range });
}

// The first candidate with series wins; its requests by class, latency, bytes and codes.
async function trafficFrom(prom, order, { span, step, range }) {
  const end = Math.floor(Date.now() / 1000 / step) * step;
  const start = end - span;
  const w = `${Math.max(120, step * 4)}s`;
  let source = null;
  let s = null;
  for (const [k, spec] of order) {
    const found = await prom.instant(`count(${spec.requests})`).catch(() => []);
    if (found?.length) {
      [source, s] = [k, spec];
      break;
    }
  }
  if (!source) return { source: null, tried: [...new Set(order.map(([k]) => k))], start: start * 1000, end: end * 1000, step: step * 1000, range };
  const r = (expr) => prom.queryRange(expr, start, end, step).catch(() => []);
  const [byClass, bytesIn, bytesOut, codes, ...lat] = await Promise.all([
    r(`sum by (class) (label_replace(rate(${s.requests}[${w}]), "class", "\${1}xx", "${s.codeLabel}", "([1-5]).."))`),
    r(`sum(rate(${s.bytesIn}[${w}]))`),
    r(`sum(rate(${s.bytesOut}[${w}]))`),
    prom.instant(`sum by (${s.codeLabel}) (increase(${s.requests}[${span}s]))`).catch(() => []),
    ...QUANTILES.map((x) => r(`histogram_quantile(${x}, sum by (le) (rate(${s.duration}[${w}])))`)),
  ]);
  const ORDER = ['2xx', '3xx', '4xx', '5xx', '1xx'];
  return {
    source,
    // 'service': counted per backend Service (Traefik without router labels), so
    // other ingresses or routes to the same Service are in it too.
    basis: s.basis ?? 'ingress',
    range,
    start: start * 1000,
    end: end * 1000,
    step: step * 1000,
    byClass: byClass
      .map((x) => ({ key: x.labels.class || 'no code', points: x.points }))
      .sort((a, b) => (ORDER.indexOf(a.key) + 99) % 99 - (ORDER.indexOf(b.key) + 99) % 99 || a.key.localeCompare(b.key)),
    latency: QUANTILES.map((x, i) => ({ key: `p${Math.round(x * 100)}`, points: (lat[i]?.[0]?.points ?? []).filter((p) => Number.isFinite(p.v)) })),
    bytesIn: bytesIn[0]?.points ?? [],
    bytesOut: bytesOut[0]?.points ?? [],
    codes: (codes ?? [])
      .map((x) => ({ code: x.labels[s.codeLabel] ?? '?', count: Math.round(Number(x.value)) }))
      .filter((x) => x.count > 0)
      .sort((a, b) => b.count - a.count),
  };
}
