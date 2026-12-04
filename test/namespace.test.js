import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildNamespaceDetail, namespaceCounts } from '../src/namespace.js';

const raw = {
  namespaces: { items: [{ metadata: { name: 'a', creationTimestamp: '2026-01-01T00:00:00Z', labels: { 'pod-security.kubernetes.io/enforce': 'baseline', team: 'x' } }, status: { phase: 'Active' } }] },
  ingresses: { items: [{ metadata: { namespace: 'a', name: 'web' }, spec: { ingressClassName: 'nginx', rules: [{ host: 'a.example.com' }], tls: [{}] } }] },
  resourcequotas: { items: [{ metadata: { namespace: 'a', name: 'q' }, status: { hard: { 'requests.memory': '2Gi', pods: '10' }, used: { 'requests.memory': '1Gi', pods: '3' } } }] },
  poddisruptionbudgets: { items: [{ metadata: { namespace: 'a', name: 'web' }, spec: { minAvailable: 1, selector: { matchLabels: { app: 'web' } } }, status: { expectedPods: 1, disruptionsAllowed: 0 } }] },
  serviceaccounts: { items: [{ metadata: { namespace: 'a', name: 'default' } }] },
};
const model = {
  workloads: [{ kind: 'Deployment', namespace: 'a', name: 'web', tone: 'warning', problem: 'x', ready: 0, desired: 1 }, { kind: 'Deployment', namespace: 'b', name: 'other', tone: 'ok' }],
  pods: [{ namespace: 'a', name: 'web-1', tone: 'critical', status: 'CrashLoopBackOff', workload: { kind: 'Deployment', name: 'web' } }, { namespace: 'a', name: 'job-1', terminal: true, tone: 'ok' }],
  network: { services: [{ namespace: 'a', name: 'web', type: 'ClusterIP', ports: [{ port: 80, protocol: 'TCP' }], endpoints: { ready: 0, total: 1 }, selector: { app: 'web' }, workloads: [] }], certificates: [] },
  storage: { pvcs: [{ key: 'a/data', namespace: 'a', name: 'data', phase: 'Bound', capacity: 1e9, usedBy: [] }] },
  wiring: { objects: [{ kind: 'secret', namespace: 'a', name: 's', users: ['Deployment/a/web'] }] },
  namespaces: [{ name: 'a', pods: 1, cpuReq: 0.1, memReq: 1e8, cpuUsage: 0.01, memUsage: 5e7 }],
  issues: [{ severity: 'warning', title: 'deployment a/web: x' }, { severity: 'warning', title: 'deployment b/other: y' }],
};

test('namespaceCounts: per-namespace totals and problems', () => {
  const c = namespaceCounts(raw, model).get('a');
  assert.deepEqual([c.workloads, c.badWorkloads, c.badPods, c.services, c.ingresses, c.pvcs, c.secrets, c.pdbs, c.quotas], [1, 1, 1, 1, 1, 1, 1, 1, 1]);
});

test('buildNamespaceDetail: objects grouped by kind, quotas, PSA, issues of this namespace only', () => {
  const d = buildNamespaceDetail('a', raw, model, { now: Date.parse('2026-02-01T00:00:00Z') });
  assert.equal(d.phase, 'Active');
  assert.deepEqual(d.podSecurity, { enforce: 'baseline' });
  assert.deepEqual([d.workloads.length, d.pods.length, d.terminalPods, d.services.length, d.ingresses[0].hosts[0], d.pvcs.length, d.config[0].kind], [1, 1, 1, 1, 'a.example.com', 1, 'Secret']);
  assert.equal(d.pdbs[0].blocks, true);
  const mem = d.quotas[0].rows.find((r) => r.key === 'requests.memory');
  assert.equal(mem.pct, 0.5);
  assert.deepEqual(d.issues.map((i) => i.title), ['deployment a/web: x']);
});
