import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildNetwork } from '../src/network.js';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const DAY = 86400_000;

const svc = (ns, name, { type = 'ClusterIP', selector = { app: name }, ips = [], ann = {}, ports = [{ name: 'http', port: 80 }] } = {}) => ({
  metadata: { namespace: ns, name, annotations: ann },
  spec: { type, selector, clusterIP: '10.43.0.1', ports, externalTrafficPolicy: type === 'LoadBalancer' ? 'Local' : undefined },
  status: { loadBalancer: { ingress: ips.map((ip) => ({ ip })) } },
});
const slice = (ns, svcName, pods) => ({
  metadata: { namespace: ns, labels: { 'kubernetes.io/service-name': svcName } },
  endpoints: pods.map(([pod, ready, node = 'n1']) => ({ addresses: [`10.42.0.${pod.length}`], conditions: { ready }, nodeName: node, targetRef: { kind: 'Pod', namespace: ns, name: pod } })),
});
const pod = (ns, name, labels) => ({ metadata: { namespace: ns, name, labels }, status: { phase: 'Running' } });
const ing = (ns, name, host, paths, { ann = {}, tls = true, statusIPs = ['1.1.1.1'] } = {}) => ({
  metadata: { namespace: ns, name, annotations: ann },
  spec: {
    ingressClassName: 'nginx',
    tls: tls ? [{ hosts: [host], secretName: `${host}-tls` }] : undefined,
    rules: [{ host, http: { paths: paths.map(([path, service, port = 'http']) => ({ path, pathType: 'Prefix', backend: { service: { name: service, port: typeof port === 'number' ? { number: port } : { name: port } } } })) } }],
  },
  status: { loadBalancer: { ingress: statusIPs.map((ip) => ({ ip })) } },
});
const mpod = (ns, name, kind, wname) => ({ namespace: ns, name, workload: { kind, name: wname }, node: 'n1' });

// A cluster that switched ingress controllers: traffic goes through "new-lb" (traefik), "old-lb" has no endpoints but ingress status still names it.
function cluster(extra = {}) {
  return {
    services: { items: [
      svc('ingress', 'old-lb', { type: 'LoadBalancer', selector: { app: 'nginx' }, ips: ['1.1.1.1'], ann: { 'load-balancer.hetzner.cloud/name': 'old', 'load-balancer.hetzner.cloud/location': 'hel1' } }),
      svc('ingress', 'new-lb', { type: 'LoadBalancer', selector: { app: 'traefik' }, ips: ['2.2.2.2'], ann: { 'load-balancer.hetzner.cloud/name': 'new' } }),
      svc('app', 'web'),
      svc('app', 'api'),
      ...(extra.services ?? []),
    ] },
    endpointslices: { items: [slice('ingress', 'new-lb', [['traefik-a', true], ['traefik-b', true, 'n2']]), slice('app', 'web', [['web-1', true]]), slice('app', 'api', [['api-1', false]]), ...(extra.slices ?? [])] },
    pods: { items: [pod('ingress', 'traefik-a', { app: 'traefik' }), pod('ingress', 'traefik-b', { app: 'traefik' }), pod('app', 'web-1', { app: 'web' }), pod('app', 'api-1', { app: 'api' })] },
    ingresses: { items: extra.ingresses ?? [ing('app', 'web', 'web.example.com', [['/', 'web']]), ing('app', 'api', 'api.example.com', [['/', 'api']])] },
    certificates: extra.certificates ?? { items: [] },
  };
}
const opts = (dns) => ({
  pods: [mpod('ingress', 'traefik-a', 'DaemonSet', 'traefik'), mpod('ingress', 'traefik-b', 'DaemonSet', 'traefik'), mpod('app', 'web-1', 'Deployment', 'web'), mpod('app', 'api-1', 'Deployment', 'api')],
  workloads: [{ kind: 'DaemonSet', namespace: 'ingress', name: 'traefik', ready: 2, desired: 2, tone: 'ok' }],
  dns,
  now: NOW,
});
const titles = (n) => n.issues.map((i) => `${i.severity}: ${i.title}`);

test('DNS decides the load balancer; the controller is the workload behind it', () => {
  const n = buildNetwork(cluster(), opts({ 'web.example.com': { ips: ['2.2.2.2'] }, 'api.example.com': { ips: ['2.2.2.2'] } }));
  const web = n.hosts.find((h) => h.host === 'web.example.com');
  assert.equal(web.lb, 'ingress/new-lb');
  assert.equal(web.via, 'dns');
  assert.equal(web.statusLB, 'ingress/old-lb');
  assert.deepEqual(n.controllers.map((c) => c.key), ['DaemonSet/ingress/traefik']);
  assert.deepEqual(n.controllers[0].nodes, ['n1']);
  const route = n.routes.find((r) => r.host === 'web.example.com');
  assert.deepEqual([route.lb, route.controller, route.service, route.workloads], ['ingress/new-lb', 'DaemonSet/ingress/traefik', 'app/web', ['Deployment/app/web']]);
  assert.equal(n.lbs.find((l) => l.key === 'ingress/old-lb').lb.provider, 'Hetzner');
});

