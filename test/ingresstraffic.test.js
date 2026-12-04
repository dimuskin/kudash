import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ingressTraffic, traefikRouterRegex, traefikServiceRegex } from '../src/ingresstraffic.js';
import { q, reEscape } from '../src/prom.js';

test('ingresstraffic: Traefik router regex matches its ingress and not a longer name', () => {
  const esc = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const src = traefikRouterRegex('elastic-system', 'kibana-sso', ['kb-sso.example.net'], esc);
  const re = new RegExp(`^(?:${src})$`);
  assert.ok(re.test('elastic-system-14-kibana-sso-10-rule-0-path-0-tls@kubernetesingressnginx'));
  assert.ok(re.test('elastic-system-14-kibana-sso-10-rule-0-path-0@kubernetesingressnginx'));
  assert.ok(!re.test('elastic-system-14-kibana-sso-oauth2-17-rule-0-path-0-tls@kubernetesingressnginx'));
  assert.ok(re.test('elastic-system-kibana-sso-kb-sso-example-net@kubernetes'));
});

test('ingresstraffic: no controller metrics → source null, no range queries', async () => {
  let ranges = 0;
  const prom = { instant: async () => [], queryRange: async () => (ranges++, []) };
  const t = await ingressTraffic(prom, { ns: 'a', name: 'b', hosts: [], product: 'Traefik', span: 3600, step: 60, range: '1h', q, reEscape });
  assert.equal(t.source, null);
  assert.deepEqual(t.tried, ['Traefik', 'ingress-nginx']);
  assert.equal(ranges, 0);
});

test('ingresstraffic: ingress-nginx found under exported_namespace (ServiceMonitor without honorLabels)', async () => {
  const seen = [];
  const prom = {
    instant: async (e) => (seen.push(e), /^count\(nginx_ingress_controller_requests\{exported_namespace="app"/.test(e) ? [{ labels: {}, value: 1 }] : []),
    queryRange: async () => [],
  };
  const t = await ingressTraffic(prom, { ns: 'app', name: 'web', hosts: [], product: 'ingress-nginx', span: 3600, step: 60, range: '1h', q, reEscape });
  assert.equal(t.source, 'ingress-nginx');
  assert.match(seen[0], /exported_namespace="app",ingress="web"/);
});

test('ingresstraffic: Traefik service regex matches the backend Service, by port name or number', () => {
  const re = new RegExp(`^(?:${traefikServiceRegex([{ service: 'demo-web/web', port: 'http' }, { service: 'demo-web/api', port: 8080 }, { service: null }], reEscape)})$`);
  assert.ok(re.test('demo-web-web-http@kubernetes'));
  assert.ok(re.test('demo-web-api-8080@kubernetes'));
  assert.ok(re.test('demo-web-8-some-ingress-12-api-3-8080-4@kubernetesingressnginx'));
  assert.ok(!re.test('demo-web-web-admin-http@kubernetes'));
  assert.equal(traefikServiceRegex([{ service: null }], reEscape), null);
});

test('ingresstraffic: Traefik without router labels falls back to backend Service metrics', async () => {
  const prom = {
    instant: async (e) => (e.startsWith('count(traefik_service_requests_total{service=~') ? [{ labels: {}, value: 1 }] : []),
    queryRange: async () => [],
  };
  const t = await ingressTraffic(prom, { ns: 'demo-web', name: 'web', hosts: ['web.localhost'], backends: [{ service: 'demo-web/web', port: 'http' }], product: 'Traefik', span: 3600, step: 60, range: '1h', q, reEscape });
  assert.equal(t.source, 'Traefik');
  assert.equal(t.basis, 'service');
});

test('ingresstraffic: Service traffic from Traefik service metrics (exported_service), else nothing', async () => {
  const { serviceTraffic } = await import('../src/ingresstraffic.js');
  const seen = [];
  const prom = {
    instant: async (e) => (seen.push(e), e.startsWith('count(traefik_service_requests_total{exported_service=~') ? [{ labels: {}, value: 1 }] : []),
    queryRange: async () => [],
  };
  const t = await serviceTraffic(prom, { ns: 'es', name: 'http', ports: [{ name: 'https', port: 9200 }], span: 3600, step: 60, range: '1h', q, reEscape });
  assert.equal(t.source, 'Traefik');
  assert.match(seen[1], /es-http-https|es-http-9200/);
  const none = await serviceTraffic({ instant: async () => [], queryRange: async () => [] }, { ns: 'a', name: 'b', ports: [{ port: 80 }], span: 3600, step: 60, range: '1h', q, reEscape });
  assert.equal(none.source, null);
});
