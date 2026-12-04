// The Network map: how traffic gets from a hostname to a pod.
//
//   Hosts → Load balancers → Ingress controllers → Services → Workloads
//
// Every ingress path is a "route" through those columns; hovering any box
// lights up the routes through it (see flowmap.js). Load balancers and
// controllers sit at the average height of what they connect to; services and
// workloads are ordered by the hosts that use them, which keeps most edges
// from crossing.

import { flowMap, graph } from './flowmap.js';

/**
 * net: the model's `network`; model: the whole state (workloads for tones);
 * opts: { width, showInternal, onOpen(kind, key), onHost(host), fmt, traffic }
 * traffic: /api/netcharts `map` (req/s per host and per Service, see src/maptraffic.js)
 */
export function networkMap(net, model, opts) {
  // Hosts mostly share a domain; show it once in the column head, not in every box.
  const suffix = commonSuffix(net.hosts.map((hh) => hh.host).filter((hh) => hh !== '*'));
  const wl = new Map(model.workloads.map((w) => [`${w.kind}/${w.namespace}/${w.name}`, w]));
  const svcByKey = new Map(net.services.map((s) => [s.key, s]));

  // ---- routes (ingress paths) plus internal service → workload pseudo-routes ----
  let routes = net.routes.map((r, i) => ({ ...r, id: i }));
  if (opts.showInternal) {
    const routed = new Set(routes.map((r) => r.service));
    for (const s of net.services) {
      if (routed.has(s.key) || s.type === 'LoadBalancer' || s.key === 'default/kubernetes') continue;
      routes.push({ id: routes.length, internal: true, host: null, lb: null, controller: null, service: s.key, workloads: s.workloads, state: s.endpoints.ready ? 'ok' : s.selector ? 'down' : 'ok' });
    }
  }

  // ---- filters: namespace, search text (the tables' filter), only problems ----
  const hostByName = new Map(net.hosts.map((hh) => [hh.host, hh]));
  const q = String(opts.q ?? '').trim().toLowerCase();
  const filtering = Boolean(opts.namespace || q || opts.onlyProblems);
  const nsOf = (key) => key?.split('/')[0];
  const routeBad = (r) => r.state !== 'ok' && r.state !== 'external';
  const keep = (r) =>
    (!opts.namespace || nsOf(r.ingress) === opts.namespace || nsOf(r.service) === opts.namespace) &&
    (!q || `${r.host ?? ''} ${r.path ?? ''} ${r.service ?? ''} ${r.ingress ?? ''}`.toLowerCase().includes(q)) &&
    (!opts.onlyProblems || routeBad(r) || (r.host != null && hostProblem(hostByName.get(r.host))));
  if (filtering) routes = routes.filter(keep);
  const hostsShown = filtering ? new Set(routes.map((r) => r.host).filter((x) => x != null)) : null;

  const g = graph();
  const box = (col, id, kind, ref) => {
    if (g.has(id)) return;
    const d = describe({ kind, ref, id }, opts.fmt, suffix);
    // Requests per second, only on the box the metric is about.
    const t = kind === 'host' ? opts.traffic?.hosts?.[ref.host] : kind === 'service' && !ref.missing ? opts.traffic?.services?.[ref.key] : null;
    if (t) {
      d.tags = [trafficTag(t), ...d.tags];
      d.tip = [...d.tip.slice(0, -1), ...trafficTip(t, opts.traffic.window), d.tip[d.tip.length - 1]];
    }
    const onClick =
      kind === 'workload' && ref.kind
        ? () => opts.onOpen('workload', `${ref.kind}/${ref.namespace}/${ref.name}`)
        : kind === 'controller' && ref
          ? () => opts.onOpen('workload', ref.key)
          : kind === 'host'
            ? ref.ingresses?.length
              ? () => opts.onOpen('ingress', ref.ingresses[0])
              : () => opts.onHost(ref.host)
            : kind === 'service'
              ? ref.missing
                ? () => opts.onHost(ref.key)
                : () => opts.onOpen('service', ref.key)
              : null;
    g.node(id, { col, kind, ref, ...d, onClick, tail: kind === 'service' || kind === 'workload' });
  };

  for (const hst of net.hosts) if (!hostsShown || hostsShown.has(hst.host)) box(0, `h:${hst.host}`, 'host', hst);
  // LBs: the ones hosts use first (in host order), then the rest (e.g. one with no endpoints).
  // Filtered: only those the shown hosts use or still advertise — plus, under
  // "only problems", a load balancer with no ready endpoints.
  const lbAll = [...new Set([...net.hosts.map((hh) => hh.lb).filter(Boolean), ...net.lbs.map((l) => l.key)])];
  const lbUsed = new Set([...(hostsShown ?? [])].flatMap((x) => [hostByName.get(x)?.lb, hostByName.get(x)?.statusLB]).filter(Boolean));
  const lbOrder = !filtering
    ? lbAll
    : lbAll.filter((k) => lbUsed.has(k) || (opts.onlyProblems && !q && (!opts.namespace || nsOf(k) === opts.namespace) && net.lbs.find((l) => l.key === k)?.endpoints.ready === 0));
  for (const k of lbOrder) box(1, `l:${k}`, 'lb', net.lbs.find((l) => l.key === k));
  for (const l of lbOrder.map((k) => net.lbs.find((x) => x.key === k))) for (const c of l?.controllers ?? []) box(2, `c:${c}`, 'controller', net.controllers.find((x) => x.key === c));

  // Services and workloads ordered by the average host row that reaches them.
  const hostRow = new Map(net.hosts.map((hh, i) => [hh.host, i]));
  const bary = (keys, rowOf) => {
    const vs = keys.map(rowOf).filter((v) => v != null);
    return vs.length ? vs.reduce((s, v) => s + v, 0) / vs.length : Infinity;
  };
  const svcKeys = [...new Set(routes.map((r) => r.service).filter(Boolean))];
  const svcRow = new Map(svcKeys.map((k) => [k, bary(routes.filter((r) => r.service === k).map((r) => r.host), (hh) => hostRow.get(hh))]));
  svcKeys.sort((a, b) => svcRow.get(a) - svcRow.get(b) || a.localeCompare(b));
  for (const k of svcKeys) box(3, `s:${k}`, 'service', svcByKey.get(k) ?? { key: k, missing: true });
  const svcIndex = new Map(svcKeys.map((k, i) => [k, i]));
  const wlKeys = [...new Set(routes.flatMap((r) => r.workloads))];
  const wlRow = new Map(wlKeys.map((k) => [k, bary(routes.filter((r) => r.workloads.includes(k)).map((r) => r.service), (s) => svcIndex.get(s))]));
  wlKeys.sort((a, b) => wlRow.get(a) - wlRow.get(b) || a.localeCompare(b));
  for (const k of wlKeys) box(4, `w:${k}`, 'workload', wl.get(k) ?? { key: k });

  // ---- edges: each hop links to the next box that exists, so a route without an LB still connects ----
  for (const r of routes) {
    const hId = r.host != null ? `h:${r.host}` : null;
    const chain = [hId, r.lb ? `l:${r.lb}` : null, r.controller ? `c:${r.controller}` : null, r.service ? `s:${r.service}` : null].filter(Boolean);
    const bad = r.state !== 'ok' && r.state !== 'external';
    const viaStatus = hId && g.nodes.get(hId)?.ref?.via === 'status';
    for (let i = 0; i < chain.length - 1; i++) g.edge(chain[i], chain[i + 1], r.id, { bad, dashed: chain[i] === hId && viaStatus });
    const sId = r.service ? `s:${r.service}` : null;
    for (const w of r.workloads) g.edge(sId, `w:${w}`, r.id, { bad });
    g.route(r.id, [...chain, ...r.workloads.map((w) => `w:${w}`)]);
  }
  // Stale ingress status: the old LB a host still advertises, as a faint dotted line.
  for (const hst of net.hosts) if (hst.statusLB && hst.statusLB !== hst.lb) g.edge(`h:${hst.host}`, `l:${hst.statusLB}`, null, { stale: true });

  const { nodes, edges } = g.out();
  return flowMap({
    columns: [
      { title: 'Hosts', weight: 1.15 },
      { title: 'Load balancers', weight: 0.85, layout: 'centre' },
      { title: 'Ingress controllers', weight: 0.75, layout: 'centre' },
      { title: 'Services', weight: 1.25 },
      { title: 'Workloads', weight: 1.2 },
    ],
    nodes,
    edges,
    width: opts.width,
    label: 'Network map: hosts to workloads',
    headNote: suffix ? { 0: `*${suffix}` } : {},
  });
}

