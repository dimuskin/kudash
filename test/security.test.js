import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ruleRisks } from '../src/access.js';
import { buildSecurity, isPlatform, securityDetail } from '../src/security.js';

const meta = (name, ns, labels) => ({ name, ...(ns ? { namespace: ns } : {}), ...(labels ? { labels } : {}) });
const sa = (ns, name) => ({ kind: 'ServiceAccount', namespace: ns, name });

function raw() {
  return {
    namespaces: { items: ['kube-system', 'app', 'ops'].map((n) => ({ metadata: { name: n } })) },
    serviceaccounts: { items: [{ metadata: meta('default', 'app') }, { metadata: meta('api', 'app') }, { metadata: meta('deployer', 'ops') }, { metadata: meta('coredns', 'kube-system') }] },
    pods: { items: [{ metadata: meta('api-1', 'app'), spec: { serviceAccountName: 'api' }, status: { phase: 'Running' } }, { metadata: meta('x', 'app'), spec: { automountServiceAccountToken: false }, status: { phase: 'Running' } }] },
    clusterroles: {
      items: [
        { metadata: meta('cluster-admin', null, { 'kubernetes.io/bootstrapping': 'rbac-defaults' }), rules: [{ apiGroups: ['*'], resources: ['*'], verbs: ['*'] }, { nonResourceURLs: ['*'], verbs: ['*'] }] },
        { metadata: meta('system:coredns', null, { 'kubernetes.io/bootstrapping': 'rbac-defaults' }), rules: [{ apiGroups: [''], resources: ['endpoints'], verbs: ['list'] }] },
        { metadata: meta('secret-reader'), rules: [{ apiGroups: [''], resources: ['secrets'], verbs: ['get', 'list'] }] },
        { metadata: meta('viewer'), rules: [{ apiGroups: [''], resources: ['pods'], verbs: ['get'] }] },
        { metadata: meta('binder'), rules: [{ apiGroups: ['rbac.authorization.k8s.io'], resources: ['clusterroles'], verbs: ['bind'] }] },
        { metadata: meta('unused'), rules: [] },
      ],
    },
    roles: { items: [{ metadata: meta('own-token', 'app'), rules: [{ apiGroups: [''], resources: ['serviceaccounts/token'], verbs: ['create'], resourceNames: ['api'] }] }] },
    clusterrolebindings: {
      items: [
        { metadata: meta('cluster-admin', null, { 'kubernetes.io/bootstrapping': 'rbac-defaults' }), roleRef: { kind: 'ClusterRole', name: 'cluster-admin' }, subjects: [{ kind: 'Group', name: 'system:masters' }] },
        { metadata: meta('system:coredns'), roleRef: { kind: 'ClusterRole', name: 'system:coredns' }, subjects: [sa('kube-system', 'coredns')] },
        { metadata: meta('deployer-admin'), roleRef: { kind: 'ClusterRole', name: 'cluster-admin' }, subjects: [sa('ops', 'deployer')] },
        { metadata: meta('all-sa-read'), roleRef: { kind: 'ClusterRole', name: 'viewer' }, subjects: [{ kind: 'Group', name: 'system:serviceaccounts' }] },
        { metadata: meta('gone'), roleRef: { kind: 'ClusterRole', name: 'secret-reader' }, subjects: [sa('old', 'thing')] },
        { metadata: meta('rbac-mgr'), roleRef: { kind: 'ClusterRole', name: 'binder' }, subjects: [{ kind: 'User', name: 'alice@example.net' }] },
      ],
    },
    rolebindings: {
      items: [
        { metadata: meta('default-secrets', 'app'), roleRef: { kind: 'ClusterRole', name: 'secret-reader' }, subjects: [{ kind: 'ServiceAccount', name: 'default' }] },
        { metadata: meta('api-token', 'app'), roleRef: { kind: 'Role', name: 'own-token' }, subjects: [{ kind: 'ServiceAccount', name: 'api' }] },
      ],
    },
  };
}
const wiring = { workloads: [{ key: 'Deployment/app/api', sa: 'app/api' }] };

