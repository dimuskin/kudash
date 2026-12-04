import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildImpact } from '../src/impact.js';

const node = (name, role = 'worker', cpu = 4, mem = 8 * 2 ** 30) => ({ name, role, ready: true, unschedulable: false, cpu: { allocatable: cpu, requests: 0 }, mem: { allocatable: mem, requests: 0 } });
const pod = (ns, name, kind, wl, nodeName, { tone = 'ok', cpu = 0.5, mem = 2 ** 30 } = {}) => ({ namespace: ns, name, node: nodeName, tone, terminal: false, workload: { kind, name: wl }, cpu: { request: cpu }, mem: { request: mem } });

const nodes = [node('cp1', 'control-plane'), node('cp2', 'control-plane'), node('cp3', 'control-plane'), node('w1'), node('w2')];
const pods = [
  // control plane static pods
  ...['cp1', 'cp2', 'cp3'].flatMap((n) => [pod('kube-system', `etcd-${n}`, 'Static', `etcd-${n}`, n), pod('kube-system', `kube-apiserver-${n}`, 'Static', `kube-apiserver-${n}`, n)]),
  // ingress controller DaemonSet on control plane behind an LB
  ...['cp1', 'cp2', 'cp3'].map((n) => pod('ingress', `traefik-${n}`, 'DaemonSet', 'traefik', n)),
  // web: 2 replicas spread; api: 1 replica on w1; db: StatefulSet on w1; es: StatefulSet with a local PV on w2
  pod('app', 'web-a', 'Deployment', 'web', 'w1'),
  pod('app', 'web-b', 'Deployment', 'web', 'w2'),
  pod('app', 'api-a', 'Deployment', 'api', 'w1'),
  pod('app', 'db-0', 'StatefulSet', 'db', 'w1'),
  pod('app', 'es-0', 'StatefulSet', 'es', 'w2'),
  pod('app', 'es-1', 'StatefulSet', 'es', 'w2'),
];
const network = {
  lbs: [{ key: 'ingress/lb', name: 'lb', lb: { name: 'cloud-lb' }, endpoints: { nodes: ['cp1', 'cp2', 'cp3'] }, hosts: ['api.example.com', 'web.example.com'] }],
  services: [
    { key: 'app/web', type: 'ClusterIP', endpoints: { ready: 2, nodes: ['w1', 'w2'] }, workloads: ['Deployment/app/web'] },
    { key: 'app/api', type: 'ClusterIP', endpoints: { ready: 1, nodes: ['w1'] }, workloads: ['Deployment/app/api'] },
    { key: 'app/db', type: 'ClusterIP', endpoints: { ready: 1, nodes: ['w1'] }, workloads: ['StatefulSet/app/db'] },
  ],
  hosts: [
    { host: 'web.example.com', lb: 'ingress/lb', services: ['app/web'] },
    { host: 'api.example.com', lb: 'ingress/lb', services: ['app/api'] },
    { host: 'db.example.com', lb: 'ingress/lb', services: ['app/db'] },
  ],
};
const storage = { pvcs: [{ key: 'app/data-es-0', namespace: 'app', node: 'w2', mount: '/mnt/disks/hdd0', usedBy: [{ pod: 'es-0' }, { pod: 'es-1' }] }] };
const workloads = [];
const at = (name) => buildImpact({ nodes, pods, workloads, network, storage }).nodes.find((n) => n.node === name);

test('a control-plane node: etcd keeps quorum, the LB keeps 2 of 3 endpoints — degraded, not down', () => {
  const n = at('cp1');
  assert.deepEqual(n.controlPlane.find((c) => c.component === 'etcd'), { component: 'etcd', total: 3, remaining: 2, quorum: 2, ok: true });
  assert.deepEqual(n.lbs.map((l) => [l.key, l.total, l.down]), [['ingress/lb', 3, false]]);
  assert.deepEqual(n.down, []);
  assert.equal(n.tone, 'info');
});

