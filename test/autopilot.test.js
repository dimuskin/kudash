import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ADJUST_ANNOTATION, autopilotAdjustment, detectAutopilot, isBalloonPod } from '../src/autopilot.js';

const dep = (input, output) => ({ metadata: { annotations: { [ADJUST_ANNOTATION]: JSON.stringify({ input: { containers: input }, output: { containers: output }, modified: true }) } } });

test('autopilot: no requests → defaulted; changed requests → raised', () => {
  const d = autopilotAdjustment(dep([{ name: 'app' }], [{ name: 'app', requests: { cpu: '500m', memory: '2Gi' } }]));
  assert.deepEqual(d.defaulted, ['app']);
  assert.deepEqual(d.requests, [{ container: 'app', cpu: '500m', memory: '2Gi' }]);
  const r = autopilotAdjustment(dep([{ name: 'c', requests: { cpu: '100m', memory: '90Mi' } }], [{ name: 'c', requests: { cpu: '100m', memory: '103Mi' } }]));
  assert.deepEqual(r.defaulted, []);
  assert.equal(r.raised[0].to.memory, '103Mi');
  assert.equal(autopilotAdjustment({ metadata: {} }), null);
  assert.equal(autopilotAdjustment({ metadata: { annotations: { [ADJUST_ANNOTATION]: 'not json' } } }), null);
});

test('autopilot: detection by balloon pods, annotations or gk3- nodes', () => {
  const balloon = { metadata: { labels: { component: 'gke-system-balloon-pod' } } };
  assert.ok(isBalloonPod(balloon));
  assert.ok(detectAutopilot({ pods: { items: [balloon] } }));
  assert.ok(detectAutopilot({ deployments: { items: [dep([{ name: 'a' }], [{ name: 'a', requests: {} }])] } }));
  assert.ok(detectAutopilot({ nodes: { items: [{ metadata: { name: 'gk3-x-1' } }] } }));
  assert.ok(!detectAutopilot({ nodes: { items: [{ metadata: { name: 'gke-x-1' } }] }, pods: { items: [{ metadata: { labels: {} } }] } }));
});
