import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig } from './config.js';
import { createEventStore } from './events.js';
import { createHistory } from './history.js';
import { createDnsLookup, ingressHosts, lbHostnames, lookupAll } from './dns.js';
import { probeAll, tlsTargets } from './tlsprobe.js';
import { createKubeClient, FAST, isOptional, SLOW } from './kube.js';
import { cpuCores, memBytes } from './units.js';
import { setMockMeta } from './mock.js';
import { buildModel, createSinceTracker } from './model.js';
import { assembleClusterCharts, clusterQueries } from './clustercharts.js';
import { buildNodeDetail, buildPodDetail, buildWorkloadDetail } from './detail.js';
import { buildRelated } from './related.js';
import { buildAccess } from './access.js';
import { securityDetail } from './security.js';
import { clientState, roundChartPoints, roundNumbers } from './slim.js';
import { buildNamespaceDetail } from './namespace.js';
import { buildIngressDetail, buildServiceDetail } from './netdetail.js';
import { createInventory } from './inventory.js';
import { buildNodeInfo } from './nodeinfo.js';
import { hostUsage } from './hostusage.js';
import { buildNetCharts } from './netcharts.js';
import { ingressTraffic, serviceTraffic } from './ingresstraffic.js';
import { buildMapTraffic } from './maptraffic.js';
import { createPromClient, PROM_QUERIES, q, RANGES, reEscape } from './prom.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
// Shown in the page footer.
const VERSION = JSON.parse(await readFile(path.join(PUBLIC_DIR, '..', 'package.json'), 'utf8')).version;
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/charts.js': ['charts.js', 'text/javascript; charset=utf-8'],
  '/simple.js': ['simple.js', 'text/javascript; charset=utf-8'],
  '/netmap.js': ['netmap.js', 'text/javascript; charset=utf-8'],
  '/flowmap.js': ['flowmap.js', 'text/javascript; charset=utf-8'],
  '/storagemap.js': ['storagemap.js', 'text/javascript; charset=utf-8'],
  '/securitymap.js': ['securitymap.js', 'text/javascript; charset=utf-8'],
  '/wiringmap.js': ['wiringmap.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const EVENTS_IN_STATE = 1000;

const config = loadConfig();
const kube = createKubeClient(config);
const prom = createPromClient(config);
const history = createHistory(config);
const events = createEventStore({ retentionHours: config.eventsHistoryHours, max: config.eventsMax });
const since = createSinceTracker();

// Latest good response per source, plus the last error per source. One
// failing call (a missing RBAC rule → 403, metrics-server down) degrades
// just its section; everything else keeps rendering.
const raw = { prom: {} };
const errors = {};
let lastFastAt = 0;
let lastSlowAt = 0;

async function fetchAll(names, at) {
  const results = await Promise.allSettled(names.map((n) => kube.get(n, at)));
  results.forEach((r, i) => {
    const name = names[i];
    if (r.status === 'fulfilled') {
      raw[name] = r.value;
      delete errors[name];
    } else if (r.reason.status === 404 && isOptional(name)) {
      // e.g. cert-manager not installed: its section says so, no error.
      raw[name] = null;
      delete errors[name];
    } else {
      errors[name] = r.reason.message;
      console.error(`[kube] ${name}: ${r.reason.message}`);
    }
  });
  return Object.fromEntries(names.map((n, i) => [n, results[i].status === 'fulfilled' ? results[i].value : null]));
}

async function fastCycle(at = Date.now()) {
  const got = await fetchAll(FAST, at);
  history.record({ nodeMetrics: got.nodeMetrics, podMetrics: got.podMetrics, pods: got.pods }, at);
  if (got.events) events.ingest(got.events, at);
  lastFastAt = at;
  modelCache = null;
}

async function slowCycle() {
  const at = Date.now();
  await fetchAll(SLOW, at);
  if (prom.enabled) {
    const names = Object.keys(PROM_QUERIES);
    const res = await Promise.allSettled(names.map((n) => prom.query(n)));
    res.forEach((r, i) => {
      const key = `prom.${names[i]}`;
      if (r.status === 'fulfilled') {
        raw.prom[names[i]] = r.value;
        delete errors[key];
      } else {
        errors[key] = r.reason.message;
        console.error(`[prom] ${names[i]}: ${r.reason.message}`);
      }
    });
  }
  // Optional: annotations and activeAt of firing alerts (a missing one only loses the summary line).
  if (prom.enabled && prom.alerts) {
    try {
      raw.prom.alertsMeta = await prom.alerts();
      delete errors['prom.alertsMeta'];
    } catch (err) {
      errors['prom.alertsMeta'] = err.message;
    }
  }
  lastSlowAt = at;
  modelCache = null;
}

// DNS answers for ingress hosts, every DNS_POLL_SECONDS. In mock mode from mock/dns.json.
const dnsLookup = config.dnsLookup ? createDnsLookup({ timeoutMs: 3000 }) : null;
async function dnsCycle() {
  if (kube.mock) {
    try {
      raw.dns = JSON.parse(await readFile(path.join(config.mockDir, 'dns.json'), 'utf8'));
    } catch {
      raw.dns = null;
    }
  } else if (dnsLookup && raw.ingresses) {
    raw.dns = await lookupAll([...ingressHosts(raw.ingresses), ...lbHostnames(raw.services)], dnsLookup);
  }
  modelCache = null;
  startTls();
}

// TLS probes pick their target by where DNS sends a host, so they start once
// the first DNS round is in (or right away when DNS lookups are off).
let tlsStarted = false;
function startTls() {
  if (tlsStarted) return;
  tlsStarted = true;
  loop(tlsCycle, config.tlsPollSeconds);
}

// The certificates clients get, every TLS_POLL_SECONDS. In mock mode from mock/tls.json.
async function tlsCycle() {
  if (kube.mock) {
    try {
      raw.tls = JSON.parse(await readFile(path.join(config.mockDir, 'tls.json'), 'utf8'));
      // Probe times move with the mock clock; the certificates keep their real dates.
      for (const p of Object.values(raw.tls)) p.at = Date.now();
    } catch {
      raw.tls = null;
    }
  } else if (config.tlsProbe && raw.ingresses) {
    raw.tls = await probeAll(tlsTargets(getModel().network));
  }
  modelCache = null;
}

function loop(fn, seconds) {
  let running = false;
  const tick = async () => {
    if (running) return; // never stack calls if the API server is slow
    running = true;
    try {
      await fn();
    } catch (err) {
      console.error(`[loop] ${err.message}`);
    } finally {
      running = false;
    }
  };
  tick();
  setInterval(tick, seconds * 1000).unref();
}

let modelCache = null;
function getModel() {
  if (modelCache) return modelCache;
  const now = lastFastAt || Date.now();
  modelCache = buildModel(raw, {
    now,
    config,
    since,
    restartsSince: history.restartsSince,
    historyCoveredMs: history.coveredMs(now),
    events: events.list().slice(0, EVENTS_IN_STATE),
    sourceErrors: { ...errors },
    promEnabled: prom.enabled,
    // Node names in the dashboard's own history of the last hour, with when each was last seen: "left" = seen, not here now.
    nodesSeen: (() => {
      const seen = new Map();
      for (const p of history.points(now - 3600_000)) for (const n of Object.keys(p.nodes ?? {})) seen.set(n, p.t);
      return seen;
    })(),
  });
  since.endRound();
  return modelCache;
}

// ---------- on-demand detail (click-only in the UI) ----------
// Each (kind, key, range) is fetched at most once per DETAIL_TTL and shared by
// concurrent requests. Only names present in the current model are accepted,
// so the panels can't be used to read arbitrary objects.
const DETAIL_TTL = 10;

function cached(fetcher, ttlSeconds) {
  let cache = { at: 0, value: null, error: null };
  let inflight = null;
  return async () => {
    if (Date.now() - cache.at < ttlSeconds * 1000) return cache;
    inflight ??= fetcher()
      .then((value) => (cache = { at: Date.now(), value, error: null }))
      .catch((err) => {
        console.error(`[detail] ${err.message}`);
        cache = { at: Date.now(), value: cache.value, error: err.message };
      })
      .finally(() => (inflight = null));
    await inflight;
    return cache;
  };
}
const detailCaches = new Map();
function cachedDetail(key, fn) {
  if (!detailCaches.has(key)) {
    if (detailCaches.size > 300) detailCaches.clear();
    detailCaches.set(key, cached(fn, DETAIL_TTL));
  }
  return detailCaches.get(key)();
}

// Pod name patterns per controller, so charts also cover pods replaced by
// rollouts. Prometheus regexes are anchored and [a-z0-9] excludes '-', so
// "web" never matches the pods of "web-api".
const POD_PATTERN = {
  Deployment: (n) => `${reEscape(n)}-[a-z0-9]+-[a-z0-9]{5}`,
  StatefulSet: (n) => `${reEscape(n)}-[0-9]+`,
  DaemonSet: (n) => `${reEscape(n)}-[a-z0-9]{5}`,
  CronJob: (n) => `${reEscape(n)}-[0-9]+-[a-z0-9]{5}`,
  Job: (n) => `${reEscape(n)}-[a-z0-9]{5}`,
};
const CONTAINERS = 'container!="",container!="POD"';

// Two charts (CPU cores, memory bytes) for a panel. Prometheus only; null without it.
async function charts(rangeKey, spec) {
  if (!prom.enabled) return null;
  const [span, step] = RANGES[rangeKey];
  const end = Math.floor(Date.now() / 1000 / step) * step;
  const start = end - span;
  const win = `${Math.max(120, step * 4)}s`;
  const [cpu, mem] = await Promise.all([
    prom.queryRange(spec.cpu(win), start, end, step, { kind: 'cpu', series: spec.hint?.cpu }),
    prom.queryRange(spec.mem, start, end, step, { kind: 'mem', series: spec.hint?.mem }),
  ]);
  const label = (r) => r.labels[spec.by] ?? spec.label ?? 'total';
  return {
    range: rangeKey,
    step: step * 1000,
    start: start * 1000,
    end: end * 1000,
    cpu: cpu.map((r) => ({ key: label(r), label: label(r), values: r.points })),
    mem: mem.map((r) => ({ key: label(r), label: label(r), values: r.points })),
  };
}
// A failing chart query must not sink the whole panel.
const safeCharts = (rangeKey, spec) => charts(rangeKey, spec).catch((err) => ({ error: err.message }));

function podUsage(ns, name) {
  return (raw.podMetrics?.items ?? []).find((m) => m.metadata.namespace === ns && m.metadata.name === name);
}

// Every object of every kind in a namespace (metadata only), for its panel.
let inventory = null;

const DETAILS = {
  namespace: {
    validate: (m, { name }) => m.namespaces.find((n) => n.name === name),
    async fetch({ name, range }) {
      const sel = `namespace="${q(name)}",${CONTAINERS}`;
      const detail = buildNamespaceDetail(name, raw, getModel(), { events: events.list() });
      inventory ??= createInventory(kube);
      const inv = inventory.list(name).catch((err) => ({ error: err.message }));
      detail.charts = await safeCharts(range, {
        label: name,
        cpu: (w) => `sum(rate(container_cpu_usage_seconds_total{${sel}}[${w}]))`,
        mem: `sum(container_memory_working_set_bytes{${sel}})`,
        hint: { cpu: [{ labels: {}, base: detail.usage?.cpuUsage ?? 0.1 }], mem: [{ labels: {}, base: detail.usage?.memUsage ?? 1e9 }] },
      });
      detail.inventory = await inv;
      return detail;
    },
  },
  pod: {
    validate: (m, { ns, name }) => m.pods.find((p) => p.namespace === ns && p.name === name),
    async fetch({ ns, name, range }, summary) {
      const obj = await kube.getObject('Pod', ns, name);
      const usage = podUsage(ns, name);
      const sel = `namespace="${q(ns)}",pod="${q(name)}",${CONTAINERS}`;
      const containers = (obj.spec?.containers ?? []).map((c) => c.name);
      const u = new Map((usage?.containers ?? []).map((c) => [c.name, c.usage]));
      return buildPodDetail(obj, {
        summary,
        usage,
        events: events.list().filter((e) => e.kind === 'Pod' && e.namespace === ns && e.name === name),
        charts: await safeCharts(range, {
          by: 'container',
          cpu: (w) => `sum by (container) (rate(container_cpu_usage_seconds_total{${sel}}[${w}]))`,
          mem: `sum by (container) (container_memory_working_set_bytes{${sel}})`,
          hint: {
            cpu: containers.map((c) => ({ labels: { container: c }, base: cpuCores(u.get(c)?.cpu) ?? 0.01 })),
            mem: containers.map((c) => ({ labels: { container: c }, base: memBytes(u.get(c)?.memory) ?? 1e7 })),
          },
        }),
      });
    },
  },
  node: {
    validate: (m, { name }) => m.nodes.find((n) => n.name === name),
    async fetch({ name, range }, summary) {
      const obj = await kube.getObject('Node', null, name);
      const inst = `instance=~"${reEscape(summary.ip ?? '')}:[0-9]+"`;
      const detail = buildNodeDetail(obj, {
        summary,
        pods: getModel().pods.filter((p) => p.node === name && !p.terminal),
        events: events.list().filter((e) => e.kind === 'Node' && e.name === name),
        charts: summary.ip
          ? await safeCharts(range, {
              label: name,
              cpu: (w) => `sum(rate(node_cpu_seconds_total{${inst},mode!~"idle|iowait|steal"}[${w}]))`,
              mem: `sum(node_memory_MemTotal_bytes{${inst}}) - sum(node_memory_MemAvailable_bytes{${inst}})`,
              hint: { cpu: [{ labels: {}, base: summary.cpu.usage ?? 0.2 }], mem: [{ labels: {}, base: summary.mem.usage ?? 1e9 }] },
            })
          : null,
      });
      detail.info = buildNodeInfo(name, obj, raw, getModel(), { events: events.list(), windowHours: config.eventsHistoryHours });
      // CPU the node spends outside its pods (kernel, network, disks), from node_exporter.
      if (prom.enabled && summary.ip) {
        const [span, step] = RANGES[range];
        detail.host = await hostUsage(prom, { name, ip: summary.ip, reEscape, q, span, step }).catch((err) => ({ error: err.message }));
      }
      return detail;
    },
  },
  // Service and Ingress: from the lists the slow loop already holds, no extra API call.
  service: {
    validate: (m, { ns, name }) => m.network?.services.find((s) => s.namespace === ns && s.name === name),
    async fetch({ ns, name, range }) {
      const detail = buildServiceDetail(`${ns}/${name}`, raw, getModel(), { events: events.list() });
      // What the ingress controllers send it, when they report per Service.
      if (detail && prom.enabled && detail.type !== 'ExternalName') {
        const [span, step] = RANGES[range];
        detail.traffic = await serviceTraffic(prom, { ns, name, ports: detail.ports, span, step, range, q, reEscape }).catch((err) => ({ error: err.message }));
      }
      return detail;
    },
  },
  ingress: {
    validate: (m, { ns, name }) => m.network?.ingresses.find((r) => r.namespace === ns && r.name === name),
    async fetch({ ns, name, range }) {
      const detail = buildIngressDetail(`${ns}/${name}`, raw, getModel(), { events: events.list() });
      // Requests, response time and codes from the controller that serves it.
      if (detail && prom.enabled) {
        const [span, step] = RANGES[range];
        detail.traffic = await ingressTraffic(prom, { ns, name, hosts: detail.hosts.map((x) => x.host), backends: detail.paths.map((p) => ({ service: p.service, port: p.port })), product: detail.servedBy?.product, span, step, range, q, reEscape }).catch((err) => ({ error: err.message }));
      }
      return detail;
    },
  },
  pvc: {
    validate: (m, { ns, name }) => m.storage.pvcs.find((v) => v.namespace === ns && v.name === name),
    async fetch({ ns, name, range }, summary) {
      const obj = await kube.getObject('PersistentVolumeClaim', ns, name);
      const pv = summary.volumeName ? (raw.persistentvolumes?.items ?? []).find((x) => x.metadata.name === summary.volumeName) : null;
      let chart = null;
      if (prom.enabled) {
        const [span, step] = RANGES[range];
        const end = Math.floor(Date.now() / 1000 / step) * step;
        const start = end - span;
        const sel = `namespace="${q(ns)}",persistentvolumeclaim="${q(name)}"`;
        try {
          const [usedR, capR] = await Promise.all([
            prom.queryRange(`max(kubelet_volume_stats_used_bytes{${sel}})`, start, end, step, { kind: 'mem', series: [{ labels: {}, base: summary.fs?.used ?? 1e9 }] }),
            prom.queryRange(`max(kubelet_volume_stats_capacity_bytes{${sel}})`, start, end, step, { kind: 'flat', series: [{ labels: {}, base: summary.fs?.size ?? 1e10 }] }),
          ]);
          chart = { range, start: start * 1000, end: end * 1000, step: step * 1000, used: usedR[0]?.points ?? [], capacity: capR[0]?.points ?? [] };
        } catch (err) {
          chart = { error: err.message };
        }
      }
      return {
        kind: 'pvc',
        ...summary,
        events: events.list().filter((e) => e.kind === 'PersistentVolumeClaim' && e.namespace === ns && e.name === name),
        chart,
        raw: obj,
        pvRaw: pv ?? null,
      };
    },
  },
  workload: {
    validate: (m, { kind, ns, name }) => m.workloads.find((w) => w.kind === kind && w.namespace === ns && w.name === name),
    async fetch({ kind, ns, name, range }, summary) {
      const obj = await kube.getObject(kind, ns, name);
      const model = getModel();
      const pods = model.pods.filter((p) => p.namespace === ns && p.workload.kind === kind && p.workload.name === name);
      const owned = (list, ownerKind) => (list?.items ?? []).filter((x) => x.metadata.namespace === ns && x.metadata.ownerReferences?.some((o) => o.kind === ownerKind && o.name === name));
      const replicasets = kind === 'Deployment' ? owned(raw.replicasets, 'Deployment') : [];
      const jobs = kind === 'CronJob' ? owned(raw.jobs, 'CronJob') : [];
      const names = { Pod: new Set(pods.map((p) => p.name)), ReplicaSet: new Set(replicasets.map((r) => r.metadata.name)), Job: new Set(jobs.map((j) => j.metadata.name)) };
      const sel = `namespace="${q(ns)}",pod=~"${POD_PATTERN[kind](name)}",${CONTAINERS}`;
      const sumUse = (f) => pods.reduce((s, p) => s + (f(p) ?? 0), 0);
      const detail = buildWorkloadDetail(obj, {
        kind,
        summary,
        pods,
        replicasets,
        jobs,
        events: events.list().filter((e) => e.namespace === ns && ((e.kind === kind && e.name === name) || names[e.kind]?.has(e.name))),
        charts: await safeCharts(range, {
          label: 'all pods',
          cpu: (w) => `sum(rate(container_cpu_usage_seconds_total{${sel}}[${w}]))`,
          mem: `sum(container_memory_working_set_bytes{${sel}})`,
          hint: { cpu: [{ labels: {}, base: sumUse((p) => p.cpu.usage) || 0.01 }], mem: [{ labels: {}, base: sumUse((p) => p.mem.usage) || 1e7 }] },
        }),
      });
      // Everything that refers to it (Services, ingress paths, PVCs, HPA, PDB, policies, monitors, config).
      detail.related = buildRelated(`${kind}/${ns}/${name}`, obj, raw, model);
      // Its ServiceAccount and what RBAC lets it do.
      detail.access = buildAccess(kind, ns, obj, raw);
      return detail;
    },
  },
};

// ---------- Overview charts from Prometheus ----------
// Shared by every viewer: one set of range queries per range per TTL, the
// TTL growing with the step (a 7d chart at a 30-minute step can be 5 min old).
const chartCaches = new Map();
function clusterCharts(rangeKey) {
  const [span, step] = RANGES[rangeKey];
  if (!chartCaches.has(rangeKey)) {
    chartCaches.set(
      rangeKey,
      cached(async () => {
        const end = Math.floor(Date.now() / 1000 / step) * step;
        const start = end - span;
        const win = `${Math.max(120, step * 4)}s`;
        // increase() needs two scrapes inside its window; label the chart with it.
        const restartWin = Math.max(120, step);
        const queries = clusterQueries(win, `${restartWin}s`);
        const m = getModel();
        const c = m.cluster;
        const hints = {
          cpuUsed: { kind: 'cpu', series: [{ labels: {}, base: c.cpu.usage ?? 1 }] },
          cpuReq: { kind: 'flat', series: [{ labels: {}, base: c.cpu.requests }] },
          cpuAlloc: { kind: 'flat', series: [{ labels: {}, base: c.cpu.allocatable }] },
          memUsed: { kind: 'mem', series: [{ labels: {}, base: c.mem.usage ?? 1e9 }] },
          memReq: { kind: 'flat', series: [{ labels: {}, base: c.mem.requests }] },
          memAlloc: { kind: 'flat', series: [{ labels: {}, base: c.mem.allocatable }] },
          nodeCpu: { kind: 'cpu', series: m.nodes.map((n) => ({ labels: { instance: `${n.ip}:9100` }, base: n.cpu.usage ?? 0.1 })) },
          pending: { kind: 'flat', series: [{ labels: {}, base: c.pods.phases.Pending ?? 0 }] },
          restarts: { kind: 'flat', series: [{ labels: {}, base: (c.restarts1h / 3600) * restartWin }] },
        };
        const names = Object.keys(queries);
        const res = await Promise.allSettled(names.map((n) => prom.queryRange(queries[n], start, end, step, hints[n])));
        const results = {};
        const errs = {};
        res.forEach((r, i) => {
          if (r.status === 'fulfilled') results[names[i]] = r.value;
          else errs[names[i]] = r.reason.message;
        });
        if (!Object.keys(results).length) throw new Error(Object.values(errs)[0] ?? 'no data');
        const nodeByIp = new Map(m.nodes.filter((n) => n.ip).map((n) => [n.ip, n.name]));
        return { range: rangeKey, start: start * 1000, end: end * 1000, step: step * 1000, restartWindowSeconds: restartWin, ...assembleClusterCharts(results, { nodeByIp }), errors: errs };
      }, Math.min(300, Math.max(30, step))),
    );
  }
  return chartCaches.get(rangeKey)();
}

// Network tab charts: one set per range, shared by every viewer (same TTL rule as the Overview charts).
const netChartCaches = new Map();
// Requests per second on the Network map: "now" (last 5 minutes), whatever the chart range.
const mapTraffic = cached(() => buildMapTraffic(prom, { ingresses: raw.ingresses?.items, services: getModel().network.services }), 60);
function netCharts(rangeKey) {
  const [span, step] = RANGES[rangeKey];
  if (!netChartCaches.has(rangeKey)) netChartCaches.set(rangeKey, cached(() => buildNetCharts(prom, { span, step, rawPods: raw.pods?.items, nodeByIp: new Map(getModel().nodes.filter((n) => n.ip).map((n) => [n.ip, n.name])) }), Math.min(300, Math.max(30, step))));
  return netChartCaches.get(rangeKey)();
}

async function sendDetail(res, kind, args) {
  const d = DETAILS[kind];
  if (!raw.nodes) return send(res, 503, { error: 'no data from the API server yet' });
  if (!RANGES[args.range]) args.range = '6h';
  const summary = d.validate(getModel(), args);
  if (!summary) return send(res, 404, { error: `unknown ${kind} ${[args.kind, args.ns, args.name].filter(Boolean).join('/')}` });
  const key = `${kind}|${args.kind ?? ''}|${args.ns ?? ''}|${args.name}|${args.range}`;
  const { value, error, at } = await cachedDetail(key, () => d.fetch(args, summary));
  if (!value) return send(res, 502, { error });
  return send(res, 200, roundChartPoints({ ...value, fetchedAt: at / 1000, staleError: error, promEnabled: prom.enabled, ranges: Object.keys(RANGES) }));
}

// Text bodies over 1 KiB go out gzipped when the browser accepts it: /api/state
// is ~0.5 MB of JSON polled every few seconds and shrinks about 10×.
function send(res, status, body, type = 'application/json; charset=utf-8') {
  let data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  const headers = { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', Vary: 'Accept-Encoding' };
  if (res.acceptsGzip && /json|javascript|css|html|text/.test(type) && Buffer.byteLength(data) > 1024) {
    data = gzipSync(data, { level: 6 });
    headers['Content-Encoding'] = 'gzip';
  }
  res.writeHead(status, headers);
  res.end(data);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  res.acceptsGzip = config.gzip && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '');
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'read-only' });
    if (url.pathname === '/api/state') {
      if (!raw.nodes && !raw.pods) return send(res, 502, { error: errors.nodes ?? errors.pods ?? 'no data from the API server yet' });
      return send(res, 200, {
        ...clientState(getModel()),
        fetchedAt: lastFastAt / 1000,
        source: kube.describe(),
        promSource: prom.describe(),
        mock: kube.mock,
        pollSeconds: config.pollSeconds,
        slowPollSeconds: config.slowPollSeconds,
        eventsHistoryHours: config.eventsHistoryHours,
        eventsStored: events.size,
        storagePvcWarn: config.pvcWarnPercent,
        tlsPollSeconds: config.tlsPollSeconds,
        certWarnDays: config.certWarnDays,
        storageFullDays: config.pvcFullDays,
        simpleDefault: config.simpleMode,
        version: VERSION,
      });
    }
    if (url.pathname === '/api/history') {
      const minutes = Math.min(Number(url.searchParams.get('minutes')) || 60, config.historyMinutes);
      const from = (lastFastAt || Date.now()) - minutes * 60_000;
      return send(res, 200, { points: roundNumbers(history.points(from)), minutes, maxMinutes: config.historyMinutes, pollSeconds: config.pollSeconds });
    }
    const qp = url.searchParams;
    const range = qp.get('range') ?? '6h';
    if (url.pathname === '/api/namespace') return await sendDetail(res, 'namespace', { name: qp.get('name'), range });
    if (url.pathname === '/api/pod') return await sendDetail(res, 'pod', { ns: qp.get('ns'), name: qp.get('name'), range });
    if (url.pathname === '/api/node') return await sendDetail(res, 'node', { name: qp.get('name'), range });
    if (url.pathname === '/api/service') return await sendDetail(res, 'service', { ns: qp.get('ns'), name: qp.get('name'), range });
    if (url.pathname === '/api/ingress') return await sendDetail(res, 'ingress', { ns: qp.get('ns'), name: qp.get('name'), range });
    if (url.pathname === '/api/pvc') return await sendDetail(res, 'pvc', { ns: qp.get('ns'), name: qp.get('name'), range });
    if (url.pathname === '/api/workload') return await sendDetail(res, 'workload', { kind: qp.get('kind'), ns: qp.get('ns'), name: qp.get('name'), range });
    if (url.pathname === '/api/rbac') {
      // Subject / role / binding drawers: computed from the lists already held, no API call.
      if (!raw.nodes) return send(res, 503, { error: 'no data from the API server yet' });
      const kind = qp.get('kind');
      const d = ['subject', 'role', 'binding'].includes(kind) ? securityDetail(raw, getModel(), kind, qp.get('key') ?? '') : null;
      if (!d) return send(res, 404, { error: `unknown ${kind} ${qp.get('key')}` });
      return send(res, 200, { ...d, fetchedAt: lastSlowAt / 1000 });
    }
    if (url.pathname === '/api/netcharts') {
      if (!prom.enabled) return send(res, 404, { error: 'Prometheus not configured' });
      const r = RANGES[range] ? range : '6h';
      const [{ value, error, at }, mt] = await Promise.all([netCharts(r), mapTraffic().catch(() => null)]);
      if (!value) return send(res, 502, { error });
      return send(res, 200, { ...value, map: mt?.value ?? null, range: r, fetchedAt: at / 1000, staleError: error });
    }
    if (url.pathname === '/api/charts') {
      if (!prom.enabled) return send(res, 404, { error: 'Prometheus not configured' });
      const r = RANGES[range] ? range : '6h';
      const { value, error, at } = await clusterCharts(r);
      if (!value) return send(res, 502, { error });
      return send(res, 200, roundChartPoints({ ...value, fetchedAt: at / 1000, staleError: error }));
    }
    if (url.pathname === '/healthz') return send(res, 200, 'ok', 'text/plain');
    if (url.pathname === '/readyz') return raw.nodes ? send(res, 200, 'ok', 'text/plain') : send(res, 503, 'API server unreachable', 'text/plain');
    const asset = STATIC[url.pathname];
    if (asset) return send(res, 200, await readFile(path.join(PUBLIC_DIR, asset[0])), asset[1]);
    send(res, 404, { error: 'not found' });
  } catch (err) {
    console.error(err);
    send(res, 500, { error: err.message });
  }
});

if (kube.mock) {
  // Fixture times are shifted to "now"; replay the last 90 minutes at the real
  // poll interval so sparklines and restart counts start full.
  setMockMeta(JSON.parse(await readFile(path.join(config.mockDir, '_meta.json'), 'utf8')));
  const now = Date.now();
  for (let t = now - 90 * 60_000; t < now; t += config.pollSeconds * 1000) await fastCycle(t);
}

loop(fastCycle, config.pollSeconds);
loop(slowCycle, config.slowPollSeconds);
// After the first slow cycle has the ingresses.
setTimeout(() => loop(dnsCycle, config.dnsPollSeconds), 5000).unref();
// Without DNS lookups nothing triggers startTls(): give the slow loop time to list ingresses first.
if (!config.dnsLookup) setTimeout(startTls, 12000).unref();

server.listen(config.port, () => {
  console.log(`kudash on http://localhost:${config.port} — API: ${kube.describe()} — Prometheus: ${prom.describe()}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
// A bug in one request must not take the whole dashboard (and its in-memory
// history) down with it.
process.on('unhandledRejection', (err) => console.error('[unhandled]', err));
