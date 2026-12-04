import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildModel, createSinceTracker, podStatus } from '../src/model.js';
import { parseQuantity } from '../src/units.js';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const iso = (agoMs) => new Date(NOW - agoMs).toISOString();
const MIN = 60_000;

function node(name, { role = 'worker', conditions = {}, unschedulable = false } = {}) {
  const base = { Ready: 'True', MemoryPressure: 'False', DiskPressure: 'False', PIDPressure: 'False', NetworkUnavailable: 'False', ...conditions };
  return {
    metadata: { name, creationTimestamp: iso(100 * 24 * 60 * MIN), labels: role === 'control-plane' ? { 'node-role.kubernetes.io/control-plane': 'true', 'node-role.kubernetes.io/etcd': 'true' } : {} },
    spec: { unschedulable },
    status: {
      addresses: [{ type: 'InternalIP', address: `10.0.0.${name.length}` }],
      allocatable: { cpu: '4', memory: '8Gi', pods: '110' },
      capacity: { cpu: '4', memory: '8Gi', pods: '110' },
      conditions: Object.entries(base).map(([type, status]) => ({ type, status, lastTransitionTime: iso(30 * MIN), message: `${type} ${status}` })),
      nodeInfo: { kubeletVersion: 'v1.36.6' },
    },
  };
}

function pod(name, { ns = 'app', node: nodeName = 'w1', phase = 'Running', ready = true, waiting, restarts = 0, lastTerm, owner = { kind: 'ReplicaSet', name: 'web-abc' }, created = 60 * MIN, scheduled, requests = { cpu: '100m', memory: '128Mi' }, limits = { memory: '256Mi' } } = {}) {
  return {
    metadata: { name, namespace: ns, uid: `uid-${name}`, creationTimestamp: iso(created), ownerReferences: owner ? [{ ...owner, controller: true }] : undefined },
    spec: { nodeName: phase === 'Pending' ? undefined : nodeName, containers: [{ name: 'c', image: 'img:1', resources: { requests, limits } }] },
    status: {
      phase,
      startTime: iso(created),
      conditions: [
        { type: 'Ready', status: ready ? 'True' : 'False', lastTransitionTime: iso(created) },
        { type: 'PodScheduled', status: scheduled === false ? 'False' : 'True', reason: scheduled === false ? 'Unschedulable' : undefined, message: scheduled === false ? '0/3 nodes are available: 3 Insufficient memory.' : undefined, lastTransitionTime: iso(created) },
      ],
      containerStatuses:
        phase === 'Pending'
          ? undefined
          : [{ name: 'c', ready, restartCount: restarts, state: waiting ? { waiting: { reason: waiting, message: `${waiting} msg` } } : { running: {} }, lastState: lastTerm ? { terminated: lastTerm } : {} }],
    },
  };
}

function raw(extra = {}) {
  return {
    nodes: { items: [node('cp1', { role: 'control-plane', conditions: { EtcdIsVoter: 'True' } }), node('w1'), node('w2')] },
    pods: { items: [pod('web-abc-1'), pod('web-abc-2', { node: 'w2' })] },
    replicasets: { items: [{ metadata: { name: 'web-abc', namespace: 'app', ownerReferences: [{ kind: 'Deployment', name: 'web', controller: true }] } }] },
    deployments: { items: [{ metadata: { name: 'web', namespace: 'app', creationTimestamp: iso(MIN * 600) }, spec: { replicas: 2 }, status: { readyReplicas: 2, updatedReplicas: 2, availableReplicas: 2 } }] },
    statefulsets: { items: [] },
    daemonsets: { items: [] },
    jobs: { items: [] },
    cronjobs: { items: [] },
    namespaces: { items: [{ metadata: { name: 'app' } }, { metadata: { name: 'kube-system' } }] },
    readyz: '[+]ping ok\n[+]etcd ok\nreadyz check passed\n',
    version: { gitVersion: 'v1.36.6' },
    ...extra,
  };
}
const titles = (m) => m.issues.map((i) => `${i.severity}: ${i.title}`);