test('w1: a single-replica Deployment is a short gap, a StatefulSet stays down until the node returns', () => {
  const n = at('w1');
  const api = n.down.find((d) => d.key === 'Deployment/app/api');
  const db = n.down.find((d) => d.key === 'StatefulSet/app/db');
  assert.equal(api.untilReturn, false);
  assert.deepEqual([db.untilReturn, db.why], [true, 'statefulset']);
  assert.deepEqual(n.degraded.map((d) => d.key), ['Deployment/app/web']);
  assert.deepEqual(n.hostsDown, [{ host: 'api.example.com', untilReturn: false }, { host: 'db.example.com', untilReturn: true }]);
  assert.equal(n.tone, 'critical');
  // Only the Deployment pods move: web-a and api-a.
  assert.equal(n.reschedule.pods, 2);
  assert.equal(n.reschedule.fits, true);
});

test('w2: pods on a local PV are stuck; all replicas on one node take the workload down', () => {
  const n = at('w2');
  const es = n.down.find((d) => d.key === 'StatefulSet/app/es');
  assert.deepEqual([es.untilReturn, es.why, es.lost], [true, 'local-pv', 2]);
  assert.deepEqual(n.stuck.find((s) => s.key === 'StatefulSet/app/es').pvcs, ['app/data-es-0']);
  const all = buildImpact({ nodes, pods, workloads, network, storage });
  assert.deepEqual(all.sameNode.map((x) => [x.key, x.nodes[0], x.replicas]), [['StatefulSet/app/es', 'w2', 2]]);
});

test('losing two of three etcd members would break quorum (checked through a 2-member setup)', () => {
  const two = pods.filter((p) => !(p.name.startsWith('etcd-') && p.node === 'cp3'));
  const n = buildImpact({ nodes, pods: two, workloads, network, storage }).nodes.find((x) => x.node === 'cp1');
  assert.deepEqual(n.controlPlane.find((c) => c.component === 'etcd'), { component: 'etcd', total: 2, remaining: 1, quorum: 2, ok: false });
  assert.equal(n.tone, 'critical');
});

test('no room elsewhere is a warning even when nothing is pinned', () => {
  const big = [pod('app', 'big-a', 'Deployment', 'big', 'w1', { cpu: 3.9 }), pod('app', 'big-b', 'Deployment', 'big', 'w2', { cpu: 3.9 })];
  const full = [node('w1'), { ...node('w2'), cpu: { allocatable: 4, requests: 3.9 } }];
  const n = buildImpact({ nodes: full, pods: big, workloads, network: null, storage: null }).nodes.find((x) => x.node === 'w1');
  assert.equal(n.reschedule.fits, false);
  assert.equal(n.tone, 'warning');
});

test('an LB whose only endpoints are a Deployment on the node: hosts down for minutes, not until it returns', () => {
  const ps = [pod('ingress', 'nginx-a', 'Deployment', 'nginx', 'w1'), pod('ingress', 'nginx-b', 'Deployment', 'nginx', 'w1')];
  const net = {
    lbs: [{ key: 'ingress/nginx-lb', name: 'nginx-lb', endpoints: { nodes: ['w1'] }, controllers: ['Deployment/ingress/nginx'], hosts: ['a.example.com'] }],
    services: [],
    hosts: [{ host: 'a.example.com', lb: 'ingress/nginx-lb', services: [] }],
  };
  const n = buildImpact({ nodes, pods: ps, workloads, network: net, storage: null }).nodes.find((x) => x.node === 'w1');
  assert.deepEqual(n.lbs.map((l) => [l.down, l.untilReturn]), [[true, false]]);
  assert.deepEqual(n.hostsDown, [{ host: 'a.example.com', untilReturn: false }]);
  assert.equal(n.tone, 'warning');
  const ds = { ...net, lbs: [{ ...net.lbs[0], controllers: ['DaemonSet/ingress/nginx'] }] };
  assert.deepEqual(buildImpact({ nodes, pods: ps, workloads, network: ds, storage: null }).nodes.find((x) => x.node === 'w1').hostsDown, [{ host: 'a.example.com', untilReturn: true }]);
});
