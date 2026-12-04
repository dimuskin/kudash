import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildChanges } from '../src/changes.js';

const NOW = Date.parse('2026-12-02T12:00:00Z');
const iso = (agoMs) => new Date(NOW - agoMs).toISOString();
const M = 60_000;

test('changes: nodes joined / left / down, new versions with tags, grouped new workloads, restarts', () => {
  const raw = {
    replicasets: {
      items: [
        // a new version of an old Deployment
        { metadata: { namespace: 'shop', name: 'api-7f9', creationTimestamp: iso(20 * M), ownerReferences: [{ kind: 'Deployment', name: 'api' }] }, spec: { template: { spec: { containers: [{ image: 'registry/x/api:2.4.1' }] } } } },
        // older than the window: not a change
        { metadata: { namespace: 'shop', name: 'api-6c1', creationTimestamp: iso(5 * 60 * M), ownerReferences: [{ kind: 'Deployment', name: 'api' }] }, spec: { template: { spec: { containers: [{ image: 'registry/x/api:2.4.0' }] } } } },
      ],
    },
  };
  const nodes = [
    { name: 'n-new', role: 'worker', ageMs: 30 * M, ready: true, readySince: NOW - 29 * M },
    { name: 'n-old', role: 'worker', ageMs: 100 * 60 * M, ready: false, readySince: NOW - 5 * M },
  ];
  const workloads = [
    { kind: 'Deployment', namespace: 'shop', name: 'api', ageMs: 300 * 60 * M, tone: 'ok' },
    ...['a', 'b', 'c'].map((n) => ({ kind: 'StatefulSet', namespace: 'es', name: n, ageMs: 40 * M, tone: 'ok' })),
  ];
  const pods = [{ namespace: 'shop', name: 'api-1', restarts1h: 3, workload: { kind: 'Deployment', name: 'api' }, ageMs: 20 * M }];
  const nodesSeen = new Map([['n-gone', NOW - 10 * M], ['n-old', NOW]]);
  const c = buildChanges(raw, { nodes, pods, workloads, nodesSeen, now: NOW });
  const texts = c.items.map((i) => `${i.tone}: ${i.text}`);
  assert.ok(texts.includes('critical: Node n-old stopped responding'));
  assert.ok(texts.includes('warning: Node n-gone left the cluster'));
  assert.ok(texts.includes('info: Node n-new joined the cluster'));
  assert.ok(texts.includes('ok: api (shop): new version 2.4.1'));
  assert.ok(texts.includes('info: 3 new StatefulSets in es: a, b, c'));
  assert.ok(texts.some((t) => t.startsWith('info: 3 container restarts in 1 pod')));
  assert.ok(!texts.some((t) => t.includes('2.4.0')));
  // newest first
  assert.deepEqual(c.items.map((i) => i.at), [...c.items.map((i) => i.at)].sort((a, b) => b - a));
});
