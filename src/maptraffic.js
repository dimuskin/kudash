// Requests per second for the Network map, from the ingress controllers' own
// metrics, each number on the box the metric belongs to:
//
//   Traefik routers   traefik_router_requests_total{router}   → host
//                     (router names: see ingresstraffic.js; needs addRoutersLabels)
//   Traefik services  traefik_service_requests_total{service} → Service
//                     (<ns>-<svc>-<port name or number>@<provider>; a
//                     ServiceMonitor without honorLabels renames the label to
//                     exported_service, service is then the metrics Service's)
//   ingress-nginx     nginx_ingress_controller_requests{host, service, ingress,
//                     namespace}                               → host and Service
//                     (exported_namespace / exported_service without honorLabels)
//
// Three instant queries for the whole cluster, rate over WINDOW. A series that
// exists but is 0 is shown as 0/s (the controller knows the route, nothing came);
// no series means no number at all (nothing to say).

export const WINDOW = '5m';

const add = (m, key, code, v, source) => {
  if (!Number.isFinite(v)) return;
  const e = m.get(key) ?? { rps: 0, codes: {}, sources: new Set() };
  e.rps += v;
  e.codes[code || '?'] = (e.codes[code || '?'] ?? 0) + v;
  e.sources.add(source);
  m.set(key, e);
};

const finish = (m) =>
  Object.fromEntries(
    [...m].map(([k, e]) => {
      const err5 = Object.entries(e.codes).reduce((s, [c, v]) => s + (/^5/.test(c) ? v : 0), 0);
      const err4 = Object.entries(e.codes).reduce((s, [c, v]) => s + (/^4/.test(c) ? v : 0), 0);
      return [k, { rps: e.rps, err5: e.rps > 0 ? err5 / e.rps : 0, err4: e.rps > 0 ? err4 / e.rps : 0, codes: e.codes, sources: [...e.sources] }];
    }),
  );

/** Router name prefixes → host, for every ingress rule (both Traefik providers). */
export function routerPrefixes(ingresses) {
  const out = [];
  for (const ing of ingresses ?? []) {
    const ns = ing.metadata?.namespace;
    const name = ing.metadata?.name;
    if (!ns || !name) continue;
    (ing.spec?.rules ?? []).forEach((rule, i) => {
      const host = rule.host || '*';
      // ingress-nginx compat provider: lengths make it unambiguous.
      out.push({ prefix: `${ns}-${ns.length}-${name}-${name.length}-rule-${i}-`, provider: 'kubernetesingressnginx', host });
      // plain Kubernetes Ingress provider: <ns>-<name>-<host, non-alnum → '-'>…
      if (rule.host) out.push({ prefix: `${ns}-${name}-${rule.host.replace(/[^a-zA-Z0-9]+/g, '-')}`, provider: 'kubernetes', host, loose: true });
    });
  }
  // Longest first, so "a-b-web-x" does not land on the ingress "a-b"'s rule.
  return out.sort((a, b) => b.prefix.length - a.prefix.length);
}

export function hostOfRouter(router, prefixes) {
  const at = router.lastIndexOf('@');
  if (at < 0) return null;
  const base = router.slice(0, at);
  const provider = router.slice(at + 1);
  for (const p of prefixes) {
    if (p.provider !== provider || !base.startsWith(p.prefix)) continue;
    // The plain provider's name goes on with '-' (path) or ends.
    if (p.loose && base.length > p.prefix.length && base[p.prefix.length] !== '-') continue;
    return p.host;
  }
  return null;
}

/** Traefik service name (without @provider) → Service key, from the Services' ports. */
export function serviceNames(services) {
  const m = new Map();
  for (const s of services ?? []) {
    for (const p of s.ports ?? []) {
      for (const port of [p.name, p.port]) if (port != null && port !== '') m.set(`${s.namespace}-${s.name}-${port}`, s.key);
    }
  }
  return m;
}

