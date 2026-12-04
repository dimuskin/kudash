// Security tab: who may do what in the Kubernetes API, cluster-wide.
//
//   subject (ServiceAccount / User / Group)
//     ← RoleBinding (one namespace) / ClusterRoleBinding (every namespace)
//       → Role / ClusterRole → rules → flagged rights (access.js ruleRisks)
//
// "Platform" objects (the API server's defaults, cloud add-ons) are kept but
// marked system, and the tab hides them unless asked: on AKS / GKE they are
// most of the bindings. A binding is platform by its name (system:…) or by the
// labels the platform puts on what it manages, not by its namespace: an
// unlabeled binding in kube-system is somebody's own and stays visible.
//
// Groups are subjects of their own. system:serviceaccounts[:<ns>] and
// system:authenticated reach many identities at once, so their grants are a
// finding, not copied onto every ServiceAccount (the drawer lists them).

import { ruleRisks, ruleText } from './access.js';

const list = (x) => x?.items ?? [];
const SYSTEM_NAMESPACES = new Set(['kube-system', 'kube-public', 'kube-node-lease']);

/** Flagged rights, worst first, with how loud each is. */
export const RISKS = [
  ['full access', 'critical'],
  ['escalate', 'critical'],
  ['bind roles', 'critical'],
  ['impersonate', 'critical'],
  ['mints tokens', 'critical'],
  ['nodes/proxy', 'critical'],
  ['reads Secrets', 'warning'],
  ['exec into pods', 'warning'],
  ['creates pods', 'warning'],
  ['wildcard', 'info'],
];
const RISK_RANK = new Map(RISKS.map(([r], i) => [r, i]));
const LEVEL = new Map(RISKS);
// Rights that let the holder become someone else (or anyone): a finding even for one subject.
const TAKEOVER = new Set(['escalate', 'bind roles', 'impersonate', 'mints tokens', 'nodes/proxy']);
const byRisk = (a, b) => (RISK_RANK.get(a) ?? 99) - (RISK_RANK.get(b) ?? 99);

// Groups that are not "the platform" but "many identities at once".
const BROAD = (name) => name === 'system:authenticated' || name === 'system:unauthenticated' || name === 'system:serviceaccounts' || name.startsWith('system:serviceaccounts:');

/** Managed by Kubernetes itself or the cloud's add-on manager. */
export function isPlatform(o) {
  const name = o?.metadata?.name ?? '';
  const l = o?.metadata?.labels ?? {};
  const a = o?.metadata?.annotations ?? {};
  return (
    /^(system:|kubeadm:|eks:|gce:|gke:)/.test(name) ||
    // kubernetes.io/, rke2.io/, k3s.io/bootstrapping
    Object.entries(l).some(([k, v]) => k.endsWith('/bootstrapping') && v === 'rbac-defaults') ||
    // k3s / RKE2 install their bundled charts (cilium, coredns, traefik…) through a HelmChart
    // and their bundled manifests (cloud controller, local-path, kubelet access) through an Addon, both in kube-system.
    (/HelmChart|k3s\.cattle\.io\/.*Kind=Addon/.test(a['objectset.rio.cattle.io/owner-gvk'] ?? '') && a['objectset.rio.cattle.io/owner-namespace'] === 'kube-system') ||
    l['addonmanager.kubernetes.io/mode'] != null ||
    l['kubernetes.azure.com/managedby'] != null ||
    l['app.kubernetes.io/managed-by'] === 'eno' || // AKS add-ons
    l['components.gke.io/component-name'] != null
  );
}

const subjectKey = (s, bindingNs) =>
  s.kind === 'ServiceAccount' ? `ServiceAccount/${s.namespace || bindingNs || '?'}/${s.name}` : `${s.kind}/${s.name}`;
const platformSubject = (key) => {
  const [kind, ...rest] = key.split('/');
  const name = rest.join('/');
  return kind !== 'ServiceAccount' && name.startsWith('system:') && !BROAD(name);
};
const roleKeyOf = (ref, bindingNs) => (ref?.kind === 'Role' ? `Role/${bindingNs}/${ref.name}` : `ClusterRole/${ref?.name}`);

