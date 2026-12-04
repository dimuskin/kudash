// "What breaks if this node dies?" — for every node, from what the model
// already knows: where pods run, which pods are pinned by local volumes,
// which load-balancer endpoints and Service endpoints sit on the node, and
// the control plane's static pods.
//
// Assumptions, stated in the UI too:
// - a Deployment's pods are recreated on other nodes once the node's pods are
//   evicted — by default ~5–6 min (node-monitor grace + 300 s
//   unreachable toleration), so a single replica means a short outage;
// - a StatefulSet's pods are NOT recreated while the node is unreachable
//   (at-most-one semantics): they wait for the node, or for someone to
//   force-delete them. Neither are pods that mount a local PV on the node;
// - "fits elsewhere" compares the requests of the pods that would move with
//   free allocatable on the other nodes of the same role — it ignores taints,
//   node selectors and affinity, so it is optimistic;
// - DaemonSet pods are per node by design: losing one only matters when it
//   backs a load balancer (counted there).

const ROLE_OF = (n) => n.role;
const CONTROL_PLANE_COMPONENTS = ['etcd', 'kube-apiserver', 'kube-controller-manager', 'kube-scheduler', 'cloud-controller-manager'];

export function buildImpact({ nodes = [], pods = [], workloads = [], network = null, storage = null } = {}) {
  const live = pods.filter((p) => !p.terminal && p.node);
  const wlKey = (p) => `${p.workload.kind}/${p.namespace}/${p.workload.name}`;
  const wlByKey = new Map(workloads.map((w) => [`${w.kind}/${w.namespace}/${w.name}`, w]));

  // Pods pinned to their node by a local PV.
  const pinned = new Map(); // "ns/pod" → [pvc keys]
  for (const v of storage?.pvcs ?? []) {
    if (!v.node || !v.mount) continue; // network / CSI volumes can follow the pod
    for (const u of v.usedBy) {
      const k = `${v.namespace}/${u.pod}`;
      if (!pinned.has(k)) pinned.set(k, []);
      pinned.get(k).push(v.key);
    }
  }

  // Pods on zonal volumes: they can only move to another ready node in that zone.
  const zonal = new Map(); // "ns/pod" → [{ pvc, zone }]
  for (const v of storage?.pvcs ?? []) {
    if (!v.zone) continue;
    for (const u of v.usedBy) {
      const k = `${v.namespace}/${u.pod}`;
      if (!zonal.has(k)) zonal.set(k, []);
      zonal.get(k).push({ pvc: v.key, zone: v.zone });
    }
  }
  const zoneOf = new Map(nodes.map((n) => [n.name, n.zone]));
  const zoneHasOther = (zone, except) => nodes.some((m) => m.name !== except && m.zone === zone && m.ready && !m.unschedulable);

  // Control-plane static pods: "etcd-<node>" → component "etcd".
  const staticPods = live.filter((p) => p.workload.kind === 'Static');
  const component = (p) => CONTROL_PLANE_COMPONENTS.find((c) => p.name === `${c}-${p.node}` || p.name.startsWith(`${c}-`)) ?? null;
  const members = {};
  for (const p of staticPods) {
    const c = component(p);
    if (c) (members[c] ??= []).push({ node: p.node, ready: p.tone === 'ok' });
  }

  // Replicated workloads (not DaemonSets, Jobs, bare or static pods).
  const replicated = new Map(); // key → pods
  for (const p of live) {
    if (!['Deployment', 'StatefulSet', 'ReplicaSet'].includes(p.workload.kind)) continue;
    const k = wlKey(p);
    if (!replicated.has(k)) replicated.set(k, []);
    replicated.get(k).push(p);
  }
  const readyPod = (p) => p.tone === 'ok';

  const out = nodes.map((n) => {
    const on = live.filter((p) => p.node === n.name);
    const down = [];
    const degraded = [];
    const stuck = [];
    for (const [k, ps] of replicated) {
      const here = ps.filter((p) => p.node === n.name);
      if (!here.length) continue;
      const ready = ps.filter(readyPod).length;
      const lost = here.filter(readyPod).length;
      const pins = here.filter((p) => pinned.has(`${p.namespace}/${p.name}`));
      // A zonal volume (EBS…) with no other ready node in its zone pins the pod too.
      const zonePins = here.filter((p) => (zonal.get(`${p.namespace}/${p.name}`) ?? []).some((z) => !zoneHasOther(z.zone, n.name)));
      const sts = k.startsWith('StatefulSet/');
      // Why its pods here would not move: a local PV, the only node in a volume's zone, or StatefulSet semantics.
      const why = pins.length ? 'local-pv' : zonePins.length ? 'zonal-volume' : sts ? 'statefulset' : null;
      const entry = { key: k, lost, total: ready, pods: here.map((p) => p.name), untilReturn: Boolean(why), why };
      // Ready replicas elsewhere keep it serving.
      if (ready > 0 && ready - lost === 0) down.push(entry);
      else if (lost > 0) degraded.push(entry);
      if (why) stuck.push({ key: k, why, pods: here.map((p) => p.name), pvcs: [...new Set([...pins.flatMap((p) => pinned.get(`${p.namespace}/${p.name}`)), ...zonePins.flatMap((p) => zonal.get(`${p.namespace}/${p.name}`).map((z) => z.pvc))])], zone: zoneOf.get(n.name) ?? null });
    }

    // "untilReturn" when a workload cannot move (StatefulSet, local PV).
    const stuckKeys = new Set(down.filter((d) => d.untilReturn).map((d) => d.key));
    // Load balancers: endpoints on this node. With all of them here the LB is
    // down; for how long depends on the controller behind it: a DaemonSet (or a
    // stuck pod) only comes back with the node, a Deployment is recreated
    // elsewhere in minutes.
    const lbs = (network?.lbs ?? [])
      .filter((l) => l.endpoints.nodes.includes(n.name))
      .map((l) => {
        const allHere = l.endpoints.nodes.length === 1;
        const stays = allHere && l.controllers.length > 0 && l.controllers.every((c) => c.startsWith('DaemonSet/') || stuckKeys.has(c));
        return { key: l.key, name: l.lb?.name ?? l.name, lost: 1, total: l.endpoints.nodes.length, down: allHere, untilReturn: allHere && (stays || !l.controllers.length), hosts: l.hosts };
      });
    // Services whose ready endpoints are all on this node (LoadBalancers counted above).
    const servicesDown = (network?.services ?? [])
      .filter((s) => s.type !== 'LoadBalancer' && s.endpoints.ready > 0 && s.endpoints.nodes.length === 1 && s.endpoints.nodes[0] === n.name)
      .map((s) => ({ key: s.key, untilReturn: s.workloads.some((w) => stuckKeys.has(w)) || s.workloads.every((w) => w.startsWith('DaemonSet/')) }));
    const downSvc = new Map(servicesDown.map((x) => [x.key, x]));
    const downLB = new Set(lbs.filter((l) => l.down).map((l) => l.key));
    const stayLB = new Set(lbs.filter((l) => l.untilReturn).map((l) => l.key));
    // Hosts: down when their LB goes, or when every service behind their paths does.
    const hostsDown = (network?.hosts ?? [])
      .filter((h) => (h.lb && downLB.has(h.lb)) || (h.services.length > 0 && h.services.every((s) => downSvc.has(s))))
      .map((h) => ({ host: h.host, untilReturn: Boolean(h.lb && stayLB.has(h.lb)) || h.services.some((s) => downSvc.get(s)?.untilReturn) }));

    // etcd and friends: does the control plane keep quorum?
    const controlPlane = Object.entries(members)
      .filter(([, ms]) => ms.some((m) => m.node === n.name))
      .map(([c, ms]) => {
        const total = ms.length;
        const remaining = ms.filter((m) => m.node !== n.name && m.ready).length;
        const quorum = c === 'etcd' ? Math.floor(total / 2) + 1 : 1;
        return { component: c, total, remaining, quorum, ok: remaining >= quorum };
      });

    // Room for what would move: requests of reschedulable pods vs free allocatable on same-role nodes.
    const movable = on.filter((p) => replicated.has(wlKey(p)) && !p.workload.kind.startsWith('StatefulSet') && !pinned.has(`${p.namespace}/${p.name}`) && !(zonal.get(`${p.namespace}/${p.name}`) ?? []).some((z) => !zoneHasOther(z.zone, n.name)));
    const need = { cpu: movable.reduce((s, p) => s + (p.cpu.request ?? 0), 0), mem: movable.reduce((s, p) => s + (p.mem.request ?? 0), 0) };
    const others = nodes.filter((m) => m.name !== n.name && ROLE_OF(m) === ROLE_OF(n) && m.ready && !m.unschedulable);
    const free = {
      cpu: others.reduce((s, m) => s + Math.max(0, (m.cpu.allocatable ?? 0) - m.cpu.requests), 0),
      mem: others.reduce((s, m) => s + Math.max(0, (m.mem.allocatable ?? 0) - m.mem.requests), 0),
    };
    const fits = need.cpu <= free.cpu && need.mem <= free.mem;

    const quorumLost = controlPlane.some((c) => c.component === 'etcd' && !c.ok);
    // critical: something stays down until the node is back; warning: a gap of
    // minutes while pods are recreated elsewhere, or no room for them;
    // info: replicas lost but every workload keeps serving.
    const tone =
      quorumLost || hostsDown.some((x) => x.untilReturn) || down.some((d) => d.untilReturn)
        ? 'critical'
        : down.length || hostsDown.length || !fits
          ? 'warning'
          : degraded.length || lbs.length
            ? 'info'
            : 'ok';

    return {
      node: n.name,
      role: n.role,
      ready: n.ready,
      pods: on.length,
      daemonPods: on.filter((p) => p.workload.kind === 'DaemonSet').length,
      down,
      degraded,
      stuck,
      lbs,
      servicesDown,
      hostsDown,
      controlPlane,
      reschedule: { pods: movable.length, need, free, fits, targets: others.length },
      tone,
    };
  });

  // Workloads whose replicas (≥ 2) all run on one node: one node failure takes them all.
  const sameNode = [...replicated.entries()]
    .map(([k, ps]) => ({ key: k, nodes: [...new Set(ps.map((p) => p.node))], replicas: ps.length }))
    .filter((x) => x.replicas >= 2 && x.nodes.length === 1);

  return { nodes: out, sameNode };
}
