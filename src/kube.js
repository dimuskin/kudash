import https from 'node:https';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { evolveFixture } from './mock.js';
import { sanitizeResponse } from './sanitize.js';
import { toV1 } from './legacy.js';

// Every API call the dashboard makes, by name. The name doubles as the
// fixture file name in mock mode (mock/<name>.json) and in scripts/capture.js.
// All are GETs covered by deploy/rbac.yaml (get/list on these resources).
//
// `resourceVersion=0` lets the API server answer a LIST from its watch cache
// instead of reading etcd — the cheap way to list everything every 20s.
const LIST = '?resourceVersion=0';

export const ENDPOINTS = {
  // ---- fast loop ----
  nodes: `/api/v1/nodes${LIST}`,
  pods: `/api/v1/pods${LIST}`,
  events: `/api/v1/events${LIST}`,
  nodeMetrics: '/apis/metrics.k8s.io/v1beta1/nodes',
  podMetrics: '/apis/metrics.k8s.io/v1beta1/pods',

  // ---- slow loop ----
  deployments: `/apis/apps/v1/deployments${LIST}`,
  statefulsets: `/apis/apps/v1/statefulsets${LIST}`,
  daemonsets: `/apis/apps/v1/daemonsets${LIST}`,
  // Pod → ReplicaSet → Deployment ownership; only metadata and replica counts are used.
  replicasets: `/apis/apps/v1/replicasets${LIST}`,
  jobs: `/apis/batch/v1/jobs${LIST}`,
  // Older clusters serve some APIs only in beta: the first version found wins
  // (CronJob v1 since 1.21, EndpointSlice v1 since 1.21, Ingress v1 since 1.19,
  // PDB v1 since 1.21, HPA v2 since 1.23); legacy.js converts beta objects to v1.
  cronjobs: { paths: [`/apis/batch/v1/cronjobs${LIST}`, `/apis/batch/v1beta1/cronjobs${LIST}`] },
  namespaces: `/api/v1/namespaces${LIST}`,
  version: '/version',
  readyz: { path: '/readyz?verbose', text: true },

  // ---- slow loop: network ----
  services: `/api/v1/services${LIST}`,
  endpointslices: { paths: [`/apis/discovery.k8s.io/v1/endpointslices${LIST}`, `/apis/discovery.k8s.io/v1beta1/endpointslices${LIST}`] },
  ingresses: { paths: [`/apis/networking.k8s.io/v1/ingresses${LIST}`, `/apis/networking.k8s.io/v1beta1/ingresses${LIST}`] },
  ingressclasses: { paths: [`/apis/networking.k8s.io/v1/ingressclasses${LIST}`, `/apis/networking.k8s.io/v1beta1/ingressclasses${LIST}`] },
  // cert-manager is optional: a 404 means "not installed", not an error.
  certificates: { path: `/apis/cert-manager.io/v1/certificates${LIST}`, optional: true },
  // akv2k8s (Azure Key Vault → Secret), optional: which vault object a TLS
  // secret comes from. The CRs hold names only, never values.
  akvsecrets: { path: `/apis/spv.no/v1/azurekeyvaultsecrets${LIST}`, optional: true },
  // Workload wiring: ServiceAccounts (cloud identity annotations), and
  // external-secrets (which store / remote key a Secret comes from), optional.
  serviceaccounts: `/api/v1/serviceaccounts${LIST}`,
  // v1 since external-secrets 0.17; older installs only serve v1beta1.
  externalsecrets: { paths: [`/apis/external-secrets.io/v1/externalsecrets${LIST}`, `/apis/external-secrets.io/v1beta1/externalsecrets${LIST}`], optional: true },
  clustersecretstores: { paths: [`/apis/external-secrets.io/v1/clustersecretstores${LIST}`, `/apis/external-secrets.io/v1beta1/clustersecretstores${LIST}`], optional: true },
  secretstores: { paths: [`/apis/external-secrets.io/v1/secretstores${LIST}`, `/apis/external-secrets.io/v1beta1/secretstores${LIST}`], optional: true },

  // ---- slow loop: storage ----
  persistentvolumeclaims: `/api/v1/persistentvolumeclaims${LIST}`,
  persistentvolumes: `/api/v1/persistentvolumes${LIST}`,
  storageclasses: `/apis/storage.k8s.io/v1/storageclasses${LIST}`,

  // ---- slow loop: what else refers to a workload (Related objects) ----
  // Built-in APIs, marked optional so a fixture set without them still loads.
  horizontalpodautoscalers: { paths: [`/apis/autoscaling/v2/horizontalpodautoscalers${LIST}`, `/apis/autoscaling/v2beta2/horizontalpodautoscalers${LIST}`], optional: true },
  poddisruptionbudgets: { paths: [`/apis/policy/v1/poddisruptionbudgets${LIST}`, `/apis/policy/v1beta1/poddisruptionbudgets${LIST}`], optional: true },
  networkpolicies: { path: `/apis/networking.k8s.io/v1/networkpolicies${LIST}`, optional: true },
  // prometheus-operator, optional: is the workload scraped?
  servicemonitors: { path: `/apis/monitoring.coreos.com/v1/servicemonitors${LIST}`, optional: true },
  podmonitors: { path: `/apis/monitoring.coreos.com/v1/podmonitors${LIST}`, optional: true },

  // ---- slow loop: node drawer ----
  // Per-node attachable volume limits (CSI drivers), and kubelet heartbeats.
  csinodes: { path: `/apis/storage.k8s.io/v1/csinodes${LIST}`, optional: true },
  leases: { path: `/apis/coordination.k8s.io/v1/namespaces/kube-node-lease/leases${LIST}`, optional: true },
  // RBAC, optional: what a workload's ServiceAccount may do (rules only, no secrets).
  // Namespace limits: quotas (hard vs used) and LimitRange defaults.
  resourcequotas: { path: `/api/v1/resourcequotas${LIST}`, optional: true },
  limitranges: { path: `/api/v1/limitranges${LIST}`, optional: true },
  roles: { path: `/apis/rbac.authorization.k8s.io/v1/roles${LIST}`, optional: true },
  clusterroles: { path: `/apis/rbac.authorization.k8s.io/v1/clusterroles${LIST}`, optional: true },
  rolebindings: { path: `/apis/rbac.authorization.k8s.io/v1/rolebindings${LIST}`, optional: true },
  clusterrolebindings: { path: `/apis/rbac.authorization.k8s.io/v1/clusterrolebindings${LIST}`, optional: true },
};

