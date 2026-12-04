import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hostNetworkMatcher, topN } from '../src/netcharts.js';

test('netcharts: hostNetwork pods are excluded by DaemonSet prefix or exact name', () => {
  const pods = [
    { metadata: { name: 'kube-proxy-abcde', ownerReferences: [{ kind: 'DaemonSet', name: 'kube-proxy' }] }, spec: { hostNetwork: true } },
    { metadata: { name: 'kube-proxy-fghij', ownerReferences: [{ kind: 'DaemonSet', name: 'kube-proxy' }] }, spec: { hostNetwork: true } },
    { metadata: { name: 'etcd-node.1' }, spec: { hostNetwork: true } },
    { metadata: { name: 'web-1' }, spec: {} },
  ];
  assert.equal(hostNetworkMatcher(pods), ',pod!~"kube-proxy-[a-z0-9]{5}|etcd-node\\\\.1"');
  assert.equal(hostNetworkMatcher([{ metadata: { name: 'x' }, spec: {} }]), '');
});

test('netcharts: topN keeps the biggest series by average and folds the rest into "other"', () => {
  const s = (ns, v) => ({ labels: { namespace: ns }, points: [{ t: 1, v }, { t: 2, v }] });
  const out = topN([s('a', 1), s('b', 5), s('c', 3), s('d', 2)], 2, (x) => x.labels.namespace);
  assert.deepEqual(out.map((x) => x.key), ['b', 'c', '2 other']);
  assert.deepEqual(out[2].points, [{ t: 1, v: 3 }, { t: 2, v: 3 }]);
  assert.equal(out[2].other, true);
});

test('netcharts: per-node traffic named by node, busiest 5 + other', async () => {
  const { buildNetCharts } = await import('../src/netcharts.js');
  const pts = (v) => [{ t: 1, v }, { t: 2, v }];
  const perNode = Array.from({ length: 7 }, (_, i) => ({ labels: { instance: `10.0.0.${i}:9100` }, points: pts(i + 1) }));
  const prom = {
    instant: async () => [],
    queryRange: async (expr) => (expr.startsWith('sum by (instance)') ? perNode : expr.startsWith('sum(rate(node_network_') ? [{ labels: {}, points: pts(1) }] : []),
  };
  const nodeByIp = new Map(perNode.map((_, i) => [`10.0.0.${i}`, `node-${i}`]));
  const c = await buildNetCharts(prom, { span: 3600, step: 60, rawPods: [], nodeByIp });
  assert.deepEqual(c.nodes.perNode.map((x) => x.key), ['node-6', 'node-5', 'node-4', 'node-3', 'node-2', '2 other']);
});
