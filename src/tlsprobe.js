import tls from 'node:tls';

// What certificate does a client actually get for an ingress host? A TLS
// handshake to this cluster's load balancer with SNI = host, the way a browser
// would — it covers every source of certificates (cert-manager, akv2k8s /
// Key Vault, uploaded by hand) without reading a single Secret.
//
// rejectUnauthorized is off so an expired or self-signed certificate can still
// be inspected; whether the chain verifies is reported separately.

/** Pure: a peer certificate (tls getPeerCertificate) → what the dashboard shows. */
export function summarizeCert(cert, { host, authorized, authorizationError, now = Date.now() } = {}) {
  if (!cert || !cert.valid_to) return { ok: false, error: 'no certificate presented' };
  const san = String(cert.subjectaltname ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.startsWith('DNS:'))
    .map((s) => s.slice(4));
  const notAfter = Date.parse(cert.valid_to);
  const notBefore = Date.parse(cert.valid_from);
  const hostnameErr = host ? tls.checkServerIdentity(host, cert) : null;
  const issuer = cert.issuer?.O ? `${cert.issuer.O}${cert.issuer.CN ? ` · ${cert.issuer.CN}` : ''}` : (cert.issuer?.CN ?? '?');
  const selfSigned = Boolean(cert.issuerCertificate && cert.issuerCertificate.fingerprint256 === cert.fingerprint256) || (cert.issuer?.CN && cert.issuer.CN === cert.subject?.CN && !cert.issuer?.O);
  return {
    ok: true,
    subject: cert.subject?.CN ?? null,
    san,
    issuer,
    notBefore: Number.isNaN(notBefore) ? null : notBefore,
    notAfter: Number.isNaN(notAfter) ? null : notAfter,
    daysLeft: Number.isNaN(notAfter) ? null : (notAfter - now) / 86400_000,
    fingerprint: cert.fingerprint256 ?? null,
    hostnameOk: !hostnameErr,
    hostnameError: hostnameErr ? hostnameErr.message : null,
    // authorized is computed against Node's CA bundle even with rejectUnauthorized off.
    chainOk: Boolean(authorized) || authorizationError === 'CERT_HAS_EXPIRED',
    chainError: authorized ? null : (authorizationError ?? null),
    selfSigned: Boolean(selfSigned),
  };
}

export function probeTLS(host, ip, { port = 443, timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const sock = tls.connect({ host: ip, port, servername: host, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] });
    const done = (r) => {
      sock.destroy();
      resolve({ ip, at: Date.now(), ms: Date.now() - started, ...r });
    };
    sock.setTimeout(timeoutMs, () => done({ ok: false, error: `timeout after ${timeoutMs}ms` }));
    sock.once('secureConnect', () => done(summarizeCert(sock.getPeerCertificate(true), { host, authorized: sock.authorized, authorizationError: sock.authorizationError })));
    sock.once('error', (err) => done({ ok: false, error: err.code ?? err.message }));
  });
}

/**
 * Which hosts to probe, and where: the load balancer DNS sends the host to,
 * else the one its ingress status names — so a host whose DNS points
 * elsewhere still gets the certificate *this* cluster would serve.
 * network: the model's network section (hosts, lbs).
 */
export function tlsTargets(network, max = 200) {
  const lbIPs = new Map((network?.lbs ?? []).filter((l) => l.endpoints.ready > 0).map((l) => [l.key, [...l.externalIPs, ...(l.resolvedIPs ?? [])]]));
  const isV4 = (ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip);
  const isPrivate = (ip) => /^(10|127)\.|^172\.(1[6-9]|2\d|3[01])\.|^192\.168\./.test(ip);
  const pick = (ips) => ips.filter(isV4).sort((a, b) => Number(isPrivate(a)) - Number(isPrivate(b)))[0] ?? null;
  const out = [];
  for (const h of network?.hosts ?? []) {
    if (!h.tls || h.host === '*' || h.host.includes('*')) continue;
    const ip = (h.lb && pick(lbIPs.get(h.lb) ?? [])) || (h.statusLB && pick(lbIPs.get(h.statusLB) ?? [])) || pick(h.statusIPs ?? []);
    if (ip) out.push({ host: h.host, ip });
  }
  return out.slice(0, max);
}

export async function probeAll(targets, { concurrency = 6, timeoutMs = 5000 } = {}) {
  const out = {};
  let i = 0;
  const worker = async () => {
    while (i < targets.length) {
      const t = targets[i++];
      out[t.host] = await probeTLS(t.host, t.ip, { timeoutMs });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
  return out;
}
