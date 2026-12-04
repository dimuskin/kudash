import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildStorage } from '../src/storage.js';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const GiB = 2 ** 30;
const iso = (ago) => new Date(NOW - ago).toISOString();

const pv = (name, node, path, claim, { cap = '100Gi', phase = 'Bound', cls = 'local' } = {}) => ({
  metadata: { name, creationTimestamp: iso(10 * 86400_000) },
  spec: {
    capacity: { storage: cap },
    local: { path },
    storageClassName: cls,
    persistentVolumeReclaimPolicy: 'Retain',
    claimRef: claim ? { namespace: claim.split('/')[0], name: claim.split('/')[1] } : undefined,
    nodeAffinity: { required: { nodeSelectorTerms: [{ matchExpressions: [{ key: 'kubernetes.io/hostname', operator: 'In', values: [node] }] }] } },
  },
  status: { phase },
});
const pvc = (ns, name, volume, { phase = 'Bound', req = '100Gi', ago = 10 * 86400_000 } = {}) => ({
  metadata: { namespace: ns, name, creationTimestamp: iso(ago) },
  spec: { volumeName: volume, storageClassName: 'local', accessModes: ['ReadWriteOnce'], resources: { requests: { storage: req } } },
  status: { phase, capacity: phase === 'Bound' ? { storage: req } : undefined },
});
const podUsing = (ns, name, claim, node = 'w1') => ({ metadata: { namespace: ns, name }, spec: { nodeName: node, volumes: [{ name: 'd', persistentVolumeClaim: { claimName: claim } }] }, status: { phase: 'Running' } });
const stat = (ns, claim, value) => ({ labels: { namespace: ns, persistentvolumeclaim: claim }, value });

const nodes = [{ name: 'w1', role: 'worker', disks: [{ mount: '/', size: 60 * GiB, avail: 40 * GiB, usedPct: 33, device: '/dev/md1' }, { mount: '/mnt/disks/ssd0', size: 400 * GiB, avail: 40 * GiB, usedPct: 90, device: '/dev/md2' }, { mount: '/mnt/disks/hdd0', size: 4000 * GiB, avail: 3900 * GiB, usedPct: 2 }] }];

// a, b share /mnt/disks/ssd0 (90% full, growing); m is on the root fs; idle has no pod.
function raw(extra = {}) {
  const fs = (claim, used, size, growthPerDay) => [stat('app', claim, used), stat('app', claim, size), stat('app', claim, size - used), growthPerDay];
  const S = { a: fs('a', 360 * GiB, 400 * GiB, 5 * GiB), b: fs('b', 360 * GiB, 400 * GiB, 5 * GiB), m: fs('m', 20 * GiB, 60 * GiB, 0.001 * GiB) };
  return {
    persistentvolumes: { items: [pv('pv-a', 'w1', '/mnt/disks/ssd0/a', 'app/a'), pv('pv-b', 'w1', '/mnt/disks/ssd0/b', 'app/b'), pv('pv-m', 'w1', '/var/lib/m', 'app/m', { cap: '2Gi' }), pv('pv-old', 'w1', '/mnt/disks/hdd0', null, { phase: 'Released' }), ...(extra.pvs ?? [])] },
    persistentvolumeclaims: { items: [pvc('app', 'a', 'pv-a'), pvc('app', 'b', 'pv-b'), pvc('app', 'm', 'pv-m', { req: '2Gi' }), ...(extra.pvcs ?? [])] },
    storageclasses: { items: [{ metadata: { name: 'local' }, provisioner: 'kubernetes.io/no-provisioner', reclaimPolicy: 'Retain', volumeBindingMode: 'WaitForFirstConsumer' }] },
    pods: { items: [podUsing('app', 'a-0', 'a'), podUsing('app', 'b-0', 'b'), podUsing('app', 'm-0', 'm')] },
    prom: {
      pvcUsed: Object.values(S).map((x) => x[0]),
      pvcCapacity: Object.values(S).map((x) => x[1]),
      pvcAvail: Object.values(S).map((x) => x[2]),
      pvcGrowth7d: Object.entries(S).map(([k, x]) => stat('app', k, x[3] / 86400)),
    },
  };
}
const titles = (st) => st.issues.map((i) => `${i.severity}: ${i.title}`);