// Single objects for the detail panels: kind → [api prefix(es), plural, namespaced, list fixture].
const OBJECTS = {
  Pod: ['/api/v1', 'pods', true, 'pods'],
  Node: ['/api/v1', 'nodes', false, 'nodes'],
  Deployment: ['/apis/apps/v1', 'deployments', true, 'deployments'],
  StatefulSet: ['/apis/apps/v1', 'statefulsets', true, 'statefulsets'],
  DaemonSet: ['/apis/apps/v1', 'daemonsets', true, 'daemonsets'],
  Job: ['/apis/batch/v1', 'jobs', true, 'jobs'],
  CronJob: [['/apis/batch/v1', '/apis/batch/v1beta1'], 'cronjobs', true, 'cronjobs'],
  PersistentVolumeClaim: ['/api/v1', 'persistentvolumeclaims', true, 'persistentvolumeclaims'],
};
export const OBJECT_KINDS = Object.keys(OBJECTS);

/** The object's API paths, preferred version first. */
export function objectPaths(kind, namespace, name) {
  const o = OBJECTS[kind];
  if (!o) throw new Error(`unknown kind ${kind}`);
  const e = encodeURIComponent;
  return [o[0]].flat().map((base) => (o[2] ? `${base}/namespaces/${e(namespace)}/${o[1]}/${e(name)}` : `${base}/${o[1]}/${e(name)}`));
}
export const objectPath = (kind, namespace, name) => objectPaths(kind, namespace, name)[0];

