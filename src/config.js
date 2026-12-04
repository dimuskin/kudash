// All configuration comes from env vars so the same image runs locally
// (behind `kubectl proxy`) and in the cluster (its own ServiceAccount).

import { existsSync } from 'node:fs';

const SA_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';

function int(name, fallback, { min = -Infinity, max = Infinity } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n) || String(n) !== raw.trim()) throw new Error(`${name} must be an integer, got "${raw}"`);
  if (n < min || n > max) throw new Error(`${name} must be between ${min} and ${max}, got ${n}`);
  return n;
}

function bool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return /^(1|true|yes|on)$/i.test(raw);
}

const trimSlash = (s) => s.replace(/\/+$/, '');

export function loadConfig() {
  const cfg = buildConfig();
  if (cfg.slowPollSeconds < cfg.pollSeconds) throw new Error(`SLOW_POLL_SECONDS (${cfg.slowPollSeconds}) must be >= POLL_SECONDS (${cfg.pollSeconds})`);
  if (cfg.historyMinutes * 60 < 2 * cfg.pollSeconds) throw new Error('HISTORY_MINUTES must hold at least two samples');
  return cfg;
}

function buildConfig() {
  // In a pod, KUBERNETES_SERVICE_HOST/PORT point at the API server and the
  // ServiceAccount token + CA are mounted. Outside, default to `kubectl proxy`
  // (http://localhost:8001), which handles auth with your own kubeconfig.
  const inCluster = Boolean(process.env.KUBERNETES_SERVICE_HOST) && existsSync(`${SA_DIR}/token`);
  const host = process.env.KUBERNETES_SERVICE_HOST;
  const port = process.env.KUBERNETES_SERVICE_PORT || '443';
  const defaultKubeUrl = inCluster ? `https://${host.includes(':') ? `[${host}]` : host}:${port}` : 'http://localhost:8001';
  const kubeUrl = trimSlash(process.env.KUBE_URL || defaultKubeUrl);

  return {
    port: int('PORT', 8080, { min: 1, max: 65535 }),
    // Shown in the header and page title; Kubernetes itself has no cluster name.
    clusterName: process.env.CLUSTER_NAME || '',

    kubeUrl,
    // Token is re-read every minute: projected SA tokens rotate (~1h).
    tokenFile: process.env.KUBE_TOKEN_FILE ?? (inCluster ? `${SA_DIR}/token` : ''),
    caFile: process.env.KUBE_CA_FILE ?? (inCluster ? `${SA_DIR}/ca.crt` : ''),
    tlsInsecure: bool('KUBE_TLS_INSECURE', false),
    requestTimeoutMs: int('KUBE_TIMEOUT_MS', 10000, { min: 500, max: 120000 }),

    // Optional. In-cluster: http://kube-prometheus-stack-prometheus.monitoring.svc:9090
    // Locally through the same kubectl proxy:
    //   http://localhost:8001/api/v1/namespaces/monitoring/services/kube-prometheus-stack-prometheus:9090/proxy
    // Unset = no Prometheus: everything still works except the parts marked
    // "needs Prometheus" (restarts over time, throttling, memory vs limit, alerts, disks).
    promUrl: trimSlash(process.env.PROM_URL || ''),

    // Fast loop: nodes, pods, events, metrics-server. Slow loop: workloads,
    // namespaces, API server health, Prometheus.
    pollSeconds: int('POLL_SECONDS', 20, { min: 5, max: 600 }),
    slowPollSeconds: int('SLOW_POLL_SECONDS', 60, { min: 10, max: 3600 }),
    // In-memory history of metrics-server samples (sparklines). Lost on restart.
    historyMinutes: int('HISTORY_MINUTES', 180, { min: 1, max: 1440 }),
    // Events are kept by the API server for 1h only; the dashboard keeps them longer.
    eventsHistoryHours: int('EVENTS_HISTORY_HOURS', 6, { min: 1, max: 72 }),
    eventsMax: int('EVENTS_MAX', 5000, { min: 100, max: 100000 }),

    // Thresholds for issues the dashboard derives itself.
    podPendingMinutes: int('POD_PENDING_MINUTES', 5, { min: 1 }),
    restartsWarn: int('RESTARTS_WARN', 3, { min: 1 }),
    rolloutStuckMinutes: int('ROLLOUT_STUCK_MINUTES', 10, { min: 1 }),
    nodeRequestsWarnPercent: int('NODE_REQUESTS_WARN_PERCENT', 90, { min: 1, max: 1000 }),
    memoryLimitWarnPercent: int('MEMORY_LIMIT_WARN_PERCENT', 90, { min: 1, max: 100 }),
    throttlingInfoPercent: int('THROTTLING_INFO_PERCENT', 25, { min: 1, max: 100 }),
    diskWarnPercent: int('DISK_WARN_PERCENT', 85, { min: 1, max: 100 }),
    certWarnDays: int('CERT_WARN_DAYS', 14, { min: 1, max: 365 }),
    // Volume filesystem fill (≥ 95% is critical) and "fills up within N days" at the 7-day trend (< 3 critical).
    pvcWarnPercent: int('PVC_WARN_PERCENT', 85, { min: 1, max: 100 }),
    pvcFullDays: int('PVC_FULL_DAYS', 14, { min: 1, max: 365 }),

    // Resolve ingress hosts (A/AAAA) to see which load balancer DNS really
    // sends them to. DNS_LOOKUP=0 turns it off; the map then falls back to
    // the address in ingress status.
    dnsLookup: bool('DNS_LOOKUP', true),
    dnsPollSeconds: int('DNS_POLL_SECONDS', 300, { min: 30, max: 86400 }),
    // Handshake with every TLS ingress host (SNI) through this cluster's load
    // balancer to read the certificate clients get — whatever its source.
    tlsProbe: bool('TLS_PROBE', true),
    tlsPollSeconds: int('TLS_POLL_SECONDS', 900, { min: 60, max: 86400 }),

    // Container args/command are shown with secret-looking values masked.
    // SHOW_ARGS=0 hides them entirely.
    showArgs: bool('SHOW_ARGS', true),

    // Responses over 1 KiB gzipped when the browser accepts it (about 10x less
    // traffic). GZIP=0 turns it off, e.g. behind a proxy that compresses itself.
    gzip: bool('GZIP', true),
    // Open the page in Simple mode (on-call / wall screen) unless the viewer has
    // picked a mode with the header button (remembered per browser) or ?simple.
    simpleMode: bool('SIMPLE_MODE', false),

    // When set, read JSON fixtures from this directory instead of calling the cluster.
    mockDir: process.env.KUBE_MOCK_DIR || '',
    // Mock only: inject a crash-looping pod, a pending pod, a stuck rollout, a node under pressure.
    mockTrouble: bool('KUBE_MOCK_TROUBLE', false),
  };
}
