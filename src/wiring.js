import { ts } from './units.js';

// How workloads are wired to their configuration and identity — names only:
//
//   workload → Secret / ConfigMap / ServiceAccount → external item → store
//
// - Secrets and ConfigMaps come from the pod template: env secretKeyRef /
//   configMapKeyRef, envFrom, volumes (also projected), imagePullSecrets.
// - A Secret's source: an akv2k8s entry (Azure Key Vault object), an
//   ExternalSecret (its remote keys, e.g. AWS Parameter Store paths), or a
//   cert-manager Certificate. Others were created some other way.
// - A ServiceAccount's cloud identity: IRSA (eks.amazonaws.com/role-arn),
//   Azure Workload Identity, GKE Workload Identity.
//
// Answers "if I rotate this parameter / vault object, what restarts?" and
// "which workloads hold cloud permissions?". Reads no Secret and no value.

const list = (x) => x?.items ?? [];
const nsName = (o) => `${o.metadata?.namespace ?? ''}/${o.metadata?.name}`;
const cond = (o, type) => o?.status?.conditions?.find((c) => c.type === type);

// Volumes every pod gets (service-account token + cluster CA): noise.
const AUTO_PROJECTED = /^kube-api-access-/;
const AUTO_CONFIGMAPS = new Set(['kube-root-ca.crt', 'openshift-service-ca.crt']);

function templateOf(kind, obj) {
  if (kind === 'CronJob') return obj.spec?.jobTemplate?.spec?.template;
  if (kind === 'Pod') return { metadata: obj.metadata, spec: obj.spec };
  return obj.spec?.template;
}

/** Secret / ConfigMap references of a pod template: Map("secret|ns/name" → {kind, name, via:Set, keys:Set}). */
export function refsOf(spec, ns) {
  const refs = new Map();
  const add = (kind, name, via, key) => {
    if (!name || (kind === 'configMap' && AUTO_CONFIGMAPS.has(name))) return;
    const k = `${kind}|${ns}/${name}`;
    if (!refs.has(k)) refs.set(k, { kind, key: `${ns}/${name}`, name, via: new Set(), keys: new Set() });
    refs.get(k).via.add(via);
    if (key) refs.get(k).keys.add(key);
  };
  for (const c of [...(spec?.initContainers ?? []), ...(spec?.containers ?? [])]) {
    for (const e of c.env ?? []) {
      if (e.valueFrom?.secretKeyRef) add('secret', e.valueFrom.secretKeyRef.name, 'env', e.valueFrom.secretKeyRef.key);
      if (e.valueFrom?.configMapKeyRef) add('configMap', e.valueFrom.configMapKeyRef.name, 'env', e.valueFrom.configMapKeyRef.key);
    }
    for (const e of c.envFrom ?? []) {
      if (e.secretRef) add('secret', e.secretRef.name, 'envFrom');
      if (e.configMapRef) add('configMap', e.configMapRef.name, 'envFrom');
    }
  }
  for (const v of spec?.volumes ?? []) {
    if (v.secret) add('secret', v.secret.secretName, 'volume');
    if (v.configMap) add('configMap', v.configMap.name, 'volume');
    if (v.projected && !AUTO_PROJECTED.test(v.name)) {
      for (const s of v.projected.sources ?? []) {
        if (s.secret) add('secret', s.secret.name, 'volume');
        if (s.configMap) add('configMap', s.configMap.name, 'volume');
      }
    }
  }
  for (const p of spec?.imagePullSecrets ?? []) add('secret', p.name, 'imagePull');
  return refs;
}

