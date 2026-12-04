import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildNodeDetail, buildPodDetail, buildWorkloadDetail, envSource, probeText, volumeText } from '../src/detail.js';
import { sanitizeResponse } from '../src/sanitize.js';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const iso = (agoMs) => new Date(NOW - agoMs).toISOString();

test('probes are described in one line', () => {
  assert.equal(probeText({ httpGet: { path: '/healthz', port: 8080 }, periodSeconds: 15 }), 'HTTP GET :8080/healthz · every 15s, timeout 1s, fail after 3');
  assert.equal(probeText({ tcpSocket: { port: 5432 }, initialDelaySeconds: 5 }), 'TCP :5432 · delay 5s, every 10s, timeout 1s, fail after 3');
  assert.equal(probeText(undefined), null);
});

test('env sources name where a value comes from, never the value', () => {
  assert.equal(envSource({ name: 'A', valueHidden: true }), 'value (hidden)');
  assert.equal(envSource({ name: 'B', valueFrom: { secretKeyRef: { name: 'db', key: 'password' } } }), 'secret db/password');
  assert.equal(envSource({ name: 'C', valueFrom: { fieldRef: { fieldPath: 'status.podIP' } } }), 'field status.podIP');
  assert.equal(envSource({ name: 'D' }), 'empty');
});

test('volumes show their type and source name', () => {
  assert.deepEqual(volumeText({ name: 'data', persistentVolumeClaim: { claimName: 'pvc-1' } }), { name: 'data', type: 'persistentVolumeClaim', detail: 'pvc-1' });
  assert.deepEqual(volumeText({ name: 'tmp', emptyDir: {} }), { name: 'tmp', type: 'emptyDir', detail: 'node disk' });
  assert.deepEqual(volumeText({ name: 'cfg', secret: { secretName: 'app-config' } }), { name: 'cfg', type: 'secret', detail: 'app-config' });
});

test('pod detail joins spec, status and metrics per container; a sanitized pod stays sanitized', () => {
  const pod = sanitizeResponse({
    kind: 'Pod',
    metadata: { name: 'web-1', namespace: 'app', creationTimestamp: iso(3600_000) },
    spec: {
      nodeName: 'w1',
      initContainers: [{ name: 'migrate', image: 'app:1' }],
      containers: [{ name: 'web', image: 'app:1', env: [{ name: 'PASSWORD', value: 'hunter2' }], resources: { requests: { cpu: '100m', memory: '64Mi' }, limits: { memory: '128Mi' } }, readinessProbe: { httpGet: { path: '/', port: 80 } } }],
    },
    status: {
      phase: 'Running',
      initContainerStatuses: [{ name: 'migrate', state: { terminated: { exitCode: 0, reason: 'Completed', finishedAt: iso(3500_000) } }, restartCount: 0 }],
      containerStatuses: [{ name: 'web', ready: true, restartCount: 2, state: { running: { startedAt: iso(600_000) } }, lastState: { terminated: { reason: 'OOMKilled', exitCode: 137, finishedAt: iso(600_000) } } }],
    },
  });
  const d = buildPodDetail(pod, { usage: { containers: [{ name: 'web', usage: { cpu: '20m', memory: '100Mi' } }] }, now: NOW });
  const web = d.containers.find((c) => c.name === 'web');
  assert.equal(d.containers[0].name, 'migrate');
  assert.equal(d.containers[0].init, true);
  assert.equal(web.state.kind, 'running');
  assert.equal(web.restarts, 2);
  assert.equal(web.lastTermination.reason, 'OOMKilled');
  assert.equal(web.usage.mem, 100 * 2 ** 20);
  assert.equal(web.resources.memLim, 128 * 2 ** 20);
  assert.deepEqual(web.env, [{ name: 'PASSWORD', source: 'value (hidden)' }]);
  assert.ok(!JSON.stringify(d).includes('hunter2'));
});

