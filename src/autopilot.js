// GKE Autopilot: what the dashboard reads differently there.
//
//   - Google sizes the nodes to the pods' requests, so "node requests at 100%"
//     is the normal state, not a warning; when a pod does not fit, Autopilot
//     adds a node.
//   - Balloon pods (kube-system, label component=gke-system-balloon-pod, image
//     pause) hold spare capacity so new pods start faster. Their requests are
//     not real load; they are counted separately ("held by Autopilot").
//   - Billing is per pod request. A container with no requests gets
//     Autopilot's defaults (0.5 CPU / 2 GiB on the default class), written
//     into the workload with the annotation autopilot.gke.io/resource-adjustment
//     ({input, output, modified}); input shows what was asked for.

export const ADJUST_ANNOTATION = 'autopilot.gke.io/resource-adjustment';

export const isBalloonPod = (p) => p?.metadata?.labels?.component === 'gke-system-balloon-pod';

const annotationsOf = (o) => ({ ...(o?.spec?.template?.metadata?.annotations ?? {}), ...(o?.spec?.jobTemplate?.spec?.template?.metadata?.annotations ?? {}), ...(o?.metadata?.annotations ?? {}) });

/** True when the cluster looks like GKE Autopilot. */
export function detectAutopilot(raw) {
  const items = (k) => raw?.[k]?.items ?? [];
  if (items('pods').some(isBalloonPod)) return true;
  for (const k of ['deployments', 'statefulsets', 'daemonsets', 'cronjobs', 'jobs']) if (items(k).some((o) => Object.keys(annotationsOf(o)).some((a) => a.startsWith('autopilot.gke.io/')))) return true;
  return items('nodes').length > 0 && items('nodes').every((n) => n.metadata?.name?.startsWith('gk3-'));
}

/**
 * What Autopilot changed in a workload's resources, from its annotation:
 *   defaulted — containers that asked for no CPU / memory request and got the defaults;
 *   raised    — containers whose requests Autopilot changed (minimums, CPU:memory ratio);
 *   requests  — the resulting per-container requests.
 * null when the workload has no such annotation (or it did not modify anything).
 */
export function autopilotAdjustment(o) {
  const text = annotationsOf(o)[ADJUST_ANNOTATION];
  if (!text) return null;
  let a;
  try {
    a = JSON.parse(text);
  } catch {
    return null;
  }
  if (!a?.modified) return null;
  const inputs = new Map((a.input?.containers ?? []).map((c) => [c.name, c]));
  const defaulted = [];
  const raised = [];
  const requests = [];
  for (const c of a.output?.containers ?? []) {
    const inReq = inputs.get(c.name)?.requests ?? {};
    const outReq = c.requests ?? {};
    requests.push({ container: c.name, cpu: outReq.cpu ?? null, memory: outReq.memory ?? null });
    if (inReq.cpu == null && inReq.memory == null) defaulted.push(c.name);
    else if (inReq.cpu !== outReq.cpu || inReq.memory !== outReq.memory) raised.push({ container: c.name, from: { cpu: inReq.cpu ?? null, memory: inReq.memory ?? null }, to: { cpu: outReq.cpu ?? null, memory: outReq.memory ?? null } });
  }
  if (!defaulted.length && !raised.length) return null;
  return { defaulted, raised, requests, computeClass: a.computeClassAtAdmission ?? null };
}
