// Everything read from the API server goes through here before it is cached,
// served or written to a fixture. The dashboard has no login of its own (an
// IP allow-list on the ingress), so it must never hand out what could be a
// credential, even though its ServiceAccount cannot read Secrets:
//
// - literal env values (`env[].value`) — people do put passwords there;
//   references (secretKeyRef, configMapKeyRef, fieldRef) are kept, they only
//   name where a value comes from;
// - secret-looking parts of args / command / exec probes / lifecycle hooks;
// - HTTP probe headers;
// - the last-applied-configuration annotation (a full copy of the manifest,
//   env values included) and managedFields (noise, half the response size);
// - annotations whose key looks like a credential.

export const MASK = '••••';
const SENSITIVE = '(?:password|passwd|pwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|credentials?)';
const KV = new RegExp(`([\\w.-]*${SENSITIVE}[\\w.-]*\\s*[=:]\\s*)("[^"]*"|'[^']*'|[^\\s,;&"']+)`, 'gi');
const FLAG_ONLY = new RegExp(`^--?[\\w.-]*${SENSITIVE}[\\w.-]*$`, 'i');
const URL_CREDS = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi;
const AUTH_HEADER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/g;
const SENSITIVE_KEY = new RegExp(SENSITIVE, 'i');

export function maskString(s) {
  if (typeof s !== 'string') return s;
  return s
    .replace(URL_CREDS, `$1${MASK}@`)
    .replace(AUTH_HEADER, `$1 ${MASK}`)
    .replace(KV, `$1${MASK}`);
}

/** Masks a command/args array; `--password foo` masks foo as well. */
export function maskArgs(arr) {
  if (!Array.isArray(arr)) return arr;
  return arr.map((a, i) => {
    const prev = arr[i - 1];
    if (typeof prev === 'string' && FLAG_ONLY.test(prev) && typeof a === 'string' && !a.startsWith('-')) return MASK;
    return maskString(a);
  });
}

function sanitizeExec(handler) {
  if (handler?.exec?.command) handler.exec.command = maskArgs(handler.exec.command);
  if (handler?.httpGet?.httpHeaders) handler.httpGet.httpHeaders = handler.httpGet.httpHeaders.map((x) => ({ name: x.name, value: MASK }));
}

function sanitizeContainer(c, opts) {
  if (Array.isArray(c.env)) {
    c.env = c.env.map((e) => (e.valueFrom ? { name: e.name, valueFrom: e.valueFrom } : { name: e.name, valueHidden: e.value != null && e.value !== '' }));
  }
  for (const k of ['args', 'command']) {
    if (!Array.isArray(c[k])) continue;
    c[k] = opts.showArgs === false ? [`(hidden, SHOW_ARGS=0)`] : maskArgs(c[k]);
  }
  for (const p of ['livenessProbe', 'readinessProbe', 'startupProbe']) sanitizeExec(c[p]);
  sanitizeExec(c.lifecycle?.postStart);
  sanitizeExec(c.lifecycle?.preStop);
}

export function sanitizePodSpec(spec, opts = {}) {
  if (!spec) return;
  for (const list of ['containers', 'initContainers', 'ephemeralContainers']) for (const c of spec[list] ?? []) sanitizeContainer(c, opts);
}

function sanitizeMeta(meta) {
  if (!meta) return;
  delete meta.managedFields;
  const ann = meta.annotations;
  if (!ann) return;
  delete ann['kubectl.kubernetes.io/last-applied-configuration'];
  for (const [k, v] of Object.entries(ann)) {
    if (SENSITIVE_KEY.test(k.replace(/^.*\//, ''))) ann[k] = MASK;
    // Command lines stored as annotations (rke2.io/node-args, k3s.io/node-args):
    // RKE2 masks --token itself, but don't rely on every distribution doing so.
    else if (typeof v === 'string' && v.startsWith('["')) {
      try {
        const arr = JSON.parse(v);
        if (Array.isArray(arr)) ann[k] = JSON.stringify(maskArgs(arr));
      } catch {
        ann[k] = maskString(v);
      }
    } else if (typeof v === 'string') ann[k] = maskString(v);
  }
}

// external-secrets: an ExternalSecret's target.template can hold literal
// data (templates with embedded values); a store's provider can hold inline
// values (the "fake" provider) or credentials. Keep only what names things.
function sanitizeExternalSecrets(obj) {
  if (obj.kind === 'ExternalSecret' && obj.spec?.target?.template) {
    const t = obj.spec.target.template;
    obj.spec.target.template = { type: t.type ?? undefined, engineVersion: t.engineVersion ?? undefined };
  }
  if ((obj.kind === 'SecretStore' || obj.kind === 'ClusterSecretStore') && obj.spec?.provider) {
    const out = {};
    for (const [type, cfg] of Object.entries(obj.spec.provider)) {
      out[type] = cfg && typeof cfg === 'object' ? { service: cfg.service, region: cfg.region, vaultUrl: cfg.vaultUrl, server: cfg.server, projectID: cfg.projectID } : {};
    }
    obj.spec = { provider: out };
  }
}

/** Sanitizes one object in place (and returns it). Knows where pod specs live. */
export function sanitizeObject(obj, opts = {}) {
  if (!obj || typeof obj !== 'object') return obj;
  sanitizeMeta(obj.metadata);
  sanitizeExternalSecrets(obj);
  const kind = obj.kind;
  if (kind === 'Pod' || (obj.spec?.containers && !obj.spec?.template)) sanitizePodSpec(obj.spec, opts);
  if (obj.spec?.template?.spec) {
    sanitizeMeta(obj.spec.template.metadata);
    sanitizePodSpec(obj.spec.template.spec, opts);
  }
  if (obj.spec?.jobTemplate?.spec?.template?.spec) {
    sanitizeMeta(obj.spec.jobTemplate.spec.template.metadata);
    sanitizePodSpec(obj.spec.jobTemplate.spec.template.spec, opts);
  }
  return obj;
}

/** A List response: sanitizes every item. Items in a List have no `kind`; the list does. */
export function sanitizeResponse(body, opts = {}) {
  if (!body || typeof body !== 'object') return body;
  if (Array.isArray(body.items)) {
    const itemKind = typeof body.kind === 'string' && body.kind.endsWith('List') ? body.kind.slice(0, -4) : undefined;
    for (const it of body.items) {
      if (itemKind && !it.kind) it.kind = itemKind;
      sanitizeObject(it, opts);
    }
    delete body.metadata?.managedFields;
    return body;
  }
  return sanitizeObject(body, opts);
}
