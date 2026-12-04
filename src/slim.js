// What /api/state sends: the model minus what the page never reads.
//
// The model keeps these fields: the server uses them for findings and detail
// panels (impact → node panel, grants → RBAC panels, filesystems → storage
// issues). Only the response is trimmed, with copies, so the cached model
// stays whole. Checked against the page by tracing every property it reads
// (all tabs, filters, maps, drawers) and by searching public/*.js.

const omit = (o, keys) => {
  if (!o) return o;
  const c = { ...o };
  for (const k of keys) delete c[k];
  return c;
};

export function clientState(model) {
  const { impact, ...m } = model; // node panel only, built on the server
  void impact;
  return {
    ...m,
    pods: m.pods.map((p) => omit(p, ['uid', 'pendingSince'])),
    network: m.network && {
      ...m.network,
      // Services: ready / total only; the nodes are shown for load balancers.
      services: m.network.services.map((s) => ({ ...omit(s, ['selectedPods']), endpoints: s.endpoints && omit(s.endpoints, ['nodes']) })),
      hosts: m.network.hosts.map((h) => (h.served ? { ...h, served: omit(h.served, ['fingerprint']) } : h)),
    },
    storage: m.storage && { ...omit(m.storage, ['filesystems']), pvcs: m.storage.pvcs.map((v) => omit(v, ['fsKey'])) },
    security: m.security && {
      ...m.security,
      // The tab needs which role, where and whether it is the platform's; the
      // RBAC panels (/api/rbac) get the rest from the full model.
      subjects: m.security.subjects.map((s) => ({ ...omit(s, ['nsExists', 'own', 'automount']), grants: s.grants.map((g) => omit(g, ['binding', 'roleFound'])) })),
      bindings: m.security.bindings.map((b) => omit(b, ['created'])),
    },
  };
}

// Chart points: {t, v} with 17-digit floats were most of every chart response.
// Charts and their labels show 2-3 digits; 4 significant digits keep the lines
// and the numbers next to them exact enough. Returns a copy: the caches keep
// the full values.
export const round4 = (v) => (typeof v !== 'number' || !Number.isFinite(v) ? v : Number(v.toPrecision(4)));
const isPoint = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && 't' in x && 'v' in x && Object.keys(x).length === 2;
export function roundChartPoints(x) {
  if (Array.isArray(x)) return x.length && isPoint(x[0]) ? x.map((p) => (isPoint(p) ? { t: p.t, v: round4(p.v) } : p)) : x.map(roundChartPoints);
  if (x === null || typeof x !== 'object') return x;
  const out = {};
  for (const [k, v] of Object.entries(x)) out[k] = roundChartPoints(v);
  return out;
}

// /api/history samples ({t, nodes: {name: {cpu, mem}}, …}): every number but
// the timestamps, to 4 significant digits (sparklines and their labels).
export function roundNumbers(x, key = '') {
  if (typeof x === 'number') return key === 't' || key.endsWith('At') ? x : round4(x);
  if (Array.isArray(x)) return x.map((y) => roundNumbers(y));
  if (x === null || typeof x !== 'object') return x;
  const out = {};
  for (const [k, v] of Object.entries(x)) out[k] = roundNumbers(v, k);
  return out;
}
