// Detail panels for a Service and an Ingress, built from what the slow loop
// already holds (raw lists, the network model): no extra API calls.
//
//   Service: type, addresses, ports, selector; every endpoint (pod, node,
//   ready or not) and the selected pods that are not endpoints (why: not
//   ready); the workloads behind it; ingress paths and hosts in front of it;
//   for a LoadBalancer the hosts whose DNS points at it.
//
//   Ingress: class and its controller; every host / path with its backend
//   (Service, port, ready endpoints, workloads) and access (allow-list, auth,
//   middlewares); per host what DNS says, which load balancer it reaches, the
//   TLS secret and where it comes from, the certificate clients really get;
//   other ingresses that serve the same host.
//
// Both: the findings that mention it, its events, the object as JSON
// (already sanitized on fetch).

const list = (x) => x?.items ?? [];
const nsName = (o) => `${o.metadata?.namespace}/${o.metadata?.name}`;

function issuesAbout(model, needles) {
  // Whole names only: "shop/api" must not match "shop/api-worker".
  const res = needles.filter(Boolean).map((n) => new RegExp(`(^|[^\\w.-])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w.-])`));
  return (model.issues ?? []).filter((i) => res.some((re) => re.test(`${i.title} ${i.detail ?? ''}`))).map((i) => ({ severity: i.severity, title: i.title, detail: i.detail ?? null, hint: i.hint ?? null }));
}

export function buildServiceDetail(key, raw, model, { events = [] } = {}) {
  const net = model.network ?? {};
  const s = (net.services ?? []).find((x) => x.key === key);
  if (!s) return null;
  const obj = list(raw.services).find((x) => nsName(x) === key) ?? null;
  const podByKey = new Map((model.pods ?? []).map((p) => [`${p.namespace}/${p.name}`, p]));

  // Endpoints, one row per address (several slices may list the same pod: dual-stack, ports).
  const seen = new Map();
  for (const sl of list(raw.endpointslices)) {
    if (sl.metadata?.namespace !== s.namespace || sl.metadata?.labels?.['kubernetes.io/service-name'] !== s.name) continue;
    const ports = (sl.ports ?? []).map((p) => `${p.port ?? '?'}${p.protocol && p.protocol !== 'TCP' ? `/${p.protocol}` : ''}${p.name ? ` ${p.name}` : ''}`);
    for (const e of sl.endpoints ?? []) {
      const pod = e.targetRef?.kind === 'Pod' ? `${e.targetRef.namespace ?? s.namespace}/${e.targetRef.name}` : null;
      const id = pod ?? e.addresses?.[0];
      const prev = seen.get(id);
      const p = pod ? podByKey.get(pod) : null;
      seen.set(id, {
        address: [...new Set([...(prev?.address ?? []), ...(e.addresses ?? [])])],
        pod,
        podKnown: Boolean(p),
        node: e.nodeName ?? prev?.node ?? null,
        ready: (prev?.ready ?? false) || e.conditions?.ready !== false,
        terminating: Boolean(e.conditions?.terminating),
        status: p?.status ?? null,
        tone: p?.tone ?? null,
        ports: [...new Set([...(prev?.ports ?? []), ...ports])],
      });
    }
  }
  const endpoints = [...seen.values()].sort((a, b) => Number(a.ready) - Number(b.ready) || String(a.pod ?? a.address[0]).localeCompare(String(b.pod ?? b.address[0])));
  // Pods the selector matches that are not endpoints at all (yet): usually starting or failing.
  const inEp = new Set(endpoints.map((e) => e.pod).filter(Boolean));
  const notListed = s.selector
    ? list(raw.pods)
        .filter((p) => p.metadata.namespace === s.namespace && !['Succeeded', 'Failed'].includes(p.status?.phase) && !inEp.has(nsName(p)) && Object.entries(s.selector).every(([k, v]) => p.metadata.labels?.[k] === v))
        .map((p) => {
          const m = podByKey.get(nsName(p));
          return { pod: nsName(p), podKnown: Boolean(m), node: p.spec?.nodeName ?? null, status: m?.status ?? p.status?.phase ?? null, tone: m?.tone ?? null };
        })
    : [];

  const paths = (net.ingresses ?? []).filter((r) => r.service === key).map((r) => ({ ingress: r.key, host: r.host ?? '*', path: r.path, port: r.port, state: r.backendState, tls: r.tls, class: r.class }));
  const lb = (net.lbs ?? []).find((l) => l.key === key) ?? null;
  return {
    kind: 'service',
    key,
    namespace: s.namespace,
    name: s.name,
    type: s.type,
    clusterIP: s.clusterIP,
    headless: s.headless,
    externalName: s.externalName,
    externalIPs: s.externalIPs,
    ports: s.ports,
    selector: s.selector,
    trafficPolicy: s.trafficPolicy,
    sessionAffinity: obj?.spec?.sessionAffinity ?? null,
    lb: s.lb,
    lbHosts: lb?.hosts ?? [],
    ageMs: obj?.metadata?.creationTimestamp ? Date.now() - Date.parse(obj.metadata.creationTimestamp) : null,
    labels: obj?.metadata?.labels ?? {},
    annotations: obj?.metadata?.annotations ?? {},
    endpoints,
    readyCount: s.endpoints.ready,
    totalCount: s.endpoints.total,
    notListed,
    workloads: s.workloads,
    paths,
    issues: issuesAbout(model, [key, lb ? `Load balancer ${key}` : null]),
    events: events.filter((e) => e.kind === 'Service' && e.namespace === s.namespace && e.name === s.name),
    raw: obj,
  };
}

