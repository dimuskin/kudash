import { hpaSummary, netpolSummary, pdbSummary } from './related.js';
import { cpuCores, memBytes, ts } from './units.js';

// Everything the dashboard knows that lives in one namespace, grouped by kind,
// for the Namespaces tab and its detail panel. Secrets and ConfigMaps are never
// listed (the dashboard has no access to them): only those that workloads
// reference, by name.

const list = (x) => x?.items ?? [];
const inNs = (ns) => (o) => o.metadata?.namespace === ns;
const cond = (o, type) => o?.status?.conditions?.find((c) => c.type === type);

/** Object counts per namespace, for the table. One pass per list. */
export function namespaceCounts(raw, model) {
  const out = new Map();
  const bump = (ns, k, n = 1) => {
    if (!ns) return;
    if (!out.has(ns)) out.set(ns, {});
    const c = out.get(ns);
    c[k] = (c[k] ?? 0) + n;
  };
  for (const w of model.workloads ?? []) {
    bump(w.namespace, 'workloads');
    if (w.tone === 'critical' || w.tone === 'warning') bump(w.namespace, 'badWorkloads');
  }
  for (const p of model.pods ?? []) {
    if (p.terminal) continue;
    if (p.tone === 'critical' || p.tone === 'warning') bump(p.namespace, 'badPods');
  }
  for (const s of model.network?.services ?? []) bump(s.namespace, 'services');
  for (const i of list(raw.ingresses)) bump(i.metadata.namespace, 'ingresses');
  for (const v of model.storage?.pvcs ?? []) {
    bump(v.namespace, 'pvcs');
    bump(v.namespace, 'pvcBytes', v.capacity ?? v.requested ?? 0);
  }
  for (const o of model.wiring?.objects ?? []) if (o.kind === 'secret' || o.kind === 'configMap') bump(o.namespace, o.kind === 'secret' ? 'secrets' : 'configMaps');
  for (const [k, name] of [['horizontalpodautoscalers', 'hpas'], ['poddisruptionbudgets', 'pdbs'], ['networkpolicies', 'netpols'], ['resourcequotas', 'quotas'], ['certificates', 'certificates'], ['externalsecrets', 'externalSecrets'], ['akvsecrets', 'akvSecrets']])
    for (const o of list(raw[k])) bump(o.metadata.namespace, name);
  return out;
}

const quotaRow = (hard, used, key) => {
  const isMem = /memory|storage/.test(key);
  const parse = (v) => (v == null ? null : isMem ? memBytes(v) : /cpu/.test(key) ? cpuCores(v) : Number(v));
  const h = parse(hard);
  const u = parse(used);
  return { key, hard, used: used ?? '0', pct: h ? (u ?? 0) / h : null, unit: isMem ? 'bytes' : /cpu/.test(key) ? 'cores' : 'count' };
};

