import { ts } from './units.js';

// How traffic gets in and where it goes:
//
//   host (DNS) → load balancer (Service type=LoadBalancer) → ingress controller
//   (the workload behind that Service) → Service (ingress backend) → workload
//
// Built from Ingresses, Services, EndpointSlices, cert-manager Certificates and
// DNS answers for the ingress hosts. Pure; tests pass hand-made objects.

const list = (x) => x?.items ?? [];
const nsName = (o) => `${o.metadata?.namespace ?? ''}/${o.metadata?.name}`;
const DAY = 86400_000;

// Annotations that restrict who may reach an ingress.
const ALLOW_LIST = ['nginx.ingress.kubernetes.io/whitelist-source-range', 'nginx.ingress.kubernetes.io/allowlist-source-range'];
const AUTH = ['nginx.ingress.kubernetes.io/auth-type', 'nginx.ingress.kubernetes.io/auth-url', 'nginx.ingress.kubernetes.io/auth-signin'];
const TRAEFIK_MW = 'traefik.ingress.kubernetes.io/router.middlewares';

function matches(selector, labels = {}) {
  const entries = Object.entries(selector ?? {});
  return entries.length > 0 && entries.every(([k, v]) => labels[k] === v);
}

/**
 * Cloud load-balancer settings from annotations (Hetzner, and the generic
 * *load-balancer* ones elsewhere), plus the provider told from the whole
 * annotation key (AWS / Azure use the generic service.beta.kubernetes.io
 * domain: service.beta.kubernetes.io/aws-load-balancer-…) or, failing that,
 * from the LB's hostname (….elb.amazonaws.com).
 */
export function lbAnnotations(ann = {}, hostnames = []) {
  const lbKeys = Object.entries(ann).filter(([k]) => k.includes('load-balancer'));
  const pick = (...suffixes) => lbKeys.find(([k]) => suffixes.some((x) => k.endsWith(`/${x}`) || k.endsWith(`-load-balancer-${x}`)))?.[1] ?? null;
  const KNOWN = [
    [/hetzner/, 'Hetzner'],
    [/aws|amazon/, 'AWS'],
    [/azure/, 'Azure'],
    [/gke|google|gcp/, 'GCP'],
    [/linode/, 'Linode'],
    [/digitalocean/, 'DigitalOcean'],
    [/oci|oracle/, 'OCI'],
  ];
  const known = (text) => KNOWN.find(([re]) => re.test(text))?.[1] ?? null;
  const provider =
    lbKeys.map(([k]) => known(k)).find(Boolean) ??
    hostnames.map((hn) => (/.elb.amazonaws.com$/.test(hn) ? 'AWS' : /cloudapp.azure.com$/.test(hn) ? 'Azure' : null)).find(Boolean) ??
    null;
  const pp = pick('uses-proxyprotocol', 'proxy-protocol');
  return {
    provider,
    name: pick('name'),
    location: pick('location'),
    type: pick('type'),
    proxyProtocol: pp === 'true' || pp === '*',
    privateIP: pick('use-private-ip') === 'true' || pick('internal') === 'true' || pick('scheme') === 'internal',
  };
}

