// The configuration map: how workloads are wired to secrets, config and
// identity, and where those come from.
//
//   Workloads → Secrets / ConfigMaps / ServiceAccounts → external item → store
//
// External items are the things you rotate: an AWS Parameter Store / Secrets
// Manager key (via an ExternalSecret), an Azure Key Vault object (via
// akv2k8s), a cert-manager Certificate, a cloud IAM role (via the
// ServiceAccount). Hover one to see every Secret and workload depending on it.

import { flowMap, graph } from './flowmap.js';

const SRC_TAG = { externalsecret: 'ESO', akv2k8s: 'AKV', 'cert-manager': 'cert' };
const ITEM_KIND = { externalsecret: 'remote key', akv2k8s: 'Key Vault object', 'cert-manager': 'Certificate' };

/**
 * w: the model's `wiring`; model: the whole state (workloads for tones);
 * opts: { width, namespace, q, hideSystem, showConfigMaps, allServiceAccounts, onlySourced, showItems, onOpen }
 */
export function wiringMap(w, model, opts) {
  const q = String(opts.q ?? '').trim().toLowerCase();
  const wlByKey = new Map(model.workloads.map((x) => [`${x.kind}/${x.namespace}/${x.name}`, x]));
  const objByKey = new Map(w.objects.map((o) => [`${o.kind}|${o.key}`, o]));

  // ---- which workloads, which of their references ----
  const keepObj = (o) => {
    if (o.kind === 'configMap' && !opts.showConfigMaps) return false;
    if (o.kind === 'serviceAccount' && !opts.allServiceAccounts && !o.identity) return false;
    if (opts.onlySourced && !(o.source || o.identity)) return false;
    return true;
  };
  // focus: one workload only (the detail view under the workload tiles).
  const shownWl = w.workloads
    .filter((x) => (opts.focus ? x.key === opts.focus : (!opts.namespace || x.namespace === opts.namespace) && !(opts.hideSystem && !opts.namespace && x.system)))
    .map((x) => {
      const refs = [...x.refs.map((r) => objByKey.get(`${r.kind}|${r.key}`)), objByKey.get(`serviceAccount|${x.sa}`)].filter((o) => o && keepObj(o));
      return { ...x, objs: [...new Set(refs)] };
    })
    .filter((x) => x.objs.length)
    .filter((x) => !q || `${x.key} ${x.objs.map((o) => `${o.key} ${(o.source?.items ?? []).map((i) => i.label).join(' ')} ${o.source?.store ?? ''} ${o.identity?.id ?? ''}`).join(' ')}`.toLowerCase().includes(q))
    .sort((a, b) => a.namespace.localeCompare(b.namespace) || a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));

  // "no source" only means something when some Secrets in the cluster do have one.
  const anySource = w.objects.some((o) => o.source);
  const g = graph();
  let route = 0;
  const wlRow = new Map(shownWl.map((x, i) => [x.key, i]));
  const avg = (xs) => (xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : Infinity);

  // ---- column 0: workloads (not in the focused view: the drawer is the workload) ----
  for (const x of opts.focus ? [] : shownWl) {
    const m = wlByKey.get(x.key);
    g.node(`w:${x.key}`, {
      col: 0,
      kind: 'workload',
      title: x.name,
      tail: true,
      sub: `${x.kind.toLowerCase()} · ${x.namespace} · ${x.objs.length} ref${x.objs.length === 1 ? '' : 's'}`,
      tone: m?.tone ?? 'none',
      tip: [`${x.kind} ${x.namespace}/${x.name}`, ...x.objs.slice(0, 12).map((o) => `${o.kind} ${o.name}${o.source ? ` ← ${o.source.store}` : ''}${o.identity ? ` → ${o.identity.label}` : ''}`), x.objs.length > 12 ? `+${x.objs.length - 12} more` : '', x.kind !== 'Pod' ? 'click for details' : ''],
      onClick: x.kind !== 'Pod' ? () => opts.onOpen('workload', x.key) : null,
    });
  }

  // ---- column 1: Secrets / ConfigMaps / ServiceAccounts, ordered by their users ----
  const objUsers = new Map();
  for (const x of shownWl) for (const o of x.objs) {
    const k = `${o.kind}|${o.key}`;
    if (!objUsers.has(k)) objUsers.set(k, { o, users: [] });
    objUsers.get(k).users.push(x.key);
  }
  const objs = [...objUsers.values()].sort((a, b) => avg(a.users.map((u) => wlRow.get(u))) - avg(b.users.map((u) => wlRow.get(u))) || a.o.key.localeCompare(b.o.key));
  for (const { o } of objs) {
    const id = `o:${o.kind}|${o.key}`;
    const src = o.source;
    const tone = src ? (src.ready === false ? 'warning' : 'ok') : o.identity ? 'ok' : 'none';
    g.node(id, {
      col: 1,
      kind: o.kind === 'secret' ? 'service' : o.kind === 'serviceAccount' ? 'controller' : 'host',
      title: o.name,
      tail: true,
      sub: `${o.kind === 'configMap' ? 'ConfigMap' : o.kind === 'serviceAccount' ? 'ServiceAccount' : 'Secret'} · ${o.namespace} · ${o.users.length} user${o.users.length === 1 ? '' : 's'}`,
      tone,
      tags: [src ? SRC_TAG[src.kind] : null, o.identity ? (o.identity.kind === 'aws-iam' ? 'IAM' : 'WI') : null, o.kind === 'secret' && !src && anySource ? 'no source' : null].filter(Boolean),
      tip: [
        `${o.kind} ${o.key}`,
        o.via?.length ? `used via ${o.via.join(', ')}` : '',
        `used by ${o.users.map((u) => u.split('/').slice(1).join('/')).slice(0, 8).join(', ')}${o.users.length > 8 ? ` +${o.users.length - 8}` : ''}`,
        src ? `from ${src.kind === 'externalsecret' ? `ExternalSecret ${src.ref}` : src.kind === 'akv2k8s' ? `akv2k8s ${src.ref}` : `Certificate ${src.ref}`} · ${src.store}` : o.kind === 'secret' ? 'no known source (created by hand, Helm, or another tool)' : '',
        src?.ready === false ? `NOT SYNCED: ${src.message ?? ''}` : src?.refreshed ? `refreshed ${new Date(src.refreshed).toLocaleString()}${src.interval ? ` · every ${src.interval}` : ''}` : src?.synced ? `synced ${new Date(src.synced).toLocaleString()}` : '',
        o.identity ? `cloud identity: ${o.identity.id}` : '',
      ],
    });
  }

  // ---- columns 2–3: external items and their stores ----
  const itemRow = new Map();
  const items = new Map(); // id → { label, kind, store, objs:Set, ready }
  const storeOf = new Map(); // store label → Set(item ids)
  for (const { o } of objs) {
    const entries = o.source
      ? (opts.showItems ? o.source.items : []).map((i) => ({ id: i.id, label: i.label, kind: ITEM_KIND[o.source.kind] ?? 'item', store: o.source.store, ready: o.source.ready }))
      : o.identity && opts.showItems
        ? [{ id: `id:${o.identity.id}`, label: o.identity.label, kind: 'cloud identity', store: o.identity.store, ready: true }]
        : [];
    for (const e of entries) {
      if (!items.has(e.id)) items.set(e.id, { ...e, objs: new Set() });
      items.get(e.id).objs.add(`o:${o.kind}|${o.key}`);
    }
    // Without the items column, a sourced object links straight to its store,
    // and a ServiceAccount to its cloud role (the role is what matters there).
    const direct = !opts.showItems ? (o.source ? o.source.store : o.identity ? o.identity.label : null) : null;
    if (direct) {
      if (!storeOf.has(direct)) storeOf.set(direct, new Set());
      storeOf.get(direct).add(`o:${o.kind}|${o.key}`);
    }
  }
  const objRow = new Map(objs.map(({ o }, i) => [`o:${o.kind}|${o.key}`, i]));
  const itemList = [...items.values()].sort((a, b) => avg([...a.objs].map((x) => objRow.get(x))) - avg([...b.objs].map((x) => objRow.get(x))) || a.label.localeCompare(b.label));
  itemList.forEach((it, i) => itemRow.set(it.id, i));
  for (const it of itemList) {
    // Count across the whole cluster, not just what is drawn (matters in the focused view).
    const allObjs = w.objects.filter((o) => (o.source?.items ?? []).some((z) => z.id === it.id) || (o.identity && `id:${o.identity.id}` === it.id));
    const users = new Set(allObjs.flatMap((o) => o.users));
    if (allObjs.length > it.objs.size) it.total = allObjs.length;
    g.node(`i:${it.id}`, {
      col: 2,
      kind: 'service',
      title: it.label,
      tail: true,
      sub: `${it.kind} · ${it.total ?? it.objs.size} object${(it.total ?? it.objs.size) === 1 ? '' : 's'} · ${users.size} workload${users.size === 1 ? '' : 's'}`,
      tone: it.ready === false ? 'warning' : 'ok',
      tip: [it.label, it.kind, `in ${it.store}`, `rotating it affects ${users.size} workload(s): ${[...users].map((u) => u.split('/').slice(1).join('/')).slice(0, 10).join(', ')}${users.size > 10 ? ' …' : ''}`],
    });
    if (!storeOf.has(it.store)) storeOf.set(it.store, new Set());
    storeOf.get(it.store).add(`i:${it.id}`);
  }
  // Empty columns are dropped (a cluster without external-secrets / akv2k8s / cloud roles).
  const itemsCol = opts.showItems && itemList.length > 0;
  for (const [label, members] of storeOf) {
    const st = (w.stores ?? []).find((s) => s.label === label);
    g.node(`s:${label}`, {
      col: itemsCol ? 3 : 2,
      kind: 'lb',
      title: label,
      sub: label.startsWith('IAM role') || label.startsWith('Azure identity') || label.startsWith('GCP SA') ? `cloud identity · ${members.size} ServiceAccount${members.size === 1 ? '' : 's'}` : `${members.size} ${opts.showItems ? 'item' : 'secret'}${members.size === 1 ? '' : 's'}${st ? ` · ${st.key}` : ''}`,
      tone: st?.ready === false ? 'critical' : 'ok',
      tip: [label, st ? `${st.key}${st.ready === false ? ` — NOT READY: ${st.message ?? ''}` : ''}` : '', `${members.size} ${opts.showItems ? 'external item(s)' : 'secret(s)'} come from here`],
    });
  }

  // ---- edges and routes: one route per (workload, object), through its items to the store ----
  for (const x of shownWl) {
    for (const o of x.objs) {
      const oId = `o:${o.kind}|${o.key}`;
      const r = route++;
      const chain = [`w:${x.key}`, oId];
      g.edge(`w:${x.key}`, oId, r, { bad: o.source?.ready === false });
      for (const it of itemList.filter((i) => i.objs.has(oId))) {
        g.edge(oId, `i:${it.id}`, r);
        g.edge(`i:${it.id}`, `s:${it.store}`, r);
        chain.push(`i:${it.id}`, `s:${it.store}`);
      }
      const direct = !opts.showItems ? (o.source ? o.source.store : o.identity ? o.identity.label : null) : null;
      if (direct) {
        g.edge(oId, `s:${direct}`, r);
        chain.push(`s:${direct}`);
      }
      g.route(r, chain);
    }
  }

  const { nodes, edges } = g.out();
  if (opts.focus) for (const n of nodes) n.col -= 1;
  return flowMap({
    columns: [
      ...(opts.focus ? [] : [{ title: 'Workloads', weight: 1.1 }]),
      { title: opts.focus ? 'Uses' : opts.showConfigMaps ? 'Secrets · ConfigMaps · ServiceAccounts' : 'Secrets · ServiceAccounts', weight: 1.2 },
      ...(itemsCol ? [{ title: opts.focus ? 'Remote keys' : 'Remote keys · vault objects', weight: 1.3 }] : []),
      ...(storeOf.size ? [{ title: 'Stores', weight: 0.9, layout: 'centre' }] : []),
    ],
    nodes,
    edges,
    width: opts.width,
    ...(opts.minWidth ? { minWidth: opts.minWidth } : {}),
    label: 'Configuration map: workloads, secrets, external sources',
  });
}