test('a healthy cluster is green with no issues; distribution-specific node conditions are not problems', () => {
  const m = buildModel(raw(), { now: NOW });
  assert.equal(m.cluster.status, 'green');
  assert.deepEqual(titles(m), []);
  assert.equal(m.nodes[0].role, 'control-plane');
  assert.equal(m.nodes[0].conditions.find((c) => c.type === 'EtcdIsVoter').bad, false);
  assert.equal(m.pods[0].workload.kind, 'Deployment');
  assert.equal(m.pods[0].workload.name, 'web');
});

test('node NotReady is critical, pressure is a warning, cordon is info', () => {
  const r = raw({ nodes: { items: [node('w1', { conditions: { Ready: 'False' } }), node('w2', { conditions: { MemoryPressure: 'True' }, unschedulable: true })] } });
  const t = titles(buildModel(r, { now: NOW }));
  assert.ok(t.includes('critical: Node w1 is NotReady'));
  assert.ok(t.includes('warning: MemoryPressure on w2'));
  assert.ok(t.includes('info: w2 is cordoned'));
});

test('crash-looping pods of one deployment become one critical issue', () => {
  const r = raw({ pods: { items: [pod('web-abc-1', { ready: false, waiting: 'CrashLoopBackOff', restarts: 9 }), pod('web-abc-2', { ready: false, waiting: 'CrashLoopBackOff', restarts: 8 })] } });
  const m = buildModel(r, { now: NOW });
  const crit = m.issues.filter((i) => i.severity === 'critical');
  assert.equal(crit.length, 1);
  assert.match(crit[0].title, /deployment app\/web: CrashLoopBackOff/);
  assert.match(crit[0].detail, /^2 pods/);
  assert.equal(m.cluster.status, 'red');
});

test('a pod pending past POD_PENDING_MINUTES is a warning with the scheduler message; a fresh one is not', () => {
  const r = raw({ pods: { items: [pod('web-abc-1', { phase: 'Pending', scheduled: false, created: 20 * MIN }), pod('web-abc-2', { phase: 'Pending', scheduled: false, created: 1 * MIN })] } });
  const m = buildModel(r, { now: NOW, config: { podPendingMinutes: 5 } });
  const w = m.issues.filter((i) => i.title.includes('Pending'));
  assert.equal(w.length, 1);
  assert.match(w[0].detail, /Insufficient memory/);
});

test('OOMKilled in the last hour and memory near the limit are warnings', () => {
  const r = raw({
    pods: { items: [pod('web-abc-1', { restarts: 1, lastTerm: { reason: 'OOMKilled', exitCode: 137, finishedAt: iso(10 * MIN) } }), pod('web-abc-2')] },
    prom: { memoryVsLimit: [{ labels: { namespace: 'app', pod: 'web-abc-2', container: 'c' }, value: 0.95 }] },
  });
  const t = titles(buildModel(r, { now: NOW }));
  assert.ok(t.some((x) => /warning: deployment app\/web: OOMKilled/.test(x)));
  assert.ok(t.some((x) => /warning: deployment app\/web: memory at 95% of limit/.test(x)));
});

test('a deployment short of replicas warns only after ROLLOUT_STUCK_MINUTES', () => {
  const r = raw({ deployments: { items: [{ metadata: { name: 'web', namespace: 'app' }, spec: { replicas: 3 }, status: { readyReplicas: 2, updatedReplicas: 3, availableReplicas: 2 } }] } });
  const since = createSinceTracker();
  const first = buildModel(r, { now: NOW, since, config: { rolloutStuckMinutes: 10 } });
  since.endRound();
  assert.equal(first.workloads[0].tone, 'info');
  const later = buildModel(r, { now: NOW + 11 * MIN, since, config: { rolloutStuckMinutes: 10 } });
  assert.equal(later.workloads[0].tone, 'warning');
  assert.ok(titles(later).some((x) => x.startsWith('warning: deployment app/web')));
});