/** "12/s", "0.4/s", "1.2k/s". */
export function fmtRate(v) {
  if (!v) return '0/s';
  if (v >= 1000) return `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}k/s`;
  if (v >= 10) return `${Math.round(v)}/s`;
  if (v >= 0.1) return `${v.toFixed(1)}/s`;
  return '<0.1/s';
}

// 5xx share: >= 5% bad, >= 1% warn; idle (0/s) muted.
function trafficTag(t) {
  const cls = t.rps > 0 && t.err5 >= 0.05 ? 'bad' : t.rps > 0 && t.err5 >= 0.01 ? 'warn' : t.rps > 0 ? 'rate' : 'idle';
  return { text: `${fmtRate(t.rps)}${cls === 'bad' || cls === 'warn' ? ` 5xx ${Math.round(t.err5 * 100) || '<1'}%` : ''}`, cls };
}

function trafficTip(t, win) {
  const pct = (f) => (f >= 0.1 ? `${Math.round(f * 100)}%` : f > 0 ? `${(f * 100).toFixed(1)}%` : '0%');
  const codes = Object.entries(t.codes)
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([c, v]) => `${c} ${fmtRate(v)}`);
  return [
    `traffic: ${fmtRate(t.rps)} over the last ${win} (${t.sources.join(' + ')})`,
    t.rps > 0 ? `5xx ${pct(t.err5)} · 4xx ${pct(t.err4)}${codes.length ? ` · ${codes.join(', ')}` : ''}` : 'the controller knows this route, but no requests came',
  ];
}

