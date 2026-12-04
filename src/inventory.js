// Every object in a namespace, of every kind the API serves (built-in and
// custom resources): name, owner, age and the printer columns `kubectl get`
// shows (READY, STATUS, HEALTH, …), with a conservative tone from them.
//
// Discovery finds the namespaced resources that can be listed; each is listed
// as a Table (printer columns + metadata; servers that cannot render one fall
// back to PartialObjectMetadataList), so no spec, status or data object ever
// reaches the dashboard — only the column values the resource's authors chose. Secrets and ConfigMaps are
// never requested at all. Annotations are dropped (last-applied-configuration
// would carry the whole object).

// Never listed: values we must not read, and noise covered elsewhere.
export const SKIP = new Set([
  '/secrets', '/configmaps', // never read, by design
  '/events', 'events.k8s.io/events', // the Events tab
  '/endpoints', 'discovery.k8s.io/endpointslices', // derived from Services
  'apps/controllerrevisions', // StatefulSet / DaemonSet history
  'metrics.k8s.io/pods', // a usage sample, not an object
  'authorization.k8s.io/localsubjectaccessreviews',
]);

const BUILTIN_GROUP = /^(|apps|batch|autoscaling|policy|networking\.k8s\.io|discovery\.k8s\.io|rbac\.authorization\.k8s\.io|storage\.k8s\.io|coordination\.k8s\.io|events\.k8s\.io|metrics\.k8s\.io|authorization\.k8s\.io|authentication\.k8s\.io|resource\.k8s\.io|node\.k8s\.io|scheduling\.k8s\.io|admissionregistration\.k8s\.io|certificates\.k8s\.io|flowcontrol\.apiserver\.k8s\.io|apiextensions\.k8s\.io|internal\.apiserver\.k8s\.io|storagemigration\.k8s\.io)$/;

const DISCOVERY_TTL = 10 * 60_000;

// ---- state from printer columns (what `kubectl get` shows) ----
// Only well-known column names and values colour a row; anything else is shown
// as is. Conservative on purpose: a wrong red is worse than no colour.
const BAD_VALUE = /^(false|failed|failure|error|errored|partiallyfailed|invalid|degraded|crashloopbackoff|imagepullbackoff|errimagepull|createcontainerconfigerror|lost|missing|unhealthy|outofsync|notready|stalled|terminating)$/i;
const CRIT_VALUE = /^(red|failed|failure|error|errored|crashloopbackoff|lost)$/i;
const STATE_COL = /^(ready|synced|sync|sync status|health|health status|status|phase|state|available|healthy|reconciled|succeeded)$/i;
const REASON_COL = /^(reason|message|status message|error|last error)$/i;

/** One row's tone and why, from its cells. */
export function rowState(columns, cells) {
  let tone = null;
  let why = [];
  // A finished pod / job is 0/1 ready by design.
  const done = cells.some((v) => /^(completed|succeeded|complete)$/i.test(String(v ?? '')));
  columns.forEach((c, i) => {
    const v = cells[i];
    if (v == null || v === '') return;
    const name = c.toLowerCase();
    const text = String(v).trim();
    if (STATE_COL.test(name)) {
      if (name === 'health' && /^yellow$/i.test(text)) {
        tone ??= 'warning';
        why.push(`${c} ${text}`);
      } else if (BAD_VALUE.test(text) || CRIT_VALUE.test(text)) {
        tone = CRIT_VALUE.test(text) ? 'critical' : tone === 'critical' ? 'critical' : 'warning';
        why.push(`${c} ${text}`);
      } else if (name === 'ready' && !done && /^(\d+)\/(\d+)$/.test(text)) {
        // "1/2" style ready counts (pods, built-ins)
        const [, a, b] = /^(\d+)\/(\d+)$/.exec(text);
        if (Number(b) > 0 && Number(a) < Number(b)) {
          tone ??= 'warning';
          why.push(`${c} ${text}`);
        }
      }
    }
  });
  if (tone) {
    const reason = columns.findIndex((c) => REASON_COL.test(c));
    if (reason >= 0 && cells[reason]) why.push(String(cells[reason]));
  }
  return { tone, why: why.join(' · ') || null };
}