// Ingress controller products, by image (served by) and by IngressClass controller string (asked for).
const PRODUCTS = [
  [/traefik/i, 'Traefik'],
  [/ingress-nginx|nginx-ingress/i, 'ingress-nginx'],
  [/haproxy/i, 'HAProxy'],
  [/contour|envoy/i, 'Contour'],
  [/kong/i, 'Kong'],
  [/istio|proxyv2/i, 'Istio'],
  [/application-gateway|agic/i, 'Application Gateway'],
  [/skipper/i, 'Skipper'],
];
export const productOf = (text) => (text ? (PRODUCTS.find(([re]) => re.test(text))?.[1] ?? null) : null);

// Who actually gets this ingress's traffic: the LB its hosts resolve to in DNS,
// else the LB whose address is in the ingress status; then the controller
// workloads behind that LB. compat: the class names one controller, another
// one serves it (e.g. Traefik's ingress-nginx provider serving class nginx).
export function servedByOf(net, hostLbs, statusIPs, classController) {
  const lbs = net.lbs ?? [];
  const lbKey = hostLbs.find(Boolean) ?? lbs.find((l) => l.externalIPs?.some((ip) => statusIPs.includes(ip)))?.key ?? null;
  const lb = lbs.find((l) => l.key === lbKey);
  if (!lb) return null;
  const ctrls = (net.controllers ?? []).filter((c) => lb.controllers?.includes(c.key));
  const controllers = (ctrls.length ? ctrls : (lb.controllers ?? []).map((k) => ({ key: k, name: k.split('/')[2], images: [] }))).map((c) => ({
    key: c.key,
    name: c.name,
    ready: c.ready ?? null,
    desired: c.desired ?? null,
    product: productOf((c.images ?? []).join(' ')) ?? productOf(c.name),
  }));
  const product = controllers.find((c) => c.product)?.product ?? null;
  const asked = productOf(classController);
  return { lb: lb.key, via: hostLbs.find(Boolean) ? 'dns' : 'status', controllers, product, compat: Boolean(product && asked && product !== asked) };
}

export function buildIngressDetail(key, raw, model, { events = [] } = {}) {
  const net = model.network ?? {};
  const rows = (net.ingresses ?? []).filter((r) => r.key === key);
  const obj = list(raw.ingresses).find((x) => nsName(x) === key) ?? null;
  if (!obj && !rows.length) return null;
  const [namespace, name] = key.split('/');
  const svcByKey = new Map((net.services ?? []).map((s) => [s.key, s]));
  const cls = rows[0]?.class ?? obj?.spec?.ingressClassName ?? null;
  const ic = (net.ingressClasses ?? []).find((c) => c.name === cls) ?? (cls ? null : (net.ingressClasses ?? []).find((c) => c.default) ?? null);

  const paths = rows.map((r) => {
    const svc = r.service ? svcByKey.get(r.service) : null;
    return {
      host: r.host ?? '*',
      path: r.path,
      pathType: r.pathType,
      service: r.service,
      port: r.port,
      resource: r.resource ?? null,
      state: r.backendState,
      ready: r.ready ?? null,
      total: r.total ?? null,
      workloads: svc?.workloads ?? [],
      access: r.allowList ? { kind: 'allow-list', value: r.allowList } : r.auth ? { kind: 'auth' } : r.middlewares ? { kind: 'middlewares', value: r.middlewares } : { kind: 'open' },
    };
  });
  const hostNames = [...new Set(paths.map((p) => p.host))];
  const hosts = hostNames.map((hn) => {
    const ho = (net.hosts ?? []).find((x) => x.host === hn);
    const others = [...new Set((net.ingresses ?? []).filter((r) => (r.host ?? '*') === hn && r.key !== key).map((r) => r.key))];
    return {
      host: hn,
      dns: ho?.dns ?? null,
      lb: ho?.lb ?? null,
      via: ho?.via ?? null,
      statusIPs: ho?.statusIPs ?? [],
      tls: Boolean(ho?.tls),
      tlsSecret: ho?.tlsSecret ?? null,
      tlsSource: ho?.tlsSource ?? null,
      cert: ho?.cert ?? null,
      served: ho?.served ?? null,
      others,
    };
  });
  const statusIPs = rows[0]?.statusIPs ?? (obj?.status?.loadBalancer?.ingress ?? []).map((x) => x.ip ?? x.hostname).filter(Boolean);
  return {
    kind: 'ingress',
    key,
    namespace,
    name,
    class: cls,
    controller: ic?.controller ?? null,
    defaultClass: Boolean(!cls && ic),
    servedBy: servedByOf(net, hosts.map((x) => x.lb), statusIPs, ic?.controller),
    statusIPs,
    ageMs: obj?.metadata?.creationTimestamp ? Date.now() - Date.parse(obj.metadata.creationTimestamp) : null,
    labels: obj?.metadata?.labels ?? {},
    annotations: obj?.metadata?.annotations ?? {},
    paths,
    hosts,
    dnsEnabled: Boolean(net.dnsEnabled),
    tlsEnabled: Boolean(net.tlsEnabled),
    issues: issuesAbout(model, [key, ...hostNames.filter((x) => x !== '*').map((x) => `${x}`)]),
    events: events.filter((e) => e.kind === 'Ingress' && e.namespace === namespace && e.name === name),
    raw: obj,
  };
}