function identityOf(sa) {
  const ann = sa?.metadata?.annotations ?? {};
  if (ann['eks.amazonaws.com/role-arn']) return { kind: 'AWS IAM role', id: ann['eks.amazonaws.com/role-arn'] };
  if (ann['azure.workload.identity/client-id']) return { kind: 'Azure Workload Identity', id: ann['azure.workload.identity/client-id'] };
  if (ann['iam.gke.io/gcp-service-account']) return { kind: 'GCP service account', id: ann['iam.gke.io/gcp-service-account'] };
  return null;
}

// What a role allows, in words: "<read|write|delete> <area>". Areas group the
// built-in resources by what they are; custom resources go by their API group
// (cert-manager.io, monitoring.coreos.com …), which names the tool they belong to.
const AREA = {
  pods: 'pods', 'pods/log': 'pods', 'pods/status': 'pods', 'pods/eviction': 'pods', 'pods/portforward': 'pods', 'pods/exec': 'pods', 'pods/attach': 'pods', 'pods/proxy': 'pods', 'pods/ephemeralcontainers': 'pods',
  deployments: 'workloads', statefulsets: 'workloads', daemonsets: 'workloads', replicasets: 'workloads', replicationcontrollers: 'workloads', jobs: 'workloads', cronjobs: 'workloads', 'deployments/scale': 'workloads', 'statefulsets/scale': 'workloads', 'replicasets/scale': 'workloads', controllerrevisions: 'workloads', horizontalpodautoscalers: 'workloads', poddisruptionbudgets: 'workloads',
  services: 'network', endpoints: 'network', endpointslices: 'network', ingresses: 'network', ingressclasses: 'network', networkpolicies: 'network', 'services/proxy': 'network', 'ingresses/status': 'network', 'services/status': 'network',
  configmaps: 'config', secrets: 'secrets',
  persistentvolumeclaims: 'storage', persistentvolumes: 'storage', storageclasses: 'storage', volumeattachments: 'storage', csinodes: 'storage', csidrivers: 'storage', csistoragecapacities: 'storage', volumesnapshots: 'storage', volumesnapshotcontents: 'storage', volumesnapshotclasses: 'storage', 'persistentvolumeclaims/status': 'storage',
  nodes: 'nodes', 'nodes/status': 'nodes', 'nodes/proxy': 'nodes', 'nodes/metrics': 'nodes', 'nodes/stats': 'nodes', runtimeclasses: 'nodes',
  namespaces: 'namespaces', 'namespaces/status': 'namespaces', 'namespaces/finalize': 'namespaces', resourcequotas: 'namespaces', limitranges: 'namespaces',
  events: 'events',
  serviceaccounts: 'RBAC', 'serviceaccounts/token': 'RBAC', roles: 'RBAC', rolebindings: 'RBAC', clusterroles: 'RBAC', clusterrolebindings: 'RBAC',
  leases: 'leases', tokenreviews: 'auth checks', subjectaccessreviews: 'auth checks', selfsubjectaccessreviews: 'auth checks', selfsubjectrulesreviews: 'auth checks', localsubjectaccessreviews: 'auth checks',
  customresourcedefinitions: 'API extensions', apiservices: 'API extensions', mutatingwebhookconfigurations: 'API extensions', validatingwebhookconfigurations: 'API extensions', validatingadmissionpolicies: 'API extensions', validatingadmissionpolicybindings: 'API extensions',
  certificatesigningrequests: 'certificates (CSR)', 'certificatesigningrequests/approval': 'certificates (CSR)', 'certificatesigningrequests/status': 'certificates (CSR)', signers: 'certificates (CSR)',
  priorityclasses: 'scheduling', podtemplates: 'workloads', bindings: 'scheduling',
  resourceclaims: 'devices (DRA)', resourceclaimtemplates: 'devices (DRA)', resourceslices: 'devices (DRA)', deviceclasses: 'devices (DRA)',
  componentstatuses: 'nodes',
};
// API groups that are Kubernetes' own but not in the core list above.
const GROUP_AREA = { 'gateway.networking.k8s.io': 'network', 'snapshot.storage.k8s.io': 'storage', 'groupsnapshot.storage.k8s.io': 'storage', 'metrics.k8s.io': 'metrics', 'custom.metrics.k8s.io': 'metrics', 'external.metrics.k8s.io': 'metrics' };
// A tool's CRDs by its domain: elasticsearch.k8s.elastic.co, kibana.k8s.elastic.co → elastic.co;
// acme.cert-manager.io → cert-manager.io. monitoring.coreos.com keeps its name (coreos.com says little).
const crdArea = (g) => GROUP_AREA[g] ?? (g.endsWith('coreos.com') ? g : g.split('.').slice(-2).join('.'));
const BUILTIN_GROUPS = /^(|extensions|apps|batch|autoscaling|policy|networking\.k8s\.io|discovery\.k8s\.io|storage\.k8s\.io|rbac\.authorization\.k8s\.io|coordination\.k8s\.io|authentication\.k8s\.io|authorization\.k8s\.io|apiextensions\.k8s\.io|apiregistration\.k8s\.io|admissionregistration\.k8s\.io|certificates\.k8s\.io|scheduling\.k8s\.io|node\.k8s\.io|events\.k8s\.io|snapshot\.storage\.k8s\.io|metrics\.k8s\.io|flowcontrol\.apiserver\.k8s\.io|resource\.k8s\.io)$/;
const VERB_KIND = (v) => (['get', 'list', 'watch'].includes(v) ? 'read' : ['delete', 'deletecollection'].includes(v) ? 'delete' : ['create', 'update', 'patch'].includes(v) ? 'write' : null);
const ACT_ORDER = ['read', 'write', 'delete', 'use'];

