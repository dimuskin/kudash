import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadConfig } from '../src/config.js';

function withEnv(env, fn) {
  const saved = {};
  for (const k of Object.keys(env)) {
    saved[k] = process.env[k];
    if (env[k] == null) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
const CLEAR = { POLL_SECONDS: null, SLOW_POLL_SECONDS: null, HISTORY_MINUTES: null, KUBE_URL: null, KUBERNETES_SERVICE_HOST: null, PROM_URL: null };

test('defaults: kubectl proxy, 20 / 60 s, no Prometheus', () => {
  const c = withEnv(CLEAR, loadConfig);
  assert.equal(c.kubeUrl, 'http://localhost:8001');
  assert.deepEqual([c.pollSeconds, c.slowPollSeconds], [20, 60]);
  assert.equal(c.promUrl, '');
  assert.equal(c.tokenFile, '');
});

test('gzip on and Simple mode off by default; both switchable', () => {
  const d = withEnv({ ...CLEAR, GZIP: null, SIMPLE_MODE: null }, loadConfig);
  assert.deepEqual([d.gzip, d.simpleMode], [true, false]);
  const c = withEnv({ ...CLEAR, GZIP: '0', SIMPLE_MODE: 'true' }, loadConfig);
  assert.deepEqual([c.gzip, c.simpleMode], [false, true]);
});

test('trailing slashes are dropped from URLs', () => {
  const c = withEnv({ ...CLEAR, KUBE_URL: 'http://localhost:8001/', PROM_URL: 'http://prom:9090//' }, loadConfig);
  assert.equal(c.kubeUrl, 'http://localhost:8001');
  assert.equal(c.promUrl, 'http://prom:9090');
});

test('bad values fail at startup with a clear message', () => {
  assert.throws(() => withEnv({ ...CLEAR, POLL_SECONDS: '1' }, loadConfig), /POLL_SECONDS must be between 5 and 600/);
  assert.throws(() => withEnv({ ...CLEAR, POLL_SECONDS: '20s' }, loadConfig), /must be an integer/);
  assert.throws(() => withEnv({ ...CLEAR, SLOW_POLL_SECONDS: '15' }, loadConfig), /SLOW_POLL_SECONDS \(15\) must be >= POLL_SECONDS/);
});