test('an OnDelete StatefulSet with a stale currentRevision but all pods updated is not rolling out', () => {
  const r = raw({ statefulsets: { items: [{ metadata: { name: 'es', namespace: 'elastic' }, spec: { replicas: 2, updateStrategy: { type: 'OnDelete' } }, status: { readyReplicas: 2, updatedReplicas: 2, currentRevision: 'es-1', updateRevision: 'es-2' } }] } });
  const m = buildModel(r, { now: NOW });
  assert.equal(m.workloads.find((w) => w.kind === 'StatefulSet').problem, null);
});

test('cronjob whose newest job failed is a warning', () => {
  const job = (name, startAgo, failed) => ({
    metadata: { name, namespace: 'app', creationTimestamp: iso(startAgo), ownerReferences: [{ kind: 'CronJob', name: 'backup', controller: true }] },
    spec: {},
    status: { startTime: iso(startAgo), conditions: [failed ? { type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded', lastTransitionTime: iso(startAgo - MIN) } : { type: 'Complete', status: 'True' }] },
  });
  const r = raw({ cronjobs: { items: [{ metadata: { name: 'backup', namespace: 'app' }, spec: { schedule: '0 * * * *' }, status: {} }] }, jobs: { items: [job('backup-1', 120 * MIN, false), job('backup-2', 60 * MIN, true)] } });
  const m = buildModel(r, { now: NOW });
  const cj = m.workloads.find((w) => w.kind === 'CronJob');
  assert.equal(cj.tone, 'warning');
  assert.equal(cj.lastJob.name, 'backup-2');
  assert.equal(m.workloads.filter((w) => w.kind === 'Job').length, 0, 'cron-owned jobs are not listed separately');
});

test('requests over the threshold of allocatable warn per node', () => {
  const big = { cpu: '3800m', memory: '1Gi' };
  const r = raw({ pods: { items: [pod('web-abc-1', { node: 'w1', requests: big })] } });
  const t = titles(buildModel(r, { now: NOW, config: { nodeRequestsWarnPercent: 90 } }));
  assert.ok(t.includes('warning: w1: CPU requests at 95% of allocatable'));
});

test('API server readyz failure is critical', () => {
  const t = titles(buildModel(raw({ readyz: '[+]ping ok\n[-]etcd failed: reason withheld\nreadyz check failed\n' }), { now: NOW }));
  assert.ok(t.includes('critical: API server not ready'));
});

test('restarts in the last hour come from Prometheus when present, else from own history', () => {
  const r = raw({ prom: { restarts1h: [{ labels: { namespace: 'app', pod: 'web-abc-1', container: 'c' }, value: 4.02 }] } });
  const m = buildModel(r, { now: NOW, config: { restartsWarn: 3 } });
  assert.equal(m.pods.find((p) => p.name === 'web-abc-1').restarts1h, 4);
  assert.ok(m.cluster.restartsExact);
  const own = buildModel(raw(), { now: NOW, restartsSince: () => [{ namespace: 'app', pod: 'web-abc-2', container: 'c', delta: 2, t: NOW - MIN }], historyCoveredMs: 10 * MIN });
  assert.equal(own.cluster.restarts1h, 2);
  assert.equal(own.cluster.restartsExact, false);
});

test('pod status follows kubectl: init errors, completed, not ready', () => {
  const p = pod('x');
  p.status.initContainerStatuses = [{ name: 'i', state: { waiting: { reason: 'CrashLoopBackOff' } } }];
  assert.deepEqual(podStatus(p, NOW), { text: 'Init:CrashLoopBackOff', tone: 'critical' });
  assert.equal(podStatus(pod('y', { phase: 'Succeeded' }), NOW).text, 'Completed');
  assert.deepEqual(podStatus(pod('z', { ready: false }), NOW), { text: 'NotReady', tone: 'warning' });
});

test('quantities parse to cores and bytes', () => {
  assert.equal(parseQuantity('250m'), 0.25);
  assert.equal(parseQuantity('2'), 2);
  assert.ok(Math.abs(parseQuantity('123456789n') - 0.123456789) < 1e-12);
  assert.equal(parseQuantity('1Gi'), 1024 ** 3);
  assert.equal(parseQuantity('500M'), 500e6);
  assert.equal(parseQuantity('12345Ki'), 12345 * 1024);
  assert.equal(parseQuantity('garbage'), null);
});