/** [{ act: 'read' | 'write' | 'delete' | 'use', area }], sorted; '*' expands to every act. */
export function accessOf(rules) {
  const out = new Set();
  for (const r of rules) {
    const verbs = r.verbs ?? [];
    const acts = verbs.includes('*') ? ['read', 'write', 'delete'] : [...new Set(verbs.map((v) => VERB_KIND(v) ?? 'use'))];
    if (r.nonResourceURLs?.length && !(r.resources ?? []).length) {
      for (const a of acts) out.add(`${a === 'use' ? 'read' : a}|API paths`);
      continue;
    }
    for (const g of r.apiGroups?.length ? r.apiGroups : ['']) {
      for (const res of r.resources ?? []) {
        let area;
        if (res === '*' && g === '*') area = 'everything';
        else if (res === '*') area = BUILTIN_GROUPS.test(g) ? `all of ${g || 'core'}` : crdArea(g);
        else if (!BUILTIN_GROUPS.test(g) && g !== '*') area = crdArea(g);
        else area = AREA[res] ?? AREA[res.split('/')[0]] ?? res.split('/')[0];
        for (const a of acts) out.add(`${a}|${area}`);
      }
    }
  }
  return [...out]
    .map((k) => {
      const [act, area] = k.split('|');
      return { act, area };
    })
    .sort((a, b) => ACT_ORDER.indexOf(a.act) - ACT_ORDER.indexOf(b.act) || a.area.localeCompare(b.area));
}

