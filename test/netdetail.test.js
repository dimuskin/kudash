import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildNetwork } from '../src/network.js';
import { buildIngressDetail, buildServiceDetail } from '../src/netdetail.js';

const meta = (ns, name, extra = {}) => ({ metadata: { namespace: ns, name, creationTimestamp: '2026-01-01T00:00:00Z', ...extra } });
const raw = {
  services: {
    items: [
      { ...meta('shop', 'api'), spec: { type: 'ClusterIP', clusterIP: '10.0.0.1', selector: { app: 'api' }, ports: [{ name: 'http', port: 80, targetPort: 8080 }] } },
      { ...meta('shop', 'orphan'), spec: { type: 'ClusterIP', clusterIP: '10.0.0.2', selector: { app: 'gone' }, ports: [{ port: 80 }] } },
    ],
  },
  endpointslices: {
    items: [
      {
        ...meta('shop', 'api-abc', { labels: { 'kubernetes.io/service-name': 'api' } }),
        ports: [{ name: 'http', port: 8080 }],
        endpoints: [
          { addresses: ['10.1.0.1'], conditions: { ready: true }, nodeName: 'n1', targetRef: { kind: 'Pod', name: 'api-1' } },
          { addresses: ['10.1.0.2'], conditions: { ready: false }, nodeName: 'n2', targetRef: { kind: 'Pod', name: 'api-2' } },
        ],
      },
    ],
  },
  pods: {
    items: [
      { ...meta('shop', 'api-1', { labels: { app: 'api' } }), spec: { nodeName: 'n1' }, status: { phase: 'Running' } },
      { ...meta('shop', 'api-2', { labels: { app: 'api' } }), spec: { nodeName: 'n2' }, status: { phase: 'Running' } },
      { ...meta('shop', 'api-3', { labels: { app: 'api' } }), spec: { nodeName: 'n1' }, status: { phase: 'Pending' } },
    ],
  },
  ingresses: {
    items: [
      {
        ...meta('shop', 'web'),
        spec: {
          ingressClassName: 'nginx',
          tls: [{ hosts: ['shop.example.com'], secretName: 'shop-tls' }],
          rules: [
            { host: 'shop.example.com', http: { paths: [{ path: '/api', pathType: 'Prefix', backend: { service: { name: 'api', port: { number: 80 } } } }, { path: '/old', backend: { service: { name: 'missing', port: { number: 80 } } } }] } },
          ],
        },
      },
      { ...meta('shop', 'web-extra'), spec: { rules: [{ host: 'shop.example.com', http: { paths: [{ path: '/extra', backend: { service: { name: 'orphan', port: { number: 80 } } } }] } }] } },
    ],
  },
  ingressclasses: { items: [{ metadata: { name: 'nginx' }, spec: { controller: 'k8s.io/ingress-nginx' } }] },
};
const pods = raw.pods.items.map((p) => ({ namespace: 'shop', name: p.metadata.name, node: p.spec.nodeName, status: p.status.phase, tone: p.status.phase === 'Running' ? 'ok' : 'info', terminal: false, workload: { kind: 'Deployment', name: 'api' } }));
const model = { pods, issues: [{ severity: 'critical', title: 'shop.example.com/old: backend Service shop/missing does not exist', detail: 'x' }, { severity: 'warning', title: 'statefulset shop/web-db: NotReady' }] };
model.network = buildNetwork(raw, { pods, workloads: [{ kind: 'Deployment', namespace: 'shop', name: 'api' }] });

test('service detail: endpoints, selected pods that are not endpoints, ingress paths in front', () => {
  const s = buildServiceDetail('shop/api', raw, model, { events: [{ kind: 'Service', namespace: 'shop', name: 'api', reason: 'X' }] });
  assert.equal(s.readyCount, 1);
  // not-ready first
  assert.deepEqual(s.endpoints.map((e) => [e.pod, e.ready, e.node]), [['shop/api-2', false, 'n2'], ['shop/api-1', true, 'n1']]);
  assert.deepEqual(s.endpoints[0].ports, ['8080 http']);
  assert.deepEqual(s.notListed.map((p) => p.pod), ['shop/api-3']);
  assert.deepEqual(s.workloads, ['Deployment/shop/api']);
  assert.deepEqual(s.paths.map((p) => [p.ingress, p.host, p.path, p.state]), [['shop/web', 'shop.example.com', '/api', 'ok']]);
  assert.equal(s.events.length, 1);
  assert.equal(buildServiceDetail('shop/nope', raw, model), null);
});

test('ingress detail: paths with backend state, hosts with TLS and the other ingresses on the same host', () => {
  const g = buildIngressDetail('shop/web', raw, model);
  assert.equal(g.class, 'nginx');
  assert.equal(g.controller, 'k8s.io/ingress-nginx');
  assert.deepEqual(g.paths.map((p) => [p.path, p.service, p.state, p.workloads.length]), [['/api', 'shop/api', 'ok', 1], ['/old', 'shop/missing', 'missing', 0]]);
  assert.equal(g.hosts.length, 1);
  assert.equal(g.hosts[0].tlsSecret, 'shop/shop-tls');
  assert.deepEqual(g.hosts[0].others, ['shop/web-extra']);
  // the finding about its host is attached; one about shop/web-db (a longer name) is not
  assert.equal(g.issues.length, 1);
  assert.equal(buildIngressDetail('shop/nope', raw, model), null);
});

test('netdetail: servedBy finds the controller behind the LB and flags a compat controller', async () => {
  const { servedByOf, productOf } = await import('../src/netdetail.js');
  const net = {
    lbs: [
      { key: 'ingress/nginx', externalIPs: ['1.1.1.1'], controllers: [] },
      { key: 'ingress/traefik', externalIPs: ['2.2.2.2'], controllers: ['DaemonSet/ingress/traefik'] },
    ],
    controllers: [{ key: 'DaemonSet/ingress/traefik', name: 'traefik', ready: 3, desired: 3, images: ['docker.io/traefik:v3.7.18'] }],
  };
  const byDns = servedByOf(net, ['ingress/traefik'], [], 'k8s.io/ingress-nginx');
  assert.equal(byDns.product, 'Traefik');
  assert.equal(byDns.via, 'dns');
  assert.equal(byDns.compat, true);
  assert.equal(byDns.controllers[0].ready, 3);
  const byStatus = servedByOf(net, [null], ['2.2.2.2'], 'traefik.io/ingress-controller');
  assert.equal(byStatus.via, 'status');
  assert.equal(byStatus.compat, false);
  assert.equal(servedByOf(net, [], ['9.9.9.9'], null), null);
  assert.equal(productOf('registry.k8s.io/ingress-nginx/controller:v1.15.1'), 'ingress-nginx');
});

test('network: LB provider from the whole annotation key or the ELB hostname', async () => {
  const { lbAnnotations } = await import('../src/network.js');
  const aws = lbAnnotations({ 'service.beta.kubernetes.io/aws-load-balancer-proxy-protocol': '*' }, []);
  assert.equal(aws.provider, 'AWS');
  assert.equal(aws.proxyProtocol, true);
  assert.equal(lbAnnotations({}, ['a1-2.eu-north-1.elb.amazonaws.com']).provider, 'AWS');
  const hz = lbAnnotations({ 'load-balancer.hetzner.cloud/name': 'lb1', 'load-balancer.hetzner.cloud/uses-proxyprotocol': 'true' });
  assert.deepEqual([hz.provider, hz.name, hz.proxyProtocol], ['Hetzner', 'lb1', true]);
  assert.equal(lbAnnotations({}, []).provider, null);
});