test('node detail: requests against allocatable, largest images first', () => {
  const node = {
    metadata: { name: 'w1', creationTimestamp: iso(86400_000) },
    spec: { podCIDR: '10.42.0.0/24' },
    status: {
      capacity: { cpu: '4', memory: '8Gi', pods: '110' },
      allocatable: { cpu: '3800m', memory: '7Gi', pods: '110' },
      images: [{ names: ['a@sha256:1', 'a:1'], sizeBytes: 10 }, { names: ['b:2'], sizeBytes: 99 }],
    },
  };
  const pods = [{ namespace: 'n', name: 'p', status: 'Running', tone: 'ok', restarts: 0, cpu: { request: 1, limit: 2, usage: 0.5 }, mem: { request: 2 ** 30, limit: null, usage: 2 ** 29 }, workload: {}, ageMs: 1 }];
  const d = buildNodeDetail(node, { summary: { cpu: { usage: 0.7 }, mem: { usage: 2 ** 31 } }, pods, now: NOW });
  const cpu = d.resources.find((r) => r.resource === 'cpu');
  assert.equal(cpu.allocatable, 3.8);
  assert.equal(cpu.requests, 1);
  assert.equal(cpu.usage, 0.7);
  assert.deepEqual(d.images.map((i) => i.name), ['b:2', 'a:1']);
  assert.deepEqual(d.podCIDRs, ['10.42.0.0/24']);
});

test('deployment detail: rollout history newest first, current marked', () => {
  const dep = { metadata: { name: 'web', namespace: 'app', annotations: { 'deployment.kubernetes.io/revision': '3' } }, spec: { replicas: 2, template: { spec: { containers: [{ name: 'web', image: 'app:3' }] } } }, status: { readyReplicas: 2, updatedReplicas: 2, availableReplicas: 2 } };
  const rs = (rev, img, replicas) => ({ metadata: { name: `web-${rev}`, annotations: { 'deployment.kubernetes.io/revision': String(rev) }, creationTimestamp: iso(rev * 1000) }, spec: { replicas, template: { spec: { containers: [{ image: img }] } } }, status: { readyReplicas: replicas } });
  const d = buildWorkloadDetail(dep, { kind: 'Deployment', replicasets: [rs(1, 'app:1', 0), rs(3, 'app:3', 2), rs(2, 'app:2', 0)], now: NOW });
  assert.deepEqual(d.history.map((h) => h.revision), [3, 2, 1]);
  assert.equal(d.history[0].current, true);
  assert.deepEqual(d.history[0].images, ['app:3']);
  assert.match(d.strategy, /^RollingUpdate/);
});

test('cronjob detail lists its runs with result and duration', () => {
  const cj = { metadata: { name: 'backup', namespace: 'app' }, spec: { schedule: '0 3 * * *', jobTemplate: { spec: { template: { spec: { containers: [{ name: 'b', image: 'b:1' }] } } } } }, status: { lastScheduleTime: iso(3600_000) } };
  const job = (n, ago, ok) => ({ metadata: { name: n, creationTimestamp: iso(ago) }, status: { startTime: iso(ago), completionTime: ok ? iso(ago - 60_000) : undefined, conditions: [ok ? { type: 'Complete', status: 'True' } : { type: 'Failed', status: 'True', message: 'BackoffLimitExceeded', lastTransitionTime: iso(ago - 30_000) }] } });
  const d = buildWorkloadDetail(cj, { kind: 'CronJob', jobs: [job('backup-1', 90_000_000, true), job('backup-2', 3600_000, false)], now: NOW });
  assert.deepEqual(d.jobs.map((j) => [j.name, j.state]), [['backup-2', 'failed'], ['backup-1', 'succeeded']]);
  assert.equal(d.jobs[1].durationMs, 60_000);
  assert.equal(d.jobs[0].message, 'BackoffLimitExceeded');
  assert.equal(d.containers[0].image, 'b:1');
});
