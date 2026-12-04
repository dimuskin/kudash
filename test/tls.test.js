import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildNetwork } from '../src/network.js';
import { summarizeCert, tlsTargets } from '../src/tlsprobe.js';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const DAY = 86400_000;
const peer = (cn, sans, days, { issuerO = "Let's Encrypt", issuerCN = 'R12' } = {}) => ({
  subject: { CN: cn },
  issuer: { O: issuerO, CN: issuerCN },
  subjectaltname: sans.map((x) => `DNS:${x}`).join(', '),
  valid_from: new Date(NOW - 30 * DAY).toUTCString(),
  valid_to: new Date(NOW + days * DAY).toUTCString(),
  fingerprint256: `FP:${cn}:${days}`,
});

test('summarizeCert: days left, SAN, wildcard name match, mismatch, trust', () => {
  const ok = summarizeCert(peer('*.example.com', ['*.example.com', 'example.com'], 40), { host: 'www.example.com', authorized: true, now: NOW });
  assert.equal(Math.round(ok.daysLeft), 40);
  assert.deepEqual([ok.hostnameOk, ok.chainOk, ok.issuer], [true, true, "Let's Encrypt · R12"]);
  const fake = summarizeCert(peer('Kubernetes Ingress Controller Fake Certificate', ['ingress.local'], 364, { issuerO: 'Acme Co', issuerCN: 'Kubernetes Ingress Controller Fake Certificate' }), { host: 'app.example.com', authorized: false, authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT', now: NOW });
  assert.equal(fake.hostnameOk, false);
  assert.equal(fake.chainOk, false);
  assert.equal(fake.chainError, 'DEPTH_ZERO_SELF_SIGNED_CERT');
  // An expired certificate is reported by its date, not as an untrusted chain.
  const expired = summarizeCert(peer('a.example.com', ['a.example.com'], -3), { host: 'a.example.com', authorized: false, authorizationError: 'CERT_HAS_EXPIRED', now: NOW });
  assert.equal(expired.chainOk, true);
  assert.ok(expired.daysLeft < 0);
});

// Two LBs: "prod" serves the hosts per DNS; "old" is only in ingress status.
const lbSvc = (name, ip, node) => ({ metadata: { namespace: 'ingress', name }, spec: { type: 'LoadBalancer', selector: { app: name } }, status: { loadBalancer: { ingress: [{ ip }] } } });
const slice = (svc, pod, node) => ({ metadata: { namespace: 'ingress', labels: { 'kubernetes.io/service-name': svc } }, endpoints: [{ addresses: ['10.1.1.1'], conditions: { ready: true }, nodeName: node, targetRef: { kind: 'Pod', namespace: 'ingress', name: pod } }] });
const ing = (ns, name, host, secret, statusIP) => ({
  metadata: { namespace: ns, name },
  spec: { tls: [{ hosts: [host], secretName: secret }], rules: [{ host, http: { paths: [{ path: '/', backend: { service: { name: 'web', port: { number: 80 } } } }] } }] },
  status: { loadBalancer: { ingress: [{ ip: statusIP }] } },
});
function raw(tls) {
  return {
    services: { items: [lbSvc('prod', '20.0.0.83'), lbSvc('old', '20.0.0.71'), { metadata: { namespace: 'a', name: 'web' }, spec: { selector: { app: 'web' }, ports: [{ port: 80 }] } }, { metadata: { namespace: 'b', name: 'web' }, spec: { selector: { app: 'web' }, ports: [{ port: 80 }] } }] },
    endpointslices: { items: [slice('prod', 'nginx-1', 'n1'), slice('old', 'nginx-old-1', 'n2')] },
    pods: { items: [] },
    ingresses: { items: [ing('a', 'site', 'www.example.com', 'wildcard', '20.0.0.71'), ing('b', 'app', 'app.example.com', 'wildcard', '20.0.0.71'), ing('c', 'mgr', 'mgr.example.com', 'mgr-tls', '20.0.0.83')] },
    certificates: { items: [{ metadata: { namespace: 'c', name: 'mgr-tls' }, spec: { secretName: 'mgr-tls', dnsNames: ['mgr.example.com'] }, status: { notAfter: new Date(NOW + 5 * DAY).toISOString(), conditions: [{ type: 'Ready', status: 'True' }] } }] },
    akvsecrets: {
      items: [
        { metadata: { namespace: 'a', name: 'wildcard' }, spec: { vault: { name: 'certs', object: { name: 'example-wildcard', type: 'certificate' } }, output: { secret: { name: 'wildcard', type: 'kubernetes.io/tls' } } }, status: { lastAzureUpdate: new Date(NOW - 600_000).toISOString() } },
        { metadata: { namespace: 'b', name: 'wildcard' }, spec: { vault: { name: 'certs', object: { name: 'example-wildcard', type: 'certificate' } }, output: { secret: { name: 'wildcard', type: 'kubernetes.io/tls' } } }, status: {} },
        // a password synced by akv2k8s: must not show up anywhere
        { metadata: { namespace: 'a', name: 'db-password' }, spec: { vault: { name: 'app-vault', object: { name: 'db-password', type: 'secret' } }, output: { secret: { name: 'db-password' } } }, status: {} },
      ],
    },
    tls,
  };
}
const dns = { 'www.example.com': { ips: ['20.0.0.83'] }, 'app.example.com': { ips: ['20.0.0.83'] }, 'mgr.example.com': { ips: ['20.0.0.83'] } };

test('probe targets follow DNS, not a stale ingress status', () => {
  const net = buildNetwork(raw(null), { dns, now: NOW });
  assert.deepEqual(tlsTargets(net).map((t) => [t.host, t.ip]), [
    ['app.example.com', '20.0.0.83'],
    ['mgr.example.com', '20.0.0.83'],
    ['www.example.com', '20.0.0.83'],
  ]);
});

test('sources: cert-manager, akv2k8s (Key Vault); other akv2k8s secrets stay invisible', () => {
  const net = buildNetwork(raw(null), { dns, now: NOW });
  const by = Object.fromEntries(net.hosts.map((x) => [x.host, x.tlsSource]));
  assert.deepEqual(by['www.example.com'], { kind: 'akv2k8s', vault: 'certs', object: 'example-wildcard', synced: NOW - 600_000 });
  assert.equal(by['mgr.example.com'].kind, 'cert-manager');
  assert.ok(!JSON.stringify(net).includes('db-password'));
});

test('one issue per served certificate: a wildcard expiring covers all its hosts; cert-manager expiry is not repeated', () => {
  const wild = { ok: true, ...summarizeCert(peer('*.example.com', ['*.example.com'], 6), { host: 'www.example.com', authorized: true, now: NOW }), ip: '20.0.0.83' };
  const mgr = { ok: true, ...summarizeCert(peer('mgr.example.com', ['mgr.example.com'], 5), { host: 'mgr.example.com', authorized: true, now: NOW }), ip: '20.0.0.83' };
  const net = buildNetwork(raw({ 'www.example.com': wild, 'app.example.com': wild, 'mgr.example.com': mgr }), { dns, now: NOW, certWarnDays: 14 });
  const served = net.issues.filter((i) => i.title.startsWith('Served certificate'));
  assert.equal(served.length, 1);
  assert.match(served[0].title, /\*\.example\.com expires in 6d/);
  assert.match(served[0].detail, /app\.example\.com, www\.example\.com · from Key Vault certs\/example-wildcard/);
  // mgr: cert-manager reports it (5d), the served one is the same → no second line
  assert.deepEqual(net.issues.filter((i) => /ertificate/.test(i.title) && /mgr/.test(i.title)).map((i) => i.title), ['Certificate c/mgr-tls expires in 5d']);
});

test('a fake / self-signed certificate and a name mismatch are flagged', () => {
  const fake = { ok: true, ...summarizeCert(peer('Kubernetes Ingress Controller Fake Certificate', ['ingress.local'], 364, { issuerO: 'Acme Co' }), { host: 'www.example.com', authorized: false, authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT', now: NOW }), ip: '20.0.0.83' };
  const net = buildNetwork(raw({ 'www.example.com': fake }), { dns, now: NOW });
  const t = net.issues.map((i) => `${i.severity}: ${i.title}`);
  assert.ok(t.includes('warning: Certificate Kubernetes Ingress Controller Fake Certificate does not cover www.example.com'));
  assert.ok(t.includes('warning: Certificate Kubernetes Ingress Controller Fake Certificate is not trusted'));
});

test('a failed handshake is info, grouped', () => {
  const net = buildNetwork(raw({ 'www.example.com': { ok: false, error: 'ECONNREFUSED', ip: '20.0.0.83' }, 'app.example.com': { ok: false, error: 'timeout after 5000ms', ip: '20.0.0.83' } }), { dns, now: NOW });
  const f = net.issues.filter((i) => i.title.startsWith('TLS check failed'));
  assert.equal(f.length, 1);
  assert.match(f[0].title, /2 host/);
});
