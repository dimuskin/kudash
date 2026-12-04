import assert from 'node:assert/strict';
import { test } from 'node:test';

import { assembleClusterCharts, clusterQueries } from '../src/clustercharts.js';

const pts = (...vs) => vs.map((v, i) => ({ t: i * 60_000, v }));
const row = (labels, ...vs) => ({ labels, points: pts(...vs) });

test('queries use the given windows and count requests of live pods only', () => {
  const q = clusterQueries('480s', '120s');
  assert.match(q.cpuUsed, /\[480s\]/);
  assert.match(q.restarts, /increase\(kube_pod_container_status_restarts_total\[120s\]\)/);
  assert.match(q.cpuReq, /phase=~"Pending\|Running"/);
  assert.match(q.memAlloc, /resource="memory"/);
});

test('busiest nodes by average, named by IP, the rest summed as other', () => {
  const nodeByIp = new Map([['10.0.0.1', 'a'], ['10.0.0.2', 'b'], ['10.0.0.3', 'c'], ['10.0.0.4', 'd'], ['10.0.0.5', 'e']]);
  const c = assembleClusterCharts(
    {
      nodeCpu: [
        row({ instance: '10.0.0.1:9100' }, 1, 1),
        row({ instance: '10.0.0.2:9100' }, 5, 5),
        row({ instance: '10.0.0.3:9100' }, 3, 3),
        row({ instance: '10.0.0.4:9100' }, 0.5, 0.5),
        row({ instance: '10.0.0.5:9100' }, 0.25, 0.75),
      ],
    },
    { nodeByIp },
  );
  assert.deepEqual(c.nodes.map((n) => n.label), ['b', 'c', 'a', 'other 2']);
  assert.deepEqual(c.nodes[3].values.map((p) => p.v), [0.75, 1.25]);
});

test('missing queries leave their lines out instead of failing; restarts are rounded', () => {
  const c = assembleClusterCharts({ cpuUsed: [row({}, 1, 2)], restarts: [row({}, 0.4, 2.6)], pending: [] });
  assert.deepEqual(c.cpu.map((s) => s.key), ['used']);
  assert.deepEqual(c.mem, []);
  assert.deepEqual(c.pods.find((s) => s.key === 'restarts').values.map((p) => p.v), [0, 3]);
  assert.deepEqual(c.pods.find((s) => s.key === 'pending').values, [], 'an empty result is an empty line, not an error');
});

test('clustercharts: node network in / out, physical interfaces only', async () => {
  const { clusterQueries, assembleClusterCharts } = await import('../src/clustercharts.js');
  const q = clusterQueries('120s', '120s');
  assert.match(q.netRx, /node_network_receive_bytes_total{device!~".*wg.*.*"}/);
  assert.match(q.netTx, /node_network_transmit_bytes_total/);
  const pts = [{ t: 1, v: 5 }];
  const c = assembleClusterCharts({ netRx: [{ labels: {}, points: pts }], netTx: [{ labels: {}, points: pts }] });
  assert.deepEqual(c.net.map((s) => s.key), ['rx', 'tx']);
  assert.deepEqual(assembleClusterCharts({}).net, []);
});
