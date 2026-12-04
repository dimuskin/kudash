// A workload's ServiceAccount and what RBAC lets it do:
//
//   pod template → ServiceAccount (token mounted?, cloud identity)
//     ← RoleBindings in its namespace / ClusterRoleBindings
//       → Role / ClusterRole → rules
//
// Bindings count when they name the ServiceAccount itself or one of its groups
// (system:serviceaccounts, system:serviceaccounts:<ns>). system:authenticated
// is left out: every identity has it (discovery, self-review), it says nothing
// about this workload. Rules are flagged when they reach beyond the app:
// Secrets, exec, creating pods / workloads, escalate / bind / impersonate,
// tokens, wildcards.

const list = (x) => x?.items ?? [];

const TEMPLATE = {
  Deployment: (o) => o?.spec?.template?.spec,
  StatefulSet: (o) => o?.spec?.template?.spec,
  DaemonSet: (o) => o?.spec?.template?.spec,
  Job: (o) => o?.spec?.template?.spec,
  CronJob: (o) => o?.spec?.jobTemplate?.spec?.template?.spec,
  Pod: (o) => o?.spec,
};

const WORKLOAD_RES = ['pods', 'deployments', 'statefulsets', 'daemonsets', 'replicasets', 'jobs', 'cronjobs'];

/** What makes one rule worth a second look, as short labels. */
export function ruleRisks(r) {
  const verbs = r.verbs ?? [];
  const res = r.resources ?? [];
  const groups = r.apiGroups ?? [];
  const any = (xs, ys) => xs.includes('*') || ys.some((y) => xs.includes(y));
  const has = (v) => verbs.includes('*') || verbs.includes(v);
  const risks = [];
  // URLs like /healthz, /metrics: not API objects, none of the flags below apply.
  if (!res.length && r.nonResourceURLs?.length) return [];
  if (verbs.includes('*') && res.includes('*') && (groups.includes('*') || !groups.length)) return ['full access'];
  const named = (r.resourceNames ?? []).length > 0;
  if (any(res, ['secrets']) && (has('get') || has('list') || has('watch')) && !named) risks.push('reads Secrets');
  if (any(res, ['pods/exec', 'pods/attach']) && (has('create') || has('get'))) risks.push('exec into pods');
  if (any(res, WORKLOAD_RES) && has('create')) risks.push('creates pods');
  if (has('escalate') || has('bind')) risks.push(has('escalate') ? 'escalate' : 'bind roles');
  if (has('impersonate')) risks.push('impersonate');
  // Named: tokens for those accounts only (often the holder itself, e.g. cert-manager).
  if (any(res, ['serviceaccounts/token']) && has('create') && !named) risks.push('mints tokens');
  if (any(res, ['nodes/proxy']) && (has('get') || has('create'))) risks.push('nodes/proxy');
  if (!risks.length && (verbs.includes('*') || res.includes('*'))) risks.push('wildcard');
  return risks;
}

export const ruleText = (r) => {
  const verbs = (r.verbs ?? []).join(', ');
  if (r.nonResourceURLs?.length) return `${verbs} on ${r.nonResourceURLs.join(', ')}`;
  const groups = (r.apiGroups ?? []).filter(Boolean);
  const res = (r.resources ?? []).join(', ');
  const names = r.resourceNames?.length ? ` (${r.resourceNames.join(', ')})` : '';
  return `${verbs} on ${res}${names}${groups.length ? ` [${groups.join(', ')}]` : ''}`;
};

export function buildAccess(kind, ns, obj, raw) {
  const spec = TEMPLATE[kind]?.(obj);
  if (!spec) return null;
  const saName = spec.serviceAccountName ?? spec.serviceAccount ?? 'default';
  const sa = list(raw.serviceaccounts).find((s) => s.metadata.namespace === ns && s.metadata.name === saName) ?? null;
  // The pod's own setting wins over the ServiceAccount's; the default is true.
  const automount = spec.automountServiceAccountToken ?? sa?.automountServiceAccountToken ?? true;
  const ann = sa?.metadata?.annotations ?? {};
  const identity = ann['eks.amazonaws.com/role-arn']
    ? { kind: 'AWS IAM role', id: ann['eks.amazonaws.com/role-arn'] }
    : ann['azure.workload.identity/client-id']
      ? { kind: 'Azure Workload Identity', id: ann['azure.workload.identity/client-id'] }
      : ann['iam.gke.io/gcp-service-account']
        ? { kind: 'GCP service account', id: ann['iam.gke.io/gcp-service-account'] }
        : null;

  const rbacKnown = raw.rolebindings != null || raw.clusterrolebindings != null;
  const groups = new Set(['system:serviceaccounts', `system:serviceaccounts:${ns}`]);
  const matches = (b, bindingNs) =>
    (b.subjects ?? [])
      .map((s) => {
        if (s.kind === 'ServiceAccount' && s.name === saName && (s.namespace ?? bindingNs) === ns) return 'ServiceAccount';
        if (s.kind === 'Group' && groups.has(s.name)) return `group ${s.name}`;
        return null;
      })
      .find(Boolean);
  const roles = new Map(list(raw.roles).map((r) => [`${r.metadata.namespace}/${r.metadata.name}`, r]));
  const clusterRoles = new Map(list(raw.clusterroles).map((r) => [r.metadata.name, r]));

  const bindings = [];
  const add = (b, scope) => {
    const via = matches(b, b.metadata.namespace);
    if (!via) return;
    const ref = b.roleRef ?? {};
    // Built-in grants to every ServiceAccount in the cluster (OIDC discovery): the same for all, not about this workload.
    if (via === 'group system:serviceaccounts' && ref.kind === 'ClusterRole' && ref.name?.startsWith('system:')) return;
    const role = ref.kind === 'Role' ? roles.get(`${b.metadata.namespace}/${ref.name}`) : clusterRoles.get(ref.name);
    const rules = (role?.rules ?? []).map((r) => ({ text: ruleText(r), risks: ruleRisks(r) }));
    bindings.push({
      binding: `${b.kind ?? (scope === 'cluster' ? 'ClusterRoleBinding' : 'RoleBinding')} ${b.metadata.namespace ? `${b.metadata.namespace}/` : ''}${b.metadata.name}`,
      role: `${ref.kind} ${ref.name}`,
      scope: scope === 'cluster' ? 'cluster-wide' : `namespace ${b.metadata.namespace}`,
      via,
      found: Boolean(role),
      rules,
      risks: [...new Set(rules.flatMap((r) => r.risks))],
    });
  };
  for (const b of list(raw.clusterrolebindings)) add({ ...b, kind: 'ClusterRoleBinding' }, 'cluster');
  for (const b of list(raw.rolebindings)) if (b.metadata.namespace === ns) add({ ...b, kind: 'RoleBinding' }, 'ns');
  // Cluster-wide and risky first.
  bindings.sort((a, b) => (a.scope === 'cluster-wide' ? 0 : 1) - (b.scope === 'cluster-wide' ? 0 : 1) || b.risks.length - a.risks.length || a.role.localeCompare(b.role));

  return {
    serviceAccount: saName,
    saFound: Boolean(sa) || raw.serviceaccounts == null,
    automount,
    identity,
    imagePullSecrets: [...(spec.imagePullSecrets ?? []), ...(sa?.imagePullSecrets ?? [])].map((s) => s.name),
    rbacKnown,
    bindings,
    risks: [...new Set(bindings.flatMap((b) => b.risks))],
  };
}