export function buildNamespaceDetail(name, raw, model, { events = [], now = Date.now() } = {}) {
  const nsObj = list(raw.namespaces).find((n) => n.metadata.name === name) ?? null;
  const f = inNs(name);
  const labels = nsObj?.metadata?.labels ?? {};
  const annotations = Object.fromEntries(Object.entries(nsObj?.metadata?.annotations ?? {}).filter(([k]) => !/last-applied-configuration|managedFields/.test(k)));
  const agg = (model.namespaces ?? []).find((n) => n.name === name) ?? null;

  const workloads = (model.workloads ?? [])
    .filter((w) => w.namespace === name)
    .map((w) => ({ kind: w.kind, name: w.name, key: `${w.kind}/${w.namespace}/${w.name}`, tone: w.tone, problem: w.problem, ready: w.ready, desired: w.desired, schedule: w.schedule ?? null, suspended: w.suspended ?? false, badges: w.badges ?? [], ageMs: w.ageMs }));
  const pods = (model.pods ?? [])
    .filter((p) => p.namespace === name && !p.terminal)
    .map((p) => ({ name: p.name, status: p.status, tone: p.tone, node: p.node, restarts: p.restarts, workload: p.workload ? `${p.workload.kind}/${p.workload.name}` : null }));
  const terminalPods = (model.pods ?? []).filter((p) => p.namespace === name && p.terminal).length;
  const services = (model.network?.services ?? [])
    .filter((s) => s.namespace === name)
    .map((s) => ({ name: s.name, type: s.type, ports: s.ports.map((p) => `${p.port}${p.nodePort ? `:${p.nodePort}` : ''}/${p.protocol}`), endpoints: s.endpoints, selector: Boolean(s.selector && Object.keys(s.selector).length), externalName: s.externalName, externalIPs: s.externalIPs, workloads: s.workloads ?? [] }));
  const ingresses = list(raw.ingresses)
    .filter(f)
    .map((i) => ({ name: i.metadata.name, class: i.spec?.ingressClassName ?? i.metadata.annotations?.['kubernetes.io/ingress.class'] ?? null, hosts: [...new Set((i.spec?.rules ?? []).map((r) => r.host ?? '*'))], tls: (i.spec?.tls ?? []).length > 0 }));
  const certificates = (model.network?.certificates ?? []).filter((c) => c.namespace === name || c.key?.startsWith(`${name}/`)).map((c) => ({ name: c.name ?? c.key.split('/')[1], ready: c.ready, reason: c.reason ?? null, notAfter: c.notAfter ?? null, dnsNames: c.dnsNames ?? [] }));
  const pvcs = (model.storage?.pvcs ?? []).filter((v) => v.namespace === name).map((v) => ({ key: v.key, name: v.name, phase: v.phase, class: v.class, capacity: v.capacity ?? v.requested, usedPct: v.fs?.usedPct ?? null, node: v.node ?? null, users: [...new Set(v.usedBy.map((u) => u.workload).filter(Boolean))] }));
  const config = (model.wiring?.objects ?? [])
    .filter((o) => o.namespace === name && (o.kind === 'secret' || o.kind === 'configMap'))
    .map((o) => ({ kind: o.kind === 'secret' ? 'Secret' : 'ConfigMap', name: o.name, users: o.users.length, source: o.source ? { kind: o.source.kind, ready: o.source.ready ?? null } : null }));
  const serviceAccounts = list(raw.serviceaccounts)
    .filter(f)
    .map((s) => {
      const a = s.metadata.annotations ?? {};
      return { name: s.metadata.name, identity: a['eks.amazonaws.com/role-arn'] ? 'AWS IAM' : a['azure.workload.identity/client-id'] ? 'Azure WI' : a['iam.gke.io/gcp-service-account'] ? 'GCP' : null, automount: s.automountServiceAccountToken ?? true };
    });
  const hpas = list(raw.horizontalpodautoscalers).filter(f).map(hpaSummary);
  const pdbs = list(raw.poddisruptionbudgets).filter(f).map(pdbSummary);
  const netpols = list(raw.networkpolicies).filter(f).map(netpolSummary);
  const monitors = [...list(raw.servicemonitors).filter(f).map((m) => ({ kind: 'ServiceMonitor', name: m.metadata.name })), ...list(raw.podmonitors).filter(f).map((m) => ({ kind: 'PodMonitor', name: m.metadata.name }))];
  const roles = list(raw.roles).filter(f).map((r) => ({ name: r.metadata.name, rules: (r.rules ?? []).length }));
  const roleBindings = list(raw.rolebindings)
    .filter(f)
    .map((b) => ({ name: b.metadata.name, role: `${b.roleRef?.kind} ${b.roleRef?.name}`, subjects: (b.subjects ?? []).map((s) => `${s.kind} ${s.namespace && s.namespace !== name ? `${s.namespace}/` : ''}${s.name}`) }));
  const externalSecrets = [
    ...list(raw.externalsecrets).filter(f).map((e) => ({ kind: 'ExternalSecret', name: e.metadata.name, target: e.spec?.target?.name ?? e.metadata.name, store: e.spec?.secretStoreRef?.name ?? null, ready: cond(e, 'Ready')?.status === 'True', reason: cond(e, 'Ready')?.reason ?? null })),
    ...list(raw.akvsecrets).filter(f).map((e) => ({ kind: 'AzureKeyVaultSecret', name: e.metadata.name, target: e.spec?.output?.secret?.name ?? null, store: e.spec?.vault?.name ?? null, ready: null, reason: null })),
    ...list(raw.secretstores).filter(f).map((e) => ({ kind: 'SecretStore', name: e.metadata.name, target: null, store: Object.keys(e.spec?.provider ?? {})[0] ?? null, ready: cond(e, 'Ready') ? cond(e, 'Ready').status === 'True' : null, reason: cond(e, 'Ready')?.reason ?? null })),
  ];

  const quotas = list(raw.resourcequotas)
    .filter(f)
    .map((q) => ({ name: q.metadata.name, rows: Object.entries(q.status?.hard ?? q.spec?.hard ?? {}).map(([k, v]) => quotaRow(v, q.status?.used?.[k], k)) }));
  const limitRanges = list(raw.limitranges)
    .filter(f)
    .map((l) => ({
      name: l.metadata.name,
      rows: (l.spec?.limits ?? []).flatMap((x) =>
        ['default', 'defaultRequest', 'max', 'min'].filter((k) => x[k]).map((k) => `${x.type} ${k}: ${Object.entries(x[k]).map(([r, v]) => `${r} ${v}`).join(', ')}`),
      ),
    }));

  const since = now - 3600_000;
  const evts = events.filter((e) => e.namespace === name && e.type === 'Warning');
  const recentWarnings = evts
    .filter((e) => (e.last ?? 0) >= now - 24 * 3600_000)
    .sort((a, b) => (b.last ?? 0) - (a.last ?? 0))
    .slice(0, 15)
    .map((e) => ({ kind: e.kind, name: e.name, reason: e.reason, message: e.message, count: e.count, last: e.last }));
  // Issues about this namespace: by ref, or naming "<ns>/" in the title / detail.
  const needle = `${name}/`;
  const issues = (model.issues ?? []).filter((i) => (i.ref?.key ?? '').includes(needle) || (i.ref?.kind === 'node' ? false : `${i.title} ${i.detail ?? ''}`.includes(needle)));

  return {
    name,
    phase: nsObj?.status?.phase ?? agg?.phase ?? null,
    ageMs: nsObj ? now - (ts(nsObj.metadata.creationTimestamp) ?? now) : null,
    labels,
    annotations,
    podSecurity: Object.fromEntries(Object.entries(labels).filter(([k]) => k.startsWith('pod-security.kubernetes.io/')).map(([k, v]) => [k.split('/')[1], v])),
    usage: agg ? { pods: agg.pods, cpuReq: agg.cpuReq, memReq: agg.memReq, cpuUsage: agg.cpuUsage, memUsage: agg.memUsage } : null,
    workloads,
    pods,
    terminalPods,
    services,
    ingresses,
    certificates,
    pvcs,
    config,
    serviceAccounts,
    hpas,
    pdbs,
    netpols,
    netpolsKnown: raw.networkpolicies != null,
    monitors,
    roles,
    roleBindings,
    rbacKnown: raw.rolebindings != null,
    externalSecrets,
    quotas,
    quotasKnown: raw.resourcequotas != null,
    limitRanges,
    warnings1h: evts.filter((e) => (e.last ?? 0) >= since).reduce((s, e) => s + (e.count ?? 1), 0),
    recentWarnings,
    issues,
  };
}
