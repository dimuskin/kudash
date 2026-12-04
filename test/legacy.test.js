import { test } from 'node:test';
import assert from 'node:assert/strict';

import { toV1 } from '../src/legacy.js';
import { buildNetwork } from '../src/network.js';

test('Ingress v1beta1 backends become v1 service backends', () => {
  const list = toV1('ingresses', {
    apiVersion: 'networking.k8s.io/v1beta1',
    items: [
      {
        metadata: { namespace: 'shop', name: 'web' },
        spec: {
          backend: { serviceName: 'fallback', servicePort: 'http' },
          rules: [{ host: 'shop.example.com', http: { paths: [{ path: '/api', backend: { serviceName: 'api', servicePort: 8080 } }, { path: '/s', backend: { serviceName: 'static', servicePort: '80' } }] } }],
        },
      },
    ],
  });
  const sp = list.items[0].spec;
  assert.equal(sp.backend, undefined);
  assert.deepEqual(sp.defaultBackend, { service: { name: 'fallback', port: { name: 'http' } } });
  assert.deepEqual(sp.rules[0].http.paths.map((p) => p.backend.service), [{ name: 'api', port: { number: 8080 } }, { name: 'static', port: { number: 80 } }]);
});

test('EndpointSlice v1beta1 topology gives nodeName and zone', () => {
  const list = toV1('endpointslices', {
    apiVersion: 'discovery.k8s.io/v1beta1',
    items: [{ metadata: { namespace: 'a', name: 's1' }, endpoints: [{ addresses: ['10.0.0.1'], conditions: { ready: true }, topology: { 'kubernetes.io/hostname': 'n1', 'topology.kubernetes.io/zone': 'z1' } }] }],
  });
  assert.equal(list.items[0].endpoints[0].nodeName, 'n1');
  assert.equal(list.items[0].endpoints[0].zone, 'z1');
});

test('v1 lists pass through untouched', () => {
  const list = { apiVersion: 'networking.k8s.io/v1', items: [{ spec: { backend: 'x' } }] };
  assert.equal(toV1('ingresses', list), list);
});

test('a converted v1beta1 ingress gets a working backend in the network model', () => {
  const raw = {
    services: { items: [{ metadata: { namespace: 'shop', name: 'api' }, spec: { type: 'ClusterIP', clusterIP: '10.1.0.1', selector: { app: 'api' }, ports: [{ port: 8080 }] } }] },
    endpointslices: toV1('endpointslices', {
      apiVersion: 'discovery.k8s.io/v1beta1',
      items: [{ metadata: { namespace: 'shop', name: 'api-x', labels: { 'kubernetes.io/service-name': 'api' } }, endpoints: [{ addresses: ['10.0.0.5'], conditions: { ready: true }, topology: { 'kubernetes.io/hostname': 'n1' } }] }],
    }),
    ingresses: toV1('ingresses', {
      apiVersion: 'networking.k8s.io/v1beta1',
      items: [{ metadata: { namespace: 'shop', name: 'web' }, spec: { rules: [{ host: 'shop.example.com', http: { paths: [{ path: '/', backend: { serviceName: 'api', servicePort: 8080 } }] } }] } }],
    }),
  };
  const net = buildNetwork(raw, {});
  assert.deepEqual(net.ingresses.map((r) => [r.service, r.port, r.backendState]), [['shop/api', 8080, 'ok']]);
  assert.equal(net.services.find((s) => s.key === 'shop/api').endpoints.ready, 1);
});
