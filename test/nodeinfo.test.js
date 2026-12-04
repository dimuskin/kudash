import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildNodeInfo } from '../src/nodeinfo.js';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const rawPod = (ns, name, node, { labels = {}, volumes = [], owner = null, hostNetwork = false } = {}) => ({
  metadata: { namespace: ns, name, labels, ownerReferences: owner ? [{ kind: owner }] : [] },
  spec: { nodeName: node, volumes, hostNetwork, containers: [{ name: 'c' }] },
  status: { phase: 'Running' },
});
const pod = (ns, name, node, kind, wl, cpu = 0.1, mem = 1e8) => ({ namespace: ns, name, node, terminal: false, workload: { kind, name: wl }, cpu: { request: cpu }, mem: { request: mem } });

function setup() {
  const raw = {
    pods: {
      items: [
        rawPod('db', 'pg-0', 'n1', { labels: { app: 'pg' }, owner: 'StatefulSet' }),
        rawPod('app', 'web-1', 'n1', { labels: { app: 'web' }, volumes: [{ name: 'cfg', hostPath: { path: '/etc/kubernetes/azure.json' } }, { name: 'data', hostPath: { path: '/mnt/data' } }] }),
        rawPod('kube-system', 'proxy-x', 'n1', { owner: 'DaemonSet', hostNetwork: true }),
      ],
    },
    poddisruptionbudgets: { items: [{ metadata: { namespace: 'app', name: 'web' }, spec: { minAvailable: 1, selector: { matchLabels: { app: 'web' } } }, status: { expectedPods: 1, disruptionsAllowed: 0 } }] },
    leases: { items: [{ metadata: { name: 'n1' }, spec: { renewTime: new Date(NOW - 12_000).toISOString(), leaseDurationSeconds: 40 } }] },
    csinodes: { items: [{ metadata: { name: 'n1' }, spec: { drivers: [{ name: 'disk.csi.azure.com', allocatable: { count: 4 } }] } }] },
    version: { gitVersion: 'v1.35.2' },
  };
  const model = {
    nodes: [{ name: 'n1', role: 'pool-a' }, { name: 'n2', role: 'pool-a' }],
    pods: [pod('db', 'pg-0', 'n1', 'StatefulSet', 'pg', 0.5, 1e9), pod('app', 'web-1', 'n1', 'ReplicaSet', 'web'), pod('kube-system', 'proxy-x', 'n1', 'DaemonSet', 'proxy')],
    impact: {
      nodes: [
        {
          node: 'n1',
          daemonPods: 1,
          // a StatefulSet "stuck" for a failure, not for a drain
          stuck: [{ key: 'StatefulSet/db/pg', why: 'statefulset', pods: ['pg-0'], pvcs: [] }],
          down: [{ key: 'StatefulSet/db/pg', why: 'statefulset', untilReturn: true }, { key: 'Deployment/app/web', why: null, untilReturn: false }],
          lbs: [],
          controlPlane: [],
          reschedule: { pods: 1, need: { cpu: 0.1, mem: 1e8 }, free: { cpu: 0.4, mem: 4e9 }, targets: 1, fits: true },
        },
      ],
    },
    storage: { pvcs: [] },
  };
  return { raw, model };
}

test('drain: a blocking PDB wins; a StatefulSet moves (it is not pinned); system hostPaths are not "data"', () => {
  const { raw, model } = setup();
  const i = buildNodeInfo('n1', { metadata: { labels: { 'kubernetes.azure.com/node-image-version': 'AKSUbuntu-2404' } }, status: { nodeInfo: { kubeletVersion: 'v1.33.1' }, volumesAttached: [{}, {}] } }, raw, model, { now: NOW });
  assert.equal(i.drain.verdict, 'blocked');
  assert.deepEqual(i.drain.pdbs.map((p) => [p.key, p.pods]), [['app/web', ['web-1']]]);
  assert.deepEqual(i.drain.stuck, []);
  assert.deepEqual(i.drain.gaps, ['StatefulSet/db/pg', 'Deployment/app/web']);
  assert.deepEqual(i.drain.hostPathPods, [{ key: 'app/web-1', paths: ['/mnt/data'] }]);
  // room counts the StatefulSet pod too: 0.6 cores > 0.4 free
  assert.deepEqual([i.drain.reschedule.pods, i.drain.reschedule.fits], [2, false]);
  assert.equal(i.lives.hostNet.length, 1);
  assert.ok(i.lives.hostNet[0].daemon);
  assert.deepEqual([i.versions.skew, i.versions.image.label], [2, 'AKS node image']);
  assert.equal(i.heartbeat.renewedAgoMs, 12_000);
  assert.deepEqual([i.volumes.attached, i.volumes.limits[0].max], [2, 4]);
});

test('drain: a local volume pins its pod; evictions are counted from kubelet events on this node', () => {
  const { raw, model } = setup();
  raw.poddisruptionbudgets.items = [];
  model.impact.nodes[0].stuck = [{ key: 'StatefulSet/db/pg', why: 'local-pv', pods: ['pg-0'], pvcs: ['db/data-pg-0'] }];
  model.impact.nodes[0].down[0].why = 'local-pv';
  const events = [
    { kind: 'Pod', namespace: 'app', name: 'old-1', reason: 'Evicted', host: 'n1', count: 2, last: NOW - 3600_000 },
    { kind: 'Pod', namespace: 'app', name: 'other', reason: 'Evicted', host: 'n2', count: 1, last: NOW - 60_000 },
    { kind: 'Node', name: 'n1', reason: 'SystemOOM', count: 1, last: NOW - 7 * 3600_000 },
  ];
  const i = buildNodeInfo('n1', { status: {} }, raw, model, { events, now: NOW });
  assert.equal(i.drain.verdict, 'data');
  assert.deepEqual(i.drain.stuck.map((s) => [s.key, s.why]), [['StatefulSet/db/pg', 'local-pv']]);
  assert.deepEqual(i.drain.gaps, ['Deployment/app/web']);
  assert.equal(i.drain.reschedule.pods, 1);
  assert.deepEqual([i.trouble.evictions, i.trouble.evicted, i.trouble.oomKills], [2, ['app/old-1'], 0]);
});
