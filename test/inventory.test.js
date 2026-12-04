import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createInventory } from '../src/inventory.js';

test('inventory: every listable kind, metadata only, never Secrets / ConfigMaps; 403 reported, not fatal', async () => {
  const asked = [];
  const kube = {
    discover: async () => [
      { base: '/api/v1', group: '', version: 'v1', resource: 'secrets', kind: 'Secret' },
      { base: '/api/v1', group: '', version: 'v1', resource: 'configmaps', kind: 'ConfigMap' },
      { base: '/api/v1', group: '', version: 'v1', resource: 'serviceaccounts', kind: 'ServiceAccount' },
      { base: '/apis/argoproj.io/v1alpha1', group: 'argoproj.io', version: 'v1alpha1', resource: 'applications', kind: 'Application' },
      { base: '/apis/x.io/v1', group: 'x.io', version: 'v1', resource: 'things', kind: 'Thing' },
    ],
    listMeta: async (base, resource, ns) => {
      asked.push(resource);
      if (resource === 'things') throw Object.assign(new Error('HTTP 403'), { status: 403 });
      if (resource === 'applications') return { items: [{ metadata: { name: 'b', namespace: ns, creationTimestamp: '2026-01-01T00:00:00Z', annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{secret}' } } }, { metadata: { name: 'a', ownerReferences: [{ kind: 'AppProject', name: 'p', controller: true }] } }] };
      return { items: [{ metadata: { name: 'default' } }] };
    },
  };
  const inv = await createInventory(kube).list('argocd', Date.parse('2026-01-02T00:00:00Z'));
  assert.ok(!asked.includes('secrets') && !asked.includes('configmaps'));
  assert.deepEqual(inv.kinds.map((k) => [k.kind, k.builtin, k.count]), [['Application', false, 2], ['ServiceAccount', true, 1]]);
  assert.deepEqual(inv.kinds[0].items.map((o) => [o.name, o.owner]), [['a', 'AppProject/p'], ['b', null]]);
  assert.equal(inv.kinds[0].items[1].ageMs, 86400000);
  assert.ok(!JSON.stringify(inv).includes('{secret}'));
  assert.deepEqual(inv.denied, ['things.x.io']);
  assert.equal(inv.total, 3);
});

test('rowState: only well-known columns and values colour a row', async () => {
  const { rowState, parseListing } = await import('../src/inventory.js');
  assert.deepEqual(rowState(['Ready', 'Secret'], ['False', 'tls']), { tone: 'warning', why: 'Ready False' });
  assert.equal(rowState(['health', 'nodes', 'phase'], ['red', 9, 'Ready']).tone, 'critical');
  assert.equal(rowState(['health'], ['yellow']).tone, 'warning');
  assert.equal(rowState(['Sync Status', 'Health Status'], ['Synced', 'Progressing']).tone, null);
  assert.equal(rowState(['Sync Status', 'Health Status'], ['OutOfSync', 'Healthy']).tone, 'warning');
  assert.equal(rowState(['Ready', 'Status', 'Restarts'], ['0/1', 'Completed', 0]).tone, null);
  assert.equal(rowState(['Ready', 'Status', 'Restarts'], ['0/1', 'CrashLoopBackOff', 9]).tone, 'critical');
  assert.deepEqual(rowState(['Status', 'Reason'], ['Failed', 'quota exceeded']), { tone: 'critical', why: 'Status Failed · quota exceeded' });
  assert.equal(rowState(['Hostnames', 'Endpoint State'], ['x', 'disconnected']).tone, null);
  // Table: name and age dropped, priority > 0 (wide) dropped; metadata gives owner.
  const t = parseListing(
    {
      kind: 'Table',
      columnDefinitions: [{ name: 'Name', format: 'name' }, { name: 'Ready' }, { name: 'Wide', priority: 1 }, { name: 'Age' }],
      rows: [{ cells: ['c1', 'False', 'x', '3d'], object: { metadata: { name: 'c1', ownerReferences: [{ kind: 'Issuer', name: 'le', controller: true }] } } }],
    },
    Date.now(),
  );
  assert.deepEqual(t.columns, ['Ready']);
  assert.deepEqual([t.items[0].name, t.items[0].owner, t.items[0].cells, t.items[0].tone], ['c1', 'Issuer/le', ['False'], 'warning']);
});