test('security: rule flags — nonResourceURLs and named token requests are not flagged', () => {
  assert.deepEqual(ruleRisks({ nonResourceURLs: ['*'], verbs: ['*'] }), []);
  assert.deepEqual(ruleRisks({ apiGroups: [''], resources: ['serviceaccounts/token'], verbs: ['create'], resourceNames: ['me'] }), []);
  assert.deepEqual(ruleRisks({ apiGroups: [''], resources: ['serviceaccounts/token'], verbs: ['create'] }), ['mints tokens']);
});

test('security: what a role allows, by act and area; CRDs by their domain', async () => {
  const { accessOf } = await import('../src/security.js');
  const a = accessOf([
    { apiGroups: [''], resources: ['pods', 'pods/log', 'configmaps'], verbs: ['get', 'list'] },
    { apiGroups: ['apps'], resources: ['deployments'], verbs: ['patch', 'delete'] },
    { apiGroups: ['elasticsearch.k8s.elastic.co', 'kibana.k8s.elastic.co'], resources: ['*'], verbs: ['*'] },
    { apiGroups: ['acme.cert-manager.io'], resources: ['orders'], verbs: ['watch'] },
    { nonResourceURLs: ['/metrics'], verbs: ['get'] },
  ]).map((x) => `${x.act} ${x.area}`);
  assert.deepEqual(a, ['read API paths', 'read cert-manager.io', 'read config', 'read elastic.co', 'read pods', 'write elastic.co', 'write workloads', 'delete elastic.co', 'delete workloads']);
  assert.deepEqual(accessOf([{ apiGroups: ['*'], resources: ['*'], verbs: ['*'] }]).map((x) => `${x.act} ${x.area}`), ['read everything', 'write everything', 'delete everything']);
});

test('security: platform objects by name and labels, not by namespace', () => {
  assert.ok(isPlatform({ metadata: meta('system:node') }));
  assert.ok(isPlatform({ metadata: meta('aks-x', null, { 'addonmanager.kubernetes.io/mode': 'Reconcile' }) }));
  assert.ok(!isPlatform({ metadata: meta('cleanup-admin', 'kube-system') }));
  assert.ok(isPlatform({ metadata: { name: 'k3s-cloud-controller-manager', annotations: { 'objectset.rio.cattle.io/owner-gvk': 'k3s.cattle.io/v1, Kind=Addon', 'objectset.rio.cattle.io/owner-namespace': 'kube-system' } } }));
  assert.ok(isPlatform({ metadata: meta('kube-apiserver-kubelet-admin', null, { 'rke2.io/bootstrapping': 'rbac-defaults' }) }));
  assert.ok(isPlatform({ metadata: { name: 'helm-kube-system-rke2-cilium', annotations: { 'objectset.rio.cattle.io/owner-gvk': 'helm.cattle.io/v1, Kind=HelmChart', 'objectset.rio.cattle.io/owner-namespace': 'kube-system' } } }));
});

test('security: subjects, reach and the platform split', () => {
  const s = buildSecurity(raw(), { wiring });
  const by = new Map(s.subjects.map((x) => [x.key, x]));
  const dep = by.get('ServiceAccount/ops/deployer');
  // cluster-admin: one flag, not "full access, escalate, impersonate…"
  assert.deepEqual(dep.risks.map((r) => [r.risk, r.cluster]), [['full access', true]]);
  assert.equal(by.get('Group/system:masters').system, true);
  assert.equal(by.get('ServiceAccount/kube-system/coredns').system, true);
  const def = by.get('ServiceAccount/app/default');
  assert.deepEqual(def.risks.map((r) => [r.risk, r.cluster, r.namespaces]), [['reads Secrets', false, ['app']]]);
  const api = by.get('ServiceAccount/app/api');
  assert.deepEqual(api.risks, []);
  assert.deepEqual(api.workloads, ['Deployment/app/api']);
  assert.equal(api.pods, 1);
  assert.equal(by.get('ServiceAccount/old/thing').exists, false);
  assert.equal(s.summary.fullAccess, 1);
  assert.equal(s.roles.find((r) => r.key === 'ClusterRole/unused').bindings, 0);
  assert.deepEqual(s.bindings.find((b) => b.name === 'gone').missing, ['ServiceAccount/old/thing']);
});

