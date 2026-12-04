// Kubernetes resource.Quantity → numbers. CPU in cores, memory in bytes.

const BIN = { Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50, Ei: 2 ** 60 };
const DEC = { '': 1, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18 };
// Divide rather than multiply by 1e-3: 3800 / 1000 is exactly 3.8, 3800 * 1e-3 is not.
const FRAC = { n: 1e9, u: 1e6, m: 1e3 };

export function parseQuantity(q) {
  if (q == null || q === '') return null;
  if (typeof q === 'number') return q;
  const m = /^([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)([a-zA-Z]{0,2})$/.exec(String(q).trim());
  if (!m) return null;
  const n = Number(m[1]);
  const suffix = m[2];
  if (suffix in BIN) return n * BIN[suffix];
  if (suffix in FRAC) return n / FRAC[suffix];
  if (suffix in DEC) return n * DEC[suffix];
  return null;
}

export const cpuCores = parseQuantity;
export const memBytes = parseQuantity;

const T = (s) => (s ? Date.parse(s) : null);
export const ts = (s) => {
  const v = T(s);
  return Number.isNaN(v) ? null : v;
};

// Human duration: 45m, 3.5h, 12h, 934d.
export const fmtAgo = (ms) => {
  if (ms == null) return '?';
  const m = Math.round(ms / 60_000);
  if (m < 90) return `${m}m`;
  const hrs = ms / 3600_000;
  return hrs < 48 ? `${hrs.toFixed(hrs < 10 ? 1 : 0)}h` : `${Math.round(hrs / 24)}d`;
};