/** Roles, bindings and subjects as plain records (shared by the tab and the drawers). */
function index(raw) {
  const roles = new Map();
  const addRole = (r, kind) => {
    const ns = r.metadata.namespace ?? null;
    const key = kind === 'Role' ? `Role/${ns}/${r.metadata.name}` : `ClusterRole/${r.metadata.name}`;
    const rules = (r.rules ?? []).map((x) => ({ text: ruleText(x), risks: ruleRisks(x) }));
    roles.set(key, {
      key,
      kind,
      namespace: ns,
      name: r.metadata.name,
      system: isPlatform(r) || (ns != null && SYSTEM_NAMESPACES.has(ns) && r.metadata.name.startsWith('system:')),
      aggregated: Boolean(r.aggregationRule),
      rules,
      risks: ((all) => (all.includes('full access') ? ['full access'] : all))([...new Set(rules.flatMap((x) => x.risks))].sort(byRisk)),
      access: accessOf(r.rules ?? []),
      obj: r,
    });
  };
  for (const r of list(raw.clusterroles)) addRole(r, 'ClusterRole');
  for (const r of list(raw.roles)) addRole(r, 'Role');

  const bindings = [];
  const addBinding = (b, kind) => {
    const ns = b.metadata.namespace ?? null;
    const subjects = (b.subjects ?? []).map((s) => subjectKey(s, ns));
    const role = roleKeyOf(b.roleRef, ns);
    bindings.push({
      key: kind === 'RoleBinding' ? `RoleBinding/${ns}/${b.metadata.name}` : `ClusterRoleBinding/${b.metadata.name}`,
      kind,
      namespace: ns,
      name: b.metadata.name,
      role,
      roleFound: roles.has(role),
      // '*' = every namespace; a RoleBinding to a ClusterRole still only reaches its own namespace.
      scope: kind === 'ClusterRoleBinding' ? '*' : ns,
      subjects,
      system: isPlatform(b) || (subjects.length > 0 && subjects.every(platformSubject)),
      created: b.metadata.creationTimestamp ?? null,
      obj: b,
    });
  };
  for (const b of list(raw.clusterrolebindings)) addBinding(b, 'ClusterRoleBinding');
  for (const b of list(raw.rolebindings)) addBinding(b, 'RoleBinding');
  return { roles, bindings };
}

/**
 * raw: the API lists; wiring: the model's wiring (workload → ServiceAccount).
 * Returns { known, risks, subjects, roles, bindings, summary, issues }.
 */