test('an empty LB, a stale ingress status and a backend without ready endpoints are reported', () => {
  const n = buildNetwork(cluster(), opts({ 'web.example.com': { ips: ['2.2.2.2'] }, 'api.example.com': { ips: ['2.2.2.2'] } }));
  const t = titles(n);
  assert.ok(t.some((x) => /^warning: Load balancer ingress\/old-lb \(Hetzner LB old\) has no ready endpoints/.test(x)));
  assert.ok(t.includes('info: 2 host(s) report an old address in ingress status'));
  assert.ok(t.includes('warning: api.example.com: no ready endpoints behind app/api'));
  assert.equal(n.hosts.find((h) => h.host === 'api.example.com').tone, 'critical');
});

test('without DNS answers, hosts are placed by ingress status', () => {
  const n = buildNetwork(cluster(), opts(null));
  assert.equal(n.hosts[0].via, 'status');
  assert.equal(n.hosts[0].lb, 'ingress/old-lb');
  assert.equal(n.dnsEnabled, false);
});

test('missing Service, wrong port and NXDOMAIN', () => {
  const n = buildNetwork(cluster({ ingresses: [ing('app', 'x', 'x.example.com', [['/', 'nope'], ['/api', 'web', 8080]])] }), opts({ 'x.example.com': { ips: [], error: 'NXDOMAIN (name does not exist)' } }));
  const t = titles(n);
  assert.ok(t.includes('warning: x.example.com: backend Service app/nope does not exist'));
  assert.ok(t.includes('warning: x.example.com/api: Service app/web has no port 8080'));
  assert.ok(t.includes('warning: x.example.com does not resolve'));
});

test('one open path on a host whose other paths need auth is flagged; the auth endpoint itself is not', () => {
  const auth = { 'nginx.ingress.kubernetes.io/auth-type': 'basic' };
  const sso = { 'nginx.ingress.kubernetes.io/auth-url': 'https://vm.example.com/oauth2/auth', 'nginx.ingress.kubernetes.io/auth-signin': 'https://vm.example.com/oauth2/start?rd=$scheme://$host' };
  const n = buildNetwork(
    cluster({
      ingresses: [
        ing('app', 't0', 'vm.example.com', [['/insert/0', 'web']], { ann: auth }),
        ing('app', 't1', 'vm.example.com', [['/insert/1', 'web']], { ann: auth }),
        ing('app', 't2', 'vm.example.com', [['/insert/2', 'web']]),
        ing('app', 'kb', 'kb.example.com', [['/', 'web']], { ann: sso }),
        ing('app', 'kb-oauth', 'kb.example.com', [['/oauth2', 'api']]),
        ing('app', 'open', 'open.example.com', [['/', 'web']]),
      ],
    }),
    opts({}),
  );
  const t = titles(n).filter((x) => x.includes('no auth'));
  assert.deepEqual(t, ['warning: vm.example.com/insert/2: no auth and no allow-list']);
  assert.equal(n.hosts.find((h) => h.host === 'vm.example.com').access, 'mixed');
  assert.equal(n.hosts.find((h) => h.host === 'open.example.com').access, 'open');
});

test('certificates: expiring soon is a warning, within 3 days critical; not ready is a warning', () => {
  const cert = (name, days, ready = true) => ({ metadata: { namespace: 'app', name }, spec: { secretName: `${name}-tls`, dnsNames: [`${name}.example.com`], issuerRef: { kind: 'ClusterIssuer', name: 'le' } }, status: { notAfter: new Date(NOW + days * DAY).toISOString(), conditions: [{ type: 'Ready', status: ready ? 'True' : 'False', message: 'order failed' }] } });
  const n = buildNetwork(cluster({ certificates: { items: [cert('a', 60), cert('b', 10), cert('c', 2), cert('d', 60, false)] } }), opts({}));
  const t = titles(n);
  assert.ok(t.includes('warning: Certificate app/b expires in 10d'));
  assert.ok(t.includes('critical: Certificate app/c expires in 2d'));
  assert.ok(t.includes('warning: Certificate app/d is not ready'));
  assert.ok(!t.some((x) => x.includes('Certificate app/a ')));
});

test('a Service whose selector matches nothing is info; selector-less Services are fine', () => {
  const n = buildNetwork(cluster({ services: [svc('kube-system', 'kube-proxy', { selector: { 'k8s-app': 'kube-proxy' } }), svc('default', 'kubernetes', { selector: null })] }), opts({}));
  const t = titles(n);
  assert.ok(t.includes('info: Service kube-system/kube-proxy selects no pods'));
  assert.ok(!t.some((x) => x.includes('default/kubernetes')));
});

test('cert-manager ACME solver ingresses do not count as open paths', () => {
  const allow = { 'nginx.ingress.kubernetes.io/whitelist-source-range': '1.2.3.4/32' };
  const r = cluster({
    ingresses: [
      ing('app', 'site', 'acme.example.com', [['/', 'web']], { ann: allow }),
      ing('app', 'cm-acme-http-solver-x1', 'acme.example.com', [['/.well-known/acme-challenge/abc', 'web']]),
    ],
  });
  const t = titles(buildNetwork(r, opts({})));
  assert.ok(!t.some((x) => x.includes('no auth')), t.join('\n'));
});