const metaRow = (m, now) => {
  const owner = (m.ownerReferences ?? []).find((x) => x.controller) ?? m.ownerReferences?.[0];
  const created = Date.parse(m.creationTimestamp ?? '');
  return { name: m.name, ageMs: Number.isFinite(created) ? now - created : null, owner: owner ? `${owner.kind}/${owner.name}` : null, deleting: Boolean(m.deletionTimestamp) };
};

/** A Table (printer columns) or a plain metadata list → { columns, items }. */
export function parseListing(body, now) {
  if (body?.kind === 'Table' && Array.isArray(body.columnDefinitions)) {
    // Default (priority 0) columns minus the name and age, which have their own.
    const keep = body.columnDefinitions.map((c, i) => [c, i]).filter(([c]) => (c.priority ?? 0) === 0 && c.format !== 'name' && !/^(name|age)$/i.test(c.name));
    const columns = keep.map(([c]) => c.name);
    const items = (body.rows ?? []).map((r) => {
      const cells = keep.map(([, i]) => {
        const v = r.cells?.[i];
        return v == null ? null : typeof v === 'object' ? JSON.stringify(v) : v;
      });
      const nameIdx = body.columnDefinitions.findIndex((c) => c.format === 'name' || /^name$/i.test(c.name));
      const m = r.object?.metadata ?? { name: r.cells?.[nameIdx] };
      return { ...metaRow(m, now), cells, ...rowState(columns, cells) };
    });
    return { columns, items };
  }
  return { columns: [], items: (body?.items ?? []).map((o) => ({ ...metaRow(o.metadata ?? {}, now), cells: [], tone: null, why: null })) };
}

export function createInventory(kube, { concurrency = 8 } = {}) {
  let disc = { at: 0, value: null, pending: null };

  async function resources() {
    if (disc.value && Date.now() - disc.at < DISCOVERY_TTL) return disc.value;
    disc.pending ??= kube
      .discover()
      .then((v) => {
        // One entry per group/resource (a group serves it in one preferred version).
        const seen = new Set();
        disc = { at: Date.now(), value: v.filter((r) => !SKIP.has(`${r.group}/${r.resource}`) && !seen.has(`${r.group}/${r.resource}`) && seen.add(`${r.group}/${r.resource}`)), pending: null };
        return disc.value;
      })
      .finally(() => {
        disc.pending = null;
      });
    return disc.pending;
  }

  /** All objects in `ns`, grouped by kind. */
  async function list(ns, now = Date.now()) {
    const rs = await resources();
    const kinds = [];
    const denied = [];
    const failed = [];
    let i = 0;
    async function worker() {
      while (i < rs.length) {
        const r = rs[i++];
        try {
          const body = kube.listTable ? await kube.listTable(r.base, r.resource, ns) : await kube.listMeta(r.base, r.resource, ns);
          const { columns, items } = parseListing(body, now);
          // Problems first, then by name.
          const rank = { critical: 0, warning: 1 };
          items.sort((a, b) => (rank[a.tone] ?? 2) - (rank[b.tone] ?? 2) || a.name.localeCompare(b.name));
          const bad = items.filter((x) => x.tone).length;
          if (items.length) kinds.push({ group: r.group, version: r.version, resource: r.resource, kind: r.kind, builtin: BUILTIN_GROUP.test(r.group), count: items.length, bad, columns, truncated: Boolean(body.metadata?.continue), items });
        } catch (err) {
          (err.status === 403 ? denied : failed).push(`${r.resource}${r.group ? `.${r.group}` : ''}`);
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, rs.length) }, worker));
    kinds.sort((a, b) => Number(a.builtin) - Number(b.builtin) || a.group.localeCompare(b.group) || a.kind.localeCompare(b.kind));
    return { kinds, types: rs.length, denied: denied.sort(), failed: failed.sort(), total: kinds.reduce((s, k) => s + k.count, 0), bad: kinds.reduce((s, k) => s + k.bad, 0), badCustom: kinds.filter((k) => !k.builtin).reduce((s, k) => s + k.bad, 0) };
  }

  return { list, resources };
}
