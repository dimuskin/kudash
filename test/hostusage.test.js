import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hints, hostUsage } from '../src/hostusage.js';

test('host usage hints: a busy encrypted tunnel, busy disks; quiet node says nothing', () => {
  const h = hints({ softirq: 0.8, system: 0.9, iowait: 0.6 }, [
    { device: 'enp8s0', rx: 6e6, tx: 93e6, tunnel: false },
    { device: 'wg0', rx: 6e6, tx: 90e6, tunnel: true },
  ], [{ device: 'md127', busy: 0.36 }]);
  assert.equal(h.length, 2);
  assert.match(h[0], /90 MB\/s out .* wg0 tunnel/);
  assert.match(h[1], /iowait 0\.60/);
  // a little iowait and moderately busy disks: no disk line
  assert.equal(hints({ softirq: 0.1, system: 0.1, iowait: 0.38 }, [], [{ device: 'sda', busy: 0.36 }]).length, 0);
  assert.deepEqual(hints({ softirq: 0.05, system: 0.1, iowait: 0.01 }, [{ device: 'eth0', rx: 1e5, tx: 1e5, tunnel: false }], []), []);
});

test('host usage: outside pods = busy CPU (not idle / iowait / steal) minus pods', async () => {
  const answers = {
    'sum by (mode)': [{ labels: { mode: 'idle' }, value: 9 }, { labels: { mode: 'iowait' }, value: 0.4 }, { labels: { mode: 'user' }, value: 0.6 }, { labels: { mode: 'system' }, value: 0.9 }, { labels: { mode: 'softirq' }, value: 0.8 }],
    'sum(rate(container_cpu': [{ labels: {}, value: 0.8 }],
    count: [{ labels: {}, value: 12 }],
  };
  const prom = {
    instant: async (e) => Object.entries(answers).find(([k]) => e.startsWith(k))?.[1] ?? [],
    queryRange: async () => [],
  };
  const x = await hostUsage(prom, { name: 'n1', ip: '10.0.0.1', reEscape: (s) => s, q: (s) => s, span: 3600, step: 60 });
  assert.equal(x.cores, 12);
  assert.equal(Number(x.busy.toFixed(2)), 2.3);
  assert.equal(Number(x.outside.toFixed(2)), 1.5);
  assert.equal(Number(x.kernel.toFixed(2)), 1.7);
});