/**
 * Traefik's ingress-nginx compat provider names a service
 *   <ns>-<len>-<ingress>-<len>-<service>-<len>-<port>-<len>
 * (the Service is in the ingress's namespace). Read from the end, the lengths
 * make it unambiguous. Returns { ns, ingress, service, port } or null.
 */
export function parseCompatService(base) {
  let rest = base;
  const take = () => {
    const m = /-(\d+)$/.exec(rest);
    if (!m) return null;
    const n = Number(m[1]);
    const end = rest.length - m[0].length;
    if (n <= 0 || n > end) return null;
    const start = end - n;
    // The part starts the name or follows a '-'.
    if (start > 0 && rest[start - 1] !== '-') return null;
    const part = rest.slice(start, end);
    rest = start > 0 ? rest.slice(0, start - 1) : '';
    return part;
  };
  const port = take();
  const service = port != null ? take() : null;
  const ingress = service != null ? take() : null;
  const ns = ingress != null ? take() : null;
  if (ns == null || rest !== '') return null;
  return { ns, ingress, service, port };
}

/**
 * prom: client; ingresses: raw Ingress objects; services: the model's network.services.
 * Returns { window, hosts: {host: entry}, services: {key: entry}, sources: {hosts[], services[]}, unmatched }.
 */
export async function buildMapTraffic(prom, { ingresses, services }) {
  const [routers, svcs, nginx] = await Promise.all([
    prom.instant(`sum by (router, code) (rate(traefik_router_requests_total[${WINDOW}]))`).catch(() => []),
    prom.instant(`sum by (exported_service, service, code) (rate(traefik_service_requests_total[${WINDOW}]))`).catch(() => []),
    prom.instant(`sum by (exported_namespace, namespace, ingress, host, exported_service, service, status) (rate(nginx_ingress_controller_requests[${WINDOW}]))`).catch(() => []),
  ]);
  const hosts = new Map();
  const svc = new Map();
  let unmatched = 0;

  const prefixes = routerPrefixes(ingresses);
  for (const s of routers ?? []) {
    const router = String(s.labels.router ?? '');
    const host = hostOfRouter(router, prefixes);
    if (host == null) {
      // Only Kubernetes routers count as "could not place" (not @internal, @file).
      if (/@kubernetes/.test(router)) unmatched++;
      continue;
    }
    add(hosts, host, s.labels.code, Number(s.value), 'Traefik routers');
  }

  const names = serviceNames(services);
  const svcKeys = new Set((services ?? []).map((s) => s.key));
  for (const s of svcs ?? []) {
    const name = String(s.labels.exported_service || s.labels.service || '');
    const base = name.replace(/@[^@]*$/, '');
    const compat = name.endsWith('@kubernetesingressnginx') ? parseCompatService(base) : null;
    const key = compat ? (svcKeys.has(`${compat.ns}/${compat.service}`) ? `${compat.ns}/${compat.service}` : null) : names.get(base);
    if (!key) {
      if (/@kubernetes/.test(name)) unmatched++;
      continue;
    }
    add(svc, key, s.labels.code, Number(s.value), 'Traefik services');
  }

  for (const s of nginx ?? []) {
    const l = s.labels;
    const ns = l.exported_namespace || l.namespace;
    // Without honorLabels the scrape renames namespace / service to exported_*;
    // service is then the controller's own metrics Service, not the backend.
    const service = l.exported_service || (l.exported_namespace ? null : l.service);
    const v = Number(s.value);
    if (l.host) add(hosts, l.host, l.status, v, 'ingress-nginx');
    if (ns && service && svcKeys.has(`${ns}/${service}`)) add(svc, `${ns}/${service}`, l.status, v, 'ingress-nginx');
  }

  const h = finish(hosts);
  const sv = finish(svc);
  const srcs = (o) => [...new Set(Object.values(o).flatMap((e) => e.sources))];
  return { window: WINDOW, hosts: h, services: sv, sources: { hosts: srcs(h), services: srcs(sv) }, unmatched };
}