test('security: findings', () => {
  const { issues } = buildSecurity(raw(), { wiring });
  const t = issues.map((i) => `${i.severity} ${i.title}`);
  assert.ok(t.includes('warning SA ops/deployer has full access to the cluster'), t.join('\n'));
  assert.ok(t.some((x) => x.startsWith('info ClusterRoleBinding all-sa-read grants ClusterRole viewer to every ServiceAccount')));
  assert.ok(t.includes('warning User alice@example.net can raise its own rights'));
  assert.ok(t.includes('warning ServiceAccount app/default has roles bound'));
  assert.ok(t.some((x) => x.startsWith('info ClusterRoleBinding gone points at a missing')));
  // system:masters → cluster-admin is the platform's own: no finding.
  assert.ok(!t.some((x) => x.includes('system:masters')));
  assert.ok(issues.every((i) => i.source === 'security'));
});

test('security: anonymous grants critical only with flags; a missing SA bound to cluster-admin is a warning', () => {
  const r = raw();
  r.clusterroles.items.push({ metadata: meta('ui-settings'), rules: [{ apiGroups: ['management.cattle.io'], resources: ['settings'], verbs: ['get'], resourceNames: ['ui-pl'] }] });
  r.clusterrolebindings.items.push(
    { metadata: meta('anon-ui'), roleRef: { kind: 'ClusterRole', name: 'ui-settings' }, subjects: [{ kind: 'Group', name: 'system:unauthenticated' }] },
    { metadata: meta('anon-secrets'), roleRef: { kind: 'ClusterRole', name: 'secret-reader' }, subjects: [{ kind: 'Group', name: 'system:unauthenticated' }] },
    { metadata: meta('old-webhook'), roleRef: { kind: 'ClusterRole', name: 'cluster-admin' }, subjects: [sa('cattle-system', 'rancher-webhook')] },
  );
  const t = buildSecurity(r, { wiring }).issues.map((i) => `${i.severity} ${i.title}`);
  assert.ok(t.some((x) => x.startsWith('warning ClusterRoleBinding anon-ui grants')), t.join('\n'));
  assert.ok(t.some((x) => x.startsWith('critical ClusterRoleBinding anon-secrets grants')));
  assert.ok(t.includes('warning ClusterRoleBinding old-webhook grants full access to a ServiceAccount that does not exist'));
  // The one without critical rights (gone → secret-reader) stays an info.
  assert.ok(t.some((x) => x.startsWith('info ClusterRoleBinding gone points at a missing')));
});

test('security: subject drawer lists grants through its groups', () => {
  const r = raw();
  const security = buildSecurity(r, { wiring });
  const d = securityDetail(r, { security }, 'subject', 'ServiceAccount/app/api');
  assert.equal(d.grants.length, 1);
  assert.equal(d.grants[0].rules[0].text, 'create on serviceaccounts/token (api)');
  assert.deepEqual(d.inherited.map((g) => [g.role, g.via]), [['ClusterRole/viewer', 'system:serviceaccounts']]);
  const role = securityDetail(r, { security }, 'role', 'ClusterRole/cluster-admin');
  assert.deepEqual(role.risks, ['full access']);
  assert.equal(role.boundBy.length, 2);
  assert.equal(securityDetail(r, { security }, 'binding', 'ClusterRoleBinding/nope'), null);
});