export function buildSecurity(raw, { wiring } = {}) {
  const known = raw.clusterrolebindings != null || raw.rolebindings != null;
  const { roles, bindings } = index(raw);
  const namespaces = new Set(list(raw.namespaces).map((n) => n.metadata.name));
  const saObj = new Map(list(raw.serviceaccounts).map((a) => [`ServiceAccount/${a.metadata.namespace}/${a.metadata.name}`, a]));

  // Workloads and pods per ServiceAccount.
  const wlOf = new Map();
  for (const w of wiring?.workloads ?? []) {
    const k = `ServiceAccount/${w.sa}`;
    (wlOf.get(k) ?? wlOf.set(k, []).get(k)).push(w.key);
  }
  const podsOf = new Map();
  for (const p of list(raw.pods)) {
    if (p.status?.phase === 'Succeeded' || p.status?.phase === 'Failed') continue;
    const k = `ServiceAccount/${p.metadata.namespace}/${p.spec?.serviceAccountName || p.spec?.serviceAccount || 'default'}`;
    const e = podsOf.get(k) ?? podsOf.set(k, { pods: 0, token: 0 }).get(k);
    e.pods++;
    if ((p.spec?.automountServiceAccountToken ?? saObj.get(k)?.automountServiceAccountToken ?? true) !== false) e.token++;
  }

  const subjects = new Map();
  const subject = (key) => {
    if (subjects.has(key)) return subjects.get(key);
    const [kind, ...rest] = key.split('/');
    const sa = kind === 'ServiceAccount';
    const ns = sa ? rest[0] : null;
    const name = sa ? rest.slice(1).join('/') : rest.join('/');
    const o = saObj.get(key);
    const s = {
      key,
      kind,
      namespace: ns,
      name,
      exists: sa ? Boolean(o) || raw.serviceaccounts == null : null,
      nsExists: sa ? namespaces.has(ns) || raw.namespaces == null : null,
      broad: !sa && BROAD(name),
      grants: [],
      workloads: wlOf.get(key) ?? [],
      pods: podsOf.get(key)?.pods ?? 0,
      tokenPods: podsOf.get(key)?.token ?? 0,
      automount: sa ? o?.automountServiceAccountToken !== false : null,
      identity: sa ? identityOf(o) : null,
    };
    subjects.set(key, s);
    return s;
  };
  for (const k of saObj.keys()) subject(k);
  for (const b of bindings) {
    for (const k of new Set(b.subjects)) {
      subject(k).grants.push({ binding: b.key, role: b.role, roleFound: b.roleFound, scope: b.scope, system: b.system, risks: roles.get(b.role)?.risks ?? [] });
    }
  }

  const out = [];
  for (const s of subjects.values()) {
    const mine = s.grants.filter((g) => !g.system);
    // What the flags reach: every namespace, or which ones.
    const reach = new Map();
    for (const g of s.grants) {
      for (const r of g.risks) {
        const e = reach.get(r) ?? reach.set(r, { risk: r, cluster: false, namespaces: new Set(), own: false }).get(r);
        if (g.scope === '*') e.cluster = true;
        else e.namespaces.add(g.scope);
        if (!g.system) e.own = true;
      }
    }
    // Full access across the cluster implies every other flag: show it alone.
    const all = reach.get('full access');
    if (all?.cluster) for (const r of [...reach.keys()]) if (r !== 'full access' && reach.get(r).own <= all.own) reach.delete(r);
    const risks = [...reach.values()].sort((a, b) => byRisk(a.risk, b.risk)).map((e) => ({ risk: e.risk, cluster: e.cluster, namespaces: e.cluster ? [] : [...e.namespaces].sort(), own: e.own }));
    const system = s.kind === 'ServiceAccount' ? SYSTEM_NAMESPACES.has(s.namespace) && !mine.length : platformSubject(s.key);
    out.push({ ...s, system, own: mine.length, risks });
  }
  out.sort((a, b) => worst(a) - worst(b) || b.risks.length - a.risks.length || a.key.localeCompare(b.key));

  const roleUse = new Map();
  for (const b of bindings) roleUse.set(b.role, (roleUse.get(b.role) ?? 0) + 1);
  const roleList = [...roles.values()]
    .map(({ obj, rules, ...r }) => ({ ...r, rules: rules.length, bindings: roleUse.get(r.key) ?? 0 }))
    .sort((a, b) => byRisk(a.risks[0], b.risks[0]) || a.key.localeCompare(b.key));
  const bindingList = bindings.map(({ obj, ...b }) => ({
    ...b,
    risks: roles.get(b.role)?.risks ?? [],
    missing: b.subjects.filter((k) => {
      const s = subjects.get(k);
      return s?.kind === 'ServiceAccount' && (!s.exists || !s.nsExists);
    }),
  }));

  const issues = known ? findings(out, bindingList, roles) : [];
  const subjectsOut = out.map((s) => ({ ...s, grants: s.grants.map(({ risks, ...g }) => g) }));
  return {
    known,
    risks: RISKS,
    subjects: subjectsOut,
    roles: roleList,
    bindings: bindingList,
    summary: {
      serviceAccounts: out.filter((s) => s.kind === 'ServiceAccount' && s.exists).length,
      users: out.filter((s) => s.kind === 'User').length,
      groups: out.filter((s) => s.kind === 'Group').length,
      flagged: out.filter((s) => !s.system && s.risks.some((r) => r.own)).length,
      fullAccess: out.filter((s) => s.risks.some((r) => r.risk === 'full access' && r.cluster && r.own)).length,
      bindings: bindingList.length,
      ownBindings: bindingList.filter((b) => !b.system).length,
      roles: roleList.length,
      ownRoles: roleList.filter((r) => !r.system).length,
      unusedRoles: roleList.filter((r) => !r.system && !r.bindings && !r.aggregated).length,
      dangling: bindingList.filter((b) => !b.system && (!b.roleFound || b.missing.length)).length,
    },
    issues,
  };
}

