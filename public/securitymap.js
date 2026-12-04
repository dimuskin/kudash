// The Security map: how a running workload gets its rights in the API.
//
//   Workloads → Subjects (ServiceAccount / User / Group) → Roles → Rights
//
// Every (subject, binding, right) is a route: hover "reads Secrets" and every
// role, subject and workload that leads there lights up. A solid subject →
// role edge is a ClusterRoleBinding (every namespace), a dashed one a
// RoleBinding (one namespace). By default only flagged rights are drawn and
// platform bindings are left out; that is where the questions are.

import { flowMap, graph } from './flowmap.js';
import { h } from './charts.js';

const TONE = { critical: 'critical', warning: 'warning', info: 'info' };
const MAX_WL = 6;

/**
 * sec: the model's `security`; model: the whole state (workloads);
 * opts: { width, showSystem, allRights, q, ns, risk, onOpen(kind, key), onRisk(risk) }
 */
export function securityMap(sec, model, opts) {
  const level = new Map(sec.risks);
  const rank = new Map(sec.risks.map(([r], i) => [r, i]));
  const roleBy = new Map(sec.roles.map((r) => [r.key, r]));
  const wlBy = new Map(model.workloads.map((w) => [`${w.kind}/${w.namespace}/${w.name}`, w]));
  const q = (opts.q ?? '').trim().toLowerCase();
  const toneOf = (risks) => TONE[level.get([...risks].sort((a, b) => rank.get(a) - rank.get(b))[0])] ?? 'ok';

  const g = graph();
  let route = 0;
  const riskUse = new Map(); // right / area box id → subjects
  const areaActs = new Map(); // area → read / write / delete
  const subjects = sec.subjects.filter((s) => (opts.showSystem || !s.system) && (!opts.ns || s.namespace === opts.ns || s.grants.some((x) => x.scope === opts.ns)));

  for (const s of subjects) {
    const grants = s.grants.filter((x) => {
      if (x.system && !opts.showSystem) return false;
      const risks = roleBy.get(x.role)?.risks ?? [];
      if (!opts.allRights && !risks.length) return false;
      if (opts.risk && !risks.includes(opts.risk)) return false;
      if (opts.ns && x.scope !== '*' && x.scope !== opts.ns) return false;
      return true;
    });
    if (!grants.length) continue;
    if (q && ![s.key, ...grants.map((x) => x.role), ...s.workloads].some((t) => t.toLowerCase().includes(q))) continue;

    const sId = `s:${s.key}`;
    const sRisks = new Set(grants.flatMap((x) => roleBy.get(x.role)?.risks ?? []));
    const wide = grants.some((x) => x.scope === '*' && (roleBy.get(x.role)?.risks ?? []).length);
    g.node(sId, {
      col: 1,
      kind: s.kind === 'ServiceAccount' ? 'service' : 'host',
      title: s.name,
      tail: true,
      sub: `${s.kind === 'ServiceAccount' ? `SA · ${s.namespace}` : s.kind}${s.kind === 'ServiceAccount' ? ` · ${s.pods} pod${s.pods === 1 ? '' : 's'}` : ''}`,
      tone: toneOf(sRisks),
      tags: [s.broad ? { text: 'everyone', cls: 'bad' } : null, s.kind === 'ServiceAccount' && !s.exists ? { text: 'missing', cls: 'warn' } : null, wide ? 'cluster' : null],
      tip: [
        `${s.kind} ${s.namespace ? `${s.namespace}/` : ''}${s.name}`,
        sRisks.size ? `flagged: ${[...sRisks].join(', ')}` : 'no flagged rights',
        s.kind === 'ServiceAccount' ? `${s.workloads.length} workload(s), ${s.pods} pod(s)${s.pods ? `, ${s.tokenPods} with the API token mounted` : ''}` : '',
        s.identity ? `${s.identity.kind}: ${s.identity.id}` : '',
        s.broad ? 'a group that reaches many identities at once' : '',
        'click for details',
      ],
      onClick: () => opts.onOpen('subject', s.key),
    });

    // Workloads that run as this ServiceAccount (the first few; the rest in one box).
    const wls = s.workloads.slice(0, MAX_WL);
    const ids = [sId];
    for (const k of wls) {
      const w = wlBy.get(k);
      const [kind, ns, name] = k.split('/');
      g.node(`w:${k}`, {
        col: 0,
        kind: 'workload',
        title: name,
        tail: true,
        sub: `${kind.toLowerCase()} · ${ns}`,
        tone: w?.tone ?? 'none',
        tip: [`${kind} ${ns}/${name}`, `runs as ${s.namespace}/${s.name}`, 'click for details'],
        onClick: () => opts.onOpen('workload', k),
      });
      ids.push(`w:${k}`);
    }
    if (s.workloads.length > MAX_WL) {
      const id = `w:more:${s.key}`;
      g.node(id, { col: 0, kind: 'workload', title: `+${s.workloads.length - MAX_WL} more`, sub: `also run as ${s.name}`, tone: 'none', tip: [s.workloads.slice(MAX_WL).join('\n'), 'click the ServiceAccount for the list'], onClick: () => opts.onOpen('subject', s.key) });
      ids.push(id);
    }

    for (const x of grants) {
      const r = roleBy.get(x.role);
      const [rKind, ...rest] = x.role.split('/');
      const rId = `r:${x.role}`;
      g.node(rId, {
        col: 2,
        kind: 'controller',
        title: rest[rest.length - 1],
        tail: true,
        sub: `${rKind}${rKind === 'Role' ? ` · ${rest[0]}` : ''}${r ? ` · ${r.rules} rule${r.rules === 1 ? '' : 's'}` : ' · not found'}`,
        tone: r ? toneOf(r.risks) : 'warning',
        tags: [r?.system ? 'built-in' : null, r?.aggregated ? 'aggregated' : null],
        tip: [`${rKind} ${rest.join('/')}`, r?.risks.length ? `flagged: ${r.risks.join(', ')}` : r ? 'no flagged rights' : 'the role does not exist', 'click for its rules'],
        onClick: () => opts.onOpen('role', x.role),
      });
      // Flagged rights first; in the full overview also what the role allows,
      // by area (read / write / delete pods, workloads, cert-manager.io …).
      const risks = (r?.risks ?? []).filter((k) => !opts.risk || k === opts.risk).map((k) => `k:${k}`);
      const areas = opts.allRights && !opts.risk ? (r?.access ?? []) : [];
      for (const a of areas) {
        if (!areaActs.has(a.area)) areaActs.set(a.area, new Set());
        areaActs.get(a.area).add(a.act);
      }
      const targets = [...risks, ...new Set(areas.map((a) => `a:${a.area}`))];
      if (!targets.length) targets.push('k:(other)');
      for (const kId of targets) {
        const k = kId.slice(2);
        if (!riskUse.has(kId)) riskUse.set(kId, new Set());
        riskUse.get(kId).add(s.key);
        const isArea = kId.startsWith('a:');
        g.node(kId, {
          col: 3,
          kind: 'host',
          title: k === '(other)' ? (r?.rules === 0 ? 'nothing (no rules)' : 'nothing flagged') : k,
          sub: '',
          tone: isArea ? 'none' : k === '(other)' ? 'ok' : TONE[level.get(k)] ?? 'info',
          tip: [],
          onClick: isArea || k === '(other)' ? null : () => opts.onRisk(k),
        });
        const crit = !isArea && level.get(k) === 'critical';
        g.edge(sId, rId, route, { dashed: x.scope !== '*', bad: crit && x.scope === '*' });
        g.edge(rId, kId, route, { bad: crit && x.scope === '*' });
        for (const id of ids) if (id.startsWith('w:')) g.edge(id, sId, route);
        g.route(route++, [...ids, rId, kId]);
      }
    }
  }

  const { nodes, edges } = g.out();
  if (!nodes.length) return h('p', { class: 'empty' }, opts.risk || q || opts.ns ? 'Nothing matches the filter.' : opts.showSystem ? 'No bindings.' : 'No flagged rights outside the built-in bindings.');
  // Rights: flagged worst first, then the areas by how many subjects reach them.
  const order = (n) => (n.id === 'k:(other)' ? 2000 : n.id.startsWith('a:') ? 1000 - (riskUse.get(n.id)?.size ?? 0) : rank.get(n.id.slice(2)) ?? 998);
  for (const n of nodes) {
    if (n.col !== 3) continue;
    const c = riskUse.get(n.id)?.size ?? 0;
    const who = `${c} subject${c === 1 ? '' : 's'}`;
    if (n.id.startsWith('a:')) {
      const acts = ['read', 'write', 'delete', 'use'].filter((a) => areaActs.get(n.title)?.has(a));
      n.sub = `${acts.join(' · ')} · ${who}`;
      n.tip = [n.title, `${acts.join(', ')} (by at least one role on the left)`, `${who} through the roles on the left`, 'a role’s panel lists its rules'];
    } else {
      n.sub = who;
      n.tip = [n.title, `${who} get this through the roles on the left`, n.onClick ? 'click to list them in the table below' : ''];
    }
  }
  const sorted = [...nodes.filter((n) => n.col !== 3), ...nodes.filter((n) => n.col === 3).sort((a, b) => order(a) - order(b) || a.title.localeCompare(b.title))];
  return flowMap({
    columns: [
      { title: 'Workloads', weight: 1, layout: 'centre' },
      { title: 'Subjects (SA / user / group)', weight: 1.2 },
      { title: 'Roles', weight: 1.2, layout: 'centre' },
      { title: 'Rights', weight: 0.8, layout: 'centre' },
    ],
    nodes: sorted,
    edges,
    width: opts.width,
    label: 'Security map: workloads, subjects, roles, rights',
  });
}
