import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createEventStore, normalizeEvent } from '../src/events.js';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const ev = (uid, lastAgoMs, extra = {}) => ({
  metadata: { uid, namespace: 'default', name: `${uid}.x` },
  type: 'Warning',
  reason: 'BackOff',
  message: 'Back-off restarting failed container',
  involvedObject: { kind: 'Pod', namespace: 'default', name: 'p' },
  count: 3,
  firstTimestamp: iso(NOW - lastAgoMs - 60_000),
  lastTimestamp: iso(NOW - lastAgoMs),
  ...extra,
});

test('events outlive the API server: kept after they disappear from the list', () => {
  const s = createEventStore({ retentionHours: 6 });
  s.ingest({ items: [ev('a', 0), ev('b', 0)] }, NOW);
  s.ingest({ items: [ev('b', 0)] }, NOW + 60_000);
  assert.deepEqual(s.list().map((e) => e.uid).sort(), ['a', 'b']);
});

test('older than the retention is dropped; the cap keeps the newest', () => {
  const s = createEventStore({ retentionHours: 1, max: 100 });
  s.ingest({ items: [ev('old', 2 * 3600_000), ev('new', 0)] }, NOW);
  assert.deepEqual(s.list().map((e) => e.uid), ['new']);
  const capped = createEventStore({ retentionHours: 6, max: 100 });
  capped.ingest({ items: Array.from({ length: 150 }, (_, i) => ev(`e${i}`, i * 1000)) }, NOW);
  assert.equal(capped.size, 100);
  assert.equal(capped.list()[0].uid, 'e0');
});

test('events.k8s.io-style events (eventTime + series) are understood', () => {
  const e = normalizeEvent({ metadata: { uid: 'x' }, type: 'Normal', reason: 'Pulled', note: 'pulled', regarding: { kind: 'Pod', name: 'p', namespace: 'n' }, eventTime: iso(NOW - 5000), series: { count: 4, lastObservedTime: iso(NOW) } });
  assert.equal(e.count, 4);
  assert.equal(e.last, NOW);
  assert.equal(e.first, NOW - 5000);
  assert.equal(e.message, 'pulled');
  assert.equal(e.namespace, 'n');
});