const worst = (s) => (s.system ? 100 : 0) + Math.min(99, ...s.risks.filter((r) => r.own).map((r) => RISK_RANK.get(r.risk) ?? 98));

const label = (key) => {
  const [kind, ...rest] = key.split('/');
  return `${kind === 'ServiceAccount' ? 'SA' : kind} ${rest.join('/')}`;
};
const names = (xs, n = 8) => `${xs.slice(0, n).join(', ')}${xs.length > n ? ` and ${xs.length - n} more` : ''}`;

function findings(subjects, bindings, roles) {
  const issues = [];
  const issue = (severity, title, detail, extra = {}) => issues.push({ severity, source: 'security', title, detail, ...extra });
  const own = subjects.filter((s) => !s.system);
  const has = (s, r, cluster = false) => s.risks.some((x) => x.risk === r && x.own && (!cluster || x.cluster));

  // 1. Full access across the cluster.
  const full = own.filter((s) => has(s, 'full access', true) && !s.broad);
  if (full.length) {
    issue('warning', `${full.length === 1 ? label(full[0].key) : `${full.length} subjects`} ${full.length === 1 ? 'has' : 'have'} full access to the cluster`, names(full.map((s) => label(s.key))), {
      hint: 'cluster-admin or * on *: everything, including every Secret. Expected for a deploy tool (Argo CD, Flux) or a break-glass admin group; for anything else use a narrower ClusterRole.',
      ...(full.length === 1 ? { ref: { kind: 'subject', key: full[0].key } } : { filter: 'sec:full access' }),
    });
  }
  // 2. Grants to groups that reach many identities.
  for (const b of bindings) {
    if (b.system) continue;
    for (const k of b.subjects) {
      const g = k.split('/').slice(1).join('/');
      if (!k.startsWith('Group/') || !BROAD(g)) continue;
      const who = g === 'system:unauthenticated' ? 'anyone, without credentials' : g === 'system:authenticated' ? 'every authenticated identity' : g === 'system:serviceaccounts' ? 'every ServiceAccount in the cluster' : `every ServiceAccount in namespace ${g.split(':')[2]}`;
      // Anonymous access is critical when the role carries flags; a role with
      // none (e.g. Rancher's cattle-unauthenticated: get a few UI settings) is still worth a look.
      const sev = g === 'system:unauthenticated' ? (b.risks.length ? 'critical' : 'warning') : b.risks.some((r) => LEVEL.get(r) !== 'info') ? 'warning' : 'info';
      issue(sev, `${b.kind} ${b.namespace ? `${b.namespace}/` : ''}${b.name} grants ${b.role.replace('/', ' ')} to ${who}`, `${b.scope === '*' ? 'in every namespace' : `in namespace ${b.scope}`}${b.risks.length ? ` · flagged: ${b.risks.join(', ')}` : ''} · group ${g}`, {
        hint: 'Every pod with a mounted token (or every user) gets these rights. Bind the ServiceAccounts that need them instead of the group.',
        ref: { kind: 'binding', key: b.key },
      });
    }
  }
  // 3. Rights that let the holder become someone else.
  const takeover = own.filter((s) => !full.includes(s) && !s.broad && s.risks.some((r) => r.own && TAKEOVER.has(r.risk)));
  if (takeover.length) {
    issue('warning', `${takeover.length === 1 ? label(takeover[0].key) : `${takeover.length} subjects`} can raise ${takeover.length === 1 ? 'its' : 'their'} own rights`, takeover.map((s) => `${label(s.key)} (${s.risks.filter((r) => r.own && TAKEOVER.has(r.risk)).map((r) => r.risk).join(', ')})`).join(' · '), {
      hint: 'escalate / bind create roles beyond the holder’s own, impersonate acts as anyone, serviceaccounts/token mints tokens for other accounts, nodes/proxy reaches the kubelet (exec into any pod on the node). Usually only RBAC managers and deploy tools need them.',
      ...(takeover.length === 1 ? { ref: { kind: 'subject', key: takeover[0].key } } : {}),
    });
  }
  // 4. Rights on the default ServiceAccount: every pod without serviceAccountName gets them.
  const defaults = own.filter((s) => s.kind === 'ServiceAccount' && s.name === 'default' && s.own);
  if (defaults.length) {
    const flagged = defaults.some((s) => s.risks.some((r) => r.own && LEVEL.get(r.risk) !== 'info'));
    issue(flagged ? 'warning' : 'info', `${defaults.length === 1 ? `ServiceAccount ${defaults[0].namespace}/default has` : `${defaults.length} default ServiceAccounts have`} roles bound`, defaults.map((s) => `${s.namespace} (${s.pods} pods${s.risks.some((r) => r.own) ? `; ${s.risks.filter((r) => r.own).map((r) => r.risk).join(', ')}` : ''})`).join(' · '), {
      hint: 'Every pod in the namespace that does not name its own ServiceAccount runs with these rights. Give the workload that needs them its own ServiceAccount.',
      ...(defaults.length === 1 ? { ref: { kind: 'subject', key: defaults[0].key } } : {}),
    });
  }
  // 5. Bindings that point at nothing.
  const allDangling = bindings.filter((b) => !b.system && (!b.roleFound || b.missing.length));
  // A missing ServiceAccount bound to full access or a critical right: whoever
  // creates that name (and its namespace) gets it. Reported apart, as a warning.
  const armed = allDangling.filter((b) => b.roleFound && b.missing.length && b.risks.some((r) => LEVEL.get(r) === 'critical'));
  if (armed.length) {
    issue('warning', `${armed.length === 1 ? `${armed[0].kind} ${armed[0].namespace ? `${armed[0].namespace}/` : ''}${armed[0].name} grants` : `${armed.length} bindings grant`} ${[...new Set(armed.flatMap((b) => b.risks.filter((r) => LEVEL.get(r) === 'critical')))].join(', ')} to a ServiceAccount that does not exist`, names(armed.map((b) => `${b.namespace ? `${b.namespace}/` : ''}${b.name} → ${b.role.replace('/', ' ')} (no ${b.missing.map((k) => k.replace('ServiceAccount/', 'SA ')).join(', ')})`)), {
      hint: 'Left over after an uninstall, still armed: anyone who may create that ServiceAccount (and its namespace, if it is gone too) gets these rights at once. Delete the binding.',
      ...(armed.length === 1 ? { ref: { kind: 'binding', key: armed[0].key } } : {}),
    });
  }
  const dangling = allDangling.filter((b) => !armed.includes(b));
  if (dangling.length) {
    issue('info', `${dangling.length === 1 ? `${dangling[0].kind} ${dangling[0].namespace ? `${dangling[0].namespace}/` : ''}${dangling[0].name} points` : `${dangling.length} bindings point`} at a missing role or ServiceAccount`, names(dangling.map((b) => `${b.namespace ? `${b.namespace}/` : ''}${b.name} (${!b.roleFound ? `no ${b.role.replace('/', ' ')}` : `no ${b.missing.map((k) => k.replace('ServiceAccount/', 'SA ')).join(', ')}`})`)), {
      hint: 'Left over after an uninstall. Harmless until someone creates an object with that name — then it silently gets the rights.',
      ...(dangling.length === 1 ? { ref: { kind: 'binding', key: dangling[0].key } } : {}),
    });
  }
  // 6. Secrets readable in every namespace (operators do this; worth knowing who).
  const secrets = own.filter((s) => !full.includes(s) && !s.broad && has(s, 'reads Secrets', true));
  if (secrets.length) {
    issue('info', `${secrets.length === 1 ? label(secrets[0].key) : `${secrets.length} subjects`} can read Secrets in every namespace`, names(secrets.map((s) => label(s.key))), {
      hint: 'Normal for cert-manager, external-secrets, ingress controllers and deploy tools. Anything else is worth a question: its token is as good as every Secret.',
      ...(secrets.length === 1 ? { ref: { kind: 'subject', key: secrets[0].key } } : { filter: 'sec:reads Secrets' }),
    });
  }
  return issues;
}

