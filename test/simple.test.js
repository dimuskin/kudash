import assert from 'node:assert/strict';
import { test } from 'node:test';

import { _test } from '../public/simple.js';

const { plain, problems } = _test;

test('simple mode: issues in plain words, grouped per affected thing, worst first', () => {
  assert.match(plain({ severity: 'critical', title: 'deployment shop/api: CrashLoopBackOff' }).what, /^api keeps crashing/);
  assert.match(plain({ severity: 'critical', title: 'deployment shop/api: CrashLoopBackOff' }).action, /kubectl -n shop logs deployment\/api --previous/);
  assert.match(plain({ severity: 'warning', title: 'shop/one-off-pod: ImagePullBackOff' }).what, /^Pod one-off-pod cannot start/);
  assert.match(plain({ severity: 'critical', title: 'Node n1 is NotReady' }).what, /Node n1 is not responding/);
  assert.match(plain({ severity: 'warning', title: 'shop.example.com: no ready endpoints behind shop/web' }).what, /Website shop.example.com is down/);
  // unknown → original title, nothing lost
  assert.equal(plain({ severity: 'warning', title: 'Something new', detail: 'd', hint: 'h' }).what, 'Something new');

  const d = {
    issues: [
      { severity: 'warning', title: 'deployment shop/api: Pending 7m' },
      { severity: 'critical', title: 'deployment shop/api: CrashLoopBackOff' },
      { severity: 'critical', title: 'deployment shop/api: no replicas available' },
      { severity: 'warning', title: 'a.example.com serves an older certificate than cert-manager issued' },
      { severity: 'warning', title: 'b.example.com serves an older certificate than cert-manager issued' },
      { severity: 'info', title: '3 pods without a memory limit' },
    ],
    alerts: [{ name: 'KubeQuotaExceeded', severity: 'critical', summary: 's' }, { name: 'CPUThrottlingHigh', severity: 'info' }],
  };
  const ps = problems(d);
  // one card for api (critical, two more findings as "also"), one for the certificates (2 sites), one for the critical alert; info dropped
  assert.deepEqual(ps.map((p) => [p.key, p.severity]), [['wl:shop/api', 'critical'], ['alert:KubeQuotaExceeded', 'critical'], ['oldcert', 'warning']]);
  assert.equal(ps[0].also.length, 2);
  assert.deepEqual(ps[2].items, ['a.example.com', 'b.example.com']);
});

test('simple mode: warning alerts are one card; a "known" mark holds until the problem changes', () => {
  const d = {
    issues: [{ severity: 'warning', title: 'Volume shop/data-db-0 91% full' }],
    alerts: [
      { name: 'KubeHpaMaxedOut', severity: 'warning', since: 2000 },
      { name: 'CPUThrottlingHigh', severity: 'warning', since: 1000 },
      { name: 'CPUThrottlingHigh', severity: 'warning', since: 3000 },
      { name: 'Watchdog', severity: 'none' },
    ],
  };
  const ps = problems(d);
  const w = ps.find((p) => p.key === 'alerts:warning');
  assert.deepEqual(w.items, ['CPUThrottlingHigh ×2', 'KubeHpaMaxedOut']);
  assert.equal(w.since, 1000);

  const { ackSig } = _test;
  const vol = ps.find((p) => p.key === 'volfull');
  const sig = ackSig(vol);
  // the percentage moves: still the same problem
  assert.equal(ackSig(problems({ issues: [{ severity: 'warning', title: 'Volume shop/data-db-0 93% full' }] })[0]), sig);
  // another volume joins, or it turns critical: a new problem
  assert.notEqual(ackSig(problems({ issues: [{ severity: 'warning', title: 'Volume shop/data-db-0 93% full' }, { severity: 'warning', title: 'Volume shop/data-db-1 90% full' }] })[0]), sig);
  assert.notEqual(ackSig(problems({ issues: [{ severity: 'critical', title: 'Volume shop/data-db-0 97% full' }] })[0]), sig);
});