export const FAST = ['nodes', 'pods', 'events', 'nodeMetrics', 'podMetrics'];
export const SLOW = ['deployments', 'statefulsets', 'daemonsets', 'replicasets', 'jobs', 'cronjobs', 'namespaces', 'version', 'readyz', 'services', 'endpointslices', 'ingresses', 'ingressclasses', 'certificates', 'akvsecrets', 'serviceaccounts', 'externalsecrets', 'clustersecretstores', 'secretstores', 'persistentvolumeclaims', 'persistentvolumes', 'storageclasses', 'horizontalpodautoscalers', 'poddisruptionbudgets', 'networkpolicies', 'servicemonitors', 'podmonitors', 'csinodes', 'leases', 'resourcequotas', 'limitranges', 'roles', 'clusterroles', 'rolebindings', 'clusterrolebindings'];
export const isOptional = (name) => Boolean(ENDPOINTS[name]?.optional);

const MAX_BODY = 64 * 1024 * 1024;

export function createKubeClient(config) {
  if (config.mockDir) return createMockClient(config);

  const url = new URL(config.kubeUrl);
  const isHttps = url.protocol === 'https:';
  const transport = isHttps ? https : http;
  const agent = isHttps
    ? new https.Agent({ keepAlive: true, maxSockets: 4, ca: config.caFile ? readFileSync(config.caFile) : undefined, rejectUnauthorized: !config.tlsInsecure })
    : new http.Agent({ keepAlive: true, maxSockets: 4 });

  // Projected ServiceAccount tokens rotate; re-read the file at most once a minute.
  let token = { value: '', at: 0 };
  function bearer() {
    if (!config.tokenFile) return '';
    if (Date.now() - token.at > 60_000) token = { value: readFileSync(config.tokenFile, 'utf8').trim(), at: Date.now() };
    return token.value;
  }

  function request(pathAndQuery, { text: asText = false, accept = null } = {}) {
    return new Promise((resolve, reject) => {
      const headers = { Accept: accept ?? (asText ? 'text/plain, */*' : 'application/json') };
      const t = bearer();
      if (t) headers.Authorization = `Bearer ${t}`;
      // Keep the proxy's path prefix (kubectl proxy may be mounted under a path).
      const target = new URL(url.pathname.replace(/\/$/, '') + pathAndQuery, url.origin);
      const req = transport.request(target, { method: 'GET', headers, agent, timeout: config.requestTimeoutMs }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > MAX_BODY) req.destroy(new Error(`response over ${MAX_BODY >> 20} MB`));
          else chunks.push(c);
        });
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 400) {
            let reason = body.slice(0, 200);
            try {
              reason = JSON.parse(body).message ?? reason;
            } catch {
              /* plain text */
            }
            const err = new Error(`HTTP ${res.statusCode}: ${reason}`);
            err.status = res.statusCode;
            return reject(err);
          }
          if (asText) return resolve(body);
          try {
            resolve(sanitizeResponse(JSON.parse(body), config));
          } catch {
            reject(new Error(`HTTP ${res.statusCode}: non-JSON response`));
          }
        });
      });
      req.on('timeout', () => req.destroy(new Error(`timeout after ${config.requestTimeoutMs}ms`)));
      req.on('error', reject);
      req.end();
    });
  }

  // API versions to try in order: the first that is served wins.
  async function firstFound(paths) {
    let last;
    for (const p of paths) {
      try {
        return await request(p);
      } catch (err) {
        if (err.status !== 404) throw err;
        last = err;
      }
    }
    throw last;
  }

  return {
    get(name) {
      const ep = ENDPOINTS[name];
      if (typeof ep === 'string') return request(ep);
      if (ep.paths) return firstFound(ep.paths).then((list) => toV1(name, list));
      return request(ep.path, { text: ep.text });
    },
    // One object, fresh, for a detail panel. Callers only pass names that
    // exist in the current model.
    getObject: (kind, namespace, name) => firstFound(objectPaths(kind, namespace, name)),
    // API discovery: every namespaced resource that can be listed, in each
    // group's preferred version. Used for the namespace inventory.
    async discover() {
      const groups = [{ base: '/api/v1', group: '', version: 'v1' }];
      const apis = await request('/apis');
      for (const g of apis.groups ?? []) groups.push({ base: `/apis/${g.preferredVersion.groupVersion}`, group: g.name, version: g.preferredVersion.version });
      const res = await Promise.allSettled(groups.map((g) => request(g.base)));
      const out = [];
      res.forEach((r, i) => {
        if (r.status !== 'fulfilled') return;
        for (const x of r.value.resources ?? []) {
          if (!x.namespaced || x.name.includes('/') || !(x.verbs ?? []).includes('list')) continue;
          out.push({ ...groups[i], resource: x.name, kind: x.kind });
        }
      });
      return out;
    },
    // Names and metadata only (PartialObjectMetadataList): no spec, status or data.
    listMeta: (base, resource, namespace) =>
      request(`${base}/namespaces/${encodeURIComponent(namespace)}/${resource}?limit=500`, { accept: 'application/json;as=PartialObjectMetadataList;g=meta.k8s.io;v=v1,application/json' }),
    // What `kubectl get` shows: the printer columns (the CRD's additionalPrinterColumns)
    // with each row's metadata — still no spec, status or data. Servers that
    // cannot render a Table answer with a plain metadata list instead.
    listTable: (base, resource, namespace) =>
      request(`${base}/namespaces/${encodeURIComponent(namespace)}/${resource}?limit=500&includeObject=Metadata`, {
        accept: 'application/json;as=Table;g=meta.k8s.io;v=v1,application/json;as=PartialObjectMetadataList;g=meta.k8s.io;v=v1,application/json',
      }),
    describe: () => `${url.origin}${url.pathname === '/' ? '' : url.pathname}${config.tokenFile ? ' (service account)' : ''}`,
    mock: false,
  };
}

