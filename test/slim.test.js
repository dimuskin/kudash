import assert from 'node:assert/strict';
import { test } from 'node:test';

import { clientState } from '../src/slim.js';

test('slim: drops what the page never reads, leaves the model alone', () => {
  const model = {
    impact: { nodes: [] },
    pods: [{ uid: 'u', name: 'p', pendingSince: 1 }],
    network: { services: [{ key: 'a/b', selectedPods: ['x'], endpoints: { ready: 1, total: 1, nodes: ['n'] } }], hosts: [{ host: 'h', served: { issuer: 'LE', fingerprint: 'AB' } }, { host: 'g' }], lbs: [{ endpoints: { nodes: ['n'] } }] },
    storage: { filesystems: [1], pvcs: [{ key: 'a/v', fsKey: 'k' }], summary: {} },
    security: { subjects: [{ key: 's', own: 1, nsExists: true, automount: true, grants: [{ role: 'r', binding: 'b', roleFound: true, scope: '*' }] }], bindings: [{ key: 'b', created: 'x' }] },
  };
  const c = clientState(model);
  assert.equal(c.impact, undefined);
  assert.deepEqual(c.pods[0], { name: 'p' });
  assert.deepEqual(c.network.services[0], { key: 'a/b', endpoints: { ready: 1, total: 1 } });
  assert.deepEqual(c.network.lbs[0].endpoints.nodes, ['n']);
  assert.deepEqual(c.network.hosts[0].served, { issuer: 'LE' });
  assert.equal(c.storage.filesystems, undefined);
  assert.deepEqual(c.storage.pvcs[0], { key: 'a/v' });
  assert.deepEqual(c.security.subjects[0], { key: 's', grants: [{ role: 'r', scope: '*' }] });
  assert.deepEqual(c.security.bindings[0], { key: 'b' });
  // The cached model is untouched (the server still uses it).
  assert.ok(model.impact && model.pods[0].uid && model.storage.filesystems && model.security.subjects[0].grants[0].binding);
});

test('slim: chart points and history samples rounded to 4 digits, timestamps exact', async () => {
  const { roundChartPoints, roundNumbers } = await import('../src/slim.js');
  const body = { range: '6h', cpu: [{ key: 'used', values: [{ t: 1796351040123, v: 8.380354087037016 }, { t: 1796351160123, v: null }] }], pods: 112, kvs: [{ t: 'x', v: 1.23456, extra: 1 }] };
  const r = roundChartPoints(body);
  assert.deepEqual(r.cpu[0].values, [{ t: 1796351040123, v: 8.38 }, { t: 1796351160123, v: null }]);
  assert.equal(r.pods, 112);
  assert.deepEqual(r.kvs, body.kvs); // not a point: left alone
  assert.equal(body.cpu[0].values[0].v, 8.380354087037016); // copy, cache untouched
  assert.deepEqual(roundNumbers([{ t: 1796372667831, cpu: 0.388104237, mem: 3244044288, nodes: { a: { cpu: 0.909190699 } } }]), [{ t: 1796372667831, cpu: 0.3881, mem: 3244000000, nodes: { a: { cpu: 0.9092 } } }]);
});