export function buildNetwork(raw, { pods = [], workloads = [], dns = null, now = Date.now(), certWarnDays = 14 } = {}) {
  const issues = [];
  const issue = (severity, title, detail, extra = {}) => issues.push({ severity, source: 'network', title, detail, ...extra });

  const podByKey = new Map(pods.map((p) => [`${p.namespace}/${p.name}`, p]));
  const wlByKey = new Map(workloads.map((w) => [`${w.kind}/${w.namespace}/${w.name}`, w]));
  const wlKeyOf = (p) => (p ? `${p.workload.kind}/${p.namespace}/${p.workload.name}` : null);

  // ---- endpoints per service ----
  const eps = new Map(); // ns/svc → [{ip, ready, pod, node}]
  for (const s of list(raw.endpointslices)) {
    const svc = s.metadata?.labels?.['kubernetes.io/service-name'];
    if (!svc) continue;
    const k = `${s.metadata.namespace}/${svc}`;
    if (!eps.has(k)) eps.set(k, []);
    for (const e of s.endpoints ?? []) {
      eps.get(k).push({
        ip: e.addresses?.[0] ?? null,
        ready: e.conditions?.ready !== false,
        terminating: Boolean(e.conditions?.terminating),
        pod: e.targetRef?.kind === 'Pod' ? `${e.targetRef.namespace ?? s.metadata.namespace}/${e.targetRef.name}` : null,
        node: e.nodeName ?? null,
      });
    }
  }

  // ---- services ----
  const rawPods = list(raw.pods);
  const services = list(raw.services).map((s) => {
    const sp = s.spec ?? {};
    const key = nsName(s);
    const ep = (eps.get(key) ?? []).filter((e) => !e.terminating);
    // The same address can appear in several slices (dual-stack, per-port); count pods.
    const uniq = new Map();
    for (const e of ep) uniq.set(e.pod ?? e.ip, uniq.get(e.pod ?? e.ip) || e.ready);
    const ready = [...uniq.values()].filter(Boolean).length;
    const selected = sp.selector ? rawPods.filter((p) => p.metadata.namespace === s.metadata.namespace && !['Succeeded', 'Failed'].includes(p.status?.phase) && matches(sp.selector, p.metadata.labels)) : [];
    const backingPods = new Set([...ep.map((e) => e.pod).filter(Boolean), ...selected.map((p) => nsName(p))]);
    const wls = [...new Set([...backingPods].map((k) => wlKeyOf(podByKey.get(k))).filter(Boolean))];
    const ingressIPs = (s.status?.loadBalancer?.ingress ?? []).map((x) => x.ip ?? x.hostname).filter(Boolean);
    return {
      key,
      namespace: s.metadata.namespace,
      name: s.metadata.name,
      type: sp.type ?? 'ClusterIP',
      clusterIP: sp.clusterIP ?? null,
      headless: sp.clusterIP === 'None',
      externalName: sp.externalName ?? null,
      externalIPs: [...ingressIPs, ...(sp.externalIPs ?? [])],
      ports: (sp.ports ?? []).map((p) => ({ name: p.name ?? null, port: p.port, targetPort: p.targetPort ?? p.port, nodePort: p.nodePort ?? null, protocol: p.protocol ?? 'TCP' })),
      selector: sp.selector ?? null,
      trafficPolicy: sp.externalTrafficPolicy ?? null,
      lb: sp.type === 'LoadBalancer' ? lbAnnotations(s.metadata.annotations, (s.status?.loadBalancer?.ingress ?? []).map((x) => x.hostname).filter(Boolean)) : null,
      endpoints: { ready, total: uniq.size, nodes: [...new Set(ep.filter((e) => e.ready).map((e) => e.node).filter(Boolean))].sort() },
      selectedPods: backingPods.size,
      workloads: wls,
      system: ['kube-system', 'kube-public', 'kube-node-lease'].includes(s.metadata.namespace),
      ingresses: [],
    };
  });
  const svcByKey = new Map(services.map((s) => [s.key, s]));
  const lbs = services.filter((s) => s.type === 'LoadBalancer');
  // An LB address can be a DNS name (AWS ELB): its resolved IPs identify it too.
  const resolvedOf = (lb) => lb.externalIPs.filter((a) => !/^[\d.:a-f]+$/i.test(a)).flatMap((name) => dns?.[name]?.ips ?? []);
  const lbByIP = new Map();
  for (const lb of lbs) for (const ip of [...lb.externalIPs, ...resolvedOf(lb)]) lbByIP.set(ip, lb.key);

  // ---- certificates (cert-manager; optional CRD) ----
  const certificates = list(raw.certificates).map((c) => {
    const ready = c.status?.conditions?.find((x) => x.type === 'Ready');
    return {
      key: nsName(c),
      namespace: c.metadata.namespace,
      name: c.metadata.name,
      secretName: c.spec?.secretName ?? null,
      dnsNames: c.spec?.dnsNames ?? [],
      issuer: c.spec?.issuerRef ? `${c.spec.issuerRef.kind ?? 'Issuer'}/${c.spec.issuerRef.name}` : null,
      ready: ready?.status === 'True',
      reason: ready?.status === 'True' ? null : (ready?.message ?? ready?.reason ?? 'no Ready condition'),
      notAfter: ts(c.status?.notAfter),
      renewalTime: ts(c.status?.renewalTime),
    };
  });

  // ---- ingresses: one row per host + path ----
  const ingressRows = [];
  for (const ing of list(raw.ingresses)) {
    const sp = ing.spec ?? {};
    const ann = ing.metadata.annotations ?? {};
    const ns = ing.metadata.namespace;
    const cls = sp.ingressClassName ?? ann['kubernetes.io/ingress.class'] ?? null;
    const tlsFor = (host) => (sp.tls ?? []).find((t) => (t.hosts ?? []).includes(host) || (!t.hosts?.length && host));
    const allow = ALLOW_LIST.map((k) => ann[k]).find(Boolean) ?? null;
    const auth = AUTH.some((k) => ann[k]) ? 'auth' : null;
    // Where external auth sends requests (oauth2-proxy and the like): that path must stay open.
    const authTargets = [ann['nginx.ingress.kubernetes.io/auth-url'], ann['nginx.ingress.kubernetes.io/auth-signin']].filter(Boolean);
    const statusIPs = (ing.status?.loadBalancer?.ingress ?? []).map((x) => x.ip ?? x.hostname).filter(Boolean);
    const backend = (b) => {
      if (!b?.service) return { service: null, port: null, resource: b?.resource ? `${b.resource.kind}/${b.resource.name}` : null };
      return { service: `${ns}/${b.service.name}`, port: b.service.port?.number ?? b.service.port?.name ?? null };
    };
    const rules = sp.rules?.length ? sp.rules : [];
    const paths = [];
    for (const r of rules) for (const p of r.http?.paths ?? []) paths.push({ host: r.host ?? null, path: p.path ?? '/', pathType: p.pathType ?? null, ...backend(p.backend) });
    if (sp.defaultBackend) paths.push({ host: null, path: '(default)', pathType: null, ...backend(sp.defaultBackend) });
    for (const p of paths) {
      const tls = p.host ? tlsFor(p.host) : null;
      ingressRows.push({
        key: nsName(ing),
        namespace: ns,
        name: ing.metadata.name,
        class: cls,
        ...p,
        tls: Boolean(tls),
        tlsSecret: tls?.secretName ?? null,
        allowList: allow,
        auth,
        authTargets,
        middlewares: ann[TRAEFIK_MW] ?? null,
        statusIPs,
      });
    }
  }

  // Backend health per row.
  for (const r of ingressRows) {
    const svc = r.service ? svcByKey.get(r.service) : null;
    r.backendState = !r.service ? (r.resource ? 'resource' : 'none') : !svc ? 'missing' : svc.type === 'ExternalName' ? 'external' : svc.endpoints.ready === 0 ? 'down' : 'ok';
    if (svc) {
      svc.ingresses.push(r.key);
      if (r.port != null && !svc.ports.some((p) => p.port === r.port || p.name === r.port)) r.backendState = 'badport';
      r.ready = svc.endpoints.ready;
      r.total = svc.endpoints.total;
    }
  }

  // ---- hosts ----
  const hostMap = new Map();
  for (const r of ingressRows) {
    const h = r.host ?? '*';
    if (!hostMap.has(h)) hostMap.set(h, { host: h, rows: [] });
    hostMap.get(h).rows.push(r);
  }
  // akv2k8s (Azure Key Vault → Secret): only the entries that produce TLS
  // secrets; the names of other synced secrets (passwords, tokens) stay out.
  const akv = new Map();
  for (const a of list(raw.akvsecrets)) {
    const out = a.spec?.output?.secret ?? {};
    const isTls = out.type === 'kubernetes.io/tls' || a.spec?.vault?.object?.type === 'certificate';
    if (!isTls || !out.name) continue;
    akv.set(`${a.metadata.namespace}/${out.name}`, { vault: a.spec?.vault?.name ?? null, object: a.spec?.vault?.object?.name ?? null, synced: ts(a.status?.lastAzureUpdate) });
  }
  const tlsProbe = raw.tls ?? null;

  const certFor = (ns, secret, host) =>
    certificates.find((c) => c.namespace === ns && secret && c.secretName === secret) ?? certificates.find((c) => c.namespace === ns && c.dnsNames.includes(host)) ?? null;

  const hosts = [...hostMap.values()].map(({ host, rows }) => {
    const answer = dns?.[host];
    const dnsIPs = Array.isArray(answer?.ips) ? answer.ips : null;
    const statusIPs = [...new Set(rows.flatMap((r) => r.statusIPs))];
    let lb = null;
    let via = null;
    const dnsHit = dnsIPs?.map((ip) => lbByIP.get(ip)).find(Boolean);
    if (dnsHit) [lb, via] = [dnsHit, 'dns'];
    else if (!dnsIPs?.length) {
      // No DNS answer (lookup off, or name not public): fall back to what the ingress status says.
      const st = statusIPs.map((ip) => lbByIP.get(ip)).find(Boolean);
      if (st) [lb, via] = [st, 'status'];
    }
    const tlsRow = rows.find((r) => r.tlsSecret);
    const cert = host !== '*' ? certFor(rows[0].namespace, tlsRow?.tlsSecret, host) : null;
    const statusLB = statusIPs.map((ip) => lbByIP.get(ip)).find(Boolean) ?? null;
    const states = rows.map((r) => r.backendState);
    return {
      host,
      lb,
      via,
      dns: answer ? { ips: dnsIPs ?? [], error: answer.error ?? null, at: answer.at ?? null } : null,
      statusIPs,
      statusLB,
      tls: rows.some((r) => r.tls),
      cert: cert ? { key: cert.key, ready: cert.ready, notAfter: cert.notAfter } : null,
      // Where the TLS secret comes from, and what clients actually get.
      tlsSecret: tlsRow?.tlsSecret ? `${rows[0].namespace}/${tlsRow.tlsSecret}` : null,
      tlsSource: cert
        ? { kind: 'cert-manager', key: cert.key }
        : tlsRow?.tlsSecret && akv.has(`${tlsRow.namespace}/${tlsRow.tlsSecret}`)
          ? { kind: 'akv2k8s', ...akv.get(`${tlsRow.namespace}/${tlsRow.tlsSecret}`) }
          : tlsRow?.tlsSecret
            ? { kind: 'secret' }
            : rows.some((r) => r.tls)
              ? { kind: 'default' }
              : null,
      served: tlsProbe?.[host] ?? null,
      allowList: rows.every((r) => r.allowList) ? rows[0].allowList : null,
      // Paths of one host may differ: some behind auth / allow-list, some open.
      access: rows.every((r) => r.allowList) ? 'allow-list' : rows.every((r) => r.auth) ? 'auth' : rows.every((r) => r.allowList || r.auth || r.middlewares) ? 'guarded' : rows.some((r) => r.allowList || r.auth || r.middlewares) ? 'mixed' : 'open',
      auth: rows.some((r) => r.auth),
      paths: rows.length,
      ingresses: [...new Set(rows.map((r) => r.key))],
      services: [...new Set(rows.map((r) => r.service).filter(Boolean))],
      down: rows.filter((r) => r.backendState !== 'ok' && r.backendState !== 'external').length,
      tone: states.every((s) => s === 'missing' || s === 'down' || s === 'badport') ? 'critical' : states.some((s) => s === 'missing' || s === 'down' || s === 'badport') ? 'warning' : 'ok',
    };
  });
  hosts.sort((a, b) => (a.lb ?? '~').localeCompare(b.lb ?? '~') || a.host.localeCompare(b.host));

  // ---- load balancers and the controllers behind them ----
  const lbOut = lbs.map((s) => ({
    key: s.key,
    namespace: s.namespace,
    name: s.name,
    externalIPs: s.externalIPs,
    resolvedIPs: resolvedOf(s),
    ports: s.ports,
    lb: s.lb,
    trafficPolicy: s.trafficPolicy,
    endpoints: s.endpoints,
    controllers: s.workloads,
    hosts: hosts.filter((h) => h.lb === s.key).map((h) => h.host),
    statusOf: hosts.filter((h) => h.statusLB === s.key).length,
    tone: s.endpoints.ready === 0 ? 'warning' : 'ok',
  }));
  const controllers = [...new Set(lbOut.flatMap((l) => l.controllers))].map((k) => {
    const w = wlByKey.get(k);
    const ps = pods.filter((p) => wlKeyOf(p) === k);
    return { key: k, kind: w?.kind ?? k.split('/')[0], namespace: w?.namespace ?? k.split('/')[1], name: w?.name ?? k.split('/')[2], ready: w?.ready ?? null, desired: w?.desired ?? null, tone: w?.tone ?? 'none', nodes: [...new Set(ps.map((p) => p.node).filter(Boolean))].sort(), images: w?.images ?? [] };
  });

  // ---- routes: host → lb → controller → service → workloads ----
  const routes = ingressRows.map((r) => {
    const h = hostMap.has(r.host ?? '*') ? hosts.find((x) => x.host === (r.host ?? '*')) : null;
    const lb = h?.lb ? lbOut.find((l) => l.key === h.lb) : null;
    const svc = r.service ? svcByKey.get(r.service) : null;
    return {
      host: r.host ?? '*',
      path: r.path,
      ingress: r.key,
      lb: lb?.key ?? null,
      controller: lb?.controllers[0] ?? null,
      service: r.service,
      workloads: svc?.workloads ?? [],
      state: r.backendState,
    };
  });

  // ================= issues =================
  for (const l of lbOut) {
    if (l.endpoints.ready === 0) {
      const name = l.lb?.name ? ` (${l.lb.provider ?? 'cloud'} LB ${l.lb.name})` : '';
      issue('warning', `Load balancer ${l.key}${name} has no ready endpoints`, `${l.externalIPs.join(', ') || 'no external IP'} accepts connections it cannot deliver.${l.statusOf ? ` ${l.statusOf} host(s) still list it as their address in ingress status.` : ''}`, {
        hint: l.hosts.length ? `DNS still points ${l.hosts.join(', ')} at it.` : 'No ingress host resolves to it; if it is a leftover, delete the Service to release the cloud LB.',
      });
    }
  }
  // DNS findings are grouped: a cluster may carry dozens of ingress hosts for
  // domains it does not (or no longer) serve.
  const unresolved = hosts.filter((h) => h.host !== '*' && h.dns?.error);
  const elsewhere = hosts.filter((h) => h.host !== '*' && !h.dns?.error && h.dns?.ips.length && !h.lb);
  if (unresolved.length === 1) issue('warning', `${unresolved[0].host} does not resolve`, `DNS: ${unresolved[0].dns.error}`, { ref: { kind: 'host', key: unresolved[0].host } });
  else if (unresolved.length > 1) {
    issue('warning', `${unresolved.length} ingress hosts do not resolve`, unresolved.map((h) => `${h.host} (${h.dns.error.replace(/ \(.*\)$/, '')})`).join(', '), {
      ref: { kind: 'host', key: unresolved[0].host },
      hint: 'Clients cannot reach them through DNS. Leftovers of retired sites, or a missing record.',
    });
  }
  if (elsewhere.length) {
    issue('info', `${elsewhere.length} ingress host(s) resolve outside the cluster's load balancers`, elsewhere.map((h) => `${h.host} → ${h.dns.ips.slice(0, 2).join(', ')}`).join('; '), {
      ref: { kind: 'host', key: elsewhere[0].host },
      hint: `Load balancers: ${lbOut.flatMap((l) => l.externalIPs).join(', ') || 'none'}. Traffic for these names goes somewhere else (another cluster, a CDN, a redirect service) — the ingress rules here are unused, or DNS is behind a split-horizon resolver.`,
    });
  }
  // Services whose only workload is deliberately scaled to zero (replicas: 0):
  // their ingress paths are parked, not broken. One grouped info line instead
  // of a warning per path.
  const zeroOf = new Map();
  {
    const zero = [...list(raw.deployments).map((o) => ['Deployment', o]), ...list(raw.statefulsets).map((o) => ['StatefulSet', o])].filter(([, o]) => o.spec?.replicas === 0);
    for (const sv of list(raw.services)) {
      const sel = sv.spec?.selector;
      if (!sel || !Object.keys(sel).length) continue;
      const hit = zero.find(([, o]) => o.metadata.namespace === sv.metadata.namespace && Object.entries(sel).every(([k, v]) => o.spec?.template?.metadata?.labels?.[k] === v));
      if (hit) zeroOf.set(nsName(sv), `${hit[0]}/${nsName(hit[1])}`);
    }
  }
  const parked = [];
  for (const r of ingressRows) {
    const what = `${r.host ?? '*'}${r.path === '/' ? '' : r.path}`;
    const ref = { kind: 'host', key: r.host ?? '*' };
    if (r.backendState === 'down' && zeroOf.has(r.service)) parked.push({ what, r });
    else if (r.backendState === 'missing') issue('warning', `${what}: backend Service ${r.service} does not exist`, `ingress ${r.key}`, { ref });
    else if (r.backendState === 'down') issue('warning', `${what}: no ready endpoints behind ${r.service}`, `ingress ${r.key} — requests get 503`, { ref });
    else if (r.backendState === 'badport') issue('warning', `${what}: Service ${r.service} has no port ${r.port}`, `ingress ${r.key}`, { ref });
  }
  if (parked.length) {
    const nss = [...new Set(parked.map((p) => p.r.service.split('/')[0]))];
    issue('info', `${parked.length} ingress path(s) lead to workloads scaled to zero`, `in ${nss.join(', ')}: ${parked.slice(0, 6).map((p) => p.what).join(', ')}${parked.length > 6 ? `, +${parked.length - 6} more` : ''}`, {
      ref: { kind: 'host', key: parked[0].r.host ?? '*' },
      hint: 'Requests get 503 until the workload is scaled up again. Fine for a parked environment; otherwise remove the ingress rules (and DNS) or scale the workload back up.',
    });
  }
  // A path left open on a host whose other paths require auth or an allow-list
  // is almost always a forgotten annotation (one tenant of many without auth).
  // Hosts that are open as a whole (an app with its own login) are not flagged.
  const guarded = (r) => Boolean(r.allowList || r.auth || r.middlewares);
  // cert-manager's temporary ACME http-01 solver ingresses are public by design.
  const isAcme = (r) => r.path.startsWith('/.well-known/acme-challenge') || r.name.startsWith('cm-acme-http-solver') || (r.service ?? '').split('/')[1]?.startsWith('cm-acme-http-solver');
  for (const [host, { rows: allRows }] of hostMap) {
    const rows = allRows.filter((r) => !isAcme(r));
    // The auth endpoint itself (what auth-url / auth-signin of a neighbour points at) must be public.
    const authURLs = rows.flatMap((r) => r.authTargets ?? []);
    const authPaths = authURLs.map((u) => {
      try {
        // nginx variables ($scheme, $best_http_host…) make the URL unparsable; neutralise them.
        return new URL(u.replace(/\$[a-z_]+/g, 'x')).pathname;
      } catch {
        return null;
      }
    });
    // "/oauth2(/|$)(.*)" → "/oauth2": compare the literal prefix of the ingress path.
    const prefix = (p) => p.replace(/[([].*$/, '');
    const isAuthEndpoint = (r) =>
      (r.path !== '/' && authPaths.some((p) => p?.startsWith(prefix(r.path)))) || /oauth2|oauth|sso|keycloak|dex|authelia|login/.test(r.service ?? '');
    const open = rows.filter((r) => !guarded(r) && !isAuthEndpoint(r));
    const closed = rows.length - open.length;
    if (!closed || !open.length) continue;
    for (const r of open) {
      issue('warning', `${host}${r.path === '/' ? '' : r.path}: no auth and no allow-list`, `unlike the other ${closed} path(s) of this host — ingress ${r.key} → ${r.service ?? 'no backend'} is reachable by anyone who can reach the load balancer`, {
        ref: { kind: 'host', key: host },
        hint: 'Add the same auth / whitelist-source-range annotations as its neighbours, or confirm it is meant to be public.',
      });
    }
  }

  for (const c of certificates) {
    const left = c.notAfter != null ? c.notAfter - now : null;
    const renewal = c.renewalTime && c.renewalTime < now ? ` · renewal was due ${Math.round((now - c.renewalTime) / DAY)}d ago` : '';
    // Hosts still using it (an expired certificate nobody routes to is cleanup, not an outage).
    const users = hosts.filter((h) => h.cert?.key === c.key).map((h) => h.host);
    if (left != null && left <= 0) {
      issue(users.length ? 'critical' : 'warning', `Certificate ${c.key} expired ${Math.round(-left / DAY)}d ago`, `${c.dnsNames.join(', ')} · ${c.issuer ?? ''}${renewal}${c.reason ? ` · ${c.reason}` : ''}`, {
        hint: users.length ? `Served for ${users.join(', ')}: browsers reject it.` : 'No ingress host routes to it any more; delete the Certificate (and its Secret) if it is a leftover.',
      });
      continue;
    }
    if (!c.ready) issue('warning', `Certificate ${c.key} is not ready`, c.reason ?? '', { hint: `covers ${c.dnsNames.join(', ')}` });
    if (left != null && left < certWarnDays * DAY) issue(left < 3 * DAY ? 'critical' : 'warning', `Certificate ${c.key} expires in ${Math.max(1, Math.round(left / DAY))}d`, `${c.dnsNames.join(', ')} · ${c.issuer ?? ''}${renewal}`);
  }
  // ---- certificates as clients see them (TLS probe) ----
  // One issue per served certificate (a wildcard covers many hosts). Hosts whose
  // cert-manager Certificate already reports the same expiry are skipped here.
  if (tlsProbe) {
    const byCert = new Map();
    for (const h of hosts) {
      const p = h.served;
      if (!p?.ok) continue;
      const k = p.fingerprint ?? `${p.subject}|${p.notAfter}`;
      if (!byCert.has(k)) byCert.set(k, { p, hosts: [], sources: new Set(), certs: [] });
      const g = byCert.get(k);
      g.hosts.push(h.host);
      g.sources.add(h.tlsSource ? (h.tlsSource.kind === 'akv2k8s' ? `Key Vault ${h.tlsSource.vault}/${h.tlsSource.object}` : h.tlsSource.kind === 'cert-manager' ? `cert-manager ${h.tlsSource.key}` : h.tlsSecret ? `secret ${h.tlsSecret}` : 'controller default') : '?');
      if (h.cert) g.certs.push(h.cert);
    }
    const hostList = (hs) => `${hs.slice(0, 4).join(', ')}${hs.length > 4 ? ` +${hs.length - 4}` : ''}`;
    for (const { p, hosts: hs, sources, certs } of byCert.values()) {
      const label = `${p.subject ?? hs[0]}`;
      const ref = { kind: 'host', key: hs[0] };
      const src = [...sources].join(', ');
      // cert-manager already reports this expiry (same notAfter within a day)
      const covered = certs.length === hs.length && certs.every((c) => c.notAfter != null && Math.abs(c.notAfter - p.notAfter) < DAY);
      if (p.daysLeft != null && p.daysLeft < certWarnDays && !covered) {
        const expired = p.daysLeft <= 0;
        issue(expired || p.daysLeft < 3 ? 'critical' : 'warning', `Served certificate ${label} ${expired ? `expired ${Math.round(-p.daysLeft)}d ago` : `expires in ${Math.max(1, Math.round(p.daysLeft))}d`}`, `${p.issuer} · for ${hostList(hs)} · from ${src}`, {
          ref,
          hint: expired ? 'Browsers reject it now.' : sources.size && [...sources][0].startsWith('Key Vault') ? 'Renew it in Key Vault; akv2k8s syncs the new version into the Secret.' : undefined,
        });
      }
      // cert-manager renewed, but the ingress still serves an older one
      const stale = certs.find((c) => c.notAfter != null && p.notAfter != null && c.notAfter - p.notAfter > DAY);
      if (stale) issue('warning', `${hs[0]} serves an older certificate than cert-manager issued`, `served until ${new Date(p.notAfter).toISOString().slice(0, 10)}, Certificate ${stale.key} until ${new Date(stale.notAfter).toISOString().slice(0, 10)}`, { ref, hint: 'The controller has not picked up the renewed Secret; restart or check its secret watch.' });
      const badName = hs.filter((x) => hosts.find((h) => h.host === x)?.served?.hostnameOk === false);
      if (badName.length) issue('warning', `Certificate ${label} does not cover ${hostList(badName)}`, `SAN: ${p.san.slice(0, 6).join(', ')}${p.san.length > 6 ? ', …' : ''} · browsers show a name mismatch`, { ref: { kind: 'host', key: badName[0] } });
      if (!p.chainOk) issue('warning', `Certificate ${label} is not trusted`, `${p.chainError ?? 'chain does not verify'}${p.selfSigned ? ' (self-signed)' : ''} · ${p.issuer} · for ${hostList(hs)}`, { ref, hint: p.chainError === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ? 'The intermediate certificate is probably missing from the Secret (tls.crt should hold the full chain).' : undefined });
    }
    const failed = hosts.filter((h) => h.served && !h.served.ok);
    if (failed.length) issue('info', `TLS check failed for ${failed.length} host(s)`, failed.map((h) => `${h.host} via ${h.served.ip}: ${h.served.error}`).slice(0, 6).join('; '), { ref: { kind: 'host', key: failed[0].host } });
  }

  // A plain Service selecting nothing (LB ones are covered above; selector-less ones have manual endpoints).
  // Grouped: managed clusters (EKS, AKS, GKE) carry kube-prometheus-stack
  // Services for etcd / scheduler / controller-manager that can never match.
  const empty = services.filter((s) => s.type !== 'LoadBalancer' && s.selector && s.selectedPods === 0);
  if (empty.length === 1) {
    const s = empty[0];
    issue('info', `Service ${s.key} selects no pods`, `selector ${Object.entries(s.selector).map(([k, v]) => `${k}=${v}`).join(', ')}${s.ingresses.length ? ` · used by ingress ${s.ingresses.join(', ')}` : ''}`);
  } else if (empty.length > 1) {
    const cp = empty.filter((s) => /kube-(etcd|scheduler|controller-manager|proxy)$/.test(s.name));
    issue('info', `${empty.length} Services select no pods`, empty.map((s) => `${s.key}${s.ingresses.length ? ' (used by an ingress)' : ''}`).join(', '), {
      hint: cp.length ? `${cp.map((s) => s.name).join(', ')}: monitoring Services for control-plane components this cluster does not run as pods (managed control plane, or kube-proxy replaced) — disable them in kube-prometheus-stack.` : 'Leftovers of removed apps, or a selector that no longer matches the pods’ labels.',
    });
  }

  // A LoadBalancer that is not an ingress controller exposes its workload
  // directly. Public (no internal annotation, no source ranges, a public
  // address) and without a TLS port means plain text on the internet.
  const INTERNAL = /aws-load-balancer-internal|aws-load-balancer-scheme|azure-load-balancer-internal|load-balancer-type|disable-public-network/;
  for (const l of lbOut) {
    if (l.hosts.length || !l.controllers.length) continue;
    const svc = list(raw.services).find((x) => nsName(x) === l.key);
    const ann = svc?.metadata?.annotations ?? {};
    const internal = Object.entries(ann).some(([k, v]) => INTERNAL.test(k) && /true|internal/i.test(String(v)));
    const ranges = svc?.spec?.loadBalancerSourceRanges ?? [];
    const allPrivate = l.externalIPs.length > 0 && l.externalIPs.every((a) => /^(10|172\.(1[6-9]|2\d|3[01])|192\.168)\./.test(a));
    if (internal || ranges.length || allPrivate) continue;
    const tlsPort = l.ports.some((p) => [443, 8443, 636, 993, 995, 5671, 6443].includes(p.port));
    if (tlsPort) continue;
    issue('warning', `${l.key} exposes ${l.controllers.map((c) => `${c.split('/')[0].toLowerCase()} ${c.split('/')[2]}`).join(', ')} to the internet without TLS`, `LoadBalancer ${l.externalIPs[0] ?? ''} · ports ${l.ports.map((p) => p.port).join(', ')} · no loadBalancerSourceRanges, not marked internal`, {
      hint: 'Anyone can reach it, in plain text. Put it behind the ingress (TLS), restrict loadBalancerSourceRanges, or make the load balancer internal.',
    });
  }

  // Ingress status out of date: hosts whose status names one LB while DNS sends them to another.
  const stale = hosts.filter((h) => h.via === 'dns' && h.statusLB && h.statusLB !== h.lb);
  if (stale.length) {
    issue('info', `${stale.length} host(s) report an old address in ingress status`, `status says ${[...new Set(stale.flatMap((h) => h.statusIPs))].join(', ')}, DNS sends them to ${[...new Set(stale.map((h) => h.lb))].join(', ')}`, {
      hint: 'The controller that serves them does not publish its address to ingress status; tools reading status (external-dns, monitors) see the wrong one.',
    });
  }

  return {
    hosts,
    lbs: lbOut,
    controllers,
    services,
    ingresses: ingressRows,
    certificates,
    routes,
    ingressClasses: list(raw.ingressclasses).map((c) => ({ name: c.metadata.name, controller: c.spec?.controller ?? null, default: c.metadata.annotations?.['ingressclass.kubernetes.io/is-default-class'] === 'true' })),
    dnsEnabled: dns != null,
    tlsEnabled: tlsProbe != null,
    akv: raw.akvsecrets != null,
    certManager: raw.certificates != null,
    issues,
  };
}
