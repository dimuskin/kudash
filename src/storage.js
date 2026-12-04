import { memBytes, ts } from './units.js';

// Persistent storage: PVCs, the PVs behind them, StorageClasses, and — from
// Prometheus (kubelet_volume_stats_*) — how full each volume's filesystem is
// and how fast it grows.
//
// Local PVs (kubernetes.io/no-provisioner) are just directories on a node: the
// PV's "capacity" is a declaration, and kubelet reports the whole filesystem
// the directory lives on. So volumes are grouped by filesystem (node + mount
// point): two PVCs in /mnt/disks/ssd0/… on one node share one disk, and a PV
// under /var/lib lives on the node's root filesystem with the OS, logs and
// images. Issues about fullness are raised once per filesystem.

const list = (x) => x?.items ?? [];
const nsName = (o) => `${o.metadata?.namespace ?? ''}/${o.metadata?.name}`;
const DAY = 86400_000;
// No fill forecast for volumes younger than this: their growth is the initial fill, not a trend.
const FORECAST_MIN_AGE = 2 * DAY;

function pvSource(pv) {
  const s = pv.spec ?? {};
  if (s.local) return { type: 'local', detail: s.local.path, path: s.local.path };
  if (s.hostPath) return { type: 'hostPath', detail: s.hostPath.path, path: s.hostPath.path };
  if (s.csi) {
    // Handles can be long (Azure: rg#account#pvc-…###ns); keep the readable tail, full one on hover.
    const handle = s.csi.volumeHandle ?? '';
    const short = handle.length > 40 ? `…${handle.slice(-38)}` : handle;
    return { type: 'csi', detail: `${s.csi.driver}${short ? ` · ${short}` : ''}`, full: `${s.csi.driver} · ${handle}`, path: null };
  }
  if (s.nfs) return { type: 'nfs', detail: `${s.nfs.server}:${s.nfs.path}`, path: null };
  const type = Object.keys(s).find((k) => !['capacity', 'accessModes', 'claimRef', 'persistentVolumeReclaimPolicy', 'storageClassName', 'volumeMode', 'nodeAffinity', 'mountOptions'].includes(k));
  return { type: type ?? '?', detail: '', path: null };
}

// Zonal volumes (EBS, Azure Disk, GCE PD) can only attach to nodes in their zone.
function pvZone(pv) {
  const l = pv.metadata?.labels ?? {};
  const fromLabel = l['topology.kubernetes.io/zone'] ?? l['failure-domain.beta.kubernetes.io/zone'];
  if (fromLabel) return fromLabel;
  for (const t of pv.spec?.nodeAffinity?.required?.nodeSelectorTerms ?? []) {
    for (const e of t.matchExpressions ?? []) if (/zone$/.test(e.key) && e.values?.length === 1) return e.values[0];
  }
  return null;
}

function pvNode(pv) {
  for (const t of pv.spec?.nodeAffinity?.required?.nodeSelectorTerms ?? []) {
    for (const e of t.matchExpressions ?? []) if (/hostname$/.test(e.key) && e.values?.length === 1) return e.values[0];
  }
  return null;
}

/** Longest mount point that is a prefix of path. */
function mountOf(path, mounts) {
  if (!path) return null;
  let best = null;
  for (const m of mounts) {
    const prefix = m === '/' ? '/' : `${m}/`;
    if ((path === m || path.startsWith(prefix)) && (!best || m.length > best.length)) best = m;
  }
  return best;
}

const byPvc = (rows) => {
  const m = new Map();
  for (const r of rows ?? []) m.set(`${r.labels.namespace}/${r.labels.persistentvolumeclaim}`, r.value);
  return m;
};

