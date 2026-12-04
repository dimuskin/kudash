import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MASK, maskArgs, maskString, sanitizeResponse } from '../src/sanitize.js';

const SECRET = 's3cr3t-Value-42';

function podWithSecrets() {
  return {
    kind: 'Pod',
    metadata: {
      name: 'app-1',
      namespace: 'default',
      managedFields: [{ manager: 'kubectl' }],
      annotations: {
        'kubectl.kubernetes.io/last-applied-configuration': `{"env":[{"name":"DB_PASSWORD","value":"${SECRET}"}]}`,
        'example.com/api-token': SECRET,
        'rke2.io/node-args': JSON.stringify(['agent', '--token', SECRET, '--node-ip', '10.0.0.1']),
        'checksum/config': 'abc123',
      },
    },
    spec: {
      initContainers: [{ name: 'init', command: ['sh', '-c', `export PASSWORD=${SECRET} && run`] }],
      containers: [
        {
          name: 'app',
          image: 'app:1',
          env: [
            { name: 'DB_PASSWORD', value: SECRET },
            { name: 'PLAIN', value: 'not-secret-but-still-hidden' },
            { name: 'FROM_SECRET', valueFrom: { secretKeyRef: { name: 'db', key: 'password' } } },
            { name: 'POD_NAME', valueFrom: { fieldRef: { fieldPath: 'metadata.name' } } },
          ],
          args: ['--db-password', SECRET, `--api-key=${SECRET}`, `--url=postgres://user:${SECRET}@db:5432/x`, '--port=8080'],
          livenessProbe: { exec: { command: ['check', `--token=${SECRET}`] } },
          readinessProbe: { httpGet: { path: '/ready', httpHeaders: [{ name: 'Authorization', value: `Bearer ${SECRET}` }] } },
          lifecycle: { preStop: { exec: { command: ['curl', '-H', `Authorization: Bearer ${SECRET}abcdef`] } } },
        },
      ],
    },
  };
}

test('no secret value survives anywhere in a sanitized pod', () => {
  const out = sanitizeResponse(podWithSecrets());
  const text = JSON.stringify(out);
  assert.ok(!text.includes(SECRET), `leaked: ${text}`);
  assert.ok(!text.includes('not-secret-but-still-hidden'), 'literal env values are never served');
});

test('references and harmless fields are kept', () => {
  const out = sanitizeResponse(podWithSecrets());
  const c = out.spec.containers[0];
  assert.deepEqual(c.env.map((e) => e.name), ['DB_PASSWORD', 'PLAIN', 'FROM_SECRET', 'POD_NAME']);
  assert.equal(c.env[0].valueHidden, true);
  assert.deepEqual(c.env[2].valueFrom, { secretKeyRef: { name: 'db', key: 'password' } });
  assert.ok(c.args.includes('--port=8080'));
  assert.equal(c.args[1], MASK);
  assert.equal(out.metadata.annotations['checksum/config'], 'abc123');
  assert.equal(out.metadata.managedFields, undefined);
  assert.equal(out.metadata.annotations['kubectl.kubernetes.io/last-applied-configuration'], undefined);
  assert.equal(out.metadata.annotations['example.com/api-token'], MASK);
  assert.deepEqual(JSON.parse(out.metadata.annotations['rke2.io/node-args']), ['agent', '--token', MASK, '--node-ip', '10.0.0.1']);
});

test('pod templates inside workloads and cronjobs are sanitized, list items get their kind', () => {
  const tmpl = () => ({ spec: { containers: [{ name: 'c', env: [{ name: 'X', value: SECRET }], args: [`--password=${SECRET}`] }] } });
  const list = {
    kind: 'DeploymentList',
    metadata: {},
    items: [{ metadata: { name: 'd' }, spec: { template: tmpl() } }],
  };
  const cron = { kind: 'CronJob', metadata: { name: 'c' }, spec: { jobTemplate: { spec: { template: tmpl() } } } };
  const out = sanitizeResponse(list);
  assert.equal(out.items[0].kind, 'Deployment');
  assert.ok(!JSON.stringify(out).includes(SECRET));
  assert.ok(!JSON.stringify(sanitizeResponse(cron)).includes(SECRET));
});

test('SHOW_ARGS=0 hides args and command entirely', () => {
  const out = sanitizeResponse(podWithSecrets(), { showArgs: false });
  assert.deepEqual(out.spec.containers[0].args, ['(hidden, SHOW_ARGS=0)']);
  assert.deepEqual(out.spec.initContainers[0].command, ['(hidden, SHOW_ARGS=0)']);
});

test('maskString / maskArgs leave ordinary arguments alone', () => {
  const plain = ['--port=8080', '--log-level', 'info', '--config.file=/etc/x.yaml', 'https://example.com/path'];
  assert.deepEqual(maskArgs(plain), plain);
  assert.equal(maskString('https://u:pw123@host/x'), `https://u:${MASK}@host/x`);
  assert.equal(maskString('secret_key: "abc def"'), `secret_key: ${MASK}`);
});