test('local PVs resolve to the filesystem they live on; directories on one disk share it', () => {
  const st = buildStorage(raw(), { nodes, now: NOW });
  const a = st.pvcs.find((v) => v.name === 'a');
  const m = st.pvcs.find((v) => v.name === 'm');
  assert.equal(a.mount, '/mnt/disks/ssd0');
  assert.deepEqual(a.sharedWith, ['app/b']);
  assert.equal(m.mount, '/', 'a directory under /var/lib lives on the root filesystem');
  assert.equal(m.exceedsDeclared, true, '20 GiB used on a "2Gi" PV');
  const hdd = st.disks[0].mounts.find((d) => d.mount === '/mnt/disks/hdd0');
  assert.deepEqual(hdd.pvs.map((p) => p.name), ['pv-old']);
});

test('fill and fill-up forecast are reported once per filesystem, not per PVC', () => {
  const st = buildStorage(raw(), { nodes, now: NOW, cfg: { pvcWarnPercent: 85, pvcFullDays: 14 } });
  const t = titles(st);
  assert.deepEqual(t.filter((x) => x.includes('/mnt/disks/ssd0')), ['warning: Volume w1:/mnt/disks/ssd0 90% full', 'warning: Volume w1:/mnt/disks/ssd0 fills up in ~8d']);
  assert.equal(st.pvcs.find((v) => v.name === 'a').daysToFull, 8);
  assert.equal(st.pvcs.find((v) => v.name === 'm').daysToFull, null, '1 MiB/day is flat, no forecast');
});

test('no fill forecast for a volume younger than two days (its growth is the initial fill)', () => {
  const r = raw();
  r.persistentvolumeclaims.items.find((c) => c.metadata.name === 'a').metadata.creationTimestamp = new Date(NOW - 3600_000).toISOString();
  const st = buildStorage(r, { nodes, now: NOW, cfg: { pvcWarnPercent: 85, pvcFullDays: 14 } });
  assert.equal(st.pvcs.find((v) => v.name === 'a').daysToFull, null);
  assert.ok(!titles(st).some((x) => x.includes('fills up')));
});

test('root-filesystem volumes, released PVs and unmounted claims are info', () => {
  const st = buildStorage(raw({ pvcs: [pvc('app', 'idle', 'pv-idle')], pvs: [pv('pv-idle', 'w1', '/mnt/disks/hdd0/idle', 'app/idle')] }), { nodes, now: NOW });
  const t = titles(st);
  assert.ok(t.includes('info: 1 volume(s) on nodes’ root filesystems'));
  assert.ok(t.includes('info: PV pv-old Released'));
  assert.ok(t.includes('info: PVC app/idle is not mounted by any pod'));
});

test('Pending past the threshold warns, but WaitForFirstConsumer with no pod is normal; Lost is critical', () => {
  const events = [
    { kind: 'PersistentVolumeClaim', namespace: 'app', name: 'waiting', reason: 'WaitForFirstConsumer', message: 'waiting for first consumer to be created before binding' },
    { kind: 'PersistentVolumeClaim', namespace: 'app', name: 'stuck', reason: 'ProvisioningFailed', message: 'no persistent volumes available for this claim' },
  ];
  const r = raw({ pvcs: [pvc('app', 'waiting', null, { phase: 'Pending', ago: 3600_000 }), pvc('app', 'stuck', null, { phase: 'Pending', ago: 3600_000 }), pvc('app', 'gone', 'pv-x', { phase: 'Lost' })] });
  r.pods.items.push(podUsing('app', 'stuck-0', 'stuck'));
  const t = titles(buildStorage(r, { nodes, events, now: NOW }));
  assert.ok(t.some((x) => x.startsWith('warning: PVC app/stuck Pending')));
  assert.ok(!t.some((x) => x.includes('app/waiting Pending')));
  assert.ok(t.includes('critical: PVC app/gone is Lost'));
});

test('without Prometheus: claims, volumes and classes still list, no fill', () => {
  const r = raw();
  delete r.prom;
  const st = buildStorage(r, { nodes, now: NOW });
  assert.equal(st.summary.promOn, false);
  assert.equal(st.pvcs.find((v) => v.name === 'a').fs, null);
  assert.equal(st.classes[0].pvcs, 3);
  assert.ok(!titles(st).some((x) => x.includes('full')));
});
