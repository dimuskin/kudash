import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildRelated, policyIssues, selectorMatches } from '../src/related.js';

test('selectorMatches: matchLabels and every matchExpressions operator', () => {
  const l = { app: 'api', tier: 'web' };
  assert.ok(selectorMatches({ matchLabels: { app: 'api' } }, l));
  assert.ok(!selectorMatches({ matchLabels: { app: 'db' } }, l));
  assert.ok(selectorMatches({ matchExpressions: [{ key: 'tier', operator: 'In', values: ['web', 'x'] }] }, l));
  assert.ok(!selectorMatches({ matchExpressions: [{ key: 'tier', operator: 'NotIn', values: ['web'] }] }, l));
  assert.ok(selectorMatches({ matchExpressions: [{ key: 'app', operator: 'Exists' }, { key: 'gone', operator: 'DoesNotExist' }] }, l));
  assert.ok(selectorMatches({}, l), 'empty selector = everything (NetworkPolicy podSelector: {})');
  assert.ok(!selectorMatches(undefined, l));
});

const pdb = (ns, name, sel, st, spec = { minAvailable: 1 }) => ({ metadata: { namespace: ns, name }, spec: { ...spec, selector: { matchLabels: sel } }, status: st });

test('PDBs that allow no disruption are one grouped warning; healthy ones are not reported', () => {
  const raw = {
    poddisruptionbudgets: {
      items: [
        pdb('a', 'one', { app: 'one' }, { expectedPods: 1, currentHealthy: 1, desiredHealthy: 1, disruptionsAllowed: 0 }),
        pdb('b', 'two', { app: 'two' }, { expectedPods: 1, currentHealthy: 1, desiredHealthy: 1, disruptionsAllowed: 0 }),
        pdb('c', 'ok', { app: 'ok' }, { expectedPods: 3, currentHealthy: 3, desiredHealthy: 2, disruptionsAllowed: 1 }),
        pdb('d', 'idle', { app: 'none' }, { expectedPods: 0, disruptionsAllowed: 0 }),
      ],
    },
  };
  const is = policyIssues(raw);
  assert.equal(is.length, 1);
  assert.equal(is[0].title, '2 PodDisruptionBudgets allow no disruption');
  assert.match(is[0].detail, /a\/one .*b\/two/);
  assert.match(is[0].hint, /All of them guard a single pod/);
});

test('buildRelated: services, ingress hosts, PVCs, config, HPA, PDB, NetworkPolicy, ServiceMonitor by template labels', () => {
  const key = 'Deployment/dev/api';
  const obj = { metadata: { namespace: 'dev', name: 'api' }, spec: { template: { metadata: { labels: { app: 'api' } } } } };
  const raw = {
    deployments: { items: [obj] },
    services: { items: [{ metadata: { namespace: 'dev', name: 'api', labels: { monitor: 'yes' } } }] },
    horizontalpodautoscalers: { items: [{ metadata: { namespace: 'dev', name: 'api' }, spec: { scaleTargetRef: { kind: 'Deployment', name: 'api' }, minReplicas: 2, maxReplicas: 4, metrics: [{ type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 70 } } }] }, status: { currentReplicas: 4, desiredReplicas: 4, currentMetrics: [{ type: 'Resource', resource: { name: 'cpu', current: { averageUtilization: 91 } } }] } }] },
    poddisruptionbudgets: { items: [pdb('dev', 'api', { app: 'api' }, { expectedPods: 2, currentHealthy: 2, desiredHealthy: 1, disruptionsAllowed: 1 }), pdb('dev', 'other', { app: 'other' }, {})] },
    networkpolicies: { items: [{ metadata: { namespace: 'dev', name: 'default-deny' }, spec: { podSelector: {}, policyTypes: ['Ingress'] } }, { metadata: { namespace: 'prod', name: 'x' }, spec: { podSelector: {} } }] },
    servicemonitors: { items: [{ metadata: { namespace: 'monitoring', name: 'apps' }, spec: { namespaceSelector: { any: true }, selector: { matchLabels: { monitor: 'yes' } }, endpoints: [{ port: 'metrics', interval: '30s' }] } }, { metadata: { namespace: 'monitoring', name: 'local' }, spec: { selector: { matchLabels: { monitor: 'yes' } } } }] },
  };
  const model = {
    network: {
      services: [{ key: 'dev/api', type: 'ClusterIP', ports: [{ port: 80, targetPort: 8080 }], endpoints: { ready: 2, total: 2 }, externalIPs: [], workloads: [key], ingresses: ['dev/api'] }],
      routes: [{ host: 'api.example.com', path: '/', ingress: 'dev/api', service: 'dev/api', lb: 'ingress/lb', state: 'ok' }],
      hosts: [{ host: 'api.example.com', lb: 'ingress/lb', tls: true, cert: null, access: 'open' }],
      lbs: [{ key: 'ingress/lb', externalIPs: ['1.2.3.4'], endpoints: { ready: 1, total: 1 } }],
      certificates: [],
    },
    storage: { pvcs: [{ key: 'dev/data', namespace: 'dev', name: 'data', phase: 'Bound', usedBy: [{ workload: key }] }, { key: 'dev/else', namespace: 'dev', name: 'else', phase: 'Bound', usedBy: [{ workload: 'Deployment/dev/x' }] }] },
    wiring: { workloads: [{ key, refs: [{ kind: 'secret', key: 'dev/api-secrets' }], sa: 'dev/api' }], objects: [{ kind: 'secret', key: 'dev/api-secrets', name: 'api-secrets', users: [key, 'Deployment/dev/worker'] }] },
    pods: [{ namespace: 'dev', name: 'api-1', node: 'n1', workload: { kind: 'Deployment', name: 'api' } }],
  };
  const r = buildRelated(key, obj, raw, model);
  assert.deepEqual(r.services.map((s) => s.key), ['dev/api']);
  assert.deepEqual(r.hosts.map((h) => h.host), ['api.example.com']);
  assert.deepEqual(r.lbs.map((l) => l.key), ['ingress/lb']);
  assert.deepEqual(r.pvcs.map((v) => v.key), ['dev/data']);
  assert.deepEqual(r.config.map((c) => [c.key, c.users]), [['dev/api-secrets', 2]]);
  assert.equal(r.hpas.length, 1);
  assert.deepEqual([r.hpas[0].atMax, r.hpas[0].tone, r.hpas[0].metrics[0].current, r.hpas[0].metrics[0].target], [true, 'info', '91%', '70%']);
  assert.deepEqual(r.pdbs.map((p) => [p.name, p.allowed, p.blocks]), [['api', 1, false]]);
  assert.deepEqual(r.netpols.map((n) => [n.name, n.podSelector, n.ingress.rules]), [['default-deny', 'all pods in namespace', 0]]);
  // "apps" selects any namespace; "local" only its own (monitoring), so not dev.
  assert.deepEqual(r.monitors.map((m) => m.key), ['monitoring/apps']);
  assert.deepEqual(r.nodes, ['n1']);
});

