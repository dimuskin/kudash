// The Storage map: where data physically lives.
//
//   Nodes → Filesystems → Volumes (PV + its claim) → Workloads
//
// With local PVs a volume is a directory on one node's disk, so this answers
// "which workload's data is on which disk": two replicas on one node, data on
// a root filesystem, an idle disk. Every volume is a route; hovering a node,
// a disk, a volume or a workload lights up everything on its routes.

import { flowMap, graph } from './flowmap.js';

/**
 * st: the model's `storage`; model: the whole state (nodes, workloads);
 * opts: { width, showAll, onOpen(kind, key), fmt: { bytes, growth, days, pct }, warnPct, fullDays }
 */
export function storageMap(st, model, opts) {
  const f = opts.fmt;
  const warnPct = opts.warnPct ?? 85;
  const fullDays = opts.fullDays ?? 14;
  const pvcByKey = new Map(st.pvcs.map((v) => [v.key, v]));
  const nodeByName = new Map(model.nodes.map((n) => [n.name, n]));
  const wlByKey = new Map(model.workloads.map((w) => [`${w.kind}/${w.namespace}/${w.name}`, w]));
  const fillTone = (p) => (p == null ? 'none' : p >= 95 ? 'critical' : p >= warnPct ? 'warning' : 'ok');

  // Clusters with only network / CSI volumes have no node filesystems to show: drop that column.
  const hasFs = st.pvcs.some((v) => v.node && v.mount) || (opts.showAll && st.disks.length);
  const VOL = hasFs ? 2 : 1;
  const WL = hasFs ? 3 : 2;

  const g = graph();
  let route = 0;

  // Which filesystems to show: those holding volumes, plus dedicated (non-root)
  // disks with none — an idle disk is worth seeing. "Show all" adds the rest.
  const shown = st.disks
    .map((n) => ({ ...n, mounts: n.mounts.filter((m) => opts.showAll || m.pvs.length || m.mount !== '/') }))
    .filter((n) => n.mounts.length && (opts.showAll || n.mounts.some((m) => m.pvs.length)));

  // Volumes without a node filesystem (CSI, NFS…): grouped under their class.
  const elsewhere = st.pvcs.filter((v) => !v.node || !v.mount);

  const wlOrder = [];
  for (const n of shown) {
    const node = nodeByName.get(n.node);
    const vols = n.mounts.reduce((s, m) => s + m.pvs.length, 0);
    const nId = `n:${n.node}`;
    g.node(nId, {
      col: 0,
      kind: 'controller',
      title: n.node,
      sub: `${n.role} · ${n.mounts.length} filesystem${n.mounts.length === 1 ? '' : 's'} · ${vols} volume${vols === 1 ? '' : 's'}`,
      tone: node && !node.ready ? 'critical' : node?.pressure?.length ? 'warning' : 'ok',
      tip: [n.node, node ? `${node.ready ? 'Ready' : 'NotReady'} · kubelet ${node.kubelet ?? '?'}` : '', `${vols} volume(s) on ${n.mounts.length} filesystem(s)`, vols ? 'if this node is lost, its local volumes cannot move elsewhere' : '', 'click for details'],
      onClick: () => opts.onOpen('node', n.node),
    });
    for (const m of [...n.mounts].sort((a, b) => (a.mount === '/' ? -1 : b.mount === '/' ? 1 : a.mount.localeCompare(b.mount)))) {
      const fsId = `f:${n.node}|${m.mount}`;
      g.node(fsId, {
        col: 1,
        kind: 'host',
        title: m.mount,
        sub: `${f.pct(m.usedPct)} of ${f.bytes(m.size)} · ${f.bytes(m.avail)} free`,
        tone: fillTone(m.usedPct),
        tags: [m.mount === '/' ? 'root' : null, m.pvs.length ? null : 'empty'],
        tip: [`${n.node}:${m.mount}`, m.device ? `device ${m.device}` : '', `${f.pct(m.usedPct)} used of ${f.bytes(m.size)}, ${f.bytes(m.avail)} free`, m.mount === '/' ? 'root filesystem: shared with the OS, logs and container images' : '', m.pvs.length ? `${m.pvs.length} PersistentVolume(s)` : 'no PersistentVolume on this filesystem'],
      });
      g.edge(nId, fsId, route);
      if (!m.pvs.length) {
        g.route(route++, [nId, fsId]);
        continue;
      }
      for (const pv of m.pvs) {
        const v = pv.claim ? pvcByKey.get(pv.claim) : null;
        const vId = `v:${pv.name}`;
        addVolume(vId, pv, v);
        g.edge(fsId, vId, route, { bad: g.nodes.get(vId).tone === 'critical' });
        const ids = [nId, fsId, vId];
        for (const u of new Set((v?.usedBy ?? []).map((x) => x.workload).filter(Boolean))) {
          addWorkload(u);
          g.edge(vId, `w:${u}`, route);
          ids.push(`w:${u}`);
        }
        g.route(route++, ids);
      }
    }
  }

  // Local volumes whose filesystem node-exporter does not report (e.g. "/" in a
  // container-based node like k3d, or no node-exporter on that node): still on
  // their node, under a filesystem box that says there is no data for it.
  const placed = new Set([...g.nodes.keys()].filter((id) => id.startsWith('v:')).map((id) => id.slice(2)));
  for (const v of st.pvcs) {
    if (!v.node || !v.mount || placed.has(v.volumeName ?? v.key)) continue;
    const nId = `n:${v.node}`;
    if (!g.has(nId)) {
      const node = nodeByName.get(v.node);
      g.node(nId, { col: 0, kind: 'controller', title: v.node, sub: node?.role ?? 'node', tone: node && !node.ready ? 'critical' : 'ok', tip: [v.node, 'no filesystem data from node-exporter for its volumes'], onClick: () => opts.onOpen('node', v.node) });
    }
    const fsId = `f:${v.node}|${v.mount}`;
    g.node(fsId, { col: 1, kind: 'host', title: v.mount, sub: 'no filesystem data', tone: 'none', tags: [v.mount === '/' ? 'root' : null], tip: [`${v.node}:${v.mount}`, 'node-exporter reports no filesystem here, so fill and growth are unknown'] });
    g.edge(nId, fsId, route);
    const vId = `v:${v.volumeName ?? v.key}`;
    addVolume(vId, v.pv ?? { name: v.volumeName ?? '(unbound)', capacity: v.capacity, phase: v.phase }, v);
    g.edge(fsId, vId, route);
    const ids = [nId, fsId, vId];
    for (const u of new Set(v.usedBy.map((x) => x.workload).filter(Boolean))) {
      addWorkload(u);
      g.edge(vId, `w:${u}`, route);
      ids.push(`w:${u}`);
    }
    g.route(route++, ids);
  }

  // Network / CSI volumes: one pseudo "node" per class.
  for (const v of elsewhere) {
    const cls = v.class ?? 'no class';
    const cId = `n:class:${cls}`;
    g.node(cId, { col: 0, kind: 'controller', title: cls, sub: 'storage class · not on a node disk', tone: 'none', tip: [`StorageClass ${cls}`, 'volumes not bound to one node filesystem (CSI, NFS…)'] });
    const vId = `v:${v.volumeName ?? v.key}`;
    addVolume(vId, v.pv ?? { name: v.volumeName ?? '(unbound)', capacity: v.capacity, phase: v.phase }, v);
    g.edge(cId, vId, route);
    const ids = [cId, vId];
    for (const u of new Set(v.usedBy.map((x) => x.workload).filter(Boolean))) {
      addWorkload(u);
      g.edge(vId, `w:${u}`, route);
      ids.push(`w:${u}`);
    }
    g.route(route++, ids);
  }

  function addVolume(id, pv, v) {
    if (g.has(id)) return;
    const name = v ? v.name : pv.name;
    const late = v?.daysToFull != null && v.daysToFull < fullDays;
    const tone = !v ? (pv.phase === 'Released' || pv.phase === 'Failed' ? 'warning' : 'none') : v.phase === 'Lost' ? 'critical' : v.phase !== 'Bound' ? 'warning' : late ? (v.daysToFull < 3 ? 'critical' : 'warning') : fillTone(v.fs?.usedPct);
    const parts = [f.bytes(pv.capacity ?? v?.capacity) + ' declared'];
    if (v?.growth7 != null) parts.push(f.growth(v.growth7));
    if (v?.daysToFull != null) parts.push(`full ${f.days(v.daysToFull)}`);
    g.node(id, {
      col: VOL,
      kind: 'service',
      title: name,
      tail: true,
      sub: v ? parts.join(' · ') : `${pv.phase} · ${f.bytes(pv.capacity)} · no claim`,
      tone,
      tags: [v?.sharedWith?.length ? `shared×${v.sharedWith.length + 1}` : null, v ? null : pv.phase],
      tip: [
        v ? `PVC ${v.key}` : `PV ${pv.name} (${pv.phase})`,
        `PV ${pv.name}${pv.source ? ` · ${pv.source.type}: ${pv.source.detail}` : ''}`,
        v?.fs ? `filesystem ${f.bytes(v.fs.used)} of ${f.bytes(v.fs.size)} (${f.pct(v.fs.usedPct)})` : '',
        v?.growth7 != null ? `growth ${f.growth(v.growth7)} (7-day trend), ${f.growth(v.growth24)} (24h)` : '',
        v?.daysToFull != null ? `fills up in ${f.days(v.daysToFull)} at the 7-day trend` : '',
        v?.sharedWith?.length ? `shares its filesystem with ${v.sharedWith.join(', ')}` : '',
        v && !v.usedBy.length ? 'not mounted by any pod' : '',
        v ? 'click for details' : '',
      ],
      onClick: v ? () => opts.onOpen('pvc', v.key) : null,
    });
  }

  function addWorkload(key) {
    const id = `w:${key}`;
    if (g.has(id)) return;
    wlOrder.push(key);
    const w = wlByKey.get(key);
    const [kind, ns, name] = key.split('/');
    g.node(id, {
      col: WL,
      kind: 'workload',
      title: name,
      tail: true,
      sub: `${kind.toLowerCase()} · ${ns}${w?.desired != null ? ` · ${w.ready}/${w.desired}` : ''}`,
      tone: w?.tone ?? 'none',
      tip: [`${kind} ${ns}/${name}`, w?.desired != null ? `ready ${w.ready}/${w.desired}` : '', w?.problem ?? '', 'click for details'],
      onClick: () => opts.onOpen('workload', key),
    });
  }

  const { nodes, edges } = g.out();
  return flowMap({
    columns: [
      { title: hasFs ? (elsewhere.length ? 'Nodes / classes' : 'Nodes') : 'Storage classes', weight: 0.9, layout: 'centre' },
      ...(hasFs ? [{ title: 'Filesystems', weight: 1 }] : []),
      { title: 'Volumes', weight: 1.45 },
      { title: 'Workloads', weight: 1.1, layout: 'centre' },
    ],
    nodes,
    edges,
    width: opts.width,
    label: 'Storage map: nodes, filesystems, volumes, workloads',
  });
}