function storeLabel(store) {
  const p = store?.spec?.provider ?? {};
  const [type, cfg] = Object.entries(p)[0] ?? [];
  if (!type) return store?.metadata?.name ?? '?';
  if (type === 'aws') return `AWS ${cfg?.service ?? 'SecretsManager'}${cfg?.region ? ` ${cfg.region}` : ''}`;
  if (type === 'azurekv') return `Azure Key Vault${cfg?.vaultUrl ? ` ${cfg.vaultUrl.replace(/^https:\/\/|\..*$/g, '')}` : ''}`;
  if (type === 'gcpsm') return `GCP Secret Manager${cfg?.projectID ? ` ${cfg.projectID}` : ''}`;
  if (type === 'vault') return `Vault${cfg?.server ? ` ${cfg.server.replace(/^https?:\/\//, '')}` : ''}`;
  return type;
}

export function buildWiring(raw, { workloads = [], pods = [] } = {}) {
  const issues = [];
  const issue = (severity, title, detail, extra = {}) => issues.push({ severity, source: 'config', title, detail, ...extra });
  const wlByKey = new Map(workloads.map((w) => [`${w.kind}/${w.namespace}/${w.name}`, w]));

  // ---- workloads and their references ----
  const sources = [
    ['Deployment', raw.deployments],
    ['StatefulSet', raw.statefulsets],
    ['DaemonSet', raw.daemonsets],
    ['CronJob', raw.cronjobs],
    ['Job', { items: list(raw.jobs).filter((j) => !j.metadata.ownerReferences?.some((o) => o.kind === 'CronJob')) }],
    ['Pod', { items: list(raw.pods).filter((p) => !p.metadata.ownerReferences?.length && !['Succeeded', 'Failed'].includes(p.status?.phase)) }],
  ];
  const wls = [];
  for (const [kind, l] of sources) {
    for (const o of list(l)) {
      const t = templateOf(kind, o);
      const ns = o.metadata.namespace;
      const refs = refsOf(t?.spec, ns);
      const sa = t?.spec?.serviceAccountName || t?.spec?.serviceAccount || 'default';
      const key = `${kind}/${ns}/${o.metadata.name}`;
      wls.push({ key, kind, namespace: ns, name: o.metadata.name, sa: `${ns}/${sa}`, refs: [...refs.values()].map((r) => ({ ...r, via: [...r.via], keys: [...r.keys] })), tone: wlByKey.get(key)?.tone ?? 'none', system: wlByKey.get(key)?.system ?? false });
    }
  }

  // ---- ServiceAccounts: cloud identity, pull secrets ----
  const saByKey = new Map();
  for (const a of list(raw.serviceaccounts)) {
    const ann = a.metadata.annotations ?? {};
    const identity = ann['eks.amazonaws.com/role-arn']
      ? { kind: 'aws-iam', id: ann['eks.amazonaws.com/role-arn'], label: `IAM role ${ann['eks.amazonaws.com/role-arn'].replace(/^.*:role\//, '')}`, store: 'AWS IAM' }
      : ann['azure.workload.identity/client-id']
        ? { kind: 'azure-wi', id: ann['azure.workload.identity/client-id'], label: `Azure identity ${ann['azure.workload.identity/client-id']}`, store: 'Azure Entra ID' }
        : ann['iam.gke.io/gcp-service-account']
          ? { kind: 'gcp-wi', id: ann['iam.gke.io/gcp-service-account'], label: `GCP SA ${ann['iam.gke.io/gcp-service-account']}`, store: 'GCP IAM' }
          : null;
    saByKey.set(nsName(a), { key: nsName(a), namespace: a.metadata.namespace, name: a.metadata.name, identity, pullSecrets: (a.imagePullSecrets ?? []).map((p) => p.name), automount: a.automountServiceAccountToken !== false });
  }
  // A ServiceAccount's imagePullSecrets apply to every pod using it.
  for (const w of wls) {
    const sa = saByKey.get(w.sa);
    for (const p of sa?.pullSecrets ?? []) if (!w.refs.some((r) => r.kind === 'secret' && r.name === p)) w.refs.push({ kind: 'secret', key: `${w.namespace}/${p}`, name: p, via: ['imagePull (SA)'], keys: [] });
  }

  // ---- where Secrets come from ----
  const secretSource = new Map(); // ns/name → source
  // Several akv2k8s entries (one per key) can write into one Secret: merge their items.
  const addSource = (key, src) => {
    const prev = secretSource.get(key);
    if (prev && prev.kind === src.kind) {
      for (const it of src.items) if (!prev.items.some((x) => x.id === it.id)) prev.items.push(it);
      if (src.ready === false) Object.assign(prev, { ready: false, message: src.message ?? prev.message });
      if (src.synced && (!prev.synced || src.synced < prev.synced)) prev.synced = src.synced;
      if (prev.store !== src.store && !prev.store.includes(src.store)) prev.store = `${prev.store}, ${src.store}`;
      return;
    }
    if (!prev) secretSource.set(key, src);
  };
  for (const a of list(raw.akvsecrets)) {
    const out = a.spec?.output?.secret?.name;
    if (!out) continue;
    addSource(`${a.metadata.namespace}/${out}`, {
      kind: 'akv2k8s',
      ref: nsName(a),
      store: `Azure Key Vault ${a.spec?.vault?.name ?? '?'}`,
      items: [{ id: `akv:${a.spec?.vault?.name}/${a.spec?.vault?.object?.name}`, label: `${a.spec?.vault?.name}/${a.spec?.vault?.object?.name}`, type: a.spec?.vault?.object?.type ?? null }],
      ready: true,
      synced: ts(a.status?.lastAzureUpdate),
    });
  }
  const stores = new Map();
  for (const s of [...list(raw.clustersecretstores), ...list(raw.secretstores)]) {
    const key = s.kind === 'ClusterSecretStore' || !s.metadata.namespace ? `ClusterSecretStore/${s.metadata.name}` : `SecretStore/${s.metadata.namespace}/${s.metadata.name}`;
    const ready = cond(s, 'Ready');
    stores.set(key, { key, label: storeLabel(s), ready: ready ? ready.status === 'True' : null, message: ready?.message ?? null });
  }
  for (const e of list(raw.externalsecrets)) {
    const ns = e.metadata.namespace;
    const target = e.spec?.target?.name ?? e.metadata.name;
    const ref = e.spec?.secretStoreRef ?? {};
    const storeKey = ref.kind === 'ClusterSecretStore' ? `ClusterSecretStore/${ref.name}` : `SecretStore/${ns}/${ref.name}`;
    const st = stores.get(storeKey);
    const keys = [
      ...(e.spec?.data ?? []).map((d) => d.remoteRef?.key && `${d.remoteRef.key}${d.remoteRef.property ? `#${d.remoteRef.property}` : ''}`),
      ...(e.spec?.dataFrom ?? []).map((d) => d.extract?.key ?? (d.find?.path ? `${d.find.path}/*` : d.find?.name?.regexp ? `~${d.find.name.regexp}` : null)),
    ].filter(Boolean);
    const ready = cond(e, 'Ready');
    addSource(`${ns}/${target}`, {
      kind: 'externalsecret',
      ref: nsName(e),
      store: st?.label ?? `${ref.kind ?? 'SecretStore'} ${ref.name ?? '?'}`,
      storeKey,
      items: [...new Set(keys)].map((k) => ({ id: `ext:${storeKey}|${k}`, label: k })),
      ready: ready ? ready.status === 'True' : null,
      message: ready && ready.status !== 'True' ? (ready.message ?? ready.reason ?? null) : null,
      refreshed: ts(e.status?.refreshTime),
      interval: e.spec?.refreshInterval ?? null,
    });
  }
  for (const c of list(raw.certificates)) {
    const k = `${c.metadata.namespace}/${c.spec?.secretName}`;
    if (secretSource.has(k)) continue;
    const r = cond(c, 'Ready');
    const issuer = c.spec?.issuerRef ? `${c.spec.issuerRef.kind ?? 'Issuer'}/${c.spec.issuerRef.name}` : 'cert-manager';
    addSource(k, { kind: 'cert-manager', ref: nsName(c), store: `cert-manager ${issuer}`, items: [{ id: `cm:${nsName(c)}`, label: `Certificate ${c.metadata.name}` }], ready: r ? r.status === 'True' : null, message: r && r.status !== 'True' ? (r.message ?? null) : null });
  }

  // ---- Secret / ConfigMap / SA objects with their users ----
  const objs = new Map(); // "secret|ns/name" → {...}
  for (const w of wls) {
    for (const r of w.refs) {
      const k = `${r.kind}|${r.key}`;
      if (!objs.has(k)) objs.set(k, { kind: r.kind, key: r.key, name: r.name, namespace: r.key.split('/')[0], users: [], via: new Set(), source: r.kind === 'secret' ? (secretSource.get(r.key) ?? null) : null });
      const o = objs.get(k);
      o.users.push(w.key);
      for (const v of r.via) o.via.add(v);
    }
    const sa = saByKey.get(w.sa) ?? { key: w.sa, namespace: w.namespace, name: w.sa.split('/')[1], identity: null };
    const k = `serviceAccount|${w.sa}`;
    if (!objs.has(k)) objs.set(k, { kind: 'serviceAccount', key: w.sa, name: sa.name, namespace: sa.namespace, users: [], via: new Set(), identity: sa.identity, automount: sa.automount ?? true });
    objs.get(k).users.push(w.key);
  }
  const objects = [...objs.values()].map((o) => ({ ...o, via: [...o.via] }));

  // ---- issues ----
  const notSynced = objects.filter((o) => o.source && o.source.ready === false);
  for (const o of notSynced) {
    issue('warning', `${o.source.kind === 'externalsecret' ? 'ExternalSecret' : o.source.kind === 'cert-manager' ? 'Certificate' : 'Source'} for Secret ${o.key} is not synced`, `${o.source.message ?? 'not Ready'} · from ${o.source.store} · used by ${o.users.map((u) => u.split('/').slice(1).join('/')).join(', ')}`, {
      hint: 'The Secret keeps its last synced values (or does not exist yet); new or rotated values do not arrive.',
    });
  }
  for (const s of stores.values()) {
    if (s.ready === false) issue('critical', `${s.key} is not ready`, `${s.label} · ${s.message ?? ''} — no ExternalSecret using it can sync`);
  }

  return {
    workloads: wls,
    objects,
    stores: [...stores.values()],
    akv: raw.akvsecrets != null,
    externalSecrets: raw.externalsecrets != null,
    issues,
  };
}