test('workloadBadges: risks first (1 replica, local PV, PDB blocks, OOM, no limits), then ING / PVC / HPA', async () => {
  const { workloadBadges } = await import('../src/related.js');
  const now = Date.parse('2026-12-01T12:00:00Z');
  const tpl = (labels, limits) => ({ metadata: { labels }, spec: { containers: [{ name: 'c', resources: limits ? { limits: { memory: '1Gi' } } : {} }] } });
  const raw = {
    deployments: { items: [{ metadata: { namespace: 'a', name: 'web' }, spec: { replicas: 1, template: tpl({ app: 'web' }, false) } }, { metadata: { namespace: 'a', name: 'api' }, spec: { replicas: 2, template: tpl({ app: 'api' }, true) } }] },
    statefulsets: { items: [{ metadata: { namespace: 'a', name: 'db' }, spec: { replicas: 2, template: tpl({ app: 'db' }, true) } }] },
    poddisruptionbudgets: { items: [{ metadata: { namespace: 'a', name: 'web' }, spec: { minAvailable: 1, selector: { matchLabels: { app: 'web' } } }, status: { expectedPods: 1, disruptionsAllowed: 0 } }] },
    horizontalpodautoscalers: { items: [{ metadata: { namespace: 'a', name: 'api' }, spec: { scaleTargetRef: { kind: 'Deployment', name: 'api' }, minReplicas: 2, maxReplicas: 6 } }] },
  };
  const workloads = [
    { kind: 'Deployment', namespace: 'a', name: 'web', desired: 1 },
    { kind: 'Deployment', namespace: 'a', name: 'api', desired: 2 },
    { kind: 'StatefulSet', namespace: 'a', name: 'db', desired: 2 },
  ];
  const pods = [{ namespace: 'a', name: 'web-1', workload: { kind: 'Deployment', name: 'web' }, lastTermination: { reason: 'OOMKilled', container: 'c', at: now - 3600_000 } }];
  const network = { services: [{ key: 'a/web', workloads: ['Deployment/a/web'] }], routes: [{ host: 'web.example.com', service: 'a/web' }] };
  const storage = { pvcs: [{ key: 'a/data-db-0', name: 'data-db-0', node: 'n1', usedBy: [{ workload: 'StatefulSet/a/db' }] }, { key: 'a/data-db-1', name: 'data-db-1', node: null, usedBy: [{ workload: 'StatefulSet/a/db' }] }] };
  const b = workloadBadges(raw, { workloads, pods, network, storage, now });
  const ids = (k) => b.get(k).map((x) => x.id);
  assert.deepEqual(ids('Deployment/a/web'), ['single', 'pdb', 'oom', 'nolimit', 'ing']);
  assert.deepEqual(ids('Deployment/a/api'), ['hpa']);
  assert.equal(b.get('Deployment/a/api')[0].label, 'HPA 2–6');
  assert.deepEqual(ids('StatefulSet/a/db'), ['localpv', 'pvc']);
});
