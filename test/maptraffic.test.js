import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildMapTraffic, hostOfRouter, routerPrefixes, serviceNames } from '../src/maptraffic.js';

const ing = (ns, name, hosts) => ({ metadata: { namespace: ns, name }, spec: { rules: hosts.map((host) => ({ host })) } });

test('maptraffic: router names map to the rule host, both Traefik providers', () => {
  const p = routerPrefixes([ing('elastic-system', 'kibana-sso', ['kb-sso.example.net', 'kb2.example.net']), ing('elastic-system', 'kibana-sso-oauth2', ['kb-sso.example.net']), ing('app', 'web', ['web.example.net'])]);
  assert.equal(hostOfRouter('elastic-system-14-kibana-sso-10-rule-1-path-0-tls@kubernetesingressnginx', p), 'kb2.example.net');
  assert.equal(hostOfRouter('elastic-system-14-kibana-sso-oauth2-17-rule-0-path-0@kubernetesingressnginx', p), 'kb-sso.example.net');
  assert.equal(hostOfRouter('app-web-web-example-net@kubernetes', p), 'web.example.net');
  assert.equal(hostOfRouter('app-web-web-example-net-api@kubernetes', p), 'web.example.net');
  assert.equal(hostOfRouter('app-web-web-example-netx@kubernetes', p), null);
  assert.equal(hostOfRouter('dashboard@internal', p), null);
});

test('maptraffic: Traefik service names by port name and number', () => {
  const m = serviceNames([{ key: 'demo/web', namespace: 'demo', name: 'web', ports: [{ name: 'http', port: 80 }] }]);
  assert.equal(m.get('demo-web-http'), 'demo/web');
  assert.equal(m.get('demo-web-80'), 'demo/web');
});

test('maptraffic: each number lands where its metric is; 5xx share; nginx feeds both', async () => {
  const prom = {
    instant: async (e) => {
      if (e.includes('traefik_router')) return [{ labels: { router: 'app-web-web-example-net@kubernetes', code: '200' }, value: '9' }, { labels: { router: 'app-web-web-example-net@kubernetes', code: '502' }, value: '1' }, { labels: { router: 'unknown@kubernetes', code: '200' }, value: '1' }];
      if (e.includes('traefik_service')) return [{ labels: { service: 'app-web-http@kubernetes', code: '200' }, value: '4' }];
      if (e.includes('nginx')) return [{ labels: { exported_namespace: 'shop', namespace: 'ingress', ingress: 'shop', host: 'shop.example.net', exported_service: 'front', service: 'ingress-nginx-controller-metrics', status: '200' }, value: '2' }, { labels: { exported_namespace: 'shop', namespace: 'ingress', host: 'x.example.net', service: 'ingress-nginx-controller-metrics', status: '200' }, value: '1' }];
      return [];
    },
  };
  const t = await buildMapTraffic(prom, {
    ingresses: [ing('app', 'web', ['web.example.net'])],
    services: [
      { key: 'app/web', namespace: 'app', name: 'web', ports: [{ name: 'http', port: 80 }] },
      { key: 'shop/front', namespace: 'shop', name: 'front', ports: [{ port: 8080 }] },
      { key: 'shop/ingress-nginx-controller-metrics', namespace: 'shop', name: 'ingress-nginx-controller-metrics', ports: [{ port: 10254 }] },
    ],
  });
  assert.equal(t.hosts['web.example.net'].rps, 10);
  assert.equal(t.hosts['web.example.net'].err5, 0.1);
  assert.equal(t.services['app/web'].rps, 4);
  assert.equal(t.hosts['shop.example.net'].rps, 2);
  assert.equal(t.services['shop/front'].rps, 2);
  assert.equal(t.services['shop/ingress-nginx-controller-metrics'], undefined);
  assert.deepEqual(t.sources.hosts.sort(), ['Traefik routers', 'ingress-nginx']);
  assert.equal(t.unmatched, 1);
});

test('maptraffic: compat-provider service names parse from the end by their lengths', async () => {
  const { parseCompatService } = await import('../src/maptraffic.js');
  assert.deepEqual(parseCompatService('elastic-system-14-elasticsearch-13-quickstart-es-http-18-9200-4'), { ns: 'elastic-system', ingress: 'elasticsearch', service: 'quickstart-es-http', port: '9200' });
  assert.deepEqual(parseCompatService('vm-2-x-1-vm-x-svc-8-http-4'), { ns: 'vm', ingress: 'x', service: 'vm-x-svc', port: 'http' });
  assert.equal(parseCompatService('demo-web-web-http'), null);
});
