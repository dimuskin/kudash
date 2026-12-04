import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sanitizeResponse } from '../src/sanitize.js';
import { buildWiring, refsOf } from '../src/wiring.js';

const deploy = (ns, name, spec) => ({ metadata: { namespace: ns, name }, spec: { template: { spec } } });

test('refsOf: env, envFrom, volumes, projected and pull secrets; the automatic token volume is ignored', () => {
  const refs = refsOf(
    {
      containers: [
        {
          name: 'app',
          env: [
            { name: 'DB_PASSWORD', valueFrom: { secretKeyRef: { name: 'db', key: 'password' } } },
            { name: 'MODE', valueFrom: { configMapKeyRef: { name: 'app-config', key: 'mode' } } },
          ],
          envFrom: [{ secretRef: { name: 'app-secrets' } }],
        },
      ],
      volumes: [
        { name: 'tls', secret: { secretName: 'app-tls' } },
        { name: 'kube-api-access-x1', projected: { sources: [{ serviceAccountToken: {} }, { configMap: { name: 'kube-root-ca.crt' } }] } },
        { name: 'bundle', projected: { sources: [{ secret: { name: 'extra' } }] } },
      ],
      imagePullSecrets: [{ name: 'registry' }],
    },
    'app',
  );
  const got = Object.fromEntries([...refs.values()].map((r) => [`${r.kind}:${r.name}`, r.via.has('env') ? [...r.keys] : [...r.via]]));
  assert.deepEqual(got, {
    'secret:db': ['password'],
    'configMap:app-config': ['mode'],
    'secret:app-secrets': ['envFrom'],
    'secret:app-tls': ['volume'],
    'secret:extra': ['volume'],
    'secret:registry': ['imagePull'],
  });
});

function cluster() {
  return {
    deployments: {
      items: [
        deploy('dev', 'api', { serviceAccountName: 'api', containers: [{ name: 'c', envFrom: [{ secretRef: { name: 'api-secrets' } }] }] }),
        deploy('dev', 'worker', { containers: [{ name: 'c', envFrom: [{ secretRef: { name: 'worker-secrets' } }] }] }),
        deploy('prod', 'hive', { containers: [{ name: 'c', envFrom: [{ secretRef: { name: 'hive' } }] }] }),
      ],
    },
    serviceaccounts: { items: [{ metadata: { namespace: 'dev', name: 'api', annotations: { 'eks.amazonaws.com/role-arn': 'arn:aws:iam::1:role/api' } } }] },
    clustersecretstores: { items: [{ kind: 'ClusterSecretStore', metadata: { name: 'aws' }, spec: { provider: { aws: { service: 'ParameterStore', region: 'eu-north-1' } } }, status: { conditions: [{ type: 'Ready', status: 'True' }] } }] },
    externalsecrets: {
      items: [
        { metadata: { namespace: 'dev', name: 'api-secrets' }, spec: { secretStoreRef: { kind: 'ClusterSecretStore', name: 'aws' }, data: [{ secretKey: 'DB_HOST', remoteRef: { key: '/dev/rds/address' } }, { secretKey: 'TOKEN', remoteRef: { key: '/dev/api/token' } }] }, status: { conditions: [{ type: 'Ready', status: 'True' }] } },
        { metadata: { namespace: 'dev', name: 'worker-secrets' }, spec: { secretStoreRef: { kind: 'ClusterSecretStore', name: 'aws' }, data: [{ secretKey: 'DB_HOST', remoteRef: { key: '/dev/rds/address' } }] }, status: { conditions: [{ type: 'Ready', status: 'False', reason: 'SecretSyncedError', message: 'could not get secret data from provider' }] } },
      ],
    },
    // two akv2k8s entries writing two keys into one Secret
    akvsecrets: {
      items: [
        { metadata: { namespace: 'prod', name: 'id' }, spec: { vault: { name: 'kv', object: { name: 'client-id', type: 'secret' } }, output: { secret: { name: 'hive', dataKey: 'id' } } }, status: {} },
        { metadata: { namespace: 'prod', name: 'secret' }, spec: { vault: { name: 'kv', object: { name: 'client-secret', type: 'secret' } }, output: { secret: { name: 'hive', dataKey: 'secret' } } }, status: {} },
      ],
    },
  };
}

test('sources: ExternalSecret remote keys and store, akv2k8s entries merged per Secret, IRSA on the ServiceAccount', () => {
  const w = buildWiring(cluster(), {});
  const obj = (kind, key) => w.objects.find((o) => o.kind === kind && o.key === key);
  const api = obj('secret', 'dev/api-secrets');
  assert.equal(api.source.store, 'AWS ParameterStore eu-north-1');
  assert.deepEqual(api.source.items.map((i) => i.label), ['/dev/rds/address', '/dev/api/token']);
  assert.deepEqual(obj('secret', 'prod/hive').source.items.map((i) => i.label), ['kv/client-id', 'kv/client-secret']);
  assert.equal(obj('serviceAccount', 'dev/api').identity.label, 'IAM role api');
  // one remote key, two workloads (through two Secrets): the same item id
  const ids = (k) => obj('secret', k).source.items.map((i) => i.id);
  assert.ok(ids('dev/api-secrets').includes(ids('dev/worker-secrets')[0]));
});

test('an ExternalSecret that does not sync is a warning naming its users', () => {
  const w = buildWiring(cluster(), {});
  const t = w.issues.map((i) => `${i.severity}: ${i.title} | ${i.detail}`);
  assert.equal(t.length, 1);
  assert.match(t[0], /^warning: ExternalSecret for Secret dev\/worker-secrets is not synced \| could not get secret data from provider · from AWS ParameterStore eu-north-1 · used by dev\/worker/);
});

test('sanitize strips ExternalSecret templates and store provider settings (literal values can live there)', () => {
  const es = sanitizeResponse({ kind: 'ExternalSecret', metadata: { name: 'x' }, spec: { target: { name: 'x', template: { type: 'Opaque', data: { url: 'postgres://app:hunter2@db/app' } } }, data: [{ secretKey: 'K', remoteRef: { key: '/k' } }] } });
  assert.ok(!JSON.stringify(es).includes('hunter2'));
  assert.equal(es.spec.target.template.type, 'Opaque');
  const store = sanitizeResponse({ kind: 'ClusterSecretStore', metadata: { name: 'f' }, spec: { provider: { fake: { data: [{ key: '/x', value: 'hunter2' }] } } } });
  assert.ok(!JSON.stringify(store).includes('hunter2'));
});