/** The domain most hosts share (".prod.example.net"), when at least two do. */
function commonSuffix(hosts) {
  const counts = new Map();
  for (const hh of hosts) {
    const i = hh.indexOf('.');
    if (i > 0) counts.set(hh.slice(i), (counts.get(hh.slice(i)) ?? 0) + 1);
  }
  const [best, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? [];
  return n >= 2 ? best : null;
}

function describe(n, fmt, suffix) {
  const r = n.ref ?? {};
  if (n.kind === 'host') {
    const dns = r.dns ? (r.dns.error ? `DNS: ${r.dns.error}` : `DNS → ${r.dns.ips.join(', ')}`) : 'DNS not checked';
    // What clients actually get (TLS probe) wins over what cert-manager says.
    const p = r.served;
    const days = p?.ok && p.notAfter ? Math.round((p.notAfter - Date.now()) / 86400_000) : null;
    const servedBad = p && (!p.ok || !p.hostnameOk || !p.chainOk || (days != null && days <= 0));
    const certTxt = p?.ok
      ? `serves ${p.subject ?? '?'} (${p.issuer}), ${days <= 0 ? `EXPIRED ${-days}d ago` : `${days}d left`}${p.hostnameOk ? '' : ', NAME MISMATCH'}${p.chainOk ? '' : ', NOT TRUSTED'}`
      : p
        ? `TLS check failed: ${p.error}`
        : r.cert
          ? r.cert.ready
            ? `certificate valid until ${new Date(r.cert.notAfter).toLocaleDateString()}`
            : 'certificate NOT ready'
          : r.tls
            ? 'TLS'
            : 'no TLS';
    const certSrc = r.tlsSource?.kind === 'akv2k8s' ? `from Key Vault ${r.tlsSource.vault}/${r.tlsSource.object}` : r.tlsSource?.kind === 'cert-manager' ? `from cert-manager ${r.tlsSource.key}` : r.tlsSecret ? `from Secret ${r.tlsSecret}` : '';
    return {
      title: suffix && r.host.endsWith(suffix) ? r.host.slice(0, -suffix.length) : r.host,
      sub: `${r.paths} path${r.paths === 1 ? '' : 's'} · ${r.services.length} service${r.services.length === 1 ? '' : 's'} · ${r.dns?.ips?.[0] ?? (r.dns?.error ? 'no DNS' : '')}`,
      tone: servedBad ? 'critical' : r.dns?.error || (days != null && days < 14) ? 'warning' : r.cert && !r.cert.ready ? 'warning' : r.tone,
      tags: [r.tls ? 'TLS' : null, r.access ?? 'open'].filter(Boolean),
      tip: [r.host, dns, `via ${r.via === 'dns' ? 'DNS' : r.via === 'status' ? 'ingress status (DNS unknown)' : 'unknown load balancer'}`, certTxt, certSrc, { 'allow-list': `allow-list: ${r.allowList}`, auth: 'authentication required', guarded: 'every path has auth or an allow-list', mixed: 'MIXED: some paths have auth / allow-list, some are open', open: 'open to everyone' }[r.access] ?? '', r.statusLB && r.statusLB !== r.lb ? `ingress status still says ${r.statusIPs.join(', ')}` : null, `ingresses: ${r.ingresses.join(', ')}`, r.ingresses.length > 1 ? `click for details (opens ${r.ingresses[0]}, the others are listed there)` : 'click for details'].filter(Boolean),
    };
  }
  if (n.kind === 'lb') {
    const pub = r.externalIPs.filter((ip) => !/^(10|172\.(1[6-9]|2\d|3[01])|192\.168)\./.test(ip) && !ip.includes(':'));
    return {
      title: r.lb?.name ?? r.name,
      sub: `${pub[0] ?? r.externalIPs[0] ?? 'pending'} · ${r.endpoints.ready} ready endpoint${r.endpoints.ready === 1 ? '' : 's'}`,
      tone: r.tone,
      tags: [r.lb?.provider ?? 'LB'].filter(Boolean),
      tip: [`Service ${r.key} (LoadBalancer)`, r.lb?.name ? `${r.lb.provider ?? 'cloud'} LB ${r.lb.name}${r.lb.type ? ` · ${r.lb.type}` : ''}${r.lb.location ? ` · ${r.lb.location}` : ''}` : null, `addresses: ${r.externalIPs.join(', ') || 'none yet'}`, `ports: ${r.ports.map((p) => `${p.port}→${p.nodePort ?? p.targetPort}`).join(', ')}`, `traffic policy ${r.trafficPolicy ?? 'Cluster'}${r.lb?.proxyProtocol ? ' · PROXY protocol' : ''}`, `ready endpoints: ${r.endpoints.ready}/${r.endpoints.total}${r.endpoints.nodes.length ? ` on ${r.endpoints.nodes.join(', ')}` : ''}`, r.endpoints.ready === 0 ? 'NO READY ENDPOINTS — accepts traffic it cannot deliver' : null, `hosts via DNS: ${r.hosts.length}`].filter(Boolean),
    };
  }
  if (n.kind === 'controller') {
    return {
      title: r.name ?? n.id,
      sub: `${r.kind?.toLowerCase() ?? ''} · ${r.ready ?? '?'}/${r.desired ?? '?'} · ${r.nodes?.length ?? 0} node${r.nodes?.length === 1 ? '' : 's'}`,
      tone: r.tone === 'ok' || !r.tone ? 'ok' : r.tone,
      tags: [],
      tip: [`${r.kind} ${r.namespace}/${r.name}`, `ready ${r.ready}/${r.desired}`, `on ${r.nodes?.join(', ') || '—'}`, ...(r.images ?? []).map((i) => `image ${i}`), 'click for details'],
    };
  }
  if (n.kind === 'service') {
    if (r.missing) return { title: r.key.split('/')[1], sub: `${r.key.split('/')[0]} · DOES NOT EXIST`, tone: 'critical', tags: [], tip: [`Service ${r.key} is referenced by an ingress but does not exist`] };
    const ports = r.ports.map((p) => p.port).join(',');
    const tone = r.selector && r.endpoints.ready === 0 ? 'critical' : r.endpoints.ready < r.endpoints.total ? 'warning' : 'ok';
    return {
      title: r.name,
      sub: `${r.namespace} · :${ports} · ${r.headless ? 'headless · ' : ''}${r.endpoints.ready}/${r.endpoints.total} ready`,
      tone,
      tags: r.type !== 'ClusterIP' ? [r.type === 'LoadBalancer' ? 'LB' : r.type] : [],
      tip: [`Service ${r.key} (${r.type}${r.headless ? ', headless' : ''})`, `cluster IP ${r.clusterIP ?? '—'}`, `ports ${r.ports.map((p) => `${p.name ? `${p.name} ` : ''}${p.port}→${p.targetPort}/${p.protocol}`).join(', ')}`, r.selector ? `selector ${Object.entries(r.selector).map(([k, v]) => `${k}=${v}`).join(', ')}` : 'no selector (manual endpoints)', `ready endpoints ${r.endpoints.ready}/${r.endpoints.total}`, r.ingresses.length ? `ingress: ${[...new Set(r.ingresses)].join(', ')}` : 'not exposed by an ingress', 'click for details'],
    };
  }
  // workload
  return {
    title: r.name ?? n.id.slice(2),
    sub: r.kind ? `${r.kind.toLowerCase()} · ${r.namespace} · ${r.desired != null ? `${r.ready}/${r.desired}` : ''}` : n.id.slice(2),
    tone: r.tone ?? 'none',
    tags: [],
    tip: r.kind ? [`${r.kind} ${r.namespace}/${r.name}`, r.desired != null ? `ready ${r.ready}/${r.desired}` : '', r.problem ?? 'ok', fmt ? `CPU ${fmt.cores(r.cpuUsage)} · memory ${fmt.bytes(r.memUsage)}` : '', 'click for details'].filter(Boolean) : [n.id.slice(2)],
  };
}

/** A host worth showing under "only problems". Stale ingress status alone is not one (it is info). */
export function hostProblem(h) {
  if (!h) return false;
  const p = h.served;
  const days = p?.ok && p.notAfter ? (p.notAfter - Date.now()) / 86400_000 : null;
  return (
    h.tone !== 'ok' ||
    Boolean(h.dns?.error) ||
    h.access === 'mixed' ||
    Boolean(h.cert && !h.cert.ready) ||
    Boolean(p && (!p.ok || !p.hostnameOk || !p.chainOk || (days != null && days < 14)))
  );
}
