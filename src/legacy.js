// Older clusters (Kubernetes < 1.19–1.21) serve some APIs only in beta
// versions. The lists are fetched from the first version the server has
// (see ENDPOINTS in kube.js) and converted here to the v1 shape the rest of
// the code reads. CronJob, PDB and HPA beta objects already have that shape.

// IntOrString servicePort → v1 port {number} or {name}.
const portV1 = (p) => (typeof p === 'number' || /^\d+$/.test(String(p)) ? { number: Number(p) } : { name: String(p) });

// networking.k8s.io/v1beta1 (and extensions/v1beta1) backend: {serviceName, servicePort}.
function backendV1(b) {
  if (!b || b.service || !b.serviceName) return b;
  const { serviceName, servicePort, ...rest } = b;
  return { ...rest, service: { name: serviceName, port: portV1(servicePort) } };
}

export function ingressV1(ing) {
  const sp = ing?.spec;
  if (!sp) return ing;
  const { backend, ...spec } = sp;
  const defaultBackend = backendV1(spec.defaultBackend ?? backend);
  return {
    ...ing,
    spec: {
      ...spec,
      ...(defaultBackend ? { defaultBackend } : {}),
      rules: sp.rules?.map((r) => (r.http ? { ...r, http: { ...r.http, paths: (r.http.paths ?? []).map((p) => ({ ...p, backend: backendV1(p.backend) })) } } : r)),
    },
  };
}

// discovery.k8s.io/v1beta1: node and zone live in `topology`.
export function endpointSliceV1(s) {
  if (!s?.endpoints) return s;
  return {
    ...s,
    endpoints: s.endpoints.map((e) => {
      const t = e.topology ?? {};
      return { ...e, nodeName: e.nodeName ?? t['kubernetes.io/hostname'], zone: e.zone ?? t['topology.kubernetes.io/zone'] };
    }),
  };
}

const BETA = /\/v\d+beta\d+$/;

/** Converts a list fetched from a beta API version to the v1 item shape. */
export function toV1(name, list) {
  if (!list || !BETA.test(list.apiVersion ?? '')) return list;
  const fn = { ingresses: ingressV1, endpointslices: endpointSliceV1 }[name];
  return fn ? { ...list, items: (list.items ?? []).map(fn) } : list;
}
