import { Resolver } from 'node:dns/promises';

// DNS answers for ingress hosts: where does traffic for a host actually go?
// Ingress status only says what the controller last published; DNS is the
// truth for clients. Plain A/AAAA lookups through the pod's resolver.

const CODES = { ENOTFOUND: 'NXDOMAIN (name does not exist)', ENODATA: 'no A/AAAA record', ETIMEOUT: 'timeout', ESERVFAIL: 'SERVFAIL' };

export function createDnsLookup({ timeoutMs = 3000 } = {}) {
  const resolver = new Resolver({ timeout: timeoutMs, tries: 2 });
  return async function lookup(host) {
    const [v4, v6] = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
    const ips = [...(v4.status === 'fulfilled' ? v4.value : []), ...(v6.status === 'fulfilled' ? v6.value : [])];
    if (ips.length) return { ips, error: null, at: Date.now() };
    const err = (v4.reason ?? v6.reason)?.code;
    return { ips: [], error: CODES[err] ?? err ?? 'no answer', at: Date.now() };
  };
}

/** Hosts worth looking up: concrete names from ingress rules (no wildcards). */
export function ingressHosts(ingresses, max = 200) {
  const hosts = new Set();
  for (const ing of ingresses?.items ?? []) for (const r of ing.spec?.rules ?? []) if (r.host && !r.host.includes('*')) hosts.add(r.host);
  return [...hosts].sort().slice(0, max);
}

/** Load balancers published as DNS names (AWS ELB/NLB): resolve them too, to match hosts by IP. */
export function lbHostnames(services) {
  const out = new Set();
  for (const s of services?.items ?? []) if (s.spec?.type === 'LoadBalancer') for (const i of s.status?.loadBalancer?.ingress ?? []) if (i.hostname) out.add(i.hostname);
  return [...out].sort();
}

/** Runs lookups with limited concurrency; returns { host → {ips, error, at} }. */
export async function lookupAll(hosts, lookup, concurrency = 8) {
  const out = {};
  let i = 0;
  const worker = async () => {
    while (i < hosts.length) {
      const h = hosts[i++];
      try {
        out[h] = await lookup(h);
      } catch (err) {
        out[h] = { ips: [], error: err.message, at: Date.now() };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, hosts.length) }, worker));
  return out;
}
