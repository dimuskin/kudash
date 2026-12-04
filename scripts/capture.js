// Snapshot every API call and Prometheus query the dashboard uses into a
// fixtures directory, so the UI can be developed offline against a real
// cluster's shape:
//
//   kubectl proxy --port 8001
//   PROM_URL=http://localhost:8001/api/v1/namespaces/monitoring/services/kube-prometheus-stack-prometheus:9090/proxy \
//     node scripts/capture.js mock-real [--scrub]
//   KUBE_MOCK_DIR=mock-real npm start
//
// Responses go through the same sanitizer as the live server (no env values,
// masked args, no last-applied annotations) — fixtures never hold more than
// the dashboard would show.
//
// --scrub  replace IPv4 and public IPv6 addresses with stable fake ones — what the committed mock/ uses
//
// `mock-real/` is gitignored; commit to mock/ only scrubbed captures.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { loadConfig } from '../src/config.js';
import { createKubeClient, ENDPOINTS } from '../src/kube.js';
import { createDnsLookup, ingressHosts, lbHostnames, lookupAll } from '../src/dns.js';
import { buildNetwork } from '../src/network.js';
import { probeAll, tlsTargets } from '../src/tlsprobe.js';
import { createPromClient, PROM_QUERIES } from '../src/prom.js';

const args = process.argv.slice(2);
const out = args.find((a) => !a.startsWith('--')) || 'mock-real';
const scrub = args.includes('--scrub');

const config = { ...loadConfig(), mockDir: '' };
const kube = createKubeClient(config);
const prom = createPromClient(config);
await mkdir(path.join(out, 'prom'), { recursive: true });

const ipMap = new Map();
const IPV4 = /\b(?!127\.|0\.0\.0\.0)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g;
// Global unicast IPv6 (2000::/3) only: anything shorter could be a time like 20:15:00.
const IPV6 = /\b2[0-9a-f]{3}:[0-9a-f]{1,4}:[0-9a-f:]*[0-9a-f]\b/gi;
function clean(text) {
  if (!scrub) return text;
  return text
    .replace(IPV4, (ip) => {
      if (!ipMap.has(ip)) ipMap.set(ip, `10.99.${Math.floor(ipMap.size / 250)}.${(ipMap.size % 250) + 1}`);
      return ipMap.get(ip);
    })
    .replace(IPV6, (ip) => {
      const k = ip.toLowerCase();
      if (!ipMap.has(k)) ipMap.set(k, `2001:db8::${(ipMap.size + 1).toString(16)}`);
      return ipMap.get(k);
    });
}
async function save(file, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body, null, 1);
  await writeFile(path.join(out, file), clean(text));
  console.log(`ok   ${file}  (${text.length} bytes)`);
}

// ReplicaSets are only used for ownership, counts and the rollout history
// (revision + images); their full pod template, times dozens of old
// revisions, would make the fixture huge.
function slim(name, body) {
  if (name === 'replicasets') {
    for (const rs of body.items ?? []) {
      const containers = (rs.spec?.template?.spec?.containers ?? []).map((c) => ({ name: c.name, image: c.image }));
      if (rs.spec) rs.spec.template = { spec: { containers } };
    }
  }
  return body;
}

const got = {};
for (const [name, ep] of Object.entries(ENDPOINTS)) {
  try {
    got[name] = await kube.get(name);
    await save(`${name}.${typeof ep === 'object' && ep.text ? 'txt' : 'json'}`, slim(name, structuredClone(got[name])));
  } catch (err) {
    console.log(`fail ${name}: ${err.message}`);
  }
}

if (prom.enabled) {
  for (const name of Object.keys(PROM_QUERIES)) {
    try {
      await save(`prom/${name}.json`, await prom.query(name));
    } catch (err) {
      console.log(`fail prom/${name}: ${err.message}`);
    }
  }
} else console.log('skip prom: PROM_URL not set');

// DNS answers for the ingress hosts (public names; IPs are scrubbed like the rest).
let dns = null;
if (got.ingresses) {
  dns = await lookupAll([...ingressHosts(got.ingresses), ...lbHostnames(got.services)], createDnsLookup());
  await save('dns.json', dns);
  // The certificates clients get, probed like the server does.
  const network = buildNetwork(got, { dns });
  await save('tls.json', await probeAll(tlsTargets(network)));
}

await save('_meta.json', { capturedAt: Date.now(), source: `${kube.describe()}${scrub ? ' (IPs scrubbed)' : ''}` });
