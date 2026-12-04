import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildAccess, ruleRisks } from '../src/access.js';

test('ruleRisks flags secrets, exec, pod creation, wildcards', () => {
  assert.deepEqual(ruleRisks({ apiGroups: ['*'], resources: ['*'], verbs: ['*'] }), ['full access']);
  assert.deepEqual(ruleRisks({ apiGroups: [''], resources: ['secrets'], verbs: ['get', 'list'] }), ['reads Secrets']);
  assert.deepEqual(ruleRisks({ apiGroups: [''], resources: ['secrets'], resourceNames: ['one'], verbs: ['get'] }), []);
  assert.deepEqual(ruleRisks({ apiGroups: [''], resources: ['pods', 'pods/exec'], verbs: ['create'] }), ['exec into pods', 'creates pods']);
  assert.deepEqual(ruleRisks({ apiGroups: [''], resources: ['configmaps'], verbs: ['get'] }), []);
});

test('buildAccess: SA bindings by name and by group, not system:authenticated', () => {
  const raw = {
    serviceaccounts: { items: [{ metadata: { namespace: 'a', name: 'app', annotations: { 'azure.workload.identity/client-id': 'cid' } } }] },
    roles: { items: [{ metadata: { namespace: 'a', name: 'read-cm' }, rules: [{ apiGroups: [''], resources: ['configmaps'], verbs: ['get'] }] }] },
    clusterroles: { items: [{ metadata: { name: 'secrets-reader' }, rules: [{ apiGroups: [''], resources: ['secrets'], verbs: ['list'] }] }, { metadata: { name: 'basic' }, rules: [] }] },
    rolebindings: { items: [{ metadata: { namespace: 'a', name: 'rb' }, roleRef: { kind: 'Role', name: 'read-cm' }, subjects: [{ kind: 'ServiceAccount', name: 'app' }] }, { metadata: { namespace: 'b', name: 'other' }, roleRef: { kind: 'Role', name: 'x' }, subjects: [{ kind: 'ServiceAccount', name: 'app', namespace: 'a' }] }] },
    clusterrolebindings: { items: [{ metadata: { name: 'crb' }, roleRef: { kind: 'ClusterRole', name: 'secrets-reader' }, subjects: [{ kind: 'Group', name: 'system:serviceaccounts:a' }] }, { metadata: { name: 'everyone' }, roleRef: { kind: 'ClusterRole', name: 'basic' }, subjects: [{ kind: 'Group', name: 'system:authenticated' }] }] },
  };
  const obj = { spec: { template: { spec: { serviceAccountName: 'app', containers: [] } } } };
  const a = buildAccess('Deployment', 'a', obj, raw);
  assert.equal(a.serviceAccount, 'app');
  assert.equal(a.automount, true);
  assert.equal(a.identity.id, 'cid');
  assert.deepEqual(a.bindings.map((b) => [b.role, b.scope, b.via]), [['ClusterRole secrets-reader', 'cluster-wide', 'group system:serviceaccounts:a'], ['Role read-cm', 'namespace a', 'ServiceAccount']]);
  assert.deepEqual(a.risks, ['reads Secrets']);
});