// Fixtures are read once; time-dependent fields are then moved forward (see
// mock.js), so the mock behaves like a live cluster.
function createMockClient(config) {
  const dir = config.mockDir;
  const cache = new Map();
  function load(name) {
    if (!cache.has(name)) {
      const ep = ENDPOINTS[name];
      const text = typeof ep === 'object' && ep.text;
      cache.set(
        name,
        readFile(path.join(dir, `${name}.${text ? 'txt' : 'json'}`), 'utf8').then(
          (s) => (text ? s : JSON.parse(s)),
          (err) => {
            if (err.code === 'ENOENT') {
              const e = new Error(`HTTP 404: no fixture ${name}`);
              e.status = 404;
              throw e;
            }
            throw err;
          },
        ),
      );
    }
    return cache.get(name);
  }
  return {
    get: async (name, at = Date.now()) => {
      const v = await load(name);
      return typeof v === 'string' ? v : toV1(name, evolveFixture(name, structuredClone(v), at, config));
    },
    discover: async () => [],
    listMeta: async () => ({ items: [] }),
    listTable: async () => ({ items: [] }),
    // Detail panels in mock mode: the object from its list fixture.
    getObject: async (kind, namespace, name, at = Date.now()) => {
      const list = evolveFixture(OBJECTS[kind][3], structuredClone(await load(OBJECTS[kind][3])), at, config);
      const it = (list.items ?? []).find((x) => x.metadata.name === name && (!OBJECTS[kind][2] || x.metadata.namespace === namespace));
      if (!it) {
        const e = new Error(`HTTP 404: ${kind} ${namespace ?? ''}/${name} not found`);
        e.status = 404;
        throw e;
      }
      return { ...it, kind };
    },
    describe: () => `mock fixtures in ${dir}/`,
    mock: true,
  };
}