export function buildStorage(raw, { nodes = [], pods = [], events = [], now = Date.now(), cfg = {} } = {}) {
  const warnPct = cfg.pvcWarnPercent ?? 85;
  const fullDays = cfg.pvcFullDays ?? 14;
  const pendingMin = cfg.podPendingMinutes ?? 5;
  const issues = [];
  const issue = (severity, title, detail, extra = {}) => issues.push({ severity, source: 'storage', title, detail, ...extra });

  const p = raw.prom ?? {};
  const promOn = Array.isArray(p.pvcUsed);
  const used = byPvc(p.pvcUsed);
  const cap = byPvc(p.pvcCapacity);
  const avail = byPvc(p.pvcAvail);
  const inodes = byPvc(p.pvcInodes);
  const g7 = byPvc(p.pvcGrowth7d);
  const g24 = byPvc(p.pvcGrowth24h);

  // Node filesystems (from node-exporter via the model's nodes).
  const nodeDisks = new Map(nodes.map((n) => [n.name, n.disks ?? []]));

  // Pods mounting each PVC.
  const usedBy = new Map();
  const wlOf = new Map(pods.map((x) => [`${x.namespace}/${x.name}`, x]));
  for (const pod of list(raw.pods)) {
    if (['Succeeded', 'Failed'].includes(pod.status?.phase)) continue;
    for (const v of pod.spec?.volumes ?? []) {
      const claim = v.persistentVolumeClaim?.claimName;
      if (!claim) continue;
      const k = `${pod.metadata.namespace}/${claim}`;
      if (!usedBy.has(k)) usedBy.set(k, []);
      const mp = wlOf.get(nsName(pod));
      usedBy.get(k).push({ pod: pod.metadata.name, node: pod.spec?.nodeName ?? null, workload: mp ? `${mp.workload.kind}/${mp.namespace}/${mp.workload.name}` : null, tone: mp?.tone ?? 'none' });
    }
  }

  // ---- PVs ----
  const pvByName = new Map();
  const pvs = list(raw.persistentvolumes).map((pv) => {
    const src = pvSource(pv);
    const node = pvNode(pv);
    const mounts = (nodeDisks.get(node) ?? []).map((d) => d.mount);
    const out = {
      name: pv.metadata.name,
      phase: pv.status?.phase ?? 'Unknown',
      capacity: memBytes(pv.spec?.capacity?.storage),
      class: pv.spec?.storageClassName ?? null,
      reclaim: pv.spec?.persistentVolumeReclaimPolicy ?? null,
      accessModes: pv.spec?.accessModes ?? [],
      source: src,
      node,
      zone: node ? null : pvZone(pv),
      // Local / hostPath directories resolve to a node filesystem; "/" when no dedicated mount covers them.
      mount: src.path ? (mountOf(src.path, mounts) ?? (mounts.length ? '/' : null)) : null,
      claim: pv.spec?.claimRef ? `${pv.spec.claimRef.namespace}/${pv.spec.claimRef.name}` : null,
      phaseSince: ts(pv.status?.lastPhaseTransitionTime),
      ageMs: now - (ts(pv.metadata.creationTimestamp) ?? now),
      message: pv.status?.message ?? null,
    };
    pvByName.set(out.name, out);
    return out;
  });

  // ---- PVCs ----
  const pvcs = list(raw.persistentvolumeclaims).map((c) => {
    const key = nsName(c);
    const pv = c.spec?.volumeName ? pvByName.get(c.spec.volumeName) : null;
    const u = used.get(key);
    const cp = cap.get(key);
    const av = avail.get(key);
    const growth7 = g7.has(key) ? g7.get(key) * 86400 : null; // bytes/day
    const growth24 = g24.has(key) ? g24.get(key) * 86400 : null;
    const pendingSince = c.status?.phase === 'Pending' ? ts(c.metadata.creationTimestamp) : null;
    const evs = events.filter((e) => e.kind === 'PersistentVolumeClaim' && e.namespace === c.metadata.namespace && e.name === c.metadata.name);
    return {
      key,
      namespace: c.metadata.namespace,
      name: c.metadata.name,
      phase: c.status?.phase ?? 'Unknown',
      class: c.spec?.storageClassName ?? null,
      volumeName: c.spec?.volumeName ?? null,
      accessModes: c.spec?.accessModes ?? [],
      requested: memBytes(c.spec?.resources?.requests?.storage),
      capacity: memBytes(c.status?.capacity?.storage),
      pv,
      node: pv?.node ?? null,
      zone: pv?.zone ?? null,
      mount: pv?.mount ?? null,
      fs: u != null && cp ? { used: u, size: cp, avail: av ?? cp - u, usedPct: (u / cp) * 100, inodesPct: inodes.has(key) ? inodes.get(key) * 100 : null } : null,
      growth7,
      growth24,
      // Days until full at the 7-day trend; ILM-style sawtooth makes 24h too noisy to forecast from.
      // Under ~10 MB/day the trend is noise: call it flat, no forecast. A volume younger than
      // FORECAST_MIN_AGE has no trend yet — its first hours are the initial fill (a restore, a
      // new Elasticsearch node receiving shards), and extrapolating them says "full in hours".
      daysToFull: growth7 != null && growth7 > 10e6 && av != null && now - (ts(c.metadata.creationTimestamp) ?? now) >= FORECAST_MIN_AGE ? av / growth7 : null,
      usedBy: usedBy.get(key) ?? [],
      pendingSince,
      lastEvent: evs[0] ? `${evs[0].reason}: ${evs[0].message}` : null,
      ageMs: now - (ts(c.metadata.creationTimestamp) ?? now),
      exceedsDeclared: u != null && pv?.capacity ? u > pv.capacity * 1.05 : false,
    };
  });

  // ---- filesystems: PVCs grouped by node + mount (local), or one per PVC otherwise ----
  const fsMap = new Map();
  for (const v of pvcs) {
    const fsKey = v.node && v.mount ? `${v.node}|${v.mount}` : `pvc|${v.key}`;
    v.fsKey = fsKey;
    if (!fsMap.has(fsKey)) {
      const disk = v.node && v.mount ? nodeDisks.get(v.node)?.find((d) => d.mount === v.mount) : null;
      fsMap.set(fsKey, { key: fsKey, node: v.node, mount: v.mount, device: disk?.device ?? null, root: v.mount === '/', pvcs: [], fs: v.fs, disk });
    }
    const f = fsMap.get(fsKey);
    f.pvcs.push(v.key);
    if (!f.fs && v.fs) f.fs = v.fs;
  }
  for (const v of pvcs) v.sharedWith = fsMap.get(v.fsKey).pvcs.filter((k) => k !== v.key);
  const filesystems = [...fsMap.values()];

  // ---- per node: every filesystem with the PVs on it (also those without PVCs) ----
  const disks = nodes
    .map((n) => ({
      node: n.name,
      role: n.role,
      mounts: (n.disks ?? []).map((d) => ({
        ...d,
        pvs: pvs.filter((x) => x.node === n.name && x.mount === d.mount).map((x) => ({ name: x.name, claim: x.claim, phase: x.phase, capacity: x.capacity })),
      })),
    }))
    .filter((n) => n.mounts.length);

  // ---- storage classes ----
  const classes = list(raw.storageclasses).map((sc) => {
    const mine = pvcs.filter((v) => v.class === sc.metadata.name);
    return {
      name: sc.metadata.name,
      provisioner: sc.provisioner,
      reclaim: sc.reclaimPolicy ?? 'Delete',
      binding: sc.volumeBindingMode ?? 'Immediate',
      expansion: Boolean(sc.allowVolumeExpansion),
      default: sc.metadata.annotations?.['storageclass.kubernetes.io/is-default-class'] === 'true',
      pvcs: mine.length,
      requested: mine.reduce((s, v) => s + (v.requested ?? 0), 0),
      pvs: pvs.filter((x) => x.class === sc.metadata.name).length,
    };
  });

  // ================= issues =================
  for (const v of pvcs) {
    const ref = { kind: 'pvc', key: v.key };
    if (v.phase === 'Lost') issue('critical', `PVC ${v.key} is Lost`, `its PersistentVolume ${v.volumeName ?? ''} is gone; the data is not reachable`, { ref });
    else if (v.phase === 'Pending' && v.pendingSince != null && now - v.pendingSince >= pendingMin * 60_000) {
      // WaitForFirstConsumer: Pending until a pod uses it — normal while nothing does.
      const waiting = v.usedBy.length === 0 && /WaitForFirstConsumer/.test(v.lastEvent ?? '');
      if (!waiting) issue('warning', `PVC ${v.key} Pending for ${Math.round((now - v.pendingSince) / 60_000)}m`, v.lastEvent ?? `no PersistentVolume bound (class ${v.class ?? 'default'})`, { ref });
    }
    if (v.phase === 'Bound' && v.usedBy.length === 0) issue('info', `PVC ${v.key} is not mounted by any pod`, `${v.pv?.node ? `${v.pv.node}:${v.pv.source.detail}` : (v.class ?? '')} — keeps its disk${v.pv?.reclaim === 'Retain' ? ' (Retain)' : ''}`, { ref });
  }

  for (const f of filesystems) {
    if (!f.fs) continue;
    const names = f.pvcs.join(', ');
    const where = f.node ? `${f.node}:${f.mount}` : f.pvcs[0];
    const ref = { kind: 'pvc', key: f.pvcs[0] };
    const pct = f.fs.usedPct;
    if (pct >= warnPct) issue(pct >= 95 ? 'critical' : 'warning', `Volume ${where} ${Math.round(pct)}% full`, `${names}${f.root ? ' — on the node’s root filesystem' : ''}`, { ref });
    const v = pvcs.find((x) => x.key === f.pvcs[0]);
    if (v.daysToFull != null && v.daysToFull < fullDays) issue(v.daysToFull < 3 ? 'critical' : 'warning', `Volume ${where} fills up in ~${Math.max(0, Math.round(v.daysToFull))}d`, `${names} · growing ${(v.growth7 / 2 ** 30).toFixed(1)} GiB/day (7-day trend), ${(f.fs.avail / 2 ** 30).toFixed(0)} GiB free`, { ref });
    if (f.fs.inodesPct != null && f.fs.inodesPct >= 90) issue('warning', `Volume ${where}: ${Math.round(f.fs.inodesPct)}% of inodes used`, `${names} — writes fail when inodes run out, even with space left`, { ref });
  }

  const onRoot = filesystems.filter((f) => f.root && f.pvcs.length);
  if (onRoot.length) {
    const vols = onRoot.flatMap((f) => f.pvcs);
    issue('info', `${vols.length} volume(s) on nodes’ root filesystems`, `${vols.join(', ')} — they share the disk with the OS, logs and container images; the PV capacity is not a limit there`, { ref: { kind: 'pvc', key: vols[0] } });
  }

  for (const pv of pvs) {
    if (pv.phase === 'Failed') issue('warning', `PV ${pv.name} Failed`, pv.message ?? `reclaim ${pv.reclaim}`);
    else if (pv.phase === 'Released') issue('info', `PV ${pv.name} Released`, `its claim ${pv.claim ?? ''} was deleted; with reclaim ${pv.reclaim} the data${pv.node ? ` on ${pv.node}:${pv.source.detail}` : ''} stays until someone deletes the PV`);
    else if (pv.phase === 'Available' && pv.ageMs > DAY) issue('info', `PV ${pv.name} Available, unclaimed`, `${pv.class ?? 'no class'}${pv.node ? ` · ${pv.node}:${pv.source.detail}` : ''}`);
  }

  // ---- summary ----
  const phases = {};
  for (const v of pvcs) phases[v.phase] = (phases[v.phase] ?? 0) + 1;
  const fsWithData = filesystems.filter((f) => f.fs);
  const summary = {
    pvcs: pvcs.length,
    phases,
    pvs: pvs.length,
    pvPhases: pvs.reduce((m, x) => ({ ...m, [x.phase]: (m[x.phase] ?? 0) + 1 }), {}),
    requested: pvcs.reduce((s, v) => s + (v.requested ?? 0), 0),
    fsUsed: fsWithData.reduce((s, f) => s + f.fs.used, 0),
    fsSize: fsWithData.reduce((s, f) => s + f.fs.size, 0),
    filesystems: fsWithData.length,
    growth7: fsWithData.reduce((s, f) => s + Math.max(0, pvcs.find((x) => x.key === f.pvcs[0]).growth7 ?? 0), 0),
    soonest: pvcs.filter((v) => v.daysToFull != null).sort((a, b) => a.daysToFull - b.daysToFull)[0] ?? null,
    promOn,
  };

  return { pvcs, pvs, classes, filesystems, disks, summary, issues };
}