/**
 * One subject / role / binding for its drawer: the rules spelled out.
 * kind: 'subject' | 'role' | 'binding'; key as in buildSecurity.
 * Returns null when it does not exist.
 */
export function securityDetail(raw, model, kind, key) {
  const sec = model.security;
  if (!sec) return null;
  const { roles } = index(raw);
  const bindings = new Map(sec.bindings.map((b) => [b.key, b]));
  const roleOut = (rk) => {
    const r = roles.get(rk);
    return r ? { key: r.key, kind: r.kind, namespace: r.namespace, name: r.name, system: r.system, aggregated: r.aggregated, aggregation: r.obj.aggregationRule?.clusterRoleSelectors?.map((s) => Object.entries(s.matchLabels ?? {}).map(([k, v]) => `${k}=${v}`).join(', ')) ?? [], rules: r.rules, risks: r.risks, access: r.access, labels: r.obj.metadata.labels ?? {}, created: r.obj.metadata.creationTimestamp ?? null } : null;
  };
  const grantOut = (g, via = null) => {
    const b = bindings.get(g.binding);
    const r = roleOut(g.role);
    return { ...g, via, scopeText: g.scope === '*' ? 'every namespace' : `namespace ${g.scope}`, rules: r?.rules ?? [], risks: r?.risks ?? [], bindingSystem: b?.system ?? false };
  };

  if (kind === 'subject') {
    const s = sec.subjects.find((x) => x.key === key);
    if (!s) return null;
    // Grants that reach this ServiceAccount through its groups.
    const groups = s.kind === 'ServiceAccount' ? ['Group/system:serviceaccounts', `Group/system:serviceaccounts:${s.namespace}`, 'Group/system:authenticated'] : [];
    const inherited = groups.flatMap((gk) => (sec.subjects.find((x) => x.key === gk)?.grants ?? []).map((g) => grantOut(g, gk.slice(6))));
    const sa = s.kind === 'ServiceAccount' ? list(raw.serviceaccounts).find((a) => a.metadata.namespace === s.namespace && a.metadata.name === s.name) : null;
    return {
      ...s,
      grants: s.grants.map((g) => grantOut(g)),
      inherited,
      pullSecrets: (sa?.imagePullSecrets ?? []).map((p) => p.name),
      labels: sa?.metadata?.labels ?? {},
      created: sa?.metadata?.creationTimestamp ?? null,
    };
  }
  if (kind === 'role') {
    const r = roleOut(key);
    if (!r) return null;
    const boundBy = sec.bindings.filter((b) => b.role === key).map((b) => ({ key: b.key, scope: b.scope, system: b.system, subjects: b.subjects, missing: b.missing }));
    return { ...r, boundBy };
  }
  if (kind === 'binding') {
    const b = bindings.get(key);
    if (!b) return null;
    const subj = new Map(sec.subjects.map((s) => [s.key, s]));
    const obj = [...list(raw.clusterrolebindings).map((x) => ({ ...x, kind: 'ClusterRoleBinding' })), ...list(raw.rolebindings).map((x) => ({ ...x, kind: 'RoleBinding' }))].find(
      (x) => (x.kind === 'RoleBinding' ? `RoleBinding/${x.metadata.namespace}/${x.metadata.name}` : `ClusterRoleBinding/${x.metadata.name}`) === key,
    );
    return {
      ...b,
      roleDetail: roleOut(b.role),
      subjectInfo: b.subjects.map((k) => {
        const s = subj.get(k);
        return { key: k, kind: s?.kind ?? k.split('/')[0], exists: s?.exists ?? null, broad: s?.broad ?? false, pods: s?.pods ?? 0, workloads: s?.workloads?.length ?? 0 };
      }),
      labels: obj?.metadata?.labels ?? {},
    };
  }
  return null;
}
