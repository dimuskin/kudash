import { h, hideTip, hoverTip, lineChart, meter, sparkline, svgEl } from './charts.js';
import { networkMap } from './netmap.js';
import { storageMap } from './storagemap.js';
import { securityMap } from './securitymap.js';
import { wiringMap } from './wiringmap.js';
import { flowMap, graph } from './flowmap.js';
import { simpleView } from './simple.js';

const THEMES = { auto: '◐ Auto', dark: '☾ Dark', light: '☀ Light' };
const RANGES = { 15: '15m', 60: '1h', 180: '3h' };
const VIEWS = ['overview', 'nodes', 'namespaces', 'workloads', 'pods', 'network', 'storage', 'security', 'events'];
const ROLE_COLOR = { 'control-plane': '--role-cp', worker: '--role-worker' };
const CLUSTER = {
  green: { label: 'Healthy', tone: 'ok' },
  yellow: { label: 'Degraded', tone: 'warning' },
  red: { label: 'Critical', tone: 'critical' },
  unknown: { label: 'Unknown', tone: 'none' },
};
const SHAPE = { critical: 'diamond', warning: 'square', serious: 'square', info: 'ring', ok: '', none: 'ring' };
const SEV = { critical: 'Critical', warning: 'Warning', info: 'Info' };
const SOURCE_LABEL = { apiserver: 'API', nodes: 'node', pods: 'pod', workloads: 'workload', network: 'network', storage: 'storage', config: 'config', security: 'RBAC' };
const PAGE = 200;

const $ = (id) => document.getElementById(id);
const store = {
  get(k, d) {
    try {
      const v = localStorage.getItem(`k8s-dash:${k}`);
      return v == null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(`k8s-dash:${k}`, JSON.stringify(v));
    } catch {
      /* private mode etc. */
    }
  },
};

const state = {
  data: null,
  hist: null,
  error: null,
  view: location.hash.slice(1) || store.get('view', 'overview'),
  theme: new URLSearchParams(location.search).get('theme') || store.get('theme', 'auto'),
  tv: new URLSearchParams(location.search).has('tv'),
  // Simple mode (on-call / wall screen): ?simple in the URL, or the header button (remembered).
  simple: new URLSearchParams(location.search).has('simple') || store.get('simple', false),
  // Simple mode: problems marked "known" in this browser ({ key: { sig, until } }), and the serious ones seen last render.
  acks: store.get('acks', {}),
  // Nodes tab, "Requested vs used" per pool: colour by namespace or by workload.
  poolBy: store.get('poolBy', 'namespace'),
  // Node panel, "Requested vs used": one piece per workload or per pod.
  nodeReqBy: store.get('nodeReqBy', 'workload'),
  prevCritical: null,
  range: store.get('range', 60),
  // Overview charts from Prometheus (when the server has it): 1h / 6h / 24h / 7d.
  promRange: ['1h', '6h', '24h', '7d'].includes(new URLSearchParams(location.search).get('range')) ? new URLSearchParams(location.search).get('range') : store.get('promRange', '6h'),
  charts: null,
  chartsError: null,
  cfgOpen: new Set(),
  nsf: store.get('nsFilters', { q: '', problems: false, system: false }),
  nsSort: store.get('nsSort', { key: 'name', dir: 1 }),
  wl: store.get('wlFilters', { q: '', ns: '', kind: '', problems: false, system: false }),
  wlSort: store.get('wlSort', { key: 'ns', dir: 1 }),
  pod: store.get('podFilters', { q: '', ns: '', node: '', problems: false, system: true, nolimit: false }),
  podSort: store.get('podSort', { key: 'ns', dir: 1 }),
  podShown: PAGE,
  ev: store.get('evFilters', { q: '', ns: '', all: false }),
  // ?q= / ?ns= / ?problems=1 deep-link a filtered Network view.
  net: (() => {
    const p = new URLSearchParams(location.search);
    const f = { q: '', internal: false, ns: '', problems: false, ...store.get('netFilters', {}) };
    if (p.has('q')) f.q = p.get('q');
    if (p.has('ns')) f.ns = p.get('ns');
    if (p.has('problems')) f.problems = p.get('problems') === '1';
    return f;
  })(),
  pvcSort: store.get('pvcSort', { key: 'fill', dir: -1 }),
  sec: { q: '', ns: '', risk: '', kind: '', all: false, system: false, ...store.get('secFilters', {}) },
  secSort: store.get('secSort', { key: 'risk', dir: 1 }),
  secShown: PAGE,
  stAll: store.get('stAll', false),
  // Configuration map filters (Workloads tab).
  // Simple by default: Workloads → Secrets with an external source → Stores. "details" adds the rest.
  evShown: PAGE,
};
if (!VIEWS.includes(state.view)) state.view = 'overview';

// ---------- formatting ----------
const fmtBytes = (b, d = 1) => {
  if (b == null) return '—';
  const u = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let i = 0;
  let v = b;
  while (Math.abs(v) >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : Math.abs(v) < 10 ? d : Math.max(0, d - 1))} ${u[i]}`;
};
const fmtCores = (c) => {
  if (c == null) return '—';
  if (c === 0) return '0';
  if (c < 1) return `${Math.max(1, Math.round(c * 1000))}m`;
  return c.toFixed(c < 10 ? 2 : 1).replace(/\.?0+$/, '');
};
const fmtPct = (v) => (v == null || !Number.isFinite(v) ? '—' : `${Math.round(v)}%`);
const pct = (a, b) => (a == null || !b ? null : (a / b) * 100);
const fmtDur = (ms) => {
  if (ms == null) return '—';
  const s = Math.abs(ms) / 1000;
  if (s < 90) return `${Math.round(s)}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  if (s < 172800) return `${(s / 3600).toFixed(s < 36000 ? 1 : 0)}h`;
  return `${Math.round(s / 86400)}d`;
};
const fmtTime = (ms) => (ms ? new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—');
const ago = (ms) => (ms == null ? '—' : `${fmtDur(Date.now() - ms)} ago`);
const shortImage = (img) => String(img ?? '').replace(/^[^/]+\.[^/]+\//, '').replace(/@sha256:.{12}.*$/, '@…');

function toneEl(tone, text) {
  return h('span', { class: `status tone-${tone}` }, h('i', { class: `dot ${SHAPE[tone] ?? ''}` }), text);
}
function sevEl(sev) {
  return toneEl(sev, SEV[sev] ?? sev);
}
function roleChip(r) {
  return h('span', { class: 'tier-chip', style: { '--c': `var(${roleColor(r)})` } }, h('i'), r);
}
// control plane grey, workers blue; node pools (managed clusters) cycle through the series colours.
const POOL_COLORS = ['--series-1', '--series-2', '--series-3', '--accent'];
const poolIndex = new Map();
function roleColor(r) {
  if (ROLE_COLOR[r]) return ROLE_COLOR[r];
  if (!poolIndex.has(r)) poolIndex.set(r, poolIndex.size);
  return POOL_COLORS[poolIndex.get(r) % POOL_COLORS.length];
}
const rolesOf = (nodes) => [...new Set(nodes.map((n) => n.role))];

function usageTone(p, warn = 75, crit = 90) {
  if (p == null) return 'none';
  return p >= crit ? 'critical' : p >= warn ? 'warning' : 'ok';
}

// ---------- data ----------
// Network tab charts (Prometheus): fetched only while that tab is shown.
async function loadNetCharts() {
  if (state.view !== 'network' || state.simple || state.data?.cluster?.promEnabled === false) return;
  try {
    const r = await fetch(`/api/netcharts?range=${state.promRange}`);
    const body = await r.json();
    if (r.status === 404) state.netCharts = null;
    else if (!r.ok) state.netChartsError = body.error ?? `HTTP ${r.status}`;
    else {
      state.netCharts = body;
      state.netChartsError = body.staleError ?? null;
    }
  } catch (err) {
    state.netChartsError = err.message;
  }
  if (state.view === 'network') render();
}

async function load() {
  loadNetCharts();
  // The Load charts come from Prometheus when the server has it; the in-memory
  // history (metrics-server) still feeds the tile sparklines and node cards.
  const wantCharts = state.data?.cluster?.promEnabled !== false;
  try {
    const [s, hi, ch] = await Promise.all([
      fetch('/api/state'),
      fetch(`/api/history?minutes=${state.range}`),
      wantCharts ? fetch(`/api/charts?range=${state.promRange}`).catch(() => null) : null,
    ]);
    const body = await s.json();
    if (!s.ok) throw new Error(body.error || `HTTP ${s.status}`);
    const first = !state.data;
    state.data = body;
    // The server's default mode (SIMPLE_MODE), only while this browser has not picked one.
    if (first && body.simpleDefault && !state.simple && store.get('simple', null) == null) setSimple(true, false);
    // A drawer opened from a deep link before the first state: its model-based sections (Configuration) need it.
    if (first && state.drawer?.data) renderDrawer();
    state.hist = await hi.json();
    state.error = null;
    if (ch?.status === 404 || !body.cluster.promEnabled) {
      state.charts = null;
      state.chartsError = null;
    } else if (ch) {
      const cb = await ch.json();
      if (ch.ok) {
        state.charts = cb;
        state.chartsError = cb.staleError ?? null;
      } else state.chartsError = cb.error ?? `HTTP ${ch.status}`;
    }
  } catch (err) {
    state.error = err.message;
  }
  render();
}

// ---------- chrome ----------
function applyTheme() {
  // A wall screen is dark unless a theme was picked explicitly.
  const theme = state.theme === 'auto' && state.tv ? 'dark' : state.theme;
  if (theme === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', theme);
  $('themeBtn').textContent = THEMES[state.theme];
}
function setView(v, { keepScroll = false } = {}) {
  if (!VIEWS.includes(v)) return;
  state.view = v;
  store.set('view', v);
  if (v === 'network' && state.netCharts?.range !== state.promRange) loadNetCharts();
  history.replaceState(null, '', `${location.search}#${v}`);
  hideTip();
  render();
  if (!keepScroll) window.scrollTo({ top: 0 });
}
function favicon(status) {
  const c = document.createElement('canvas');
  c.width = c.height = 32;
  const g = c.getContext('2d');
  g.fillStyle = { green: '#0ca30c', yellow: '#fab219', red: '#d03b3b' }[status] ?? '#a3a39b';
  g.beginPath();
  g.arc(16, 16, 13, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = '#fff';
  g.beginPath();
  g.arc(16, 16, 6, 0, Math.PI * 2);
  g.fill();
  $('favicon').href = c.toDataURL();
}

function badge(list) {
  const bad = list.filter((i) => i.severity !== 'info');
  if (!bad.length) return null;
  return h('span', { class: `badge tone-${bad.some((i) => i.severity === 'critical') ? 'critical' : 'warning'}` }, String(bad.length));
}

function renderHeader() {
  const d = state.data;
  const banner = $('banner');
  if (state.error) {
    banner.hidden = false;
    banner.textContent = `Can't reach the dashboard API: ${state.error}${d ? ' — showing the last data' : ''}`;
  } else banner.hidden = true;
  if (!d) return;
  const c = d.cluster;
  const st = CLUSTER[c.status] ?? CLUSTER.unknown;
  $('logo').style.setProperty('--tone', `var(--${st.tone === 'ok' ? 'good' : st.tone === 'none' ? 'neutral' : st.tone})`);
  const name = c.name || 'Kubernetes';
  $('title').textContent = name;
  const age = Date.now() / 1000 - d.fetchedAt;
  $('meta').replaceChildren(
    `Kubernetes ${c.version ?? '?'} · ${c.nodes.total} nodes · ${c.namespaces} namespaces · updated ${fmtDur(age * 1000)} ago`,
    d.mock ? ' · MOCK DATA' : '',
  );
  const bad = d.issues.filter((i) => i.severity !== 'info').length;
  document.title = `${bad ? `(${bad}) ` : ''}${name} · Kubernetes`;
  favicon(c.status);
  const bySource = (src) => d.issues.filter((i) => i.source === src);
  for (const b of $('views').querySelectorAll('button')) {
    b.setAttribute('aria-selected', String(b.dataset.view === state.view));
    b.querySelector('.badge')?.remove();
    const v = b.dataset.view;
    const el = v === 'overview' ? badge(d.issues) : ['nodes', 'pods', 'workloads', 'network', 'storage', 'security'].includes(v) ? badge(bySource(v)) : null;
    if (el) b.append(el);
  }
}

// The findings a tab's badge counts, at the bottom of that tab (Network, Storage
// and Security place their own, under their tiles).
const TAB_ISSUES = { nodes: 'Node attention', pods: 'Pod attention', workloads: 'Workload attention' };
function tabIssues(d, view) {
  if (!TAB_ISSUES[view]) return '';
  const issues = d.issues.filter((i) => i.source === view);
  return issues.length ? issuesSection({ issues }, TAB_ISSUES[view]) : '';
}

function render() {
  renderHeader();
  const main = $('main');
  if (!state.data) {
    main.replaceChildren(h('p', { class: 'empty' }, state.error ? `No data: ${state.error}` : 'Loading…'));
    return;
  }
  const keepScroll = window.scrollY;
  const active = document.activeElement?.matches?.('.filters input[type="search"]') ? document.activeElement : null;
  const sel = active ? [active.selectionStart, active.selectionEnd] : null;
  const view = state.tv ? 'overview' : state.view;
  const fn = { overview: viewOverview, nodes: viewNodes, namespaces: viewNamespaces, workloads: viewWorkloads, pods: viewPods, network: viewNetwork, storage: viewStorage, security: viewSecurity, events: viewEvents }[view];
  // Overview places its own note (above the tiles); other tabs get it on top.
  if (state.simple) {
    const now = Date.now();
    for (const [k, a] of Object.entries(state.acks)) if (!(a.until > now)) delete state.acks[k];
    const el = simpleView(state.data, { openDetails: (v) => { setSimple(false); setView(v); }, openDrawer, fmtDur, charts: simpleCharts(state.data), now, acks: state.acks, onAck: setAck, onUnack: (k) => setAck(k, null) });
    main.replaceChildren(el);
    // Flash when a serious problem shows up that was not there on the last refresh (not on the first one).
    const crit = el.smState?.critical ?? [];
    if (state.prevCritical && crit.some((k) => !state.prevCritical.has(k))) flash();
    state.prevCritical = new Set(crit);
    fitScreen();
  } else {
    main.replaceChildren(view === 'overview' ? '' : noPromBanner(state.data, view), fn(state.data), tabIssues(state.data, view), footer(state.data));
  }
  window.scrollTo({ top: keepScroll });
  if (active) {
    const again = main.querySelector('.filters input[type="search"]');
    again?.focus();
    if (again && sel[0] != null) again.setSelectionRange(Math.min(sel[0], again.value.length), Math.min(sel[1], again.value.length));
  }
}

function footer(d) {
  const errs = Object.entries(d.sourceErrors ?? {});
  return h(
    'p',
    { class: 'foot' },
    `Source: ${d.source}; Prometheus: ${d.promSource}. The dashboard server lists nodes, pods, events and metrics-server every ${d.pollSeconds}s, workloads and Prometheus every ${d.slowPollSeconds}s. `,
    `Events are kept for ${d.eventsHistoryHours}h (${d.eventsStored} stored); history lives in the server's memory and resets on restart. Read-only: no Secrets, ConfigMaps or logs, env values are never shown.`,
    errs.length ? h('span', {}, ' Failed calls: ', errs.map(([k, v]) => h('code', {}, `${k}: ${v} `))) : '',
    h(
      'span',
      { class: 'foot-ver' },
      `kudash${d.version ? ` v${d.version}` : ''} · `,
      h('a', { href: 'https://github.com/dimuskin/kudash', target: '_blank', rel: 'noopener' }, 'github.com/dimuskin/kudash'),
    ),
  );
}

// ---------- helpers shared by views ----------
function series(field, node) {
  return (state.hist?.points ?? []).map((p) => ({ t: p.t, v: node ? (p.nodes?.[node]?.[field] ?? null) : (p[field] ?? null) }));
}
function tile({ label, value, unit, sub, tone, spark, active, onclick }) {
  return h(
    'div',
    { class: `tile ${active ? 'active' : ''} ${tone ? `tone-${tone}` : ''}`, onclick, style: onclick ? { cursor: 'pointer' } : null },
    h('div', { class: 'label' }, label),
    h('div', { class: 'value' }, value, unit ? h('small', {}, unit) : ''),
    sub ? h('div', { class: 'sub' }, sub) : '',
    spark ?? '',
  );
}
// Filters are remembered per browser, not per cluster: a namespace / kind / node
// picked on another cluster would hide everything here while the select shows
// "all". Drop values the current cluster does not have.
function keepKnown(f, lists) {
  for (const [k, list] of Object.entries(lists)) if (f[k] && !list.includes(f[k])) f[k] = '';
}
function secHead(title, summary, ...extra) {
  return h('div', { class: 'sec-head' }, typeof title === 'string' ? h('h2', {}, title) : title, summary ? h('span', { class: 'summary' }, summary) : '', ...extra);
}
function searchInput(value, onChange) {
  return h('input', { type: 'search', placeholder: 'filter…', value, oninput: (e) => onChange(e.target.value) });
}
function select(value, options, onChange, label) {
  return h('select', { 'aria-label': label, onchange: (e) => onChange(e.target.value) }, options.map(([v, t]) => h('option', { value: v, selected: v === value ? true : null }, t)));
}
function check(label, checked, onChange) {
  return h('label', {}, h('input', { type: 'checkbox', checked: checked ? true : null, onchange: (e) => onChange(e.target.checked) }), label);
}
function sortable(cols, sort, onSort) {
  return h(
    'thead',
    {},
    h(
      'tr',
      {},
      cols.map((c) =>
        h(
          'th',
          { class: `${c.r ? 'r' : ''} ${sort.key === c.key ? 'sorted' : ''}`, 'data-sort': c.key ? '' : null, onclick: c.key ? () => onSort(c.key) : null, title: c.title ?? null },
          c.label,
          sort.key === c.key ? (sort.dir > 0 ? ' ↑' : ' ↓') : '',
        ),
      ),
    ),
  );
}
function sorter(sort, getters) {
  const get = getters[sort.key] ?? ((x) => x[sort.key]);
  return (a, b) => {
    const va = get(a);
    const vb = get(b);
    if (va == null && vb == null) return 0;
    if (va == null) return 1;
    if (vb == null) return -1;
    return (typeof va === 'string' ? va.localeCompare(vb) : va - vb) * sort.dir;
  };
}
function toggleSort(key, cur, storeKey, defaultDir = -1) {
  const next = cur.key === key ? { key, dir: -cur.dir } : { key, dir: defaultDir };
  store.set(storeKey, next);
  return next;
}
function cellBar(text, frac, color = '--series-1') {
  return h('div', { class: 'cellbar' }, text, frac == null ? '' : h('i', { style: { width: `${Math.max(0, Math.min(1, frac)) * 100}%`, '--c': `var(${color})` } }));
}
function resCell(r, fmt) {
  // usage / request / limit; the bar is usage against the limit. Above the
  // request is normal (that is what requests are for), so no limit = no bar.
  const frac = r.usage != null && r.limit ? r.usage / r.limit : null;
  const color = frac != null && frac >= 0.9 ? '--critical' : '--series-1';
  return cellBar(
    h('span', { class: 'res', title: `used ${fmt(r.usage)} · request ${fmt(r.request)} · limit ${r.limit == null ? 'none' : fmt(r.limit)}` }, fmt(r.usage), h('small', {}, ` / ${r.request ? fmt(r.request) : '–'} / ${r.limit == null ? '∞' : fmt(r.limit)}`)),
    frac,
    color,
  );
}
const goPods = (patch) => {
  state.pod = { ...state.pod, problems: false, nolimit: false, ...patch };
  store.set('podFilters', state.pod);
  state.podShown = PAGE;
  setView('pods');
};

// ================================ overview ================================
// Without Prometheus: say once per tab what is missing there, instead of empty spots.
const NO_PROM = {
  overview: 'Prometheus is not connected (PROM_URL not set). Missing: firing alerts, usage history beyond what this dashboard has seen since it started, restarts over a full hour, memory near the limit, CPU throttling, node disk and volume fill. Everything from the Kubernetes API is complete; current CPU / memory come from metrics-server.',
  nodes: 'Prometheus is not connected (PROM_URL not set): node disk fill (node-exporter) and usage history are not available.',
  storage: 'Prometheus is not connected (PROM_URL not set): volume fill, growth and "full in N days" are not available — only sizes, claims and binding.',
  pods: 'Prometheus is not connected (PROM_URL not set): memory near the limit and CPU throttling are not checked; restarts count since the dashboard started.',
};
function noPromBanner(d, view) {
  if (!NO_PROM[view]) return '';
  if (d.cluster.promEnabled) {
    // Configured but not answering: most queries failed on the last cycle.
    const errs = Object.entries(d.sourceErrors ?? {}).filter(([k]) => k.startsWith('prom.') && k !== 'prom.alertsMeta');
    if (errs.length < 3) return '';
    return h('div', { class: 'banner warn', role: 'note' }, h('span', { class: 'dot tone-warning', style: { marginRight: '8px' } }), `Prometheus is configured but not answering (${errs.length} queries failed: ${errs[0][1]}). ${NO_PROM[view].replace(/^Prometheus is not connected \(PROM_URL not set\)[.:] ?/, 'Until it answers: ')}`);
  }
  return h('div', { class: 'banner info', role: 'note' }, h('span', { class: 'dot tone-info', style: { marginRight: '8px' } }), NO_PROM[view]);
}

function viewOverview(d) {
  const c = d.cluster;
  const st = CLUSTER[c.status] ?? CLUSTER.unknown;
  const ph = c.pods.phases;
  const crit = d.issues.filter((i) => i.severity === 'critical').length;
  const warn = d.issues.filter((i) => i.severity === 'warning').length;
  const cpuUse = pct(c.cpu.usage, c.cpu.allocatable);
  const memUse = pct(c.mem.usage, c.mem.allocatable);
  const notReady = c.nodes.total - c.nodes.ready;
  const tiles = h(
    'section',
    { class: 'tiles', 'aria-label': 'Cluster totals' },
    tile({
      label: toneEl(st.tone, 'Cluster'),
      value: st.label,
      sub: `${crit ? `${crit} critical · ` : ''}${warn ? `${warn} warning · ` : ''}API ${c.apiReady == null ? '?' : c.apiReady ? 'ready' : 'NOT READY'}`,
      tone: st.tone,
      active: c.status !== 'green',
    }),
    tile({
      label: 'Nodes',
      value: `${c.nodes.ready}/${c.nodes.total}`,
      unit: 'ready',
      sub: `${Object.entries(c.nodes.byRole).map(([r, k]) => `${k} ${r === 'control-plane' ? 'control plane' : r === 'worker' ? (k === 1 ? 'worker' : 'workers') : `in ${r}`}`).join(' · ')}${c.nodes.cordoned ? ` · ${c.nodes.cordoned} cordoned` : ''}`,
      tone: notReady ? 'critical' : null,
      active: notReady > 0,
      onclick: () => setView('nodes'),
    }),
    tile({
      label: 'Pods',
      value: String(ph.Running ?? 0),
      unit: 'running',
      sub: `${ph.Pending ?? 0} pending · ${ph.Failed ?? 0} failed · ${ph.Succeeded ?? 0} completed`,
      tone: c.pods.problems ? 'warning' : null,
      active: c.pods.problems > 0,
      spark: sparkline(series('pending'), { color: '--warning' }),
      onclick: () => goPods({ problems: c.pods.problems > 0 }),
    }),
    tile({
      label: 'CPU',
      value: fmtCores(c.cpu.usage),
      unit: 'cores',
      sub: `of ${fmtCores(c.cpu.allocatable)} · used ${fmtPct(cpuUse)} · requested ${fmtPct(pct(c.cpu.requests, c.cpu.allocatable))}`,
      spark: sparkline(series('cpu'), { color: '--series-1', max: c.cpu.allocatable || undefined }),
    }),
    tile({
      label: 'Memory',
      value: fmtBytes(c.mem.usage, 0),
      sub: `of ${fmtBytes(c.mem.allocatable, 0)} · used ${fmtPct(memUse)} · requested ${fmtPct(pct(c.mem.requests, c.mem.allocatable))}`,
      spark: sparkline(series('mem'), { color: '--series-3', max: c.mem.allocatable || undefined }),
    }),
    tile({
      label: 'Restarts, 1h',
      value: String(c.restarts1h),
      sub: c.restartsExact ? 'container restarts in the last hour' : 'since the dashboard started — not a full hour yet',
      tone: c.restarts1h ? 'warning' : null,
      onclick: () => setView('pods'),
    }),
    tile({ label: 'Warning events, 1h', value: String(c.warningEvents1h), sub: `${c.workloads.total} workloads · ${c.workloads.problems} with problems`, onclick: () => setView('events') }),
    tile({
      label: 'Prometheus alerts',
      value: c.promEnabled ? String(c.alerts) : '—',
      unit: c.promEnabled ? 'firing' : '',
      sub: c.promEnabled ? 'from the cluster’s own Prometheus' : 'PROM_URL not set',
      tone: d.alerts.some((a) => a.severity === 'critical') ? 'critical' : d.alerts.some((a) => a.severity === 'warning') ? 'warning' : null,
    }),
  );

  return h(
    'div',
    {},
    noPromBanner(d, 'overview'),
    tiles,
    alertsSection(d),
    h('section', {}, secHead('Topology', 'one square per pod · click a node or a pod for details'), topology(d)),
    chartsSection(d),
    requestsOverviewSec(d),
    // The full issue list goes last: the Cluster tile above already says how many.
    issuesSection(d),
  );
}

function requestsOverviewSec(d) {
  const roles = rolesOf(d.nodes).filter((r) => d.nodes.some((n) => n.role === r));
  const blocks = roles.map((r) => poolRequestsSec(r, d.nodes.filter((n) => n.role === r), d, { manyPools: roles.length > 1 })).filter(Boolean);
  if (!blocks.length) return '';
  return h('section', {}, secHead('Requested vs used', `what the pods reserve vs what they use now${roles.length > 1 ? ', per node pool' : ''}${d.cluster.autopilot ? ' · Autopilot balloon pods left out' : ''}`), blocks);
}

function issuesSection(d, title = 'Attention') {
  const list = d.issues;
  const counts = { critical: 0, warning: 0, info: 0 };
  for (const i of list) counts[i.severity]++;
  const summary = Object.entries(counts)
    .filter(([, n]) => n)
    .map(([k, n]) => `${n} ${k}`)
    .join(' · ');
  const titleEl = (i) => {
    if (i.ref?.kind === 'host' || (i.source === 'network' && !i.ref)) {
      return h(
        'button',
        {
          class: 'link',
          onclick: () => {
            state.net = { ...state.net, q: i.ref?.key && i.ref.key !== '*' ? i.ref.key : '' };
            store.set('netFilters', state.net);
            setView('network');
          },
        },
        i.title,
      );
    }
    if (i.ref) return h('button', { class: 'link', onclick: () => openDrawer(i.ref.kind, i.ref.key) }, i.title);
    if (i.filter?.startsWith('sec:'))
      return h('button', { class: 'link', onclick: () => { state.sec = { ...state.sec, risk: i.filter.slice(4), q: '', ns: '', kind: '' }; store.set('secFilters', state.sec); setView('security'); } }, i.title);
    if (i.filter === 'nolimit') return h('button', { class: 'link', onclick: () => goPods({ nolimit: true, q: '', ns: '' }) }, i.title);
    return i.title;
  };
  return h(
    'section',
    {},
    secHead(title, summary || 'nothing to look at'),
    h(
      'div',
      { class: 'panel' },
      list.length
        ? h(
            'ul',
            { class: 'issues' },
            list.map((i) =>
              h(
                'li',
                { class: i.severity === 'critical' ? 'pulse' : '' },
                sevEl(i.severity),
                h('span', { class: 't' }, h('span', { class: 'tag src-tag' }, SOURCE_LABEL[i.source] ?? i.source), titleEl(i)),
                i.detail ? h('span', { class: 'd' }, i.detail) : '',
                i.hint ? h('span', { class: 'hint' }, i.hint) : '',
              ),
            ),
          )
        : h('div', { class: 'all-clear' }, toneEl('ok', ''), 'All nodes ready, no failing pods or workloads.'),
    ),
  );
}

function alertsSection(d) {
  if (!d.cluster.promEnabled || !d.alerts.length) return '';
  const tone = (s) => (s === 'critical' ? 'critical' : s === 'warning' ? 'warning' : 'info');
  const rank = { critical: 0, warning: 1, info: 2 };
  // One card per alert name: what it means once, then every object it fires for.
  const groups = new Map();
  for (const a of d.alerts) {
    if (!groups.has(a.name)) groups.set(a.name, { name: a.name, severity: a.severity, items: [] });
    const g = groups.get(a.name);
    if ((rank[a.severity] ?? 3) < (rank[g.severity] ?? 3)) g.severity = a.severity;
    g.items.push(a);
  }
  const list = [...groups.values()].sort((a, b) => (rank[a.severity] ?? 3) - (rank[b.severity] ?? 3) || b.items.length - a.items.length || a.name.localeCompare(b.name));
  const counts = {};
  for (const a of d.alerts) counts[tone(a.severity)] = (counts[tone(a.severity)] ?? 0) + 1;
  const MAX_CHIPS = 8;
  const chip = (a) => {
    const s = a.subject;
    const full = s ? `${s.namespace && s.kind !== 'Node' ? `${s.namespace}/` : ''}${s.name}${s.container ? ` · ${s.container}` : ''}` : '—';
    const label = s ? `${s.namespace && s.kind !== 'Node' ? `${s.namespace}/` : ''}${midTrunc(s.name, 36)}${s.container ? ` · ${s.container}` : ''}` : '—';
    const title = [s ? `${s.kind} ${full}` : '', a.summary ?? '', a.description ?? '', a.since ? `firing since ${new Date(a.since).toLocaleString()}` : ''].filter(Boolean).join('\n');
    const kind = s && s.kind !== 'Pod' ? h('span', { class: 'al-kind' }, s.kind) : '';
    return s?.ref
      ? h('button', { class: 'al-chip link-chip', title, onclick: () => openDrawer(s.ref.kind, s.ref.key) }, kind, label)
      : h('span', { class: 'al-chip', title }, kind, label);
  };
  return h(
    'section',
    {},
    secHead('Prometheus alerts', `${d.alerts.length} firing in ${list.length} rule${list.length === 1 ? '' : 's'}${Object.entries(counts).map(([k, n]) => ` · ${n} ${k}`).join('')} · Watchdog and InfoInhibitor hidden`),
    h(
      'div',
      { class: 'al-grid' },
      list.map((g) => {
        const t = tone(g.severity);
        const since = Math.min(...g.items.map((a) => a.since ?? Infinity));
        const summary = g.items.find((a) => a.summary)?.summary;
        // One object: its description (names it). Several: the rule's summary; each chip's tooltip has its own description.
        const text = g.items.length === 1 ? (g.items[0].description ?? summary) : summary;
        const runbook = g.items.find((a) => a.runbook)?.runbook;
        const shown = g.items.slice(0, MAX_CHIPS);
        return h(
          'div',
          { class: `al-card tone-${t}` },
          h(
            'div',
            { class: 'al-head' },
            h('span', { class: `dot tone-${t}`, title: g.severity }),
            h('b', { class: 'al-name' }, g.name),
            g.items.length > 1 ? h('span', { class: 'al-count' }, `×${g.items.length}`) : '',
            h('span', { class: 'al-since muted' }, Number.isFinite(since) ? `for ${fmtDur(Date.now() - since)}` : g.severity),
          ),
          text ? h('div', { class: 'al-text', title: text }, text) : '',
          h('div', { class: 'al-chips' }, shown.map(chip), g.items.length > shown.length ? h('span', { class: 'al-chip muted', title: g.items.slice(MAX_CHIPS).map((a) => a.subject?.name ?? '').join('\n') }, `+${g.items.length - shown.length} more`) : ''),
          runbook && /^https?:\/\//.test(runbook) ? h('a', { class: 'al-runbook', href: runbook, target: '_blank', rel: 'noopener noreferrer' }, 'runbook ↗') : '',
        );
      }),
    ),
  );
}

function topology(d) {
  const roles = rolesOf(d.nodes);
  return h(
    'div',
    { class: 'topo' },
    roles.map((role) => {
      const nodes = d.nodes.filter((n) => n.role === role);
      const pods = nodes.reduce((s, n) => s + n.pods.count, 0);
      return h(
        'div',
        { class: 'tier-col', style: { '--c': `var(${roleColor(role)})` } },
        h('div', { class: 'tier-head' }, h('b', {}, role), h('span', {}, `${nodes.length} nodes · ${pods} pods`)),
        h(
          'div',
          { class: 'tier-nodes' },
          nodes.map((n) => {
            const cpuU = pct(n.cpu.usage, n.cpu.allocatable);
            const memU = pct(n.mem.usage, n.mem.allocatable);
            const tone = !n.ready ? 'critical' : n.pressure.length ? 'warning' : n.unschedulable ? 'info' : 'ok';
            const note = !n.ready ? 'NotReady' : n.pressure.length ? n.pressure.map((c) => c.type).join(', ') : n.unschedulable ? 'cordoned' : `${n.pods.count}/${n.pods.max ?? '?'} pods`;
            return h(
              'button',
              { class: 'mini', onclick: () => openDrawer('node', n.name), title: `${n.name} — click for details` },
              h('div', { class: 'row' }, h('span', { class: 'nm' }, n.name), toneEl(tone, note)),
              h(
                'div',
                { class: 'meters' },
                'CPU', meter(cpuU, { tone: usageTone(cpuU, 80, 95), thresholds: [{ at: pct(n.cpu.requests, n.cpu.allocatable), label: 'requests' }], label: 'CPU' }), h('span', { class: 'num' }, `${fmtPct(cpuU)} · r ${fmtPct(pct(n.cpu.requests, n.cpu.allocatable))}`),
                'mem', meter(memU, { tone: usageTone(memU, 80, 92), thresholds: [{ at: pct(n.mem.requests, n.mem.allocatable), label: 'requests' }], label: 'memory' }), h('span', { class: 'num' }, `${fmtPct(memU)} · r ${fmtPct(pct(n.mem.requests, n.mem.allocatable))}`),
              ),
              podDots(n.podList),
            );
          }),
        ),
      );
    }),
  );
}

function podDots(list) {
  const order = { critical: 0, warning: 1, info: 2, none: 3, ok: 4 };
  const sorted = [...list].sort((a, b) => (order[a.tone] ?? 5) - (order[b.tone] ?? 5) || a.namespace.localeCompare(b.namespace));
  return h(
    'div',
    { class: 'pod-dots' },
    sorted.map((p) =>
      hoverTip(
        h('i', {
          class: `tone-${p.tone}`,
          onclick: (e) => {
            e.stopPropagation();
            openDrawer('pod', `${p.namespace}/${p.name}`);
          },
        }),
        () => [`${p.namespace}/${p.name}`, p.status, `requests ${fmtCores(p.cpu)} CPU · ${fmtBytes(p.mem)}`, 'click for details'],
      ),
    ),
  );
}

function rangeButtons() {
  return h(
    'div',
    { class: 'ranges', role: 'group', 'aria-label': 'Time range' },
    Object.entries(RANGES).map(([m, label]) =>
      h(
        'button',
        {
          class: 'range',
          'aria-pressed': String(Number(m) === state.range),
          onclick: () => {
            state.range = Number(m);
            store.set('range', state.range);
            load();
          },
        },
        label,
      ),
    ),
  );
}

const PROM_RANGES = ['1h', '6h', '24h', '7d'];
function promRangeButtons() {
  return h(
    'div',
    { class: 'ranges', role: 'group', 'aria-label': 'Time range' },
    PROM_RANGES.map((r) =>
      h(
        'button',
        {
          class: 'range',
          'aria-pressed': String(r === state.promRange),
          onclick: () => {
            state.promRange = r;
            store.set('promRange', r);
            load();
          },
        },
        r,
      ),
    ),
  );
}

// Network tab: traffic over time (cluster-wide, not filtered).
// Where the req/s on the map come from, or why there are none.
function mapTrafficNote(c, d) {
  if (d.cluster?.promEnabled === false) return '';
  const m = c?.map;
  if (!c) return '';
  if (!m) return h('p', { class: 'dr-note nm-note' }, 'Traffic on the map: Prometheus query failed.');
  const hs = m.sources.hosts;
  const ss = m.sources.services;
  if (!hs.length && !ss.length) return h('p', { class: 'dr-note nm-note' }, 'No req/s on the map: no Traefik or ingress-nginx request metrics in Prometheus (other ingress controllers are not read yet).');
  const parts = [
    hs.length ? `on hosts from ${hs.join(' + ')}` : 'not on hosts (Traefik has no per-router metrics: metrics.prometheus.addRoutersLabels is off)',
    ss.length ? `on Services from ${ss.join(' + ')}` : 'not on Services',
  ];
  return h('p', { class: 'dr-note nm-note' }, `Requests per second, last ${m.window}: ${parts.join('; ')}. A tag turns amber at 1% 5xx, red at 5%; 0/s = the controller knows the route but nothing came.`);
}

function netChartsSec(d) {
  if (!d.cluster.promEnabled) return '';
  const c = state.netCharts;
  if (!c) return h('section', { class: 'net-global' }, h('div', { class: 'net-global-tag' }, 'Cluster-wide · not filtered'), secHead('Traffic over time', state.netChartsError ? `Prometheus: ${state.netChartsError}` : 'loading…'));
  const opts = { start: c.start, end: c.end, step: c.step };
  const last = (pts) => {
    for (let i = (pts?.length ?? 0) - 1; i >= 0; i--) if (pts[i].v != null) return pts[i].v;
    return null;
  };
  const legend = (series) => h('div', { class: 'legend' }, series.map((x) => h('span', {}, h('i', { style: { '--c': `var(${x.color})` } }), x.label)));
  const panel = (title, now, sub, series, fmt, extra = {}) =>
    h(
      'div',
      { class: 'panel chart-panel' },
      h('div', { class: 'chart-head' }, h('h3', {}, title)),
      now != null ? h('div', { class: 'it-now' }, now) : '',
      sub ? h('div', { class: 'chart-sub' }, sub) : '',
      series.some((x) => x.values.length) ? lineChart(series, { ...opts, format: fmt, ...extra }) : h('p', { class: 'dr-note' }, 'No data.'),
      legend(series),
    );
  const rate = (v) => fmtRate(v);
  const perS = (v) => (v >= 100 ? Math.round(v).toString() : v >= 10 ? v.toFixed(1) : v.toFixed(2));
  const cat = (i, other) => (other ? '--ink-3' : `--cat-${(i % 8) + 1}`);
  const panels = [];
  if (c.nodes)
    panels.push(
      c.nodes.perNode?.length
        ? panel('Nodes: traffic', `↓${rate(last(c.nodes.rx))} ↑${rate(last(c.nodes.tx))} in all`, `in + out per node, busiest ${c.nodes.perNode.filter((x) => !x.other).length}${c.nodes.perNode.some((x) => x.other) ? ' + other' : ''}; physical interfaces only (no pod, CNI or tunnel devices)`, c.nodes.perNode.map((x, i) => ({ key: x.key, label: x.key, color: cat(i, x.other), values: x.points })), rate)
        : panel('Nodes: traffic', `↓${rate(last(c.nodes.rx))} ↑${rate(last(c.nodes.tx))}`, 'all nodes, physical interfaces (no pod, CNI or tunnel devices)', [
            { key: 'rx', label: 'in', color: '--series-1', values: c.nodes.rx },
            { key: 'tx', label: 'out', color: '--series-2', values: c.nodes.tx },
          ], rate),
    );
  if (c.byNs)
    panels.push(
      panel('Out by namespace', null, `what pods send, busiest ${c.byNs.tx.filter((x) => !x.other).length} + other${c.hostNetworkExcluded ? ' · hostNetwork pods left out (they report the whole host)' : ''}`, c.byNs.tx.map((x, i) => ({ key: x.key, label: x.key, color: cat(i, x.other), values: x.points })), rate),
    );
  if (c.ingress) {
    const color = { '2xx': '--good', '3xx': '--series-1', '4xx': '--warning', '5xx': '--critical', '1xx': '--ink-3' };
    const total = c.ingress.series.reduce((acc, x) => acc + (last(x.points) ?? 0), 0);
    const err5 = last(c.ingress.series.find((x) => x.key === '5xx')?.points) ?? 0;
    panels.push(
      panel('Ingress requests', `${perS(total)}/s`, `${c.ingress.source}, by response class${total ? ` · 5xx now ${fmtPct((err5 / total) * 100)}` : ''}`, c.ingress.series.map((x) => ({ key: x.key, label: x.key, color: color[x.key] ?? '--ink-3', values: x.points })), (v) => `${perS(v)}/s`),
    );
  }
  if (c.dns) {
    const color = { NOERROR: '--good', NXDOMAIN: '--series-1', SERVFAIL: '--critical', REFUSED: '--warning' };
    const total = c.dns.reduce((acc, x) => acc + (last(x.points) ?? 0), 0);
    panels.push(
      panel('DNS answers (CoreDNS)', `${perS(total)}/s`, 'NXDOMAIN is mostly normal: pods try the search domains first (ndots:5); SERVFAIL means upstream DNS is failing', c.dns.map((x) => ({ key: x.key, label: x.key, color: color[x.key] ?? '--ink-3', values: x.points })), (v) => `${perS(v)}/s`),
    );
  }
  if (c.drops)
    panels.push(
      panel('Dropped packets, errors', `${perS((last(c.drops.drops) ?? 0) + (last(c.drops.errs) ?? 0))}/s`, 'all nodes, in + out; anything steady above zero is worth a look', [
        { key: 'drops', label: 'dropped', color: '--warning', values: c.drops.drops },
        { key: 'errs', label: 'errors', color: '--critical', values: c.drops.errs },
      ], (v) => `${perS(v)}/s`, { minMax: 1 }),
    );
  if (!panels.length) return '';
  return h(
    'section',
    { class: 'net-global' },
    h('div', { class: 'net-global-tag' }, 'Cluster-wide · not filtered'),
    secHead('Traffic over time', `Prometheus · ${c.range}${c.ingress ? '' : ' · no ingress controller metrics (ingress-nginx / Traefik) scraped'}${state.netChartsError ? ` · last refresh failed: ${state.netChartsError}` : ''}`, h('span', { class: 'spacer' }), promRangeButtons()),
    h('div', { class: 'grid-charts' }, panels),
  );
}

// Load charts from Prometheus: used vs requested, busiest nodes, pending and restarts.
function promChartsSection(d) {
  const c = state.charts;
  const opts = { start: c.start, end: c.end, step: c.step };
  const lastOf = (s) => {
    const v = s?.values;
    for (let i = (v?.length ?? 0) - 1; i >= 0; i--) if (v[i].v != null) return v[i].v;
    return null;
  };
  const pick = (list, key) => list.find((x) => x.key === key);
  const legend = (series) => h('div', { class: 'legend' }, series.map((s) => h('span', {}, h('i', { style: { '--c': `var(${s.color})` } }), s.label)));
  // Allocatable is a number in the subtitle, not a line: next to it, usage would be flat.
  const resPanel = (title, list, fmt) => {
    const shown = list.filter((x) => x.key !== 'alloc');
    const alloc = lastOf(pick(list, 'alloc'));
    const req = lastOf(pick(list, 'req'));
    return h(
      'div',
      { class: 'panel chart-panel' },
      h('div', { class: 'chart-head' }, h('h3', {}, title), h('span', { class: 'now-v' }, fmt(lastOf(pick(list, 'used'))))),
      h('div', { class: 'chart-sub', title: 'kube-state-metrics counts app containers only; the tile above counts like the scheduler, max(containers, largest init container)' }, `requested ${fmt(req)} (init containers not counted) · allocatable ${fmt(alloc)}`),
      shown.length ? lineChart(shown, { ...opts, format: fmt }) : h('p', { class: 'dr-note' }, 'No data.'),
      legend(shown),
    );
  };
  const memFmt = (v) => fmtBytes(v, 0);
  const restartWin = fmtDur((c.restartWindowSeconds ?? 120) * 1000);
  const pending = pick(c.pods, 'pending');
  const failed = Object.keys(c.errors ?? {});
  return h(
    'section',
    {},
    secHead('Load', `Prometheus · ${c.range} at a ${fmtDur(c.step)} step${state.chartsError ? ` · last refresh failed: ${state.chartsError}` : ''}${failed.length ? ` · failed: ${failed.join(', ')}` : ''}`, h('span', { class: 'spacer' }), promRangeButtons()),
    h(
      'div',
      { class: 'grid-charts' },
      resPanel('Cluster CPU, cores', c.cpu, fmtCores),
      resPanel('Cluster memory', c.mem, memFmt),
      c.net?.length
        ? h(
            'div',
            { class: 'panel chart-panel' },
            h('div', { class: 'chart-head' }, h('h3', {}, 'Network')),
            h('div', { class: 'it-now' }, `↓${fmtRate(lastOf(pick(c.net, 'rx')))} ↑${fmtRate(lastOf(pick(c.net, 'tx')))}`),
            h('div', { class: 'chart-sub' }, 'all nodes, physical interfaces · more on the Network tab'),
            lineChart(c.net, { ...opts, format: fmtRate }),
            legend(c.net),
          )
        : '',
      h(
        'div',
        { class: 'panel chart-panel' },
        h('div', { class: 'chart-head' }, h('h3', {}, 'CPU by node'), h('span', { class: 'muted', style: { fontSize: '12px' } }, 'busiest 3 + other')),
        c.nodes.length ? lineChart(c.nodes, { ...opts, format: fmtCores }) : h('p', { class: 'dr-note' }, 'No data.'),
        legend(c.nodes),
      ),
      h(
        'div',
        { class: 'panel chart-panel' },
        h('div', { class: 'chart-head' }, h('h3', {}, 'Pending pods, restarts'), h('span', { class: 'now-v' }, String(Math.round(lastOf(pending) ?? 0)), h('small', {}, 'pending'))),
        h('div', { class: 'chart-sub' }, `restarts: per ${restartWin}`),
        c.pods.length ? lineChart(c.pods, { ...opts, format: (v) => String(Math.round(v)), minMax: 2 }) : h('p', { class: 'dr-note' }, 'No data.'),
        legend(c.pods),
      ),
    ),
  );
}

// ---- Simple mode charts: CPU %, memory % of what the cluster can give, and pods in trouble ----
// From Prometheus when it answers (range buttons as on Overview), else the in-memory metrics-server history.
function simpleCharts(d) {
  const c = d.cluster;
  const pctFmt = (v) => `${Math.round(v)}%`;
  const panel = (title, now, chart, note) => h('div', { class: 'panel chart-panel sm-chart' }, h('div', { class: 'chart-head' }, h('h3', {}, title), h('span', { class: 'now-v' }, now)), note ? h('div', { class: 'chart-sub' }, note) : '', chart);
  const lastV = (vals) => {
    for (let i = vals.length - 1; i >= 0; i--) if (vals[i].v != null) return vals[i].v;
    return null;
  };
  const pctSeries = (vals, total) => vals.map((p) => ({ t: p.t, v: p.v == null || !total ? null : (p.v / total) * 100 }));
  let cpu, mem, trouble, opts, buttons, troubleLabel;
  if (c.promEnabled && state.charts) {
    const ch = state.charts;
    const pick = (list, key) => list.find((x) => x.key === key)?.values ?? [];
    const alloc = (list) => lastV(pick(list, 'alloc')) ?? null;
    cpu = pctSeries(pick(ch.cpu, 'used'), alloc(ch.cpu) ?? c.cpu.allocatable);
    mem = pctSeries(pick(ch.mem, 'used'), alloc(ch.mem) ?? c.mem.allocatable);
    trouble = ch.pods.map((s) => ({ ...s }));
    opts = { start: ch.start, end: ch.end, step: ch.step };
    buttons = promRangeButtons();
    troubleLabel = `pending pods and container restarts (per ${fmtDur((ch.restartWindowSeconds ?? 120) * 1000)})`;
  } else {
    const pts = state.hist?.points ?? [];
    if (pts.length < 2) return '';
    cpu = pctSeries(series('cpu'), c.cpu.allocatable);
    mem = pctSeries(series('mem'), c.mem.allocatable);
    trouble = [{ key: 'pending', label: 'pending pods', color: '--warning', values: series('pending') }];
    opts = { start: pts[0].t, end: pts.at(-1).t, step: (state.hist.pollSeconds ?? 20) * 1000 };
    buttons = rangeButtons();
    troubleLabel = 'pods waiting for a node (since the dashboard started)';
  }
  const pctChart = (vals, color, label) => lineChart([{ key: label, label, color, values: vals }], { ...opts, format: pctFmt, max: 100 });
  const nowPct = (vals) => (lastV(vals) == null ? '—' : pctFmt(lastV(vals)));
  return h(
    'section',
    { class: 'sm-charts' },
    h('h2', { class: 'sm-h' }, 'Over time', h('span', { class: 'spacer' }), buttons),
    h(
      'div',
      { class: 'sm-chart-grid' },
      panel('CPU in use', nowPct(cpu), pctChart(cpu, '--series-1', 'CPU'), '% of what the nodes can give to apps'),
      panel('Memory in use', nowPct(mem), pctChart(mem, '--series-3', 'memory'), '% of what the nodes can give to apps'),
      panel('Pods in trouble', String(Math.round(lastV(trouble[0]?.values ?? []) ?? 0)), h('div', {}, lineChart(trouble, { ...opts, format: (v) => String(Math.round(v)), minMax: 2 }), h('div', { class: 'legend' }, trouble.map((s) => h('span', {}, h('i', { style: { '--c': `var(${s.color})` } }), s.label)))), troubleLabel),
    ),
  );
}

function chartsSection(d) {
  if (d.cluster.promEnabled && state.charts) return promChartsSection(d);
  const pts = state.hist?.points ?? [];
  if (pts.length < 2) return '';
  const start = pts[0].t;
  const end = pts.at(-1).t;
  const step = (state.hist.pollSeconds ?? 20) * 1000;
  const c = d.cluster;
  const panel = (title, nowText, chart) => h('div', { class: 'panel chart-panel' }, h('div', { class: 'chart-head' }, h('h3', {}, title), h('span', { class: 'now-v' }, nowText)), chart);
  const last = (f) => {
    for (let i = pts.length - 1; i >= 0; i--) if (pts[i][f] != null) return pts[i][f];
    return null;
  };
  // Per node CPU, top 3 + the rest summed.
  const nodeNames = d.nodes.map((n) => n.name);
  const avgCpu = Object.fromEntries(nodeNames.map((n) => [n, pts.reduce((s, p) => s + (p.nodes?.[n]?.cpu ?? 0), 0)]));
  const top = [...nodeNames].sort((a, b) => avgCpu[b] - avgCpu[a]).slice(0, 3);
  const colors = ['--series-1', '--series-2', '--series-3'];
  const nodeSeries = top.map((n, i) => ({ key: n, label: n, color: colors[i], values: pts.map((p) => ({ t: p.t, v: p.nodes?.[n]?.cpu ?? null })) }));
  return h(
    'section',
    {},
    secHead('Load', `metrics-server, sampled every ${state.hist.pollSeconds}s, kept in memory${d.cluster.promEnabled && state.chartsError ? ` · Prometheus charts failed: ${state.chartsError}` : ''}`, h('span', { class: 'spacer' }), rangeButtons()),
    h(
      'div',
      { class: 'grid-charts' },
      panel('Cluster CPU', h('span', {}, fmtCores(last('cpu')), h('small', {}, 'cores')), lineChart([{ key: 'cpu', label: 'CPU', color: '--series-1', values: series('cpu') }], { start, end, step, format: fmtCores, unit: 'cores', minMax: c.cpu.requests })),
      panel('Cluster memory', h('span', {}, fmtBytes(last('mem'))), lineChart([{ key: 'mem', label: 'memory', color: '--series-3', values: series('mem') }], { start, end, step, format: (v) => fmtBytes(v, 0) })),
      panel('CPU by node', h('span', { class: 'muted', style: { fontSize: '12px' } }, 'top 3'), h('div', {}, lineChart(nodeSeries, { start, end, step, format: fmtCores, unit: 'cores' }), h('div', { class: 'legend' }, nodeSeries.map((s) => h('span', {}, h('i', { style: { '--c': `var(${s.color})` } }), s.label))))),
      panel('Pending pods', h('span', {}, String(last('pending') ?? '—')), lineChart([{ key: 'pending', label: 'pending', color: '--warning', values: series('pending') }], { start, end, step, format: (v) => String(Math.round(v)), minMax: 2 })),
    ),
  );
}


// ================================ nodes ================================
function viewNodes(d) {
  const pts = state.hist?.points ?? [];
  const win = { start: pts[0]?.t, end: pts.at(-1)?.t };
  const out = h('div', {});
  if (d.cluster.autopilot) {
    const held = d.cluster.held;
    out.append(
      h(
        'div',
        { class: 'banner info' },
        h(
          'span',
          {},
          h('b', {}, 'GKE Autopilot. '),
          'Google sizes and adds nodes to fit the pods’ requests, so nodes near 100% requested are normal and not reported; a pod that does not fit waits as Pending while a node is added. Billing is by pod requests, not by nodes.',
          held ? ` ${held.pods} balloon pods hold ${fmtCores(held.cpu)} CPU / ${fmtBytes(held.mem, 0)} as spare capacity: left out of the requests shown here.` : '',
        ),
      ),
    );
  }
  for (const role of rolesOf(d.nodes)) {
    const nodes = d.nodes.filter((n) => n.role === role);
    if (!nodes.length) continue;
    const cpu = nodes.reduce((s, n) => s + (n.cpu.allocatable ?? 0), 0);
    const mem = nodes.reduce((s, n) => s + (n.mem.allocatable ?? 0), 0);
    const req = { cpu: nodes.reduce((s, n) => s + (n.cpu.requests ?? 0), 0), mem: nodes.reduce((s, n) => s + (n.mem.requests ?? 0), 0) };
    const use = nodes.some((n) => n.cpu.usage != null) ? { cpu: nodes.reduce((s, n) => s + (n.cpu.usage ?? 0), 0), mem: nodes.reduce((s, n) => s + (n.mem.usage ?? 0), 0) } : null;
    const line = `${nodes.length} nodes · ${fmtCores(cpu)} cores · ${fmtBytes(mem, 0)} allocatable · CPU ${fmtPct(pct(req.cpu, cpu))} requested${use ? ` (nodes use ${fmtPct(pct(use.cpu, cpu))})` : ''} · memory ${fmtPct(pct(req.mem, mem))} requested${use ? ` (nodes use ${fmtPct(pct(use.mem, mem))})` : ''}`;
    out.append(h('section', {}, secHead(roleChip(role), line), h('div', { class: 'nodes-grid' }, nodes.map((n) => nodeCard(n, win, d)))));
  }
  return out;
}


// One colour per namespace for the whole cluster (node cards and Overview agree):
// the RQ_COLORS biggest by share of the cluster's requests, the rest grey.
const nsColorCache = new WeakMap();
function nsColors(d) {
  if (nsColorCache.has(d)) return nsColorCache.get(d);
  const alloc = { cpu: d.cluster.cpu.allocatable || 1, mem: d.cluster.mem.allocatable || 1 };
  const by = new Map();
  for (const p of d.pods) {
    if (p.terminal || p.placeholder) continue;
    const g = by.get(p.namespace) ?? by.set(p.namespace, { cpu: 0, mem: 0 }).get(p.namespace);
    g.cpu += p.cpu.request ?? 0;
    g.mem += p.mem.request ?? 0;
  }
  const share = (g) => Math.max(g.cpu / alloc.cpu, g.mem / alloc.mem);
  const ranked = [...by].sort((a, b) => share(b[1]) - share(a[1]));
  const m = new Map(ranked.slice(0, RQ_COLORS).map(([ns], i) => [ns, `var(--cat-${i + 1})`]));
  nsColorCache.set(d, m);
  return m;
}

// Node card strip: what each namespace requested (top row) and uses now (thin row below), as a share of allocatable.
function nsStrip(pods, res, alloc, d) {
  const colors = nsColors(d);
  const by = new Map();
  for (const p of pods) {
    const k = colors.has(p.namespace) ? p.namespace : '';
    const g = by.get(k) ?? by.set(k, { ns: k, req: 0, use: 0, n: 0 }).get(k);
    g.req += p[res].request ?? 0;
    g.use += p[res].usage ?? 0;
    g.n++;
  }
  const order = [...colors.keys(), ''];
  const groups = [...by.values()].sort((a, b) => order.indexOf(a.ns) - order.indexOf(b.ns));
  const fmt = res === 'cpu' ? fmtCores : (v) => fmtBytes(v, 0);
  const w = (v) => `${Math.min(100, (v / (alloc || 1)) * 100)}%`;
  const seg = (g, v) => h('i', { style: { width: w(v), background: colors.get(g.ns) ?? 'var(--ink-3)' }, title: `${g.ns || 'other namespaces'} · ${g.n} pod${g.n === 1 ? '' : 's'} · requested ${fmt(g.req)} · uses ${fmt(g.use)}` });
  return h('span', { class: 'ns-strip' }, h('span', { class: 'req' }, groups.map((g) => seg(g, g.req))), h('span', { class: 'use' }, groups.map((g) => seg(g, g.use))));
}

function nodeCard(n, win, d) {
  const cpuU = pct(n.cpu.usage, n.cpu.allocatable);
  const memU = pct(n.mem.usage, n.mem.allocatable);
  const cpuS = series('cpu', n.name);
  const memS = series('mem', n.name);
  const g = (k, p, text, tone, ticks) => [h('span', { class: 'k' }, k), meter(p, { tone, thresholds: ticks }), h('span', { class: 'num' }, text)];
  // Distribution-specific conditions (RKE2 EtcdIsVoter) are shown neutral; only known-bad ones colour.
  const condTone = (c) => (c.bad ? (c.type === 'Ready' ? 'critical' : 'warning') : c.type === 'Ready' || /Pressure$|Unavailable$/.test(c.type) ? 'ok' : 'none');
  const condText = (c) => (c.type === 'Ready' ? (c.status === 'True' ? 'Ready' : 'NotReady') : /Pressure$/.test(c.type) && !c.bad ? `no ${c.type.replace('Pressure', '').toLowerCase()} pressure` : c.type.replace('Pressure', ' pressure').replace('NetworkUnavailable', 'network unavailable'));
  const conds = n.conditions.filter((c) => c.type === 'Ready' || c.bad || /Pressure$/.test(c.type) || c.status === 'True');
  const pctLim = (r) => pct(r.limits, r.allocatable);
  const pods = d.pods.filter((p) => p.node === n.name && !p.terminal && !p.placeholder);
  const host = n.host;
  // Outside pods: worth a look from 0.5 core and a third of what the node is busy with.
  const hostTone = host && host.outside >= 0.5 && host.outside >= host.busy / 3 ? 'warning' : 'ok';
  const hostTitle = host ? `CPU the node spends outside its pods (kernel: network, disks, system daemons): node busy ${fmtCores(host.busy)}, pods ${fmtCores(host.pods)}${host.source === 'metrics-server' ? ' (from metrics-server, rough)' : ' (node-exporter minus cAdvisor)'}. Details in the node panel.` : '';
  const problems = n.podList.filter((p) => p.tone === 'critical' || p.tone === 'warning').length;
  return h(
    'article',
    {
      class: 'ncard',
      id: `node-${n.name}`,
      style: { '--c': `var(${roleColor(n.role)})` },
      title: 'Click for details',
      onclick: (e) => {
        if (!e.target.closest('button')) openDrawer('node', n.name);
      },
    },
    h(
      'div',
      { class: 'head' },
      h('div', {}, h('div', { class: 'nm' }, n.name), h('div', { class: 'sub' }, [n.kubelet, n.ip, n.zone, n.instanceType, `up ${fmtDur(n.ageMs)}`].filter(Boolean).join(' · '))),
      h('div', { class: 'roles' }, n.roles.filter((r) => r !== n.role).map((r) => h('span', { class: 'tag' }, r)), n.unschedulable ? h('span', { class: 'tag warn' }, 'cordoned') : ''),
    ),
    h(
      'div',
      { class: 'gauges' },
      g('CPU', cpuU, `${fmtCores(n.cpu.usage)} / ${fmtCores(n.cpu.allocatable)}`, usageTone(cpuU, 80, 95)),
      [h('span', { class: 'k', title: 'requested (top) and used now (thin, below) by namespace; colours as on the Overview' }, 'req'), nsStrip(pods, 'cpu', n.cpu.allocatable, d), h('span', { class: 'num' }, `${fmtPct(pct(n.cpu.requests, n.cpu.allocatable))} · lim ${fmtPct(pctLim(n.cpu))}`)],
      host ? [h('span', { class: 'k', title: hostTitle }, 'kernel'), meter(pct(host.outside, n.cpu.allocatable), { tone: hostTone }), h('span', { class: 'num', title: hostTitle }, `${host.source === 'metrics-server' ? '≈' : ''}${fmtCores(host.outside)} outside pods`)] : '',
      g('Mem', memU, `${fmtBytes(n.mem.usage, 0)} / ${fmtBytes(n.mem.allocatable, 0)}`, usageTone(memU, 80, 92)),
      [h('span', { class: 'k', title: 'requested (top) and used now (thin, below) by namespace' }, 'req'), nsStrip(pods, 'mem', n.mem.allocatable, d), h('span', { class: 'num' }, `${fmtPct(pct(n.mem.requests, n.mem.allocatable))} · lim ${fmtPct(pctLim(n.mem))}`)],
      g('Pods', pct(n.pods.count, n.pods.max), `${n.pods.count} / ${n.pods.max ?? '?'}${n.pods.max && n.pods.count >= 0.8 * n.pods.max ? ` · ${n.pods.max - n.pods.count} left` : ''}`, usageTone(pct(n.pods.count, n.pods.max), 80, 90)),
      n.disks.map((dk) => [h('span', { class: 'k', title: `${dk.mount} (${dk.device ?? '?'})` }, dk.mount === '/' ? 'Disk /' : dk.mount.split('/').pop()), meter(dk.usedPct, { tone: usageTone(dk.usedPct, 80, 90) }), h('span', { class: 'num' }, `${fmtPct(dk.usedPct)} of ${fmtBytes(dk.size, 0)}`)]),
    ),
    h('div', { class: 'conds' }, conds.map((c) => h('span', { title: `${c.reason ?? ''} ${c.message ?? ''} · since ${ago(c.since)}` }, toneEl(condTone(c), condText(c))))),
    n.taints.length ? h('div', { class: 'taints' }, n.taints.map((t) => h('span', { class: 'tag', title: 'taint' }, t))) : '',
    h(
      'div',
      { class: 'sparks' },
      h('div', {}, h('div', { class: 'lbl' }, h('span', {}, 'CPU'), h('span', {}, `max ${fmtCores(Math.max(0, ...cpuS.map((p) => p.v ?? 0)))}`)), sparkline(cpuS, { color: '--series-1', max: n.cpu.allocatable || undefined, ...win })),
      h('div', {}, h('div', { class: 'lbl' }, h('span', {}, 'Memory'), h('span', {}, `max ${fmtBytes(Math.max(0, ...memS.map((p) => p.v ?? 0)), 0)}`)), sparkline(memS, { color: '--series-3', max: n.mem.allocatable || undefined, ...win })),
    ),
    h('div', { style: { marginTop: '10px' } }, podDots(n.podList), h('button', { class: problems ? 'link bad' : 'link', style: { marginTop: '6px' }, onclick: () => goPods({ node: n.name, q: '', ns: '', problems: problems > 0 }) }, `${n.pods.count} pods${problems ? ` · ${problems} with problems` : ''} →`)),
  );
}

// ================================ workloads ================================
// ================= configuration map: secrets, config, identity =================
// Uses the Workloads tab's filters (state.wl), shared with the table below.
// Too common to say much on a tile: shown in the workload's detail panel only.
// Long generated names (d-<id>-<id>-ax-media-service): the meaning is at the end, keep it.
// Hash-like segments (12+ chars with a digit) are shortened to 6; other long names keep both ends.
const midTrunc = (s, max = 44) => {
  if (s.length <= max) return s;
  const parts = s.split('-');
  const hashy = (p) => p.length >= 12 && /\d/.test(p) && /^[a-z0-9]+$/.test(p);
  const idx = parts.map((p, i) => (hashy(p) ? i : -1)).filter((i) => i >= 0);
  if (idx.length) {
    const tail = parts.slice(idx.at(-1) + 1).join('-');
    const head = [...parts.slice(0, idx[0]), parts[idx[0]].slice(0, 6)].join('-');
    if (tail) return `${head}…${tail}`;
  }
  return `${s.slice(0, 14)}…${s.slice(-(max - 15))}`;
};
const DRAWER_ONLY_BADGES = new Set(['single', 'nolimit']);
const BADGE_HELP = {
  IAM: 'IAM: its ServiceAccount assumes an AWS IAM role (IRSA / Pod Identity)',
  WI: 'WI: its ServiceAccount signs in to Azure with Workload Identity',
};
function configSection(d) {
  const w = d.wiring;
  const f = state.wl;
  const issues = d.issues.filter((i) => i.source === 'config');
  const objByKey = new Map(w.objects.map((o) => [`${o.kind}|${o.key}`, o]));
  const objsOf = (x) => [...x.refs.map((r) => objByKey.get(`${r.kind}|${r.key}`)), objByKey.get(`serviceAccount|${x.sa}`)].filter(Boolean);
  const anySource = w.objects.some((o) => o.source);
  const wlByKey = new Map(d.workloads.map((x) => [`${x.kind}/${x.namespace}/${x.name}`, x]));

  // ---- tiles: every workload with its counts and badges ----
  const qq = f.q.trim().toLowerCase();
  const tiles = w.workloads
    .filter((x) => {
      const m = wlByKey.get(x.key);
      return (f.system || !x.system || x.namespace === f.ns) && (!f.ns || x.namespace === f.ns) && (!f.kind || x.kind === f.kind) && (!f.problems || m?.tone === 'critical' || m?.tone === 'warning');
    })
    .map((x) => {
      const objs = objsOf(x);
      const secrets = objs.filter((o) => o.kind === 'secret');
      const sa = objs.find((o) => o.kind === 'serviceAccount');
      const broken = secrets.some((o) => o.source?.ready === false);
      const text = `${x.key} ${(wlByKey.get(x.key)?.images ?? []).join(' ')} ${objs.map((o) => `${o.key} ${(o.source?.items ?? []).map((i) => i.label).join(' ')} ${o.source?.store ?? ''} ${o.identity?.id ?? ''}`).join(' ')}`.toLowerCase();
      return { x, secrets, configMaps: objs.filter((o) => o.kind === 'configMap'), sa, broken, text };
    })
    .filter((t) => !qq || t.text.includes(qq));
  const byNs = new Map();
  for (const t of tiles) {
    if (!byNs.has(t.x.namespace)) byNs.set(t.x.namespace, []);
    byNs.get(t.x.namespace).push(t);
  }
  // A tile opens the workload (or bare pod) in the drawer on the right.
  const sel = state.drawer?.kind === 'workload' ? state.drawer.key : state.drawer?.kind === 'pod' ? `Pod/${state.drawer.key}` : null;
  const pick = (key) => {
    if (key.startsWith('Pod/')) openDrawer('pod', key.slice(4));
    else openDrawer('workload', key);
    render();
  };

  // Big namespaces (generated per-tenant deployments) are folded: problems
  // first, then the rest up to FOLD; search or a namespace filter shows all.
  const FOLD = 24;
  const filtered = Boolean(qq || f.ns);
  // Failing pods count too: a Deployment in CrashLoopBackOff can still be "available".
  const podBad = new Set(d.pods.filter((p) => !p.terminal && (p.tone === 'critical' || p.tone === 'warning')).map((p) => `${p.workload?.kind}/${p.namespace}/${p.workload?.name}`));
  const bad = (t) => t.broken || t.x.tone === 'critical' || ['critical', 'warning'].includes(wlByKey.get(t.x.key)?.tone) || podBad.has(t.x.key);
  const grid = h(
    'div',
    { class: 'cfg-groups' },
    [...byNs.entries()].map(([ns, ts]) => {
      const fold = !filtered && ts.length > FOLD + 6 && !state.cfgOpen.has(ns);
      const shown = fold ? (() => { const keep = new Set([...new Set([...ts.filter(bad), ...ts])].slice(0, FOLD)); return ts.filter((t) => keep.has(t)); })() : ts;
      const toggle = (open) => { if (open) state.cfgOpen.add(ns); else state.cfgOpen.delete(ns); render(); };
      return h(
        'div',
        { class: `cfg-group ${ts.some((t) => t.broken) ? 'has-warn' : ''}` },
        h('div', { class: 'cfg-ns' }, ns, h('span', { class: 'muted' }, `${ts.length} workload${ts.length === 1 ? '' : 's'}`), !filtered && ts.length > FOLD + 6 && !fold ? h('button', { class: 'link', onclick: () => toggle(false) }, 'show fewer') : ''),
        h(
          'div',
          { class: 'cfg-grid' },
          shown.map((t) =>
            h(
              'button',
              {
                class: `cfg-tile ${sel === t.x.key ? 'sel' : ''} tone-${t.broken ? 'warning' : t.x.tone === 'critical' ? 'critical' : podBad.has(t.x.key) ? 'warning' : 'ok'}`,
                onclick: () => pick(t.x.key),
                title: `${t.x.kind} ${t.x.namespace}/${t.x.name}\nServiceAccount ${t.sa?.name ?? 'default'}${t.sa?.identity ? ` → ${t.sa.identity.label}` : ''}\nclick for details`,
              },
              h('span', { class: 'cfg-name' }, midTrunc(t.x.name)),
              h(
                'span',
                { class: 'cfg-meta' },
                h('span', { class: 'cfg-kind' }, t.x.kind),
                ...(wlByKey.get(t.x.key)?.badges ?? []).filter((b) => !DRAWER_ONLY_BADGES.has(b.id)).map((b) => h('span', { class: `tag${b.tone === 'warning' ? ' warn' : ''}`, title: b.title }, b.label)),
                t.sa?.identity ? h('span', { class: 'tag', title: t.sa.identity.kind === 'aws-iam' ? BADGE_HELP.IAM : BADGE_HELP.WI }, t.sa.identity.kind === 'aws-iam' ? 'IAM' : 'WI') : '',
                t.broken ? h('span', { class: 'tag warn' }, 'not synced') : '',
              ),
            ),
          ),
        ),
        fold ? h('button', { class: 'link cfg-more', onclick: () => toggle(true) }, `show all ${ts.length} (${ts.length - shown.length} more)`) : '',
      );
    }),
  );

  return h(
    'div',
    {},
    h(
      'section',
      {},
      secHead('Workloads', `${tiles.length} of ${w.workloads.length} · ${byNs.size} namespace${byNs.size === 1 ? '' : 's'} · click a tile for details`),
      tiles.length ? grid : h('p', { class: 'empty' }, 'No workloads match.'),
    ),
    issues.length ? issuesSection({ issues }, 'Configuration attention') : '',
  );
}

// Use as a share of the request: under 10% amber (reserved but idle), over 120% red.
function ofReqCell(use, req) {
  if (!(req > 0)) return h('span', { class: 'muted' }, use > 0 ? 'no request' : '—');
  if (use == null) return h('span', { class: 'muted' }, '—');
  const v = use / req;
  return h('span', { class: v < 0.1 ? 'rq-low' : v > 1.2 ? 'rq-high' : '' }, fmtPct(v * 100));
}

function viewWorkloads(d) {
  const f = state.wl;
  const q = f.q.trim().toLowerCase();
  const set = (patch) => {
    state.wl = { ...state.wl, ...patch };
    store.set('wlFilters', state.wl);
    render();
  };
  const bad = (w) => w.tone === 'critical' || w.tone === 'warning';
  const nsList = [...new Set(d.workloads.map((w) => w.namespace))].sort();
  const kinds = [...new Set(d.workloads.map((w) => w.kind))].sort();
  keepKnown(f, { ns: nsList, kind: kinds });
  let rows = d.workloads.filter(
    (w) => (f.system || !w.system || w.namespace === f.ns) && (!f.ns || w.namespace === f.ns) && (!f.kind || w.kind === f.kind) && (!f.problems || bad(w)) && (!q || `${w.namespace}/${w.name} ${w.images.join(' ')}`.toLowerCase().includes(q)),
  );
  const ord = { critical: 0, warning: 1, info: 2, none: 3, ok: 4 };
  const ofReq = (u, r) => (r > 0 && u != null ? u / r : null);
  rows = rows.sort(
    sorter(state.wlSort, {
      ns: (w) => `${w.namespace}/${w.name}`,
      status: (w) => ord[w.tone] ?? 5,
      ready: (w) => (w.desired ? w.ready / w.desired : null),
      age: (w) => w.ageMs,
      cpuReq: (w) => w.cpuRequests || null,
      memReq: (w) => w.memRequests || null,
      cpuOfReq: (w) => ofReq(w.cpuUsage, w.cpuRequests),
      memOfReq: (w) => ofReq(w.memUsage, w.memRequests),
    }),
  );
  const onSort = (k) => {
    state.wlSort = toggleSort(k, state.wlSort, 'wlSort', k === 'ns' ? 1 : -1);
    render();
  };
  const cols = [
    { label: 'Kind', key: 'kind' },
    { label: 'Name', key: 'ns' },
    { label: 'Ready', key: 'ready', r: true },
    { label: 'Status', key: 'status' },
    { label: 'Restarts 1h', key: 'restarts1h', r: true },
    { label: 'CPU req', key: 'cpuReq', r: true, title: 'CPU requested by its running pods' },
    { label: 'CPU used', key: 'cpuUsage', r: true },
    { label: '% of req', key: 'cpuOfReq', r: true, title: 'CPU used as a share of its request: under 10% amber (reserved but idle), over 120% red' },
    { label: 'Mem req', key: 'memReq', r: true, title: 'Memory requested by its running pods' },
    { label: 'Mem used', key: 'memUsage', r: true },
    { label: '% of req', key: 'memOfReq', r: true, title: 'Memory used as a share of its request: under 10% amber, over 120% red' },
    { label: 'Images' },
    { label: 'Age', key: 'age', r: true },
  ];
  const readyCell = (w) => {
    if (w.kind === 'CronJob')
      return h('span', { class: 'res', title: `schedule ${w.schedule}` }, h('span', { class: 'mono' }, w.schedule ?? ''), h('small', { class: 'muted' }, ` · last ${w.lastSchedule ? ago(w.lastSchedule) : 'never'}`));
    if (w.kind === 'Job') return `${w.ready}/${w.desired}`;
    return cellBar(`${w.ready}/${w.desired}${w.updated != null && w.updated < w.desired ? ` · ${w.updated} new` : ''}`, w.desired ? w.ready / w.desired : 1, w.ready < w.desired ? '--warning' : '--good');
  };
  const statusCell = (w) => {
    let text = w.problem ?? (w.kind === 'CronJob' ? (w.lastJob ? `last run ${w.lastJob.state}` : 'no runs yet') : w.kind === 'Job' ? w.state : 'ok');
    if (w.kind === 'CronJob' && !w.problem && w.lastSuccess) text = `last success ${ago(w.lastSuccess)}`;
    return h('td', { class: 'status-cell' }, toneEl(w.tone, text), w.progressMessage || w.failMessage ? h('small', {}, w.progressMessage ?? w.failMessage) : '');
  };
  // One view at a time: a sortable list, or tiles grouped by namespace.
  const view = d.wiring && (f.view ?? 'group') === 'group' ? 'group' : 'list';
  const viewSwitch = h(
    'div',
    { class: 'seg', role: 'group', 'aria-label': 'View' },
    [
      ['list', 'List'],
      ['group', 'Group by namespace'],
    ].map(([k, label]) => h('button', { class: view === k ? 'on' : '', 'aria-pressed': String(view === k), disabled: k === 'group' && !d.wiring, onclick: () => set({ view: k }) }, label)),
  );
  return h(
    'div',
    {},
    // One filter bar for both views.
    h('div', { class: 'filters wl-filters' }, viewSwitch, searchInput(f.q, (v) => set({ q: v })), select(f.ns, [['', 'all namespaces'], ...nsList.map((n) => [n, n])], (v) => set({ ns: v }), 'Namespace'), select(f.kind, [['', 'all kinds'], ...kinds.map((k) => [k, k])], (v) => set({ kind: v }), 'Kind'), check('only problems', f.problems, (v) => set({ problems: v })), check('show kube-system', f.system, (v) => set({ system: v }))),
    view === 'group' ? configSection(d) : '',
    view === 'group' ? '' : h(
    'section',
    {},
    secHead('Workloads', `${rows.length} of ${d.workloads.length} · ${d.workloads.filter(bad).length} with problems`),
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        {},
        sortable(cols, state.wlSort, onSort),
        h(
          'tbody',
          {},
          rows.map((w) =>
            h(
              'tr',
              {
                class: `row-click ${w.tone === 'critical' ? 'bad' : w.tone === 'warning' ? 'warn' : ''} ${state.drawer?.kind === 'workload' && state.drawer.key === `${w.kind}/${w.namespace}/${w.name}` ? 'sel' : ''}`,
                // The whole row opens the detail panel (the name link does the same).
                onclick: (e) => {
                  if (e.target.closest('a, button') || window.getSelection()?.toString()) return;
                  openDrawer('workload', `${w.kind}/${w.namespace}/${w.name}`);
                  render();
                },
              },
              h('td', { class: 'nowrap' }, h('span', { class: 'tag' }, w.kind)),
              h('td', { class: 'name' }, linkTo('workload', `${w.kind}/${w.namespace}/${w.name}`, w.name), h('small', {}, w.namespace)),
              h('td', { class: 'r' }, readyCell(w)),
              statusCell(w),
              h('td', { class: 'r' }, w.restarts1h ? h('b', {}, String(w.restarts1h)) : h('span', { class: 'muted' }, '0')),
              h('td', { class: 'r nowrap' }, w.cpuRequests ? fmtCores(w.cpuRequests) : h('span', { class: 'muted' }, '—')),
              h('td', { class: 'r nowrap' }, fmtCores(w.cpuUsage)),
              h('td', { class: 'r nowrap' }, ofReqCell(w.cpuUsage, w.cpuRequests)),
              h('td', { class: 'r nowrap' }, w.memRequests ? fmtBytes(w.memRequests, 0) : h('span', { class: 'muted' }, '—')),
              h('td', { class: 'r nowrap' }, fmtBytes(w.memUsage, 0)),
              h('td', { class: 'r nowrap' }, ofReqCell(w.memUsage, w.memRequests)),
              h('td', {}, [...new Set(w.images)].slice(0, 3).map((i) => h('span', { class: 'img', title: i }, shortImage(i)))),
              h('td', { class: 'r nowrap' }, fmtDur(w.ageMs)),
            ),
          ),
        ),
      ),
      rows.length ? '' : h('p', { class: 'empty' }, 'No workloads match.'),
    ),
    ),
    view !== 'group' && d.issues.some((i) => i.source === 'config') ? issuesSection({ issues: d.issues.filter((i) => i.source === 'config') }, 'Configuration attention') : '',
  );
}

// ================================ namespaces ================================
function viewNamespaces(d) {
  const f = state.nsf;
  const q = f.q.trim().toLowerCase();
  const set = (patch) => {
    state.nsf = { ...state.nsf, ...patch };
    store.set('nsFilters', state.nsf);
    render();
  };
  let rows = d.namespaces.filter((n) => (f.system || !n.system) && (!q || n.name.toLowerCase().includes(q)) && (!f.problems || n.issues > 0 || n.counts.badWorkloads || n.counts.badPods));
  rows = rows.sort(sorter(state.nsSort, { name: (n) => n.name, workloads: (n) => n.counts.workloads ?? 0, pods: (n) => n.pods, services: (n) => n.counts.services ?? 0, ingresses: (n) => n.counts.ingresses ?? 0, pvcs: (n) => n.counts.pvcBytes ?? 0, cpu: (n) => n.cpuReq, mem: (n) => n.memReq, issues: (n) => n.issues, age: (n) => n.ageMs }));
  const onSort = (k) => {
    state.nsSort = toggleSort(k, state.nsSort, 'nsSort', k === 'name' ? 1 : -1);
    render();
  };
  const cols = [
    { label: 'Namespace', key: 'name' },
    { label: 'Attention', key: 'issues', title: 'Issues that name this namespace' },
    { label: 'Workloads', key: 'workloads', r: true },
    { label: 'Pods', key: 'pods', r: true },
    { label: 'Services', key: 'services', r: true },
    { label: 'Ingresses', key: 'ingresses', r: true },
    { label: 'Volumes', key: 'pvcs', r: true },
    { label: 'Config', title: 'Secrets / ConfigMaps referenced by workloads (names only)' },
    { label: 'Policies', title: 'HPA · PDB · NetworkPolicy · ResourceQuota' },
    { label: 'CPU used / req', key: 'cpu', r: true },
    { label: 'Mem used / req', key: 'mem', r: true },
    { label: 'Age', key: 'age', r: true },
  ];
  const num = (v) => (v ? String(v) : h('span', { class: 'muted' }, '0'));
  const pol = (c) => {
    const parts = [['HPA', c.hpas], ['PDB', c.pdbs], ['NP', c.netpols], ['Quota', c.quotas]].filter(([, n]) => n);
    return parts.length ? parts.map(([k, n]) => h('span', { class: 'tag', title: `${n} ${k}` }, n > 1 ? `${k} ${n}` : k)) : h('span', { class: 'muted' }, '—');
  };
  const selName = state.drawer?.kind === 'namespace' ? state.drawer.key : null;
  return h(
    'div',
    {},
    h('div', { class: 'filters' }, searchInput(f.q, (v) => set({ q: v })), check('only with problems', f.problems, (v) => set({ problems: v })), check('show kube-system', f.system, (v) => set({ system: v }))),
    h(
      'section',
      {},
      secHead('Namespaces', `${rows.length} of ${d.namespaces.length} · click a row for everything in it · Secrets and ConfigMaps: names referenced by workloads only`),
      h(
        'div',
        { class: 'table-wrap' },
        h(
          'table',
          {},
          sortable(cols, state.nsSort, onSort),
          h(
            'tbody',
            {},
            rows.map((n) => {
              const c = n.counts;
              const bad = (c.badWorkloads ?? 0) + (c.badPods ?? 0);
              return h(
                'tr',
                {
                  class: `row-click ${selName === n.name ? 'sel' : ''}`,
                  onclick: (e) => {
                    if (e.target.closest('a, button') || window.getSelection()?.toString()) return;
                    openDrawer('namespace', n.name);
                    render();
                  },
                },
                h('td', { class: 'name' }, h('span', { class: 'mono' }, n.name), n.phase && n.phase !== 'Active' ? h('small', {}, n.phase) : ''),
                h('td', {}, n.issues ? toneEl(n.issueTone ?? (bad ? 'warning' : 'info'), `${n.issues} issue${n.issues === 1 ? '' : 's'}`) : h('span', { class: 'muted' }, '—')),
                h('td', { class: 'r' }, num(c.workloads), c.badWorkloads ? h('small', { class: 'bad-n' }, ` · ${c.badWorkloads} bad`) : ''),
                h('td', { class: 'r' }, num(n.pods), c.badPods ? h('small', { class: 'bad-n' }, ` · ${c.badPods} bad`) : ''),
                h('td', { class: 'r' }, num(c.services)),
                h('td', { class: 'r' }, num(c.ingresses)),
                h('td', { class: 'r' }, c.pvcs ? `${c.pvcs} · ${fmtBytes(c.pvcBytes, 0)}` : num(0)),
                h('td', { class: 'small' }, c.secrets || c.configMaps ? `${c.secrets ?? 0} Secret · ${c.configMaps ?? 0} CM` : h('span', { class: 'muted' }, '—')),
                h('td', {}, pol(c)),
                h('td', { class: 'r nowrap' }, fmtCores(n.cpuUsage), h('small', { class: 'muted' }, ` / ${fmtCores(n.cpuReq)}`)),
                h('td', { class: 'r nowrap' }, fmtBytes(n.memUsage, 0), h('small', { class: 'muted' }, ` / ${fmtBytes(n.memReq, 0)}`)),
                h('td', { class: 'r nowrap' }, n.ageMs != null ? fmtDur(n.ageMs) : '—'),
              );
            }),
          ),
        ),
        rows.length ? '' : h('p', { class: 'empty' }, 'No namespaces match.'),
      ),
    ),
  );
}

// ---- every object of every kind in the namespace (from API discovery) ----
// Columns are what `kubectl get` prints for that kind (the CRD's printer
// columns); a row is coloured only from well-known ones (READY, HEALTH, …).
function inventorySec(inv) {
  if (!inv) return '';
  if (inv.error) return sec('All objects', h('p', { class: 'muted' }, `API discovery failed: ${inv.error}`));
  const cell = (v) => (v == null || v === '' ? h('span', { class: 'muted' }, '—') : String(v));
  const kindBlock = (k) =>
    h(
      'details',
      { class: 'ns-block', open: k.bad ? true : null },
      h(
        'summary',
        {},
        h('b', {}, k.kind),
        h('span', { class: 'muted' }, ` ${k.count}${k.truncated ? '+' : ''}`),
        k.bad ? h('span', { class: 'tag warn', style: { marginLeft: '6px' } }, `${k.bad} not ok`) : '',
        h('span', { class: 'muted small mono' }, `  ${k.resource}${k.group ? `.${k.group}` : ''}`),
      ),
      tbl(
        ['Name', ...k.columns.map((c) => c.toUpperCase()), 'Age'],
        k.items.map((o) =>
          h(
            'tr',
            { class: o.tone === 'critical' ? 'bad' : o.tone === 'warning' ? 'warn' : '', title: [o.why, o.owner ? `owner ${o.owner}` : ''].filter(Boolean).join('\n') || null },
            h('td', { class: 'mono small name' }, o.tone ? h('span', { class: `dot tone-${o.tone}`, style: { marginRight: '6px' } }) : '', midTrunc(o.name, 56), o.deleting ? h('span', { class: 'tag warn', style: { marginLeft: '6px' } }, 'deleting') : ''),
            ...o.cells.map((v) => h('td', { class: 'small inv-cell' }, cell(v))),
            h('td', { class: 'small nowrap' }, o.ageMs != null ? fmtDur(o.ageMs) : '—'),
          ),
        ),
      ),
    );
  const custom = inv.kinds.filter((k) => !k.builtin);
  const builtin = inv.kinds.filter((k) => k.builtin);
  const chips = (ks) =>
    h(
      'div',
      { class: 'inv-chips' },
      ks.map((k) => h('span', { class: `tag${k.bad ? ' warn' : k.builtin ? '' : ' inv-custom'}`, title: `${k.resource}${k.group ? `.${k.group}` : ''} (${k.version})${k.bad ? ` · ${k.bad} not ok` : ''}` }, `${k.kind} ${k.count}`)),
    );
  return sec(
    'All objects',
    h(
      'p',
      { class: 'dr-note', style: { margin: '0 0 6px' } },
      `${inv.total} objects of ${inv.kinds.length} kinds${inv.bad ? `, ${inv.bad} not ok` : ''}, from all ${inv.types} namespaced resource types (built-in and custom). Columns are what kubectl get shows; the API returns those and metadata only, never the object's spec or data; Secrets and ConfigMaps are never requested. Colour only from well-known columns (READY, HEALTH, STATUS, …).`,
    ),
    chips(inv.kinds),
    custom.length ? h('h4', { class: 'inv-h' }, `Custom resources · ${custom.length} kinds${inv.badCustom ? ` · ${inv.badCustom} not ok` : ''}`) : '',
    ...custom.map(kindBlock),
    builtin.length ? h('h4', { class: 'inv-h' }, `Built-in · ${builtin.length} kinds`) : '',
    ...builtin.map(kindBlock),
    // Kinds the dashboard's role does not grant (some on purpose: they may hold credentials, see deploy/rbac.yaml).
    inv.denied.length ? details(`${inv.denied.length} types not readable (RBAC)`, h('p', { class: 'muted small mono' }, inv.denied.join(', '))) : '',
    inv.failed.length ? h('p', { class: 'muted small' }, `Failed: ${inv.failed.join(', ')}`) : '',
  );
}

// ---- one namespace (drawer): everything in it, grouped by kind ----
function renderNamespaceDrawer(d) {
  const none = (t) => h('span', { class: 'muted' }, t);
  // A collapsible block per kind; open when it is small or has problems. Empty kinds go to one line.
  const empty = [];
  const block = (title, n, body, { open = false, warn = 0, note = '' } = {}) =>
    !n ? (empty.push(note ? `${title} (${note})` : title), '') : h(
      'details',
      { class: 'ns-block', open: open || (n > 0 && n <= 6) || warn > 0 ? true : null },
      h('summary', {}, h('b', {}, title), h('span', { class: 'muted' }, ` ${n}`), warn ? h('span', { class: 'tag warn', style: { marginLeft: '6px' } }, `${warn} with problems`) : '', note ? h('span', { class: 'muted small' }, ` · ${note}`) : ''),
      n ? body : h('p', { class: 'muted dr-empty' }, 'none'),
    );
  const rowsTbl = (cols, rows) => tbl(cols, rows.map((cells) => h('tr', {}, cells.map((c) => (c && c.tagName === 'TD' ? c : h('td', { class: 'small' }, c ?? ''))))));
  const tdName = (node) => h('td', { class: 'mono small name' }, node);
  const bad = (t) => t === 'critical' || t === 'warning';

  const wl = d.workloads;
  const wlBlock = block(
    'Workloads',
    wl.length,
    rowsTbl(
      ['Kind', 'Name', 'Ready', 'State'],
      wl.map((w) => [
        h('span', { class: 'tag' }, w.kind),
        tdName(linkTo('workload', w.key, midTrunc(w.name))),
        w.kind === 'CronJob' ? h('span', { class: 'mono' }, w.schedule ?? '') : w.desired != null ? `${w.ready}/${w.desired}` : '',
        h('span', {}, toneEl(w.tone, w.problem ?? (w.suspended ? 'suspended' : 'ok')), ...w.badges.filter((b) => b.tone === 'warning').map((b) => h('span', { class: 'tag warn', title: b.title, style: { marginLeft: '4px' } }, b.label))),
      ]),
    ),
    { open: true, warn: wl.filter((w) => bad(w.tone)).length },
  );
  const podBlock = block(
    'Pods',
    d.pods.length,
    rowsTbl(
      ['Name', 'Status', 'Restarts', 'Node'],
      d.pods.map((p) => [tdName(linkTo('pod', `${d.name}/${p.name}`, midTrunc(p.name, 48))), toneEl(p.tone, p.status), String(p.restarts ?? 0), h('span', { class: 'mono' }, p.node ?? '—')]),
    ),
    { warn: d.pods.filter((p) => bad(p.tone)).length, note: d.terminalPods ? `${d.terminalPods} completed / failed not listed` : '' },
  );
  const svcBlock = block(
    'Services',
    d.services.length,
    rowsTbl(
      ['Name', 'Type', 'Ports', 'Endpoints'],
      d.services.map((s) => [
        tdName(linkTo('service', `${d.name}/${s.name}`, s.name)),
        s.type,
        h('span', { class: 'mono' }, s.externalName ?? s.ports.join(', ')),
        s.type === 'ExternalName' ? none('—') : !s.selector ? none('no selector') : toneEl(s.endpoints.ready ? 'ok' : 'warning', `${s.endpoints.ready}/${s.endpoints.total} ready${s.workloads.length ? ` · ${s.workloads.map((k) => midTrunc(k.split('/')[2], 30)).join(', ')}` : ''}`),
      ]),
    ),
    { warn: d.services.filter((s) => s.selector && s.type !== 'ExternalName' && !s.endpoints.ready).length },
  );
  const goHost = (host) => {
    state.net = { ...state.net, q: host === '*' ? '' : host };
    store.set('netFilters', state.net);
    closeDrawer();
    setView('network');
  };
  const ingBlock = block(
    'Ingresses',
    d.ingresses.length,
    rowsTbl(
      ['Name', 'Class', 'Hosts'],
      d.ingresses.map((i) => [tdName(linkTo('ingress', `${d.name}/${i.name}`, i.name)), i.class ?? none('default'), h('span', {}, ...i.hosts.flatMap((host, n) => [n ? ', ' : '', h('button', { class: 'link mono', onclick: () => goHost(host) }, host)]), i.tls ? h('span', { class: 'tag', style: { marginLeft: '6px' } }, 'TLS') : '')]),
    ),
  );
  const certBlock = d.certificates.length
    ? block('Certificates', d.certificates.length, rowsTbl(['Name', 'State', 'Expires in'], d.certificates.map((c) => [tdName(c.name), toneEl(c.ready ? 'ok' : 'warning', c.ready ? 'ready' : (c.reason ?? 'not ready')), c.notAfter ? fmtDur(c.notAfter - Date.now()) : '—'])), { warn: d.certificates.filter((c) => !c.ready).length })
    : '';
  const pvcBlock = block(
    'Volumes (PVCs)',
    d.pvcs.length,
    rowsTbl(
      ['Name', 'Size', 'Used', 'Class', 'Used by'],
      d.pvcs.map((v) => [tdName(h('button', { class: 'link mono', onclick: () => openDrawer('pvc', v.key) }, v.name)), v.capacity ? fmtBytes(v.capacity, 0) : '—', v.usedPct != null ? cellBar(`${Math.round(v.usedPct)}%`, v.usedPct / 100, v.usedPct >= 85 ? '--warning' : '--series-1') : '—', `${v.class ?? '—'}${v.node ? ' · local' : ''}`, v.users.map((k) => midTrunc(k.split('/')[2], 30)).join(', ') || none('not mounted')]),
    ),
    { warn: d.pvcs.filter((v) => v.phase !== 'Bound' || v.usedPct >= 85).length },
  );
  const cfgBlock = block(
    'Secrets & ConfigMaps',
    d.config.length,
    rowsTbl(['Kind', 'Name', 'Used by', 'Source'], d.config.map((o) => [o.kind, tdName(o.name), `${o.users} workload${o.users === 1 ? '' : 's'}`, o.source ? toneEl(o.source.ready === false ? 'warning' : 'ok', o.source.kind) : none('—')])),
    { note: 'referenced by workloads; names only, never read', warn: d.config.filter((o) => o.source?.ready === false).length },
  );
  const esBlock = d.externalSecrets.length
    ? block('External secrets', d.externalSecrets.length, rowsTbl(['Kind', 'Name', 'Target ← store', 'State'], d.externalSecrets.map((e) => [e.kind, tdName(e.name), [e.target, e.store].filter(Boolean).join(' ← '), e.ready == null ? none('—') : toneEl(e.ready ? 'ok' : 'warning', e.ready ? 'synced' : (e.reason ?? 'not ready'))])), { warn: d.externalSecrets.filter((e) => e.ready === false).length })
    : '';
  const polRows = [
    ...d.hpas.map((x) => ['HPA', x.name, toneEl(x.tone, x.problem ?? `${x.current ?? '?'} (min ${x.min}, max ${x.max})`), x.target.split('/').slice(-1)[0]]),
    ...d.pdbs.map((x) => ['PDB', x.name, toneEl(x.tone, x.blocks ? 'blocks node drain' : `${x.allowed} disruption(s) allowed`), x.rule]),
    ...d.netpols.map((x) => ['NetworkPolicy', x.name, x.types.join(' + '), x.podSelector]),
    ...d.monitors.map((x) => [x.kind, x.name, toneEl('ok', 'scrapes'), '']),
  ];
  const polBlock = block('Policies & monitoring', polRows.length, rowsTbl(['Kind', 'Name', 'State', 'Target'], polRows.map(([k, n, st, t]) => [k, tdName(n), st, h('span', { class: 'mono' }, t)])), {
    note: [d.netpolsKnown && !d.netpols.length ? 'no NetworkPolicy: all traffic allowed' : '', !d.pdbs.length ? 'no PDB' : ''].filter(Boolean).join(' · '),
    warn: d.pdbs.filter((x) => x.blocks).length + d.hpas.filter((x) => x.problem).length,
  });
  const accRows = [
    ...d.serviceAccounts.map((s) => ['ServiceAccount', s.name, [s.identity, s.automount ? '' : 'no token'].filter(Boolean).join(' · ')]),
    ...d.roles.map((r) => ['Role', r.name, `${r.rules} rule${r.rules === 1 ? '' : 's'}`]),
    ...d.roleBindings.map((b) => ['RoleBinding', b.name, `${b.role} → ${b.subjects.join(', ')}`]),
  ];
  const accBlock = block('Access', accRows.length, rowsTbl(['Kind', 'Name', 'Details'], accRows.map(([k, n, det]) => [k, tdName(n), det || none('—')])), { note: d.rbacKnown ? '' : 'roles not readable' });

  const quotaSec =
    d.quotas.length || d.limitRanges.length
      ? sec(
          'Quotas and limits',
          ...d.quotas.map((q) =>
            tbl(
              [`ResourceQuota ${q.name}`, 'Used', 'Hard'],
              q.rows.map((r) => h('tr', {}, h('td', { class: 'mono small' }, r.key), h('td', { class: 'small' }, r.pct != null ? cellBar(String(r.used), r.pct, r.pct >= 0.9 ? '--critical' : r.pct >= 0.75 ? '--warning' : '--series-1') : String(r.used)), h('td', { class: 'small mono' }, String(r.hard)))),
            ),
          ),
          ...d.limitRanges.map((l) => h('div', { class: 'small' }, h('b', {}, `LimitRange ${l.name}: `), h('span', { class: 'mono' }, l.rows.join(' · ') || '—'))),
        )
      : '';

  const u = d.usage;
  const psa = Object.entries(d.podSecurity);
  return h(
    'div',
    {},
    h('div', { class: 'dr-tags' }, h('span', { class: 'tag' }, 'Namespace'), toneEl(d.phase === 'Active' ? 'ok' : 'warning', d.phase ?? '?'), ...psa.map(([k, v]) => h('span', { class: 'tag', title: 'Pod Security Admission' }, `PSA ${k}: ${v}`)), d.issues.length ? h('span', { class: 'tag warn' }, `${d.issues.length} issue${d.issues.length === 1 ? '' : 's'}`) : '', d.inventory?.badCustom ? h('span', { class: 'tag warn', title: 'custom resources whose READY / HEALTH / STATUS column is not ok — see All objects' }, `${d.inventory.badCustom} custom not ok`) : ''),
    kvs([
      ['Age', d.ageMs != null ? fmtDur(d.ageMs) : '—'],
      ['Objects', `${d.workloads.length} workloads · ${d.pods.length} pods · ${d.services.length} services · ${d.ingresses.length} ingresses · ${d.pvcs.length} PVCs`],
      u && ['CPU', `${fmtCores(u.cpuUsage)} used · ${fmtCores(u.cpuReq)} requested`],
      u && ['Memory', `${fmtBytes(u.memUsage, 0)} used · ${fmtBytes(u.memReq, 0)} requested`],
      ['Warning events, 1h', String(d.warnings1h), d.warnings1h > 0],
    ]),
    Object.keys(d.labels).length ? h('div', { class: 'ns-labels' }, Object.entries(d.labels).map(([k, v]) => h('span', { class: 'tag mono' }, `${k}=${v}`))) : '',
    d.issues.length ? sec('Attention', h('ul', { class: 'dr-list' }, d.issues.map((i) => h('li', {}, h('span', { class: `dot tone-${i.severity}` }), h('span', {}, i.ref && DRAWER_KINDS[i.ref.kind] ? h('button', { class: 'link', onclick: () => openDrawer(i.ref.kind, i.ref.key) }, i.title) : i.title))))) : '',
    sec('Objects', wlBlock, podBlock, svcBlock, ingBlock, certBlock, pvcBlock, cfgBlock, esBlock, polBlock, accBlock, empty.length ? h('p', { class: 'muted small', style: { margin: '6px 0 0' } }, `None: ${empty.join(' · ')}`) : ''),
    quotaSec,
    inventorySec(d.inventory),
    d.recentWarnings.length
      ? sec('Warning events, 24h', tbl(['When', 'Object', 'Reason', 'Message'], d.recentWarnings.map((e) => h('tr', {}, h('td', { class: 'small nowrap' }, ago(e.last)), h('td', { class: 'mono small' }, `${e.kind} ${midTrunc(e.name, 36)}`), h('td', { class: 'small' }, `${e.reason}${e.count > 1 ? ` ×${e.count}` : ''}`), h('td', { class: 'small' }, e.message)))))
      : '',
    chartsSec(d),
  );
}

// ================================ pods ================================
function viewPods(d) {
  const f = state.pod;
  const q = f.q.trim().toLowerCase();
  const set = (patch) => {
    state.pod = { ...state.pod, ...patch };
    store.set('podFilters', state.pod);
    state.podShown = PAGE;
    render();
  };
  const problem = (p) => p.tone === 'critical' || p.tone === 'warning' || p.restarts1h > 0 || (p.memVsLimit && p.memVsLimit.value >= 0.9);
  const nsList = [...new Set(d.pods.map((p) => p.namespace))].sort();
  const nodeList = d.nodes.map((n) => n.name);
  keepKnown(f, { ns: nsList, node: nodeList });
  let rows = d.pods.filter(
    (p) =>
      (f.system || !p.system || p.namespace === f.ns) &&
      (!f.ns || p.namespace === f.ns) &&
      (!f.node || p.node === f.node) &&
      (!f.problems || problem(p)) &&
      (!f.nolimit || (!p.terminal && p.noMemLimit.length)) &&
      (!q || `${p.namespace}/${p.name} ${p.workload.name} ${p.status} ${p.images.join(' ')}`.toLowerCase().includes(q)),
  );
  const ord = { critical: 0, warning: 1, info: 2, none: 3, ok: 4 };
  rows = rows.sort(
    sorter(state.podSort, {
      ns: (p) => `${p.namespace}/${p.name}`,
      status: (p) => ord[p.tone] ?? 5,
      cpu: (p) => p.cpu.usage,
      mem: (p) => p.mem.usage,
      memLim: (p) => (p.mem.usage != null && p.mem.limit ? p.mem.usage / p.mem.limit : null),
      age: (p) => p.ageMs,
    }),
  );
  const onSort = (k) => {
    state.podSort = toggleSort(k, state.podSort, 'podSort', k === 'ns' || k === 'node' ? 1 : -1);
    render();
  };
  const cols = [
    { label: 'Pod', key: 'ns' },
    { label: 'Status', key: 'status' },
    { label: 'Ready', key: 'ready', r: true },
    { label: 'Restarts', key: 'restarts', r: true, title: 'total (last hour)' },
    { label: 'Node', key: 'node' },
    { label: 'CPU used / req / lim', key: 'cpu', r: true },
    { label: 'Mem used / req / lim', key: 'mem', r: true },
    { label: 'QoS', key: 'qos' },
    { label: 'Age', key: 'age', r: true },
  ];
  const shown = rows.slice(0, state.podShown);
  const statusDetail = (p) => {
    const bits = [];
    if (p.schedulingMessage) bits.push(p.schedulingMessage);
    else if (p.waitingMessage && p.tone !== 'ok') bits.push(p.waitingMessage);
    // An old exit (e.g. "Unknown (255)" left by a node reboot) is noise on a healthy pod.
    if (p.lastTermination?.at && (Date.now() - p.lastTermination.at < 3600_000 || p.tone === 'critical' || p.tone === 'warning')) bits.push(`last exit ${p.lastTermination.reason ?? '?'} (${p.lastTermination.exitCode ?? '?'}) ${ago(p.lastTermination.at)}`);
    if (p.memVsLimit && p.memVsLimit.value >= 0.8) bits.push(`memory ${Math.round(p.memVsLimit.value * 100)}% of limit`);
    if (p.throttling && p.throttling.value >= 0.25) bits.push(`CPU throttled ${Math.round(p.throttling.value * 100)}%`);
    return bits.length ? h('small', {}, bits.join(' · ')) : '';
  };
  const filtersActive = f.node || f.nolimit;
  return h(
    'section',
    {},
    h(
      'div',
      { class: 'filters' },
      searchInput(f.q, (v) => set({ q: v })),
      select(f.ns, [['', 'all namespaces'], ...nsList.map((n) => [n, n])], (v) => set({ ns: v }), 'Namespace'),
      select(f.node, [['', 'all nodes'], ...nodeList.map((n) => [n, n])], (v) => set({ node: v }), 'Node'),
      check('only problems', f.problems, (v) => set({ problems: v })),
      check('no memory limit', f.nolimit, (v) => set({ nolimit: v })),
      check('show kube-system', f.system, (v) => set({ system: v })),
      filtersActive || f.q || f.ns || f.problems ? h('button', { class: 'link', onclick: () => set({ q: '', ns: '', node: '', problems: false, nolimit: false }) }, 'clear filters') : '',
    ),
    secHead('Pods', `${rows.length} of ${d.pods.length}${f.node ? ` on ${f.node}` : ''}${f.nolimit ? ' without a memory limit' : ''}`),
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        {},
        sortable(cols, state.podSort, onSort),
        h(
          'tbody',
          {},
          shown.map((p) =>
            h(
              'tr',
              {
                class: `row-click ${p.tone === 'critical' ? 'bad' : p.tone === 'warning' ? 'warn' : p.terminal ? 'dim' : ''} ${state.drawer?.kind === 'pod' && state.drawer.key === `${p.namespace}/${p.name}` ? 'sel' : ''}`,
                // The whole row opens the pod (links inside it keep their own target).
                onclick: (e) => {
                  if (e.target.closest('a, button') || window.getSelection()?.toString()) return;
                  openDrawer('pod', `${p.namespace}/${p.name}`);
                  render();
                },
              },
              h('td', { class: 'name' }, linkTo('pod', `${p.namespace}/${p.name}`, p.name), h('small', {}, `${p.namespace} · ${p.workload.kind === 'Pod' ? 'bare pod' : `${p.workload.kind.toLowerCase()} ${p.workload.name}`}`)),
              h('td', { class: 'status-cell' }, toneEl(p.tone, p.status), statusDetail(p)),
              h('td', { class: 'r' }, p.ready),
              h('td', { class: 'r nowrap' }, p.restarts ? String(p.restarts) : h('span', { class: 'muted' }, '0'), p.restarts1h ? h('b', { title: 'in the last hour' }, ` (+${p.restarts1h})`) : ''),
              h('td', { class: 'nowrap' }, p.node ? linkTo('node', p.node, p.node) : h('span', { class: 'muted' }, '—')),
              h('td', { class: 'r' }, resCell(p.cpu, fmtCores)),
              h('td', { class: 'r' }, resCell(p.mem, (v) => fmtBytes(v, 0))),
              h('td', { class: 'nowrap muted' }, p.qos ?? '—'),
              h('td', { class: 'r nowrap' }, fmtDur(p.ageMs)),
            ),
          ),
        ),
      ),
      rows.length > shown.length ? h('div', { class: 'more' }, h('button', { class: 'link', onclick: () => { state.podShown += PAGE; render(); } }, `show ${Math.min(PAGE, rows.length - shown.length)} more of ${rows.length - shown.length}`)) : '',
      rows.length ? '' : h('p', { class: 'empty' }, 'No pods match.'),
    ),
  );
}

// ================================ events ================================
function viewEvents(d) {
  const f = state.ev;
  const q = f.q.trim().toLowerCase();
  const set = (patch) => {
    state.ev = { ...state.ev, ...patch };
    store.set('evFilters', state.ev);
    state.evShown = PAGE;
    render();
  };
  const nsList = [...new Set(d.events.map((e) => e.namespace))].filter(Boolean).sort();
  keepKnown(f, { ns: nsList });
  const rows = d.events.filter((e) => (f.all || e.type === 'Warning') && (!f.ns || e.namespace === f.ns) && (!q || `${e.reason} ${e.namespace}/${e.name} ${e.kind} ${e.message}`.toLowerCase().includes(q)));
  // Reasons summary (top 8) for the current filter.
  const reasons = {};
  for (const e of rows) reasons[e.reason] = (reasons[e.reason] ?? 0) + e.count;
  const top = Object.entries(reasons)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8);
  const shown = rows.slice(0, state.evShown);
  const warnings = d.events.filter((e) => e.type === 'Warning').length;
  return h(
    'section',
    {},
    h(
      'div',
      { class: 'filters' },
      searchInput(f.q, (v) => set({ q: v })),
      select(f.ns, [['', 'all namespaces'], ...nsList.map((n) => [n, n])], (v) => set({ ns: v }), 'Namespace'),
      check('include Normal events', f.all, (v) => set({ all: v })),
    ),
    secHead('Events', `${rows.length} shown · ${warnings} warnings of ${d.events.length} kept · the API server keeps events for 1h, the dashboard for ${d.eventsHistoryHours}h`),
    top.length ? h('div', { class: 'panel health-ok', style: { marginBottom: '12px' } }, top.map(([r, n]) => h('button', { class: 'link', onclick: () => set({ q: r }) }, `${r} ×${n}`))) : '',
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        {},
        h('thead', {}, h('tr', {}, ['Last seen', 'Type', 'Reason', 'Object', 'Message', 'Count', 'First seen'].map((c, i) => h('th', { class: i === 5 ? 'r' : '' }, c)))),
        h(
          'tbody',
          {},
          shown.map((e) =>
            h(
              'tr',
              { class: e.type === 'Warning' ? 'warn' : '' },
              h('td', { class: 'nowrap', title: e.last ? new Date(e.last).toLocaleString() : '' }, ago(e.last)),
              h('td', {}, toneEl(e.type === 'Warning' ? 'warning' : 'info', e.type)),
              h('td', { class: 'nowrap' }, h('b', {}, e.reason)),
              h('td', { class: 'name' }, eventObject(d, e), h('small', {}, `${e.kind}${e.namespace ? ` · ${e.namespace}` : ''}${e.source ? ` · ${e.source}` : ''}`)),
              h('td', { class: 'msg' }, e.message),
              h('td', { class: 'r' }, String(e.count)),
              h('td', { class: 'nowrap muted', title: e.first ? new Date(e.first).toLocaleString() : '' }, fmtTime(e.first)),
            ),
          ),
        ),
      ),
      rows.length > shown.length ? h('div', { class: 'more' }, h('button', { class: 'link', onclick: () => { state.evShown += PAGE; render(); } }, `show more (${rows.length - shown.length} left)`)) : '',
      rows.length ? '' : h('p', { class: 'empty' }, f.all ? 'No events match.' : 'No warning events — tick “include Normal events” to see the rest.'),
    ),
  );
}

function eventObject(d, e) {
  if (e.kind === 'Pod' && d.pods.some((p) => p.namespace === e.namespace && p.name === e.name)) return linkTo('pod', `${e.namespace}/${e.name}`, e.name);
  if (e.kind === 'Node' && d.nodes.some((n) => n.name === e.name)) return linkTo('node', e.name, e.name);
  if (d.workloads.some((w) => w.kind === e.kind && w.namespace === e.namespace && w.name === e.name)) return linkTo('workload', `${e.kind}/${e.namespace}/${e.name}`, e.name);
  return e.name;
}


// ================================ network ================================
function viewNetwork(d) {
  const n = d.network;
  if (!n) return h('p', { class: 'empty' }, 'No network data yet.');
  const f = state.net;
  const q = f.q.trim().toLowerCase();
  const set = (patch) => {
    state.net = { ...state.net, ...patch };
    store.set('netFilters', state.net);
    render();
  };
  const focusHost = (host) => {
    state.net = { ...state.net, q: host };
    store.set('netFilters', state.net);
    render(); // the map and the tables below narrow down to this host
  };
  const issues = d.issues.filter((i) => i.source === 'network');
  const hostOf = new Map(n.hosts.map((x) => [x.host, x]));
  const daysLeft = (ms) => (ms == null ? null : Math.round((ms - Date.now()) / 86400_000));

  // ---- map ----
  const wrap = h('div', { class: 'panel nm-panel' });
  requestAnimationFrame(() => {
    const width = wrap.getBoundingClientRect().width - 32;
    wrap.replaceChildren(
      networkMap(n, d, {
        width,
        showInternal: f.internal,
        namespace: f.ns,
        q: f.q,
        onlyProblems: f.problems,
        onOpen: (kind, key) => openDrawer(kind, key),
        onHost: (host) => focusHost(host),
        fmt: { cores: fmtCores, bytes: (v) => fmtBytes(v, 0) },
        traffic: state.netCharts?.map ?? null,
      }),
    );
  });
  const exposed = n.services.filter((s) => s.ingresses.length).length;
  // Namespaces that have ingress routes or services.
  const netNs = [...new Set([...n.ingresses.map((r) => r.namespace), ...n.services.map((s) => s.namespace)])].sort();
  const filtered = Boolean(f.ns || f.q || f.problems);
  // One filter bar for the whole tab: map, attention and every table except Load balancers.
  const filterBar = h(
    'div',
    { class: 'filters net-filterbar' },
    searchInput(f.q, (v) => set({ q: v })),
    select(netNs.includes(f.ns) ? f.ns : '', [['', 'all namespaces'], ...netNs.map((x) => [x, x])], (v) => set({ ns: v }), 'Namespace'),
    check('only problems', f.problems, (v) => set({ problems: v })),
    check('show internal services', f.internal, (v) => set({ internal: v })),
    filtered ? h('button', { class: 'link', onclick: () => set({ q: '', ns: '', problems: false }) }, 'clear filters') : '',
    h('span', { class: 'muted', style: { fontSize: '12px' } }, 'filters the map and the tables; load balancers are cluster-wide'),
  );
  const mapSec = h(
    'section',
    {},
    secHead(
      'Map',
      `${n.hosts.length} hosts · ${n.lbs.length} load balancers · ${n.controllers.length} ingress controllers · ${exposed} exposed of ${n.services.length} services${n.dnsEnabled ? '' : ' · DNS lookups off: hosts are placed by ingress status'}`,
    ),
    mapTrafficNote(state.netCharts, d),
    wrap,
    h(
      'div',
      { class: 'legend nm-legend' },
      h('span', {}, h('i', { style: { '--c': 'var(--ink-3)' } }), 'route'),
      h('span', {}, h('i', { class: 'dash', style: { '--c': 'var(--ink-3)' } }), 'placed by ingress status (no DNS answer)'),
      h('span', {}, h('i', { class: 'dot', style: { '--c': 'var(--critical)' } }), 'stale ingress status: the address a host still advertises'),
      h('span', {}, h('i', { style: { '--c': 'var(--critical)' } }), 'backend down'),
      h('span', { class: 'muted' }, 'hover a box to trace its routes · click any box for details (a host opens its ingress) · narrow the map with the filter bar'),
    ),
  );

  // ---- load balancers ----
  const lbSec = h(
    'section',
    { class: 'net-global' },
    h('div', { class: 'net-global-tag' }, 'Cluster-wide · not filtered'),
    secHead('Load balancers', `the entry points every host and namespace shares · Services of type LoadBalancer${n.ingressClasses.length ? ` · ingress classes: ${n.ingressClasses.map((c) => `${c.name} (${c.controller})`).join(', ')}` : ''}`),
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        {},
        h('thead', {}, h('tr', {}, ['Service', 'Cloud LB', 'Addresses', 'Ports', 'Ready endpoints', 'Behind it', 'Hosts (DNS)'].map((c) => h('th', {}, c)))),
        h(
          'tbody',
          {},
          n.lbs.map((l) =>
            h(
              'tr',
              { class: `row-click ${l.endpoints.ready === 0 ? 'warn' : ''} ${state.drawer?.kind === 'service' && state.drawer.key === l.key ? 'sel' : ''}`, title: 'Click for details', onclick: (e) => { if (!e.target.closest('button, a')) openDrawer('service', l.key); } },
              h('td', { class: 'name' }, linkTo('service', l.key, l.name), h('small', {}, l.namespace)),
              h('td', { class: 'small' }, l.lb?.name ? [h('b', {}, l.lb.name), h('br'), h('span', { class: 'muted' }, [l.lb.provider, l.lb.type, l.lb.location, l.lb.proxyProtocol ? 'PROXY protocol' : null, l.lb.privateIP ? 'private IP to nodes' : null].filter(Boolean).join(' · '))] : '—'),
              h('td', { class: 'mono small' }, l.externalIPs.map((ip) => h('div', {}, ip))),
              h('td', { class: 'mono small nowrap' }, l.ports.map((p) => h('div', {}, `${p.port} → ${p.nodePort ?? p.targetPort}`))),
              h('td', {}, toneEl(l.endpoints.ready ? 'ok' : 'warning', `${l.endpoints.ready}/${l.endpoints.total}`), l.endpoints.nodes.length ? h('small', { class: 'muted', style: { display: 'block' } }, l.endpoints.nodes.join(', ')) : '', h('small', { class: 'muted', style: { display: 'block' } }, `policy ${l.trafficPolicy ?? 'Cluster'}`)),
              h('td', { class: 'nowrap' }, l.controllers.length ? l.controllers.map((c) => h('div', {}, linkTo('workload', c, `${c.split('/')[0].toLowerCase()} ${c.split('/')[2]}`))) : h('span', { class: 'muted' }, 'nothing')),
              h('td', { class: 'small' }, l.hosts.length ? `${l.hosts.length}: ${l.hosts.slice(0, 3).join(', ')}${l.hosts.length > 3 ? ', …' : ''}` : h('span', { class: 'muted' }, l.statusOf ? `none — but ${l.statusOf} still listed in ingress status` : 'none')),
            ),
          ),
        ),
      ),
      n.lbs.length ? '' : h('p', { class: 'empty' }, 'No Services of type LoadBalancer.'),
    ),
  );

  // ---- routes ----
  const inNs = (ns) => !f.ns || ns === f.ns;
  const tlsBad = (ho) => {
    const p = ho?.served;
    if (!p) return false;
    const left = p.ok && p.notAfter ? daysLeft(p.notAfter) : null;
    return !p.ok || !p.hostnameOk || !p.chainOk || (left != null && left < (d.certWarnDays ?? 14));
  };
  const routeBad = (r) => !['ok', 'external', 'resource'].includes(r.backendState) || (r.tls && tlsBad(hostOf.get(r.host ?? '*')));
  const matched = n.ingresses.filter((r) => (inNs(r.namespace) || (r.service && inNs(r.service.split('/')[0]))) && (!q || `${r.host} ${r.path} ${r.service} ${r.key} ${r.class}`.toLowerCase().includes(q)) && (!f.problems || routeBad(r)));
  // Paths of one host that go to the same backend with the same access are one
  // row (e.g. a metrics gateway with an ingress per tenant: /insert/0, /insert/13, …).
  const access = (r) => (r.allowList ? `allow:${r.allowList}` : r.auth ? 'auth' : r.middlewares ? `mw:${r.middlewares}` : 'open');
  const groups = new Map();
  for (const r of matched) {
    const k = [r.host, r.service, r.port, r.backendState, r.tls, access(r), r.class].join('|');
    if (!groups.has(k)) groups.set(k, { ...r, paths: [], ingressKeys: new Set() });
    const g = groups.get(k);
    g.paths.push(r.path);
    g.ingressKeys.add(r.key);
  }
  const rows = [...groups.values()];
  const stateTone = { ok: 'ok', external: 'info', down: 'critical', missing: 'critical', badport: 'critical', none: 'warning', resource: 'info' };
  const stateText = { ok: 'ok', external: 'ExternalName', down: 'no ready endpoints', missing: 'Service missing', badport: 'port not on Service', none: 'no backend', resource: 'resource backend' };
  const routeSec = h(
    'section',
    { id: 'net-routes' },
    secHead('Routes', `${matched.length} of ${n.ingresses.length} ingress paths${rows.length < matched.length ? `, ${rows.length} rows: paths with the same backend and access are grouped` : ''}`),
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        {},
        h('thead', {}, h('tr', {}, ['Host / path', 'Backend', 'TLS', 'Access', 'DNS', 'Ingress'].map((c) => h('th', {}, c)))),
        h(
          'tbody',
          {},
          rows.map((r) => {
            const ho = hostOf.get(r.host ?? '*');
            const left = daysLeft(ho?.cert?.notAfter);
            const svcKey = r.service;
            const svc = n.services.find((s) => s.key === svcKey);
            const ingKeys = [...r.ingressKeys];
            const sel = state.drawer?.kind === 'ingress' && ingKeys.includes(state.drawer.key);
            return h(
              'tr',
              { class: `row-click ${stateTone[r.backendState] === 'critical' ? 'bad' : ''} ${sel ? 'sel' : ''}`, title: 'Click for the ingress details', onclick: (e) => { if (!e.target.closest('button, a, summary')) openDrawer('ingress', ingKeys[0]); } },
              h(
                'td',
                { class: 'name' },
                h('button', { class: 'link mono', onclick: () => set({ q: r.host ?? '' }) }, r.host ?? '*'),
                r.paths.length > 1
                  ? h('small', { title: r.paths.join('\n') }, `${r.paths.length} paths: ${r.paths.slice(0, 3).join(', ')}, …`)
                  : h('small', {}, `${r.path}${r.pathType && r.pathType !== 'Prefix' ? ` (${r.pathType})` : ''}`),
              ),
              h(
                'td',
                {},
                r.service && svc ? linkTo('service', r.service, `${r.service.split('/')[1]}${r.port != null ? `:${r.port}` : ''}`, 'link mono small') : h('span', { class: 'mono small' }, `${r.service ? r.service.split('/')[1] : '—'}${r.port != null ? `:${r.port}` : ''}`),
                h('div', {}, toneEl(stateTone[r.backendState] ?? 'none', `${stateText[r.backendState] ?? r.backendState}${r.total != null ? ` · ${r.ready}/${r.total}` : ''}`)),
                svc?.workloads.length ? svc.workloads.map((w) => h('div', {}, linkTo('workload', w, w.split('/')[2]))) : '',
              ),
              h('td', { class: 'small' }, r.tls ? servedCell(ho, left) : h('span', { class: 'muted' }, 'none')),
              h('td', { class: 'small' }, r.allowList ? h('span', { title: r.allowList }, `allow-list (${r.allowList.split(',').length})`) : r.auth ? 'auth' : r.middlewares ? h('span', { title: r.middlewares }, 'middlewares') : h('span', { class: 'muted' }, 'open')),
              h('td', { class: 'small mono' }, ho?.dns ? (ho.dns.error ? h('span', { style: { color: 'var(--critical)' } }, ho.dns.error) : ho.dns.ips.join(', ')) : '—', ho?.lb ? h('small', { class: 'muted', style: { display: 'block', fontFamily: 'var(--font)' } }, `→ ${ho.lb.split('/')[1]}${ho.via === 'status' ? ' (by status)' : ''}`) : ''),
              h('td', { class: 'small' }, ingKeys.length > 1 ? h('details', {}, h('summary', {}, `${ingKeys.length} ingresses`), ingKeys.map((k) => h('div', {}, linkTo('ingress', k, k.split('/')[1], 'link small')))) : linkTo('ingress', ingKeys[0], r.name, 'link small'), h('small', { class: 'muted', style: { display: 'block' } }, `${r.namespace}${r.class ? ` · ${r.class}` : ''}`)),
            );
          }),
        ),
      ),
      rows.length ? '' : h('p', { class: 'empty' }, 'No ingress paths match.'),
    ),
  );

  // ---- services ----
  const svcs = n.services
    .filter((s) => inNs(s.namespace) && (f.internal || s.ingresses.length || s.type !== 'ClusterIP' || q || f.ns || f.problems) && (!q || `${s.key} ${s.type} ${s.workloads.join(' ')}`.toLowerCase().includes(q)) && (!f.problems || (s.selector && s.endpoints.ready < s.endpoints.total) || (s.selector && !s.endpoints.total)))
    .sort((a, b) => a.key.localeCompare(b.key));
  const svcSec = h(
    'section',
    {},
    secHead('Services', `${svcs.length} shown of ${n.services.length}${f.internal || q ? '' : ' · exposed and non-ClusterIP only; tick “show internal services” for all'}`),
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        {},
        h('thead', {}, h('tr', {}, ['Service', 'Type', 'Cluster IP', 'Ports', 'Endpoints', 'Workloads', 'Ingress'].map((c) => h('th', {}, c)))),
        h(
          'tbody',
          {},
          svcs.map((s) =>
            h(
              'tr',
              { class: `row-click ${s.selector && s.endpoints.ready === 0 ? 'warn' : ''} ${state.drawer?.kind === 'service' && state.drawer.key === s.key ? 'sel' : ''}`, title: 'Click for details', onclick: (e) => { if (!e.target.closest('button, a')) openDrawer('service', s.key); } },
              h('td', { class: 'name' }, linkTo('service', s.key, s.name), h('small', {}, s.namespace)),
              h('td', { class: 'small' }, s.type, s.headless ? h('small', { class: 'muted', style: { display: 'block' } }, 'headless') : ''),
              h('td', { class: 'mono small' }, s.clusterIP ?? '—'),
              h('td', { class: 'mono small' }, s.ports.map((p) => h('div', {}, `${p.port}→${p.targetPort}${p.protocol !== 'TCP' ? `/${p.protocol}` : ''}${p.name ? ` ${p.name}` : ''}`))),
              h('td', {}, s.selector ? toneEl(s.endpoints.ready ? (s.endpoints.ready < s.endpoints.total ? 'warning' : 'ok') : 'critical', `${s.endpoints.ready}/${s.endpoints.total}`) : h('span', { class: 'muted small' }, 'no selector')),
              h('td', {}, s.workloads.length ? s.workloads.map((w) => h('div', {}, linkTo('workload', w, `${w.split('/')[0].toLowerCase()} ${w.split('/')[2]}`))) : h('span', { class: 'muted' }, '—')),
              h('td', { class: 'small' }, s.ingresses.length ? [...new Set(s.ingresses)].map((i) => h('div', {}, linkTo('ingress', i, i, 'link small'))) : h('span', { class: 'muted' }, '—')),
            ),
          ),
        ),
      ),
    ),
  );

  // ---- TLS: what clients get, per host ----
  const tlsHosts = n.hosts.filter((x) => x.tls && x.host !== '*' && (!f.ns || x.ingresses.some((k) => k.split('/')[0] === f.ns)) && (!q || x.host.toLowerCase().includes(q)) && (!f.problems || tlsBad(x)));
  const srcText = (x) =>
    !x.tlsSource
      ? '—'
      : x.tlsSource.kind === 'cert-manager'
        ? h('span', {}, 'cert-manager ', h('span', { class: 'mono' }, x.tlsSource.key.split('/')[1]))
        : x.tlsSource.kind === 'akv2k8s'
          ? h('span', { title: `akv2k8s syncs Key Vault ${x.tlsSource.vault}, object ${x.tlsSource.object}, into Secret ${x.tlsSecret}` }, 'Key Vault ', h('span', { class: 'mono' }, `${x.tlsSource.vault}/${x.tlsSource.object}`), x.tlsSource.synced ? h('small', { class: 'muted', style: { display: 'block' } }, `synced ${ago(x.tlsSource.synced)}`) : '')
          : x.tlsSource.kind === 'secret'
            ? h('span', { title: 'a Secret no cert-manager Certificate or akv2k8s entry manages: uploaded by hand or by another tool' }, 'Secret ', h('span', { class: 'mono' }, x.tlsSecret.split('/')[1]), h('small', { class: 'muted', style: { display: 'block' } }, 'not managed by cert-manager / akv2k8s'))
            : h('span', { class: 'muted' }, 'controller default');
  const servedSec = h(
    'section',
    {},
    secHead(
      'TLS: what clients get',
      n.tlsEnabled
        ? `${tlsHosts.length} hosts · handshake through this cluster's load balancer with the host as SNI, every ${fmtDur((d.tlsPollSeconds ?? 900) * 1000)} — covers certificates from any source${n.akv ? ' · sources: cert-manager, akv2k8s (Key Vault), Secrets' : ''}`
        : 'TLS checks are off (TLS_PROBE=0) or have not run yet',
    ),
    tlsHosts.length
      ? h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            {},
            h('thead', {}, h('tr', {}, ['Host', 'Source', 'Served certificate', { label: 'Expires', r: true }, 'Checks'].map((c) => h('th', { class: c.r ? 'r' : '' }, c.label ?? c)))),
            h(
              'tbody',
              {},
              [...tlsHosts]
                .sort((a, b) => (a.served?.notAfter ?? Infinity) - (b.served?.notAfter ?? Infinity) || a.host.localeCompare(b.host))
                .map((x) => {
                  const p = x.served;
                  const left = p?.ok && p.notAfter ? daysLeft(p.notAfter) : null;
                  const bad = p && (!p.ok || !p.hostnameOk || !p.chainOk || (left != null && left <= 0));
                  const warn = left != null && left < (d.certWarnDays ?? 14);
                  return h(
                    'tr',
                    { class: bad ? 'bad' : warn ? 'warn' : '' },
                    h('td', { class: 'name' }, h('button', { class: 'link mono', onclick: () => set({ q: x.host }) }, x.host), h('small', {}, x.tlsSecret ?? '')),
                    h('td', { class: 'small' }, srcText(x)),
                    h('td', { class: 'small' }, p ? (p.ok ? [h('div', {}, p.issuer), h('div', { class: 'mono muted', title: p.san.join('\n') }, `CN ${p.subject ?? '—'}${p.san.length > 1 ? ` · +${p.san.length - 1} SAN` : ''}`)] : h('span', { style: { color: 'var(--critical)' } }, `no handshake: ${p.error}`)) : h('span', { class: 'muted' }, 'not checked yet')),
                    h('td', { class: 'r nowrap' }, left != null ? h('b', { style: left <= 0 || warn ? { color: left <= 0 ? 'var(--critical)' : 'var(--serious)' } : null }, left <= 0 ? `expired ${-left}d` : `${left}d`) : '—', p?.notAfter ? h('small', { class: 'muted', style: { display: 'block' } }, new Date(p.notAfter).toLocaleDateString()) : ''),
                    h(
                      'td',
                      { class: 'small' },
                      p?.ok
                        ? [
                            toneEl(p.hostnameOk ? 'ok' : 'critical', p.hostnameOk ? 'name ok' : 'NAME MISMATCH'),
                            ' ',
                            toneEl(p.chainOk ? 'ok' : 'critical', p.chainOk ? 'trusted' : (p.selfSigned ? 'SELF-SIGNED' : (p.chainError ?? 'untrusted'))),
                            h('small', { class: 'muted', style: { display: 'block' } }, `via ${p.ip} · ${p.ms} ms · ${ago(p.at)}`),
                          ]
                        : p
                          ? h('small', { class: 'muted' }, `via ${p.ip} · ${ago(p.at)}`)
                          : '',
                    ),
                  );
                }),
            ),
          ),
        )
      : h('p', { class: 'muted' }, 'No ingress host with TLS.'),
  );

  // ---- cert-manager certificates ----
  const certs = n.certificates.filter((c) => inNs(c.namespace) && (!q || `${c.namespace}/${c.name} ${c.dnsNames.join(' ')} ${c.issuer ?? ''}`.toLowerCase().includes(q)) && (!f.problems || !c.ready || (c.notAfter != null && daysLeft(c.notAfter) < 14)));
  const certSec = h(
    'section',
    {},
    secHead('cert-manager certificates', n.certManager ? `${certs.length} of ${n.certificates.length}` : 'cert-manager is not installed'),
    certs.length
      ? h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            {},
            h('thead', {}, h('tr', {}, ['Certificate', 'DNS names', 'Issuer', 'Status', { label: 'Expires', r: true }, 'Renewal'].map((c) => h('th', { class: c.r ? 'r' : '' }, c.label ?? c)))),
            h(
              'tbody',
              {},
              [...certs]
                .sort((a, b) => (a.notAfter ?? 0) - (b.notAfter ?? 0))
                .map((c) => {
                  const left = daysLeft(c.notAfter);
                  const tone = !c.ready ? 'critical' : left != null && left < 14 ? 'warning' : 'ok';
                  return h(
                    'tr',
                    { class: tone === 'critical' ? 'bad' : tone === 'warning' ? 'warn' : '' },
                    h('td', { class: 'name' }, c.name, h('small', {}, c.namespace)),
                    h('td', { class: 'mono small' }, c.dnsNames.map((x) => h('div', {}, x))),
                    h('td', { class: 'small' }, c.issuer ?? '—'),
                    h('td', {}, toneEl(tone, c.ready ? 'ready' : 'not ready'), c.reason ? h('small', { class: 'muted', style: { display: 'block' } }, c.reason) : ''),
                    h('td', { class: 'r nowrap' }, c.notAfter ? `${left}d` : '—', h('small', { class: 'muted', style: { display: 'block' } }, c.notAfter ? new Date(c.notAfter).toLocaleDateString() : '')),
                    h('td', { class: 'small nowrap' }, c.renewalTime ? (c.renewalTime < Date.now() ? h('span', { style: { color: 'var(--critical)' } }, `overdue ${ago(c.renewalTime)}`) : `in ${fmtDur(c.renewalTime - Date.now())}`) : '—'),
                  );
                }),
            ),
          ),
        )
      : '',
  );

  const shownIssues = issues.filter((i) => (!f.ns || `${i.title} ${i.detail ?? ''} ${i.ref?.key ?? ''}`.includes(`${f.ns}/`)) && (!q || `${i.title} ${i.detail ?? ''} ${i.ref?.key ?? ''}`.toLowerCase().includes(q)));
  return h('div', {}, netChartsSec(d), filterBar, mapSec, lbSec, routeSec, servedSec, certSec, svcSec, shownIssues.length ? issuesSection({ issues: shownIssues }, 'Network attention') : '');
}

// Routes table TLS cell: the served certificate when probed, else cert-manager's view.
function servedCell(ho, left) {
  const p = ho?.served;
  if (p?.ok && p.notAfter) {
    const days = Math.round((p.notAfter - Date.now()) / 86400_000);
    const tone = !p.hostnameOk || !p.chainOk || days <= 0 ? 'critical' : days < 14 ? 'warning' : 'ok';
    const text = !p.chainOk ? (p.selfSigned ? 'self-signed' : 'untrusted') : !p.hostnameOk ? 'name mismatch' : days <= 0 ? `expired ${-days}d` : `${days}d left`;
    return toneEl(tone, text);
  }
  if (p && !p.ok) return toneEl('warning', 'no handshake');
  if (ho?.cert) return toneEl(ho.cert.ready ? (left != null && left < 14 ? 'warning' : 'ok') : 'critical', ho.cert.ready ? `${left}d left` : 'not ready');
  return 'TLS';
}


// ================================ storage ================================
const fmtGrowth = (b) => (b == null ? '—' : `${b < 0 ? '−' : '+'}${fmtBytes(Math.abs(b), 1)}/d`);
const fmtDays = (d) => (d == null ? '—' : d > 365 ? '> 1y' : d < 1 ? '< 1d' : `${Math.round(d)}d`);
const pvcShort = (key) => key.split('/')[1];
// Claims of one StatefulSet differ at the end (…-master-0, …-master-1): keep the tail.
const pvcTail = (key, max = 30) => {
  const n = pvcShort(key);
  return n.length > max ? `…${n.slice(-(max - 1))}` : n;
};

function viewStorage(d) {
  const st = d.storage;
  if (!st) return h('p', { class: 'empty' }, 'No storage data yet.');
  const s = st.summary;
  const fullDays = d.storageFullDays ?? 14;
  const issues = d.issues.filter((i) => i.source === 'storage');
  const soon = s.soonest;
  const fastest = [...st.pvcs].filter((v) => v.growth7 != null).sort((a, b) => b.growth7 - a.growth7)[0];

  const tiles = h(
    'section',
    { class: 'tiles', 'aria-label': 'Storage totals' },
    tile({
      label: 'Volumes',
      value: `${s.phases.Bound ?? 0}/${s.pvcs}`,
      unit: 'bound',
      sub: [s.phases.Pending ? `${s.phases.Pending} pending` : null, s.phases.Lost ? `${s.phases.Lost} lost` : null, `${s.pvs} PVs`, s.pvPhases.Released ? `${s.pvPhases.Released} released` : null, s.pvPhases.Available ? `${s.pvPhases.Available} available` : null].filter(Boolean).join(' · '),
      tone: s.phases.Lost ? 'critical' : s.phases.Pending ? 'warning' : null,
    }),
    tile({ label: 'Requested', value: fmtBytes(s.requested, 1), sub: `across ${st.classes.length} storage classes` }),
    tile({
      label: 'Filesystems',
      value: s.promOn ? fmtBytes(s.fsUsed, 1) : '—',
      unit: s.promOn ? `of ${fmtBytes(s.fsSize, 0)}` : '',
      sub: s.promOn ? `${fmtPct(pct(s.fsUsed, s.fsSize))} used on the ${s.filesystems} filesystems behind the volumes` : 'needs Prometheus (kubelet volume stats)',
    }),
    tile({ label: 'Growth', value: s.promOn ? fmtGrowth(s.growth7) : '—', sub: fastest && fastest.growth7 > 0 ? `7-day trend · fastest ${pvcShort(fastest.key)} ${fmtGrowth(fastest.growth7)}` : '7-day trend' }),
    tile({
      label: 'Soonest full',
      value: soon ? fmtDays(soon.daysToFull) : '—',
      sub: soon ? `${pvcShort(soon.key)} at its 7-day trend` : 'nothing is growing',
      tone: soon && soon.daysToFull < 3 ? 'critical' : soon && soon.daysToFull < fullDays ? 'warning' : null,
      active: Boolean(soon && soon.daysToFull < fullDays),
      onclick: soon ? () => openDrawer('pvc', soon.key) : null,
    }),
  );

  // ---- map: node → filesystem → volume → workload ----
  const mapWrap = h('div', { class: 'panel nm-panel' });
  requestAnimationFrame(() => {
    const width = mapWrap.getBoundingClientRect().width - 32;
    mapWrap.replaceChildren(
      storageMap(st, d, {
        width,
        showAll: state.stAll,
        onOpen: (kind, key) => openDrawer(kind, key),
        warnPct: d.storagePvcWarn,
        fullDays,
        fmt: { bytes: (v) => fmtBytes(v, 0), growth: fmtGrowth, days: fmtDays, pct: fmtPct },
      }),
    );
  });
  const nodesWithPV = new Set(st.pvs.map((x) => x.node).filter(Boolean)).size;
  const disksSec = h(
    'section',
    {},
    secHead(
      'Map',
      `where the data lives: ${nodesWithPV ? `${nodesWithPV} node(s) hold local volumes` : 'network / CSI volumes only, none on node disks'} · hover to trace a volume to its workload`,
      h('span', { class: 'spacer' }),
      check('show all filesystems', state.stAll, (v) => {
        state.stAll = v;
        store.set('stAll', v);
        render();
      }),
    ),
    mapWrap,
    h(
      'div',
      { class: 'legend nm-legend' },
      h('span', {}, h('i', { class: 'sq', style: { '--c': 'var(--good)' } }), 'ok'),
      h('span', {}, h('i', { class: 'sq', style: { '--c': 'var(--warning)' } }), `≥ ${d.storagePvcWarn ?? 85}% full or full within ${fullDays}d`),
      h('span', {}, h('i', { class: 'sq', style: { '--c': 'var(--critical)' } }), '≥ 95% or within 3d'),
      h('span', { class: 'muted' }, `root = the node’s root filesystem · empty = a disk with no volume · shared×N = claims on one filesystem${state.stAll ? '' : ' · tick “show all filesystems” for disks without volumes'}`),
    ),
  );

  // ---- PVC table ----
  const sort = state.pvcSort;
  const onSort = (k) => {
    state.pvcSort = toggleSort(k, state.pvcSort, 'pvcSort', k === 'name' ? 1 : -1);
    render();
  };
  const rows = [...st.pvcs].sort(
    sorter(sort, {
      name: (v) => v.key,
      status: (v) => v.phase,
      fill: (v) => v.fs?.usedPct,
      free: (v) => v.fs?.avail,
      growth: (v) => v.growth7,
      full: (v) => (v.daysToFull == null ? null : -v.daysToFull),
      declared: (v) => v.pv?.capacity ?? v.requested,
    }),
  );
  const cols = [
    { label: 'Volume', key: 'name' },
    { label: 'Status', key: 'status' },
    { label: 'Class' },
    { label: 'Location' },
    { label: 'Declared', key: 'declared', r: true, title: 'PV capacity (requested)' },
    { label: 'Filesystem used', key: 'fill' },
    { label: 'Free', key: 'free', r: true },
    { label: 'Growth (7d / 24h)', key: 'growth', r: true },
    { label: 'Full in', key: 'full', r: true, title: 'at the 7-day trend' },
  ];
  const pvcSec = h(
    'section',
    {},
    secHead('Persistent volume claims', `${st.pvcs.length}${s.promOn ? '' : ' · fill and growth need Prometheus'}`),
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        {},
        sortable(cols, sort, onSort),
        h(
          'tbody',
          {},
          rows.map((v) => {
            const tone = v.phase === 'Lost' ? 'critical' : v.phase === 'Pending' ? 'warning' : v.phase === 'Bound' ? 'ok' : 'none';
            const fillTone = v.fs ? usageTone(v.fs.usedPct, d.storagePvcWarn ?? 85, 95) : 'none';
            return h(
              'tr',
              { class: tone === 'critical' || fillTone === 'critical' ? 'bad' : tone === 'warning' || fillTone === 'warning' || (v.daysToFull != null && v.daysToFull < fullDays) ? 'warn' : '' },
              h('td', { class: 'name' }, linkTo('pvc', v.key, v.name), h('small', {}, v.namespace, v.usedBy.length ? ' · ' : '', v.usedBy.length ? [...new Set(v.usedBy.map((u) => u.workload).filter(Boolean))].map((w) => linkTo('workload', w, w.split('/')[2], 'link')) : h('span', { class: 'muted' }, ' · not mounted'))),
              h('td', {}, toneEl(tone, v.phase)),
              h('td', { class: 'small' }, v.class ?? '—'),
              h('td', { class: 'small mono', title: v.pv?.source.full ?? null }, v.pv?.node ? [linkTo('node', v.pv.node, v.pv.node, 'link mono'), h('div', { class: 'muted' }, v.pv.source.detail)] : (v.pv?.source.detail ?? '—'), v.mount === '/' ? h('span', { class: 'tag warn', title: 'on the node’s root filesystem' }, 'root fs') : ''),
              h('td', { class: 'r nowrap' }, fmtBytes(v.pv?.capacity ?? v.capacity, 0), v.requested && v.pv?.capacity && v.requested !== v.pv.capacity ? h('small', { class: 'muted', style: { display: 'block' } }, `req ${fmtBytes(v.requested, 0)}`) : ''),
              h(
                'td',
                { class: 'st-fill' },
                v.fs ? [meter(v.fs.usedPct, { tone: fillTone }), h('small', {}, `${fmtBytes(v.fs.used, 0)} of ${fmtBytes(v.fs.size, 0)} · ${fmtPct(v.fs.usedPct)}`, v.sharedWith.length ? h('span', { class: 'tag', style: { marginLeft: '6px' }, title: `same filesystem as ${v.sharedWith.join(', ')}` }, `shared ×${v.sharedWith.length + 1}`) : '', v.exceedsDeclared ? h('span', { class: 'tag', style: { marginLeft: '6px' }, title: 'the filesystem holds more than the PV declares: the directory shares its disk' }, '> declared') : '')] : h('span', { class: 'muted' }, '—'),
              ),
              h('td', { class: 'r nowrap' }, v.fs ? fmtBytes(v.fs.avail, 0) : '—'),
              h('td', { class: 'r nowrap' }, fmtGrowth(v.growth7), h('small', { class: 'muted', style: { display: 'block' } }, fmtGrowth(v.growth24))),
              h('td', { class: 'r nowrap' }, v.daysToFull != null ? h('b', { style: v.daysToFull < fullDays ? { color: 'var(--critical)' } : null }, fmtDays(v.daysToFull)) : h('span', { class: 'muted' }, v.growth7 != null ? 'flat' : '—')),
            );
          }),
        ),
      ),
      st.pvcs.length ? '' : h('p', { class: 'empty' }, 'No PersistentVolumeClaims.'),
    ),
  );

  // ---- PVs ----
  const pvSec = h(
    'section',
    {},
    secHead('Persistent volumes', `${st.pvs.length}`),
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        {},
        h('thead', {}, h('tr', {}, ['PV', 'Status', { label: 'Capacity', r: true }, 'Class', 'Reclaim', 'Source', 'Node / filesystem', 'Claim', { label: 'Age', r: true }].map((c) => h('th', { class: c.r ? 'r' : '' }, c.label ?? c)))),
        h(
          'tbody',
          {},
          [...st.pvs]
            .sort((a, b) => (a.node ?? '').localeCompare(b.node ?? '') || a.name.localeCompare(b.name))
            .map((pv) =>
              h(
                'tr',
                { class: pv.phase === 'Failed' ? 'bad' : pv.phase === 'Released' ? 'warn' : '' },
                h('td', { class: 'name' }, pv.name),
                h('td', {}, toneEl(pv.phase === 'Bound' ? 'ok' : pv.phase === 'Failed' ? 'critical' : pv.phase === 'Released' ? 'warning' : 'info', pv.phase)),
                h('td', { class: 'r nowrap' }, fmtBytes(pv.capacity, 0)),
                h('td', { class: 'small' }, pv.class ?? '—'),
                h('td', { class: 'small' }, pv.reclaim ?? '—'),
                h('td', { class: 'small mono', title: pv.source.full ?? null }, `${pv.source.type}: ${pv.source.detail}`),
                h('td', { class: 'small mono' }, pv.node ? `${pv.node}${pv.mount ? ` · ${pv.mount}` : ''}` : '—'),
                h('td', { class: 'small' }, pv.claim ? linkTo('pvc', pv.claim, pv.claim, 'link mono') : h('span', { class: 'muted' }, 'none')),
                h('td', { class: 'r nowrap' }, fmtDur(pv.ageMs)),
              ),
            ),
        ),
      ),
    ),
  );

  // ---- classes ----
  const scSec = h(
    'section',
    {},
    secHead('Storage classes', `${st.classes.length}`),
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        {},
        h('thead', {}, h('tr', {}, ['Class', 'Provisioner', 'Reclaim', 'Binding', 'Expansion', { label: 'PVCs', r: true }, { label: 'PVs', r: true }, { label: 'Requested', r: true }].map((c) => h('th', { class: c.r ? 'r' : '' }, c.label ?? c)))),
        h(
          'tbody',
          {},
          st.classes.map((c) =>
            h(
              'tr',
              {},
              h('td', { class: 'name' }, c.name, c.default ? h('small', {}, 'default') : ''),
              h('td', { class: 'small mono' }, c.provisioner, c.provisioner === 'kubernetes.io/no-provisioner' ? h('small', { class: 'muted', style: { display: 'block', fontFamily: 'var(--font)' } }, 'static: PVs are created by hand') : ''),
              h('td', { class: 'small' }, c.reclaim),
              h('td', { class: 'small' }, c.binding),
              h('td', { class: 'small' }, c.expansion ? 'yes' : 'no'),
              h('td', { class: 'r' }, String(c.pvcs)),
              h('td', { class: 'r' }, String(c.pvs)),
              h('td', { class: 'r nowrap' }, fmtBytes(c.requested, 0)),
            ),
          ),
        ),
      ),
    ),
  );

  return h('div', {}, tiles, disksSec, pvcSec, pvSec, scSec, issues.length ? issuesSection({ issues }, 'Storage attention') : '');
}

// --- PVC drawer ---
function renderPvcDrawer(v) {
  const pv = v.pv;
  const tone = v.phase === 'Lost' ? 'critical' : v.phase === 'Pending' ? 'warning' : 'ok';
  const c = v.chart;
  const ranges = h(
    'div',
    { class: 'ranges' },
    ['1h', '6h', '24h', '7d'].map((r) =>
      h(
        'button',
        {
          class: 'range',
          'aria-pressed': String(r === state.drawerRange),
          onclick: () => {
            state.drawerRange = r;
            store.set('drawerRange', r);
            loadDrawer();
          },
        },
        r,
      ),
    ),
  );
  let chartEl;
  if (!c) chartEl = h('p', { class: 'dr-note' }, 'Needs Prometheus (PROM_URL).');
  else if (c.error) chartEl = h('div', { class: 'banner warn' }, `Prometheus: ${c.error}`);
  else if (!c.used.length) chartEl = h('p', { class: 'dr-note' }, 'No kubelet volume stats for this claim.');
  else {
    const series = [{ key: 'used', label: 'used', color: '--series-1', values: c.used }];
    if (c.capacity.length) series.push({ key: 'cap', label: 'filesystem size', color: '--critical', values: c.capacity });
    chartEl = h('div', { class: 'panel chart-panel' }, lineChart(series, { start: c.start, end: c.end, step: c.step, format: (x) => fmtBytes(x, 0), minMax: 1 }), h('div', { class: 'legend' }, series.map((s) => h('span', {}, h('i', { style: { '--c': `var(${s.color})` } }), s.label))));
  }
  return h(
    'div',
    {},
    h('div', { class: 'dr-tags' }, toneEl(tone, v.phase), v.class ? h('span', { class: 'tag' }, v.class) : '', ...v.accessModes.map((m) => h('span', { class: 'tag' }, m)), v.pv?.node ? h('span', {}, 'on ', linkTo('node', v.pv.node, v.pv.node)) : ''),
    v.mount === '/' ? h('div', { class: 'banner warn' }, `This volume is a directory on ${v.node}’s root filesystem. The numbers below are the whole filesystem, shared with the OS, logs and container images; the PV’s ${fmtBytes(pv?.capacity, 0)} is not enforced.`) : '',
    v.sharedWith.length ? h('div', { class: 'banner warn' }, `Shares its filesystem with ${v.sharedWith.join(', ')}: the fill below is theirs too.`) : '',
    v.lastEvent && v.phase !== 'Bound' ? h('div', { class: 'banner warn' }, v.lastEvent) : '',
    kvs([
      ['Requested', fmtBytes(v.requested, 1)],
      ['PV capacity', fmtBytes(pv?.capacity ?? v.capacity, 1)],
      v.fs && ['Filesystem', `${fmtBytes(v.fs.used, 1)} of ${fmtBytes(v.fs.size, 1)} (${fmtPct(v.fs.usedPct)})`, v.fs.usedPct >= 85],
      v.fs && ['Free', fmtBytes(v.fs.avail, 1)],
      v.fs?.inodesPct != null && ['Inodes used', fmtPct(v.fs.inodesPct), v.fs.inodesPct >= 90],
      ['Growth, 7-day trend', fmtGrowth(v.growth7)],
      ['Growth, last 24h', fmtGrowth(v.growth24)],
      ['Full in', v.daysToFull != null ? `${fmtDays(v.daysToFull)} (${new Date(Date.now() + v.daysToFull * 86400_000).toLocaleDateString()})` : v.growth7 != null ? 'not growing' : '—', v.daysToFull != null && v.daysToFull < 14],
      ['Reclaim policy', pv?.reclaim],
      ['Volume', pv ? `${pv.name} · ${pv.source.type}` : (v.volumeName ?? 'not bound')],
      pv?.source.detail && ['Source', pv.source.detail],
      v.mount && ['Filesystem mount', `${v.node}:${v.mount}`],
      ['Age', fmtDur(v.ageMs)],
    ]),
    h('section', { class: 'dr-sec' }, h('div', { class: 'sec-head', style: { marginBottom: '6px' } }, h('h3', { style: { margin: 0 } }, 'Used space over time'), h('span', { class: 'spacer' }), ranges), chartEl),
    sec(
      `Mounted by (${v.usedBy.length})`,
      tbl(
        ['Pod', 'Workload', 'Node'],
        v.usedBy.map((u) => h('tr', {}, h('td', { class: 'name' }, linkTo('pod', `${v.namespace}/${u.pod}`, u.pod)), h('td', {}, u.workload ? linkTo('workload', u.workload, u.workload.split('/')[2]) : '—'), h('td', { class: 'nowrap' }, u.node ? linkTo('node', u.node, u.node) : '—'))),
        'No pod mounts it.',
      ),
    ),
    eventsSec(v.events),
    details('PersistentVolumeClaim (JSON)', json(v.raw)),
    v.pvRaw ? details('PersistentVolume (JSON)', json(v.pvRaw)) : '',
  );
}

// ---------- Service / Ingress drawers ----------
const BACKEND_TONE = { ok: 'ok', external: 'info', down: 'critical', missing: 'critical', badport: 'critical', none: 'warning', resource: 'info' };
const BACKEND_TEXT = { ok: 'ok', external: 'ExternalName', down: 'no ready endpoints', missing: 'Service missing', badport: 'port not on Service', none: 'no backend', resource: 'resource backend' };
const findingsSec = (list) =>
  list.length
    ? sec(
        `Attention (${list.length})`,
        h(
          'ul',
          { class: 'dr-list' },
          list.map((i) => h('li', {}, h('span', { class: `dot tone-${i.severity}`, style: { marginRight: '8px', flex: 'none' } }), h('span', {}, h('b', {}, i.title), i.detail ? h('div', { class: 'small muted' }, i.detail) : '', i.hint ? h('div', { class: 'small' }, i.hint) : ''))),
        ),
      )
    : '';
const annotationsSec = (ann) => {
  const entries = Object.entries(ann ?? {});
  return entries.length
    ? details(
        `Annotations (${entries.length})`,
        tbl(
          ['Key', 'Value'],
          entries.map(([k, v]) => h('tr', {}, h('td', { class: 'small mono' }, k), h('td', { class: 'small mono inv-cell' }, String(v)))),
        ),
      )
    : '';
};
const nameOf = (key) => key.split('/')[1];

function renderServiceDrawer(s) {
  const epTone = !s.selector ? 'none' : s.readyCount === 0 ? 'critical' : s.readyCount < s.totalCount ? 'warning' : 'ok';
  return h(
    'div',
    {},
    h(
      'div',
      { class: 'dr-tags' },
      h('span', { class: 'tag' }, s.type),
      s.headless ? h('span', { class: 'tag' }, 'headless') : '',
      s.type === 'ExternalName' ? '' : s.selector ? toneEl(epTone, `${s.readyCount}/${s.totalCount} endpoints ready`) : h('span', { class: 'tag' }, 'no selector'),
      s.lb?.provider ? h('span', { class: 'tag' }, `${s.lb.provider} LB${s.lb.name ? ` ${s.lb.name}` : ''}`) : '',
    ),
    s.selector && s.type !== 'ExternalName' && s.readyCount === 0 ? h('div', { class: 'banner warn' }, s.totalCount ? 'No endpoint is ready: traffic to this Service fails.' : 'No pod matches the selector: traffic to this Service fails.') : '',
    !s.selector && s.type !== 'ExternalName' ? h('p', { class: 'dr-note' }, 'No selector: its endpoints are managed by hand or by another controller.') : '',
    findingsSec(s.issues),
    kvs([
      ['Cluster IP', s.headless ? 'None (headless)' : s.clusterIP],
      s.externalName && ['External name', s.externalName],
      s.externalIPs.length && ['External addresses', s.externalIPs.join(', ')],
      s.trafficPolicy && ['External traffic policy', s.trafficPolicy, false, s.trafficPolicy === 'Local' ? 'Local: traffic only goes to nodes that run a ready endpoint; the client IP is kept' : 'Cluster: any node forwards; the client IP is lost (unless proxy protocol)'],
      s.sessionAffinity && s.sessionAffinity !== 'None' && ['Session affinity', s.sessionAffinity],
      s.lb?.location && ['LB location', `${s.lb.location}${s.lb.type ? ` · ${s.lb.type}` : ''}`],
      s.lb && ['Proxy protocol', s.lb.proxyProtocol ? 'on' : 'off'],
      ['Age', s.ageMs != null ? fmtDur(s.ageMs) : '—'],
    ]),
    ingressTrafficSec(s, true),
    sec(
      `Ports (${s.ports.length})`,
      tbl(
        ['Name', 'Port', 'Target', 'Node port', 'Protocol'],
        s.ports.map((p) => h('tr', {}, h('td', { class: 'mono small' }, p.name ?? '—'), h('td', { class: 'mono' }, String(p.port)), h('td', { class: 'mono' }, String(p.targetPort)), h('td', { class: 'mono' }, p.nodePort != null ? String(p.nodePort) : '—'), h('td', { class: 'small' }, p.protocol))),
        'No ports.',
      ),
    ),
    s.selector ? sec('Selector', h('div', { class: 'taints' }, Object.entries(s.selector).map(([k, v]) => h('span', { class: 'tag' }, `${k}=${v}`)))) : '',
    s.workloads.length ? sec(`Workloads behind it (${s.workloads.length})`, h('div', {}, s.workloads.map((w) => h('div', {}, linkTo('workload', w, `${w.split('/')[0].toLowerCase()} ${w.split('/')[2]}`))))) : '',
    s.type === 'ExternalName'
      ? ''
      : sec(
          `Endpoints (${s.endpoints.length}${s.notListed.length ? ` + ${s.notListed.length} not listed` : ''})`,
          tbl(
            ['Pod / address', 'State', 'Node', 'Ports'],
            [
              ...s.endpoints.map((e) =>
                h(
                  'tr',
                  { class: e.ready ? '' : 'warn' },
                  h('td', { class: 'name' }, e.pod ? (e.podKnown ? linkTo('pod', e.pod, nameOf(e.pod)) : nameOf(e.pod)) : '', h('small', {}, e.address.join(', '))),
                  h('td', {}, toneEl(e.terminating ? 'info' : e.ready ? 'ok' : 'warning', e.terminating ? 'terminating' : e.ready ? 'ready' : `not ready${e.status ? ` · ${e.status}` : ''}`)),
                  h('td', { class: 'nowrap' }, e.node ? linkTo('node', e.node, e.node) : '—'),
                  h('td', { class: 'mono small' }, e.ports.join(', ') || '—'),
                ),
              ),
              ...s.notListed.map((p) =>
                h(
                  'tr',
                  { class: 'warn' },
                  h('td', { class: 'name' }, p.podKnown ? linkTo('pod', p.pod, nameOf(p.pod)) : nameOf(p.pod), h('small', {}, 'matches the selector, not an endpoint')),
                  h('td', {}, toneEl(p.tone ?? 'warning', p.status ?? 'not listed')),
                  h('td', { class: 'nowrap' }, p.node ? linkTo('node', p.node, p.node) : '—'),
                  h('td', {}, '—'),
                ),
              ),
            ],
            s.selector ? 'No pod matches the selector.' : 'No endpoints.',
          ),
        ),
    sec(
      `In front of it (${s.paths.length} ingress path${s.paths.length === 1 ? '' : 's'})`,
      tbl(
        ['Host / path', 'Port', 'State', 'Ingress'],
        s.paths.map((p) =>
          h(
            'tr',
            { class: BACKEND_TONE[p.state] === 'critical' ? 'bad' : '' },
            h('td', { class: 'name' }, h('span', { class: 'mono' }, p.host), h('small', {}, `${p.path}${p.tls ? ' · TLS' : ''}`)),
            h('td', { class: 'mono small' }, p.port != null ? String(p.port) : '—'),
            h('td', {}, toneEl(BACKEND_TONE[p.state] ?? 'none', BACKEND_TEXT[p.state] ?? p.state)),
            h('td', {}, linkTo('ingress', p.ingress, nameOf(p.ingress)), p.class ? h('small', { class: 'muted', style: { display: 'block' } }, p.class) : ''),
          ),
        ),
        'No ingress routes to it.',
      ),
    ),
    s.lbHosts.length ? sec(`Hosts whose DNS points at it (${s.lbHosts.length})`, h('div', { class: 'taints' }, s.lbHosts.map((x) => h('span', { class: 'tag mono' }, x)))) : '',
    eventsSec(s.events),
    labelsSec(s.labels),
    annotationsSec(s.annotations),
    details('Service (JSON)', json(s.raw)),
  );
}

// Ingress panel: requests, response time and codes from the controller's metrics.
// Ingress drawer, and the Service drawer (forService: shown only when there is data).
function ingressTrafficSec(g, forService = false) {
  const t = g.traffic;
  if (forService && (!t?.source || t.error)) return '';
  const ranges = h(
    'div',
    { class: 'ranges' },
    ['1h', '6h', '24h', '7d'].map((r) =>
      h(
        'button',
        {
          class: 'range',
          'aria-pressed': String(r === state.drawerRange),
          onclick: () => {
            state.drawerRange = r;
            store.set('drawerRange', r);
            loadDrawer();
          },
        },
        r,
      ),
    ),
  );
  const head = (sub) => h('div', { class: 'sec-head', style: { marginBottom: '6px' } }, h('h3', { style: { margin: 0 } }, 'Traffic'), sub ? h('span', { class: 'muted small' }, sub) : '', h('span', { class: 'spacer' }), t?.source ? ranges : '');
  const served = g.servedBy?.product;
  if (!g.promEnabled) return h('section', { class: 'dr-sec' }, head(), h('p', { class: 'dr-note' }, 'Needs Prometheus (PROM_URL).'));
  if (!t) return '';
  if (t.error) return h('section', { class: 'dr-sec' }, head(), h('div', { class: 'banner warn' }, `Prometheus: ${t.error}`));
  if (!t.source) {
    const why =
      served && !['Traefik', 'ingress-nginx'].includes(served)
        ? `${served} serves this ingress; the dashboard reads per-ingress metrics only from Traefik and ingress-nginx so far.`
        : `No ${served ?? 'Traefik or ingress-nginx'} metrics for this ingress in Prometheus: either the controller's metrics are not scraped, or it got no requests yet (Traefik lists a route only after its first request).`;
    return h('section', { class: 'dr-sec' }, head(), h('p', { class: 'dr-note' }, why));
  }
  const opts = { start: t.start, end: t.end, step: t.step };
  const last = (pts) => {
    for (let i = (pts?.length ?? 0) - 1; i >= 0; i--) if (pts[i].v != null) return pts[i].v;
    return null;
  };
  const perS = (v) => (v >= 100 ? Math.round(v).toString() : v >= 10 ? v.toFixed(1) : v >= 0.1 ? v.toFixed(2) : v.toFixed(3));
  const ms = (v) => (v == null ? '—' : v >= 1 ? `${v.toFixed(2)} s` : `${Math.round(v * 1000)} ms`);
  const legend = (series) => h('div', { class: 'legend' }, series.map((x) => h('span', {}, h('i', { style: { '--c': `var(${x.color})` } }), x.label)));
  const panel = (title, now, series, fmt, extra = {}) =>
    h(
      'div',
      { class: 'panel chart-panel' },
      h('div', { class: 'chart-head' }, h('h3', {}, title)),
      now != null ? h('div', { class: 'it-now' }, now) : '',
      series.some((x) => x.values.length) ? lineChart(series, { ...opts, format: fmt, ...extra }) : h('p', { class: 'dr-note' }, 'No data in this range.'),
      legend(series),
    );
  const CLS = { '2xx': '--good', '3xx': '--series-1', '4xx': '--warning', '5xx': '--critical' };
  const total = t.byClass.reduce((a, x) => a + (last(x.points) ?? 0), 0);
  const err5 = last(t.byClass.find((x) => x.key === '5xx')?.points) ?? 0;
  const sumCodes = t.codes.reduce((a, x) => a + x.count, 0);
  const share = (f) => (f >= 0.995 && f < 1 ? '>99%' : f >= 0.1 ? `${Math.round(f * 100)}%` : f >= 0.001 ? `${(f * 100).toFixed(1)}%` : '<0.1%');
  const codeTone = (c) => (/^5/.test(c) ? 'critical' : /^4/.test(c) ? 'warning' : /^2/.test(c) ? 'ok' : 'none');
  const CODE_HINT = { 499: 'client closed the connection before the answer', 502: 'backend refused or reset the connection', 503: 'no ready backend', 504: 'backend did not answer in time', 401: 'not logged in / auth required', 403: 'forbidden (auth or allow-list)', 404: 'no such path', 429: 'rate limited', 302: 'redirect (e.g. to login)', 308: 'redirect (e.g. http → https)' };
  return h(
    'section',
    { class: 'dr-sec' },
    head(`${t.source}${t.basis === 'service' && !forService ? ' · per backend Service' : ''} · ${t.range}`),
    forService ? h('p', { class: 'dr-note', style: { margin: '0 0 6px' } }, 'What the ingress controller sends to this Service, from its own metrics: requests through every ingress or route to it, not traffic from inside the cluster.') : '',
    t.basis === 'service' && !forService ? h('p', { class: 'dr-note', style: { margin: '0 0 6px' } }, "Traefik here has no per-router metrics (metrics.prometheus.addRoutersLabels is off), so these are the backend Service's numbers: other routes to the same Service are counted too.") : '',
    h(
      'div',
      { class: 'grid-charts dr-charts' },
      panel('Requests', `${perS(total)}/s${total ? ` · 5xx ${fmtPct((err5 / total) * 100)}` : ''}`, t.byClass.map((x) => ({ key: x.key, label: x.key, color: CLS[x.key] ?? '--ink-3', values: x.points })), (v) => `${perS(v)}/s`, { minMax: 0.01 }),
      panel('Response time', `p95 ${ms(last(t.latency[1]?.points))}`, t.latency.map((x, i) => ({ key: x.key, label: x.key, color: i ? '--series-2' : '--series-1', values: x.points })), ms, { minMax: 0.01 }),
      panel('Bytes', `↓${fmtRate(last(t.bytesIn) ?? 0)} ↑${fmtRate(last(t.bytesOut) ?? 0)}`, [
        { key: 'in', label: 'requests (in)', color: '--series-1', values: t.bytesIn },
        { key: 'out', label: 'responses (out)', color: '--series-2', values: t.bytesOut },
      ], fmtRate),
    ),
    t.codes.length
      ? details(
          `Status codes, last ${t.range} (${sumCodes.toLocaleString()} requests)`,
          tbl(
            ['Code', 'Requests', 'Share', ''],
            t.codes.map((x) => h('tr', {}, h('td', {}, toneEl(codeTone(x.code), x.code)), h('td', { class: 'num' }, x.count.toLocaleString()), h('td', { class: 'num' }, share(x.count / sumCodes)), h('td', { class: 'muted small' }, CODE_HINT[x.code] ?? ''))),
          ),
        )
      : h('p', { class: 'dr-note' }, `No requests in the last ${t.range}.`),
  );
}

function renderIngressDrawer(g) {
  const sb = g.servedBy;
  const bad =g.paths.filter((p) => BACKEND_TONE[p.state] === 'critical').length;
  const accessText = (a) => (a.kind === 'allow-list' ? h('span', { title: a.value }, `allow-list (${a.value.split(',').length})`) : a.kind === 'middlewares' ? h('span', { title: a.value }, 'middlewares') : a.kind === 'auth' ? 'auth' : h('span', { class: 'muted' }, 'open'));
  const certText = (x) => {
    const p = x.served;
    if (p?.ok) {
      const days = p.notAfter ? Math.round((p.notAfter - Date.now()) / 86400_000) : null;
      const tone = !p.hostnameOk || !p.chainOk || (days != null && days <= 0) ? 'critical' : days != null && days < 14 ? 'warning' : 'ok';
      return h('span', {}, toneEl(tone, !p.chainOk ? (p.selfSigned ? 'self-signed' : 'untrusted') : !p.hostnameOk ? 'name mismatch' : days != null ? (days <= 0 ? `expired ${-days}d` : `${days}d left`) : 'ok'), h('small', { class: 'muted', style: { display: 'block' } }, `${p.issuer ?? ''}${p.subject ? ` · CN ${p.subject}` : ''}`));
    }
    if (p && !p.ok) return toneEl('warning', `no handshake${p.error ? `: ${p.error}` : ''}`);
    if (x.cert) return toneEl(x.cert.ready ? 'ok' : 'critical', x.cert.ready ? `cert-manager: ready${x.cert.notAfter ? `, ${Math.round((x.cert.notAfter - Date.now()) / 86400_000)}d left` : ''}` : 'cert-manager: not ready');
    return h('span', { class: 'muted' }, g.tlsEnabled ? 'not checked' : 'TLS checks off');
  };
  const srcText = (x) =>
    !x.tlsSource
      ? '—'
      : x.tlsSource.kind === 'cert-manager'
        ? h('span', {}, 'cert-manager ', h('span', { class: 'mono' }, nameOf(x.tlsSource.key)))
        : x.tlsSource.kind === 'akv2k8s'
          ? h('span', {}, 'Key Vault ', h('span', { class: 'mono' }, `${x.tlsSource.vault}/${x.tlsSource.object}`))
          : x.tlsSource.kind === 'secret'
            ? h('span', {}, 'Secret ', h('span', { class: 'mono' }, nameOf(x.tlsSecret)), h('small', { class: 'muted', style: { display: 'block' } }, 'not managed by cert-manager / akv2k8s'))
            : h('span', { class: 'muted' }, 'controller default');
  return h(
    'div',
    {},
    h(
      'div',
      { class: 'dr-tags' },
      h('span', { class: 'tag' }, g.class ? `class ${g.class}` : g.defaultClass ? 'default class' : 'no class'),
      toneEl(bad ? (bad === g.paths.length ? 'critical' : 'warning') : 'ok', bad ? `${bad} of ${g.paths.length} paths broken` : `${g.paths.length} path${g.paths.length === 1 ? '' : 's'} ok`),
      g.hosts.some((x) => x.tls) ? h('span', { class: 'tag' }, 'TLS') : '',
      sb?.product ? h('span', { class: 'tag', title: sb.compat ? `class ${g.class} names ${g.controller}, but ${sb.product} serves it` : '' }, `served by ${sb.product}${sb.compat ? ' (compat)' : ''}`) : '',
    ),
    findingsSec(g.issues),
    kvs([
      [
        'Served by',
        sb
          ? h(
              'span',
              {},
              sb.controllers.length
                ? sb.controllers.map((c, i) => [i ? ', ' : '', linkTo('workload', c.key, `${c.product ?? c.name}${c.product && c.product.toLowerCase() !== c.name.toLowerCase() ? ` (${c.name})` : ''}`), c.desired != null ? h('span', { class: 'muted' }, ` ${c.ready}/${c.desired}`) : ''])
                : h('span', { class: 'muted' }, 'no controller pods'),
              h('small', { class: 'muted', style: { display: 'block' } }, `via LB ${nameOf(sb.lb)} (${sb.via === 'dns' ? 'DNS points there' : 'ingress status'})`),
            )
          : '—',
      ],
      [
        'Class controller',
        h(
          'span',
          {},
          g.controller ?? '—',
          sb?.compat ? h('small', { class: 'muted', style: { display: 'block' } }, /ingress-nginx/.test(g.controller ?? '') ? `what class ${g.class} names; ${sb.product} serves it through its ingress-nginx compatibility (nginx annotations are translated)` : `what class ${g.class ?? '(default)'} names; ${sb.product} serves it`) : '',
        ),
      ],
      ['Address (status)', g.statusIPs.join(', ') || '—'],
      ['Age', g.ageMs != null ? fmtDur(g.ageMs) : '—'],
    ]),
    ingressTrafficSec(g),
    sec(
      `Paths (${g.paths.length})`,
      tbl(
        ['Host / path', 'Backend', 'State', 'Workloads', 'Access'],
        g.paths.map((p) =>
          h(
            'tr',
            { class: BACKEND_TONE[p.state] === 'critical' ? 'bad' : '' },
            h('td', { class: 'name' }, h('span', { class: 'mono' }, p.host), h('small', {}, `${p.path}${p.pathType && p.pathType !== 'Prefix' ? ` (${p.pathType})` : ''}`)),
            h('td', { class: 'small' }, p.service ? linkTo('service', p.service, `${nameOf(p.service)}${p.port != null ? `:${p.port}` : ''}`) : h('span', { class: 'muted' }, p.resource ?? '—')),
            h('td', {}, toneEl(BACKEND_TONE[p.state] ?? 'none', `${BACKEND_TEXT[p.state] ?? p.state}${p.total != null ? ` · ${p.ready}/${p.total}` : ''}`)),
            h('td', {}, p.workloads.length ? p.workloads.map((w) => h('div', {}, linkTo('workload', w, w.split('/')[2]))) : h('span', { class: 'muted' }, '—')),
            h('td', { class: 'small' }, accessText(p.access)),
          ),
        ),
        'No paths.',
      ),
    ),
    sec(
      `Hosts (${g.hosts.length})`,
      tbl(
        ['Host', 'DNS', 'TLS source', 'Certificate clients get', 'Also served by'],
        g.hosts.map((x) =>
          h(
            'tr',
            {},
            h('td', { class: 'name mono' }, x.host),
            h(
              'td',
              { class: 'small mono' },
              x.dns ? (x.dns.error ? h('span', { style: { color: 'var(--critical)' } }, x.dns.error) : x.dns.ips.join(', ') || '—') : h('span', { class: 'muted' }, g.dnsEnabled ? '—' : 'lookups off'),
              x.lb ? h('small', { class: 'muted', style: { display: 'block', fontFamily: 'var(--font)' } }, '→ ', linkTo('service', x.lb, nameOf(x.lb), 'link'), x.via === 'status' ? ' (by status)' : '') : '',
            ),
            h('td', { class: 'small' }, x.tls ? srcText(x) : h('span', { class: 'muted' }, 'no TLS')),
            h('td', { class: 'small' }, x.tls ? certText(x) : '—'),
            h('td', { class: 'small' }, x.others.length ? x.others.map((k) => h('div', {}, linkTo('ingress', k, k, 'link mono'))) : h('span', { class: 'muted' }, '—')),
          ),
        ),
      ),
    ),
    eventsSec(g.events),
    labelsSec(g.labels),
    annotationsSec(g.annotations),
    details('Ingress (JSON)', json(g.raw)),
  );
}

// ---------- boot ----------
function setSimple(on, remember = true) {
  state.simple = on;
  if (remember) store.set('simple', on);
  document.body.classList.toggle('simple', on);
  $('simpleBtn').setAttribute('aria-pressed', String(on));
  const params = new URLSearchParams(location.search);
  if (!on) params.delete('simple');
  history.replaceState(null, '', `${params.size ? `?${params}` : location.pathname}${location.hash}`);
  window.scrollTo({ top: 0 });
  render();
}

function setAck(key, sig, until) {
  if (sig == null) delete state.acks[key];
  else state.acks[key] = { sig, until };
  store.set('acks', state.acks);
  render();
}

// Wall screen: the whole Simple page on one screen, no scrolling — scale it down when it is taller.
function fitScreen() {
  const sm = document.querySelector('main .sm');
  if (!sm) return;
  sm.style.zoom = '';
  if (!(state.tv && state.simple)) return;
  // Zooming out also makes the page wider, so cards reflow into more columns: the height is not
  // proportional to the zoom. Binary-search the largest zoom at which it fits.
  const fits = (z) => {
    sm.style.zoom = String(z);
    return document.documentElement.scrollHeight <= window.innerHeight; // the page needs no scrollbar
  };
  if (fits(1)) return void (sm.style.zoom = '');
  let lo = 0.4;
  let hi = 1;
  for (let i = 0; i < 9; i++) {
    const mid = (lo + hi) / 2;
    if (fits(mid)) lo = mid;
    else hi = mid;
  }
  sm.style.zoom = lo.toFixed(3);
}
window.addEventListener('resize', () => fitScreen());

let flashTimer = null;
function flash() {
  document.body.classList.remove('sm-flash');
  void document.body.offsetWidth; // restart the animation
  document.body.classList.add('sm-flash');
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => document.body.classList.remove('sm-flash'), 12_000);
}

function setTv(on) {
  state.tv = on;
  document.body.classList.toggle('tv', on);
  $('tvBtn').setAttribute('aria-pressed', String(on));
  if (on) document.documentElement.requestFullscreen?.().catch(() => {});
  else if (document.fullscreenElement) document.exitFullscreen?.();
  applyTheme();
  render();
}

$('views').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-view]');
  if (b) setView(b.dataset.view);
});
$('themeBtn').addEventListener('click', () => {
  const order = Object.keys(THEMES);
  state.theme = order[(order.indexOf(state.theme) + 1) % order.length];
  store.set('theme', state.theme);
  applyTheme();
});
$('tvBtn').addEventListener('click', () => setTv(!state.tv));
$('simpleBtn').addEventListener('click', () => setSimple(!state.simple));
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (state.drawer) closeDrawer();
  else if (state.tv) setTv(false);
});
window.addEventListener('hashchange', () => {
  const v = location.hash.slice(1);
  if (v && v !== state.view) setView(v);
});

applyTheme();
if (state.tv) setTv(true);
if (state.simple) setSimple(true);
load();
// Re-poll at the server's sample rate; skip while the tab is hidden.
(function poll() {
  setTimeout(
    () => {
      if (!document.hidden) load();
      poll();
    },
    Math.max(5, state.data?.pollSeconds ?? 20) * 1000,
  );
})();
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) load();
});

// ================== detail drawer (click-only; fetched on open, never polled) ==================
const DRAWER_KINDS = {
  namespace: { label: 'Namespace', url: (k, r) => `/api/namespace?name=${encodeURIComponent(k)}&range=${r}`, render: (d) => renderNamespaceDrawer(d), title: (k) => k },
  pod: {
    label: 'Pod',
    url: (k, r) => {
      const [ns, name] = k.split('/');
      return `/api/pod?ns=${encodeURIComponent(ns)}&name=${encodeURIComponent(name)}&range=${r}`;
    },
    render: (d) => renderPodDrawer(d),
    title: (k) => k.split('/')[1],
  },
  node: { label: 'Node', url: (k, r) => `/api/node?name=${encodeURIComponent(k)}&range=${r}`, render: (d) => renderNodeDrawer(d), title: (k) => k },
  service: {
    label: 'Service',
    url: (k, r) => {
      const [ns, name] = k.split('/');
      return `/api/service?ns=${encodeURIComponent(ns)}&name=${encodeURIComponent(name)}&range=${r}`;
    },
    render: (d) => renderServiceDrawer(d),
    title: (k) => k.split('/')[1],
  },
  ingress: {
    label: 'Ingress',
    url: (k, r) => {
      const [ns, name] = k.split('/');
      return `/api/ingress?ns=${encodeURIComponent(ns)}&name=${encodeURIComponent(name)}&range=${r}`;
    },
    render: (d) => renderIngressDrawer(d),
    title: (k) => k.split('/')[1],
  },
  pvc: {
    label: 'PersistentVolumeClaim',
    url: (k, r) => {
      const [ns, name] = k.split('/');
      return `/api/pvc?ns=${encodeURIComponent(ns)}&name=${encodeURIComponent(name)}&range=${r}`;
    },
    render: (d) => renderPvcDrawer(d),
    title: (k) => k.split('/')[1],
  },
  workload: {
    label: 'Workload',
    url: (k, r) => {
      const [kind, ns, name] = k.split('/');
      return `/api/workload?kind=${encodeURIComponent(kind)}&ns=${encodeURIComponent(ns)}&name=${encodeURIComponent(name)}&range=${r}`;
    },
    render: (d) => renderWorkloadDrawer(d),
    title: (k) => k.split('/')[2],
  },
  // RBAC: keys are Kind/ns/name (ServiceAccount, Role, RoleBinding) or Kind/name.
  subject: rbacDrawer('subject', 'Subject', (d) => renderSubjectDrawer(d)),
  role: rbacDrawer('role', 'Role', (d) => renderRoleDrawer(d)),
  binding: rbacDrawer('binding', 'Binding', (d) => renderBindingDrawer(d)),
};
function rbacDrawer(kind, label, render) {
  const parts = (k) => {
    const [t, ...rest] = k.split('/');
    const nsd = ['ServiceAccount', 'Role', 'RoleBinding'].includes(t);
    return { t, ns: nsd ? rest[0] : null, name: (nsd ? rest.slice(1) : rest).join('/') };
  };
  return { label, url: (k) => `/api/rbac?kind=${kind}&key=${encodeURIComponent(k)}`, render, title: (k) => parts(k).name, labelOf: (k) => parts(k).t, nsOf: (k) => parts(k).ns };
}
state.drawerRange = store.get('drawerRange', '6h');

function openDrawer(kind, key) {
  if (!DRAWER_KINDS[kind]) return;
  hideTip();
  state.drawer = { kind, key, data: null, error: null, loading: true };
  const params = new URLSearchParams(location.search);
  params.set('d', `${kind}:${key}`);
  history.replaceState(null, '', `?${params}${location.hash}`);
  renderDrawer();
  loadDrawer();
}
function closeDrawer() {
  state.drawer = null;
  if (['workloads', 'namespaces', 'pods', 'network', 'security'].includes(state.view)) render(); // drop the selected-row highlight
  const params = new URLSearchParams(location.search);
  params.delete('d');
  const qs = params.toString();
  history.replaceState(null, '', `${qs ? `?${qs}` : location.pathname}${location.hash}`);
  renderDrawer();
}
async function loadDrawer() {
  const dr = state.drawer;
  if (!dr) return;
  dr.loading = true;
  renderDrawer();
  try {
    const r = await fetch(DRAWER_KINDS[dr.kind].url(dr.key, state.drawerRange));
    const body = await r.json();
    if (state.drawer !== dr) return; // closed or switched meanwhile
    if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
    dr.data = body;
    dr.error = null;
  } catch (err) {
    if (state.drawer === dr) dr.error = err.message;
  }
  if (state.drawer === dr) {
    dr.loading = false;
    renderDrawer();
  }
}

function renderDrawer() {
  const el = $('drawer');
  const dr = state.drawer;
  document.body.classList.toggle('drawer-open', Boolean(dr));
  if (!dr) {
    el.hidden = true;
    el.replaceChildren();
    return;
  }
  const kind = DRAWER_KINDS[dr.kind];
  const scroll = el.querySelector('.dr-body')?.scrollTop ?? 0;
  const title = kind.title(dr.key);
  const label = kind.labelOf ? kind.labelOf(dr.key) : dr.kind === 'workload' ? dr.key.split('/')[0] : kind.label;
  const ns = kind.nsOf ? kind.nsOf(dr.key) : ['pod', 'pvc', 'service', 'ingress'].includes(dr.kind) ? dr.key.split('/')[0] : dr.kind === 'workload' ? dr.key.split('/')[1] : null;
  el.hidden = false;
  el.replaceChildren(
    h('div', { class: 'dr-backdrop', onclick: closeDrawer }),
    h(
      'aside',
      { class: 'dr', role: 'dialog', 'aria-label': `${label} details` },
      h(
        'header',
        { class: 'dr-head' },
        h('div', { class: 'dr-title' }, h('span', { class: 'dr-kind' }, `${label}${ns ? ` · ${ns}` : ''}`), h('h2', { title }, title)),
        h(
          'div',
          { class: 'dr-actions' },
          dr.data ? h('span', { class: 'muted' }, `fetched ${fmtDur(Date.now() - dr.data.fetchedAt * 1000)} ago`) : '',
          h('button', { class: 'icon-btn', onclick: loadDrawer, disabled: dr.loading, title: 'Fetch again' }, dr.loading ? '…' : '↻'),
          h('button', { class: 'icon-btn', onclick: closeDrawer, title: 'Close (Esc)', 'aria-label': 'Close' }, '✕'),
        ),
      ),
      h(
        'div',
        { class: 'dr-body' },
        dr.error ? h('div', { class: 'banner' }, `Couldn't load: ${dr.error}`) : '',
        dr.data?.staleError ? h('div', { class: 'banner warn' }, `Showing the last good data — refresh failed: ${dr.data.staleError}`) : '',
        dr.data ? kind.render(dr.data) : dr.loading ? h('p', { class: 'empty' }, 'Loading…') : '',
      ),
    ),
  );
  el.querySelector('.dr-body').scrollTop = scroll;
}

// --- building blocks ---
const sec = (title, ...children) => h('section', { class: 'dr-sec' }, h('h3', {}, title), ...children);
const kvs = (pairs) =>
  h(
    'div',
    { class: 'dr-kv' },
    pairs.filter(Boolean).map(([k, v, bad, title]) => h('div', { title: title || null }, h('div', { class: 'k' }, k), h('div', { class: `v ${bad ? 'bad' : ''}` }, v ?? '—'))),
  );
const tbl = (cols, rows, empty = 'Nothing here.') =>
  rows.length
    ? h(
        'div',
        { class: 'table-wrap dr-table' },
        h('table', {}, h('thead', {}, h('tr', {}, cols.map((c) => h('th', { class: c.r ? 'r' : '', title: c.title ?? null }, c.label ?? c)))), h('tbody', {}, rows)),
      )
    : h('p', { class: 'muted dr-empty' }, empty);
const details = (summary, ...children) => h('details', { class: 'dr-raw' }, h('summary', {}, summary), ...children);
const json = (obj) => h('pre', { class: 'dr-pre' }, JSON.stringify(obj, null, 2));
const linkTo = (kind, key, text, cls = 'link mono') =>
  h(
    'button',
    {
      class: cls,
      onclick: (e) => {
        e.stopPropagation();
        openDrawer(kind, key);
      },
    },
    text,
  );
const fmtRes = (v, unit) => (v == null ? '—' : unit === 'cores' ? fmtCores(v) : unit === 'bytes' ? fmtBytes(v, 0) : String(v));
const triple = (use, req, lim, fmt) => h('span', { class: 'res' }, fmt(use), h('small', { class: 'muted' }, ` / ${req ? fmt(req) : '–'} / ${lim == null ? '∞' : fmt(lim)}`));
// For these condition types True is bad; for all others False is.
const NEGATIVE_COND = /Pressure$|Unavailable$|^Failed$|ReplicaFailure|Problem$|Deadlock$/;
const condRows = (list) =>
  list.map((c) => {
    const good = NEGATIVE_COND.test(c.type) ? c.status !== 'True' : c.status === 'True';
    return h(
      'tr',
      { class: good ? '' : 'bad' },
      h('td', { class: 'nowrap' }, h('b', {}, c.type)),
      h('td', {}, toneEl(good ? 'ok' : 'warning', c.status)),
      h('td', { class: 'nowrap' }, c.reason ?? ''),
      h('td', { class: 'small' }, c.message ?? ''),
      h('td', { class: 'nowrap muted' }, ago(c.since)),
    );
  });
const conditionsSec = (list) => sec('Conditions', tbl(['Type', 'Status', 'Reason', 'Message', 'Since'], condRows(list)));
const eventsSec = (list, withObject = false) =>
  sec(
    `Events (${list.length})`,
    tbl(
      ['Last seen', 'Type', 'Reason', ...(withObject ? ['Object'] : []), 'Message', { label: 'Count', r: true }],
      list.map((e) =>
        h(
          'tr',
          { class: e.type === 'Warning' ? 'bad' : '' },
          h('td', { class: 'nowrap', title: e.last ? new Date(e.last).toLocaleString() : '' }, ago(e.last)),
          h('td', {}, toneEl(e.type === 'Warning' ? 'warning' : 'info', e.type)),
          h('td', { class: 'nowrap' }, h('b', {}, e.reason)),
          withObject ? h('td', { class: 'small mono' }, `${e.kind}/${e.name}`) : '',
          h('td', { class: 'small' }, e.message),
          h('td', { class: 'r' }, String(e.count)),
        ),
      ),
      'No events in the dashboard’s memory for this object.',
    ),
  );
const labelsSec = (labels) => {
  const entries = Object.entries(labels ?? {});
  return entries.length ? details(`Labels (${entries.length})`, h('div', { class: 'taints' }, entries.map(([k, v]) => h('span', { class: 'tag' }, `${k}=${v}`)))) : '';
};

function chartsSec(d, refLines = {}) {
  if (!d.promEnabled) return sec('Usage over time', h('p', { class: 'dr-note' }, 'Needs Prometheus (PROM_URL).'));
  const c = d.charts;
  const ranges = h(
    'div',
    { class: 'ranges' },
    (d.ranges ?? ['1h', '6h', '24h', '7d']).map((r) =>
      h(
        'button',
        {
          class: 'range',
          'aria-pressed': String(r === state.drawerRange),
          onclick: () => {
            state.drawerRange = r;
            store.set('drawerRange', r);
            loadDrawer();
          },
        },
        r,
      ),
    ),
  );
  const head = h('div', { class: 'sec-head', style: { marginBottom: '6px' } }, h('h3', { style: { margin: 0 } }, 'Usage over time'), h('span', { class: 'spacer' }), ranges);
  if (!c) return h('section', { class: 'dr-sec' }, head, h('p', { class: 'dr-note' }, 'No chart for this object.'));
  if (c.error) return h('section', { class: 'dr-sec' }, head, h('div', { class: 'banner warn' }, `Prometheus: ${c.error}`));
  const colors = ['--series-1', '--series-2', '--series-3', '--serious', '--accent'];
  const panel = (title, list, fmt, ref) => {
    const series = list.slice(0, 5).map((s, i) => ({ ...s, color: colors[i] }));
    // A constant line needs a point per step: the chart breaks lines at gaps.
    if (ref?.value) {
      const values = [];
      for (let t = c.start; t <= c.end; t += c.step) values.push({ t, v: ref.value });
      series.push({ key: 'ref', label: ref.label, color: '--critical', values });
    }
    const lastV = list.reduce((s, x) => s + (x.values.at(-1)?.v ?? 0), 0);
    return h(
      'div',
      { class: 'panel chart-panel' },
      h('div', { class: 'chart-head' }, h('h3', {}, title), h('span', { class: 'now-v' }, list.length ? fmt(lastV) : '—')),
      list.length ? lineChart(series, { start: c.start, end: c.end, step: c.step, format: fmt, minMax: ref?.value }) : h('p', { class: 'dr-note' }, 'No data.'),
      series.length > 1 ? h('div', { class: 'legend' }, series.map((s) => h('span', {}, h('i', { style: { '--c': `var(${s.color})` } }), s.label))) : '',
    );
  };
  return h('section', { class: 'dr-sec' }, head, h('div', { class: 'grid-2' }, panel('CPU, cores', c.cpu, fmtCores, refLines.cpu), panel('Memory (working set)', c.mem, (v) => fmtBytes(v, 0), refLines.mem)));
}

function containerCard(c) {
  const st = c.state;
  const stTone = !st ? 'none' : st.kind === 'running' ? (c.ready ? 'ok' : 'warning') : st.kind === 'terminated' ? (st.exitCode === 0 ? 'none' : 'critical') : /BackOff|Err|Invalid/.test(st.reason ?? '') ? 'critical' : 'info';
  const r = c.resources;
  const probes = Object.entries(c.probes).filter(([, v]) => v);
  const sc = c.securityContext;
  return h(
    'div',
    { class: 'panel', style: { marginBottom: '10px', padding: '10px 12px' } },
    h(
      'div',
      { class: 'dr-tags' },
      h('b', { class: 'mono' }, c.name),
      c.sidecar ? h('span', { class: 'tag' }, 'sidecar') : c.init ? h('span', { class: 'tag' }, 'init') : '',
      st ? toneEl(stTone, `${st.kind}${st.reason ? `: ${st.reason}` : ''}${st.exitCode != null ? ` (${st.exitCode})` : ''}`) : '',
      st?.since ? h('span', { class: 'muted' }, ago(st.since)) : '',
      c.restarts ? h('span', { class: 'tag warn' }, `${c.restarts} restarts`) : '',
    ),
    h('div', { class: 'img', style: { maxWidth: 'none', margin: '4px 0 8px' }, title: c.imageID ?? '' }, c.image),
    st?.message ? h('div', { class: 'banner warn' }, st.message) : '',
    kvs([
      ['CPU used / req / lim', triple(c.usage?.cpu, r.cpuReq, r.cpuLim, fmtCores)],
      ['Memory used / req / lim', triple(c.usage?.mem, r.memReq, r.memLim, (v) => fmtBytes(v, 0)), c.usage?.mem != null && r.memLim && c.usage.mem / r.memLim > 0.9],
      c.lastTermination && ['Last termination', `${c.lastTermination.reason ?? '?'} (exit ${c.lastTermination.exitCode ?? '?'}) ${ago(c.lastTermination.finishedAt)}`, c.lastTermination.reason === 'OOMKilled', c.lastTermination.message ?? ''],
      c.ports.length && ['Ports', c.ports.join(', ')],
      sc && ['Security', [sc.runAsNonRoot ? 'non-root' : null, sc.readOnlyRootFilesystem ? 'read-only fs' : null, sc.privileged ? 'PRIVILEGED' : null, sc.allowPrivilegeEscalation === false ? 'no escalation' : null].filter(Boolean).join(', ') || 'set', sc.privileged],
    ]),
    probes.length ? h('div', { class: 'dr-note' }, probes.map(([k, v]) => h('div', {}, h('b', {}, `${k}: `), h('span', { class: 'mono' }, v)))) : '',
    c.env.length || c.envFrom.length
      ? details(
          `Environment (${c.env.length}${c.envFrom.length ? ` + ${c.envFrom.length} from` : ''}) — names and sources only`,
          tbl(['Name', 'Source'], c.env.map((e) => h('tr', {}, h('td', { class: 'mono small' }, e.name), h('td', { class: 'small' }, e.source)))),
          c.envFrom.length ? h('p', { class: 'dr-note' }, `envFrom: ${c.envFrom.join(', ')}`) : '',
        )
      : '',
    c.command || c.args ? details('Command and args (secrets masked)', json({ command: c.command, args: c.args })) : '',
    c.mounts.length
      ? details(
          `Mounts (${c.mounts.length})`,
          tbl(['Volume', 'Path', ''], c.mounts.map((m) => h('tr', {}, h('td', { class: 'mono small' }, m.name), h('td', { class: 'mono small' }, `${m.path}${m.subPath ? ` (${m.subPath})` : ''}`), h('td', { class: 'small muted' }, m.readOnly ? 'ro' : '')))),
        )
      : '',
  );
}

function schedulingSec(s, volumes) {
  return h(
    'div',
    {},
    sec(
      'Scheduling',
      kvs([
        ['Service account', s.serviceAccount],
        ['Priority class', s.priorityClass],
        ['Node selector', s.nodeSelector ? Object.entries(s.nodeSelector).map(([k, v]) => `${k}=${v}`).join(', ') : null],
        ['Affinity', s.affinity.length ? s.affinity.join(', ') : null],
        ['Restart policy', s.restartPolicy],
        s.hostNetwork && ['Host network', 'yes', true],
      ]),
      s.tolerations.length ? details(`Tolerations (${s.tolerations.length})`, h('div', { class: 'taints' }, s.tolerations.map((t) => h('span', { class: 'tag' }, t)))) : '',
      s.topologySpread.length ? h('p', { class: 'dr-note' }, `Topology spread: ${s.topologySpread.join('; ')}`) : '',
    ),
    volumes.length ? sec(`Volumes (${volumes.length})`, tbl(['Name', 'Type', 'Source'], volumes.map((v) => h('tr', {}, h('td', { class: 'mono small' }, v.name), h('td', { class: 'small' }, v.type), h('td', { class: 'mono small' }, v.detail))))) : '',
  );
}

// --- pod ---
const WORKLOAD_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'CronJob', 'Job']);
function renderPodDrawer(d) {
  const s = d.summary;
  const wl = s.workload;
  const wlKey = WORKLOAD_KINDS.has(wl.kind) ? `${wl.kind}/${d.namespace}/${wl.name}` : null;
  const main = d.containers.filter((c) => !c.init || c.sidecar);
  const memLim = main.length === 1 ? main[0].resources.memLim : null;
  const cpuLim = main.length === 1 ? main[0].resources.cpuLim : null;
  return h(
    'div',
    {},
    h(
      'div',
      { class: 'dr-tags' },
      toneEl(s.tone, s.status),
      h('span', {}, `ready ${s.ready}`),
      d.qos ? h('span', { class: 'tag' }, d.qos) : '',
      d.node ? h('span', {}, 'on ', linkTo('node', d.node, d.node)) : h('span', { class: 'muted' }, 'not scheduled'),
      wlKey ? h('span', {}, 'of ', linkTo('workload', wlKey, `${wl.kind.toLowerCase()} ${wl.name}`)) : h('span', { class: 'muted' }, wl.kind === 'Static' ? 'static pod' : 'bare pod'),
    ),
    d.reason || d.message ? h('div', { class: 'banner warn' }, [d.reason, d.message].filter(Boolean).join(': ')) : '',
    s.schedulingMessage ? h('div', { class: 'banner warn' }, `Scheduler: ${s.schedulingMessage}`) : '',
    kvs([
      ['Age', fmtDur(d.ageMs)],
      ['Started', d.startedAt ? new Date(d.startedAt).toLocaleString() : null],
      ['Restarts', `${s.restarts}${s.restarts1h ? ` (+${s.restarts1h} in 1h)` : ''}`, s.restarts1h > 0],
      ['Pod IP', d.podIP],
      ['Host IP', d.hostIP],
      ['CPU used / req / lim', triple(s.cpu.usage, s.cpu.request, s.cpu.limit, fmtCores)],
      ['Memory used / req / lim', triple(s.mem.usage, s.mem.request, s.mem.limit, (v) => fmtBytes(v, 0))],
      s.memVsLimit && ['RSS / limit', `${Math.round(s.memVsLimit.value * 100)}% (${s.memVsLimit.container})`, s.memVsLimit.value >= 0.9],
      s.throttling && ['CPU throttled', `${Math.round(s.throttling.value * 100)}% (${s.throttling.container})`, s.throttling.value >= 0.25],
      d.deletionAt && ['Terminating since', ago(d.deletionAt), true],
    ]),
    chartsSec(d, { cpu: cpuLim ? { label: 'limit', value: cpuLim } : null, mem: memLim ? { label: 'limit', value: memLim } : null }),
    sec(`Containers (${d.containers.length})`, d.containers.map(containerCard)),
    conditionsSec(d.conditions),
    eventsSec(d.events),
    schedulingSec(d.scheduling, d.volumes),
    labelsSec(d.labels),
    details('Sanitized object (JSON) — env values removed, secrets in args masked', json(d.raw)),
  );
}

// --- node ---
// ---- node drawer: versions, heartbeat, volumes, recent trouble (key/value rows) ----
function nodeInfoKvs(i) {
  if (!i) return [];
  const v = i.versions;
  const hb = i.heartbeat;
  const late = hb?.renewedAgoMs != null && hb.durationS != null && hb.renewedAgoMs > hb.durationS * 1000;
  const lim = i.volumes.limits;
  const t = i.trouble;
  return [
    v.image && [v.image.label, v.image.value],
    v.skew != null && ['Version skew', v.skew === 0 ? 'same minor as the control plane' : v.skew > 0 ? `${v.skew} minor${v.skew === 1 ? '' : 's'} behind ${v.server}` : `ahead of ${v.server}`, v.skew >= 2, 'kubelet may be up to 3 minors behind the API server (2 before 1.28); behind means an upgrade is pending.'],
    hb && ['Heartbeat', hb.renewedAgoMs == null ? '—' : `${fmtDur(hb.renewedAgoMs)} ago${late ? ` (lease is ${hb.durationS}s)` : ''}`, late, 'When the kubelet last renewed its Lease in kube-node-lease. Older than the lease duration: the node is about to be marked NotReady.'],
    lim.length ? ['Volumes attached', `${i.volumes.attached} of ${lim.map((l) => `${l.max} (${l.driver})`).join(', ')}`, lim.some((l) => i.volumes.attached >= l.max), 'Cloud disks this VM can take; at the limit, new pods with a disk stay Pending.'] : i.volumes.attached ? ['Volumes attached', String(i.volumes.attached)] : null,
    [`OOM kills / evictions (${t.windowHours}h)`, `${t.oomKills} / ${t.evictions}${t.reasons.length ? ` · ${t.reasons.join(', ')}` : ''}`, t.oomKills + t.evictions > 0, [...t.oomPods.map((p) => `OOMKilled ${p.key} (${p.container}) ${ago(p.at)}`), ...t.evicted.map((k) => `evicted ${k}`)].join('\n') || null],
  ].filter(Boolean);
}

// ---- node drawer: can it be drained, and what is tied to it ----
function nodeDrainSec(i, s) {
  if (!i) return '';
  const dr = i.drain;
  const r = dr.reschedule;
  const short = (k) => k.split('/').slice(1).join('/');
  const VERDICT = {
    blocked: ['critical', 'drain would hang: a PodDisruptionBudget allows no eviction'],
    data: ['warning', 'drain works, but some pods keep their data on this node'],
    'no-room': ['warning', r && !r.targets ? 'drain works, but there is no other node in this pool to take the pods' : 'drain works, but the other nodes lack room for the pods'],
    gap: ['info', 'drain works; single-replica workloads blink while they move'],
    ok: ['ok', 'safe to drain'],
  };
  const [tone, text] = VERDICT[dr.verdict];
  const why = { 'local-pv': 'its local volume lives on this node', 'zonal-volume': 'its disk is zonal and no other node is in that zone' };
  const items = [];
  for (const p of dr.pdbs) items.push(['critical', `PDB ${p.key} (${p.rule}) blocks the eviction of ${p.pods.join(', ')}`]);
  for (const x of dr.stuck) items.push(['warning', h('span', {}, `stays Pending until it returns: `, linkTo('workload', x.key, short(x.key), 'link mono'), ` — ${why[x.why] ?? x.why}${x.pvcs.length ? ` (${x.pvcs.join(', ')})` : ''}`)]);
  for (const x of dr.hostPathPods) items.push(['warning', `hostPath data: ${x.key} uses ${x.paths.join(', ')} on this node's disk`]);
  if (dr.gaps.length) {
    const MAX = 6;
    const more = dr.gaps.slice(MAX);
    items.push(['info', h('span', {}, `${dr.gaps.length} workload(s) down while moving (all ready replicas are here): `, ...dr.gaps.slice(0, MAX).flatMap((k, n) => [n ? ', ' : '', linkTo('workload', k, short(k), 'link mono')]), more.length ? h('span', { class: 'muted', title: more.map(short).join('\n') }, ` +${more.length} more`) : '')]);
  }
  if (r)
    items.push([
      r.fits ? 'ok' : 'warning',
      r.targets
        ? `${r.pods} pod(s) to move need ${fmtCores(r.need.cpu)} cores / ${fmtBytes(r.need.mem, 0)} requested; ${r.targets} other ${s.role} node(s) have ${fmtCores(r.free.cpu)} / ${fmtBytes(r.free.mem, 0)} free${r.fits ? '' : ' — not enough'}`
        : `${r.pods} pod(s) would move, but no other ready ${s.role} node can take them (node selector / pool)`,
    ]);
  items.push(['none', `${dr.daemonPods} DaemonSet pod(s) stay (drain skips them)`]);

  const lv = i.lives;
  const lives = [];
  for (const c of lv.controlPlane) lives.push([c.ok ? 'info' : 'critical', `${c.component} member: ${c.remaining} of ${c.total} left without it${c.component === 'etcd' ? ` (quorum ${c.quorum})` : ''}`]);
  for (const l of lv.lbs) lives.push([l.onlyHere ? 'warning' : 'info', `load balancer ${l.key}${l.name && l.name !== l.key.split('/')[1] ? ` (${l.name})` : ''}: ${l.onlyHere ? 'its only endpoint' : `1 of ${l.total} endpoints`}${l.hosts ? ` · ${l.hosts} host(s)` : ''}`]);
  for (const v of lv.localVolumes) lives.push(['warning', h('span', {}, 'local volume ', h('button', { class: 'link mono', onclick: () => openDrawer('pvc', v.key) }, v.key), ` ${v.capacity ? fmtBytes(v.capacity, 0) : ''}${v.usedPct != null ? ` · ${Math.round(v.usedPct)}% used` : ''}${v.users.length ? ` · ${v.users.map(short).join(', ')}` : ''}`)]);
  const own = lv.hostNet.filter((x) => !x.daemon);
  for (const x of own) lives.push(['info', `${x.hostNetwork ? 'host network' : 'host ports'}: ${x.key}${x.hostPorts.length ? ` (${x.hostPorts.join(', ')})` : ''}`]);
  const ds = lv.hostNet.length - own.length;
  if (ds) lives.push(['none', `${ds} DaemonSet pod(s) on the host network (CNI, kube-proxy, CSI, exporters)`]);

  const list = (rows) => h('ul', { class: 'dr-list' }, rows.map(([t, txt]) => h('li', {}, toneEl(t, txt))));
  return [sec('Drain check', h('div', { style: { margin: '0 0 6px' } }, toneEl(tone, text)), list(items)), lives.length ? sec('Tied to this node', list(lives)) : ''];
}

// ---- node drawer: who takes the node's requests (CPU and memory), by workload ----
const RQ_COLORS = 8;
// CPU the node spends outside its pods: kernel (network, encryption, disks), kubelet, host processes.
const fmtRate = (b) => (b == null ? '—' : b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB/s` : b >= 1e6 ? `${(b / 1e6).toFixed(b >= 1e7 ? 0 : 1)} MB/s` : b >= 1e3 ? `${(b / 1e3).toFixed(0)} kB/s` : `${Math.round(b)} B/s`);
function nodeHostSec(d) {
  const x = d.host;
  if (!x) return '';
  if (x.error) return sec('Outside pods', h('p', { class: 'dr-note' }, `Not available: ${x.error}`));
  const m = x.modes;
  const c = (v) => (v == null ? '—' : v.toFixed(2));
  const share = (v) => (x.busy ? ` (${Math.round((v / x.busy) * 100)}%)` : '');
  const outsideBad = x.outside != null && x.outside >= 0.5 && x.outside > (x.pods ?? 0);
  let chartEl = '';
  const ch = x.chart;
  if (ch?.error) chartEl = h('div', { class: 'banner warn' }, `Prometheus: ${ch.error}`);
  else if (ch) {
    const series = [
      { key: 'pods', label: 'pods', color: '--series-1', values: ch.pods },
      { key: 'system', label: 'kernel: system', color: '--cat-2', values: ch.system },
      { key: 'softirq', label: 'kernel: softirq (network)', color: '--cat-4', values: ch.softirq },
      { key: 'iowait', label: 'iowait', color: '--cat-6', values: ch.iowait },
    ].filter((y) => y.values.length);
    chartEl = h(
      'div',
      { class: 'panel chart-panel' },
      lineChart(series, { start: ch.start, end: ch.end, step: ch.step, format: (v) => v.toFixed(2), minMax: 0.5 }),
      h('div', { class: 'legend' }, series.map((y) => h('span', {}, h('i', { style: { '--c': `var(${y.color})` } }), y.label))),
    );
  }
  return sec(
    'Outside pods',
    h('p', { class: 'dr-note', style: { margin: '0 0 6px' } }, 'CPU the node uses that no pod is charged for: the kernel (network packets, WireGuard / IPsec encryption, RAID, LVM), kubelet, containerd and host processes. From node_exporter (CPU modes, network cards, disks) and cAdvisor (pods), last 5 minutes.'),
    x.hints.length ? h('div', { class: `banner ${outsideBad ? 'warn' : 'info'}`, style: { display: 'block' } }, x.hints.map((t) => h('div', {}, t))) : '',
    kvs([
      ['Busy', `${c(x.busy)} of ${x.cores ?? '?'} cores`],
      ['Pods', `${c(x.pods)}${x.pods != null ? share(x.pods) : ''}`],
      ['Outside pods', `${c(x.outside)}${x.outside != null ? share(x.outside) : ''}`, outsideBad, 'busy minus pods'],
      ['Kernel: system', c(m.system), (m.system ?? 0) >= 0.5],
      ['Kernel: softirq', c(m.softirq), (m.softirq ?? 0) >= 0.3, 'mostly network packet processing'],
      ['iowait', c(m.iowait), (m.iowait ?? 0) >= 0.5, 'waiting for disks; not busy CPU, but shows a disk bottleneck'],
      (m.steal ?? 0) > 0.05 && ['steal', c(m.steal), true, 'taken by the hypervisor'],
    ]),
    h('section', { class: 'dr-sec' }, h('div', { class: 'sec-head', style: { marginBottom: '6px' } }, h('h3', { style: { margin: 0 } }, 'Pods vs kernel, cores'), h('span', { class: 'spacer' }), h('span', { class: 'muted small', title: 'follows the range of Usage over time' }, 'last ' + state.drawerRange)), chartEl),
    x.net.length
      ? sec(
          'Network',
          tbl(
            ['Interface', { label: 'In', r: true }, { label: 'Out', r: true }],
            x.net.map((n) => h('tr', {}, h('td', { class: 'mono small' }, n.device, n.tunnel ? h('span', { class: 'tag', style: { marginLeft: '6px' }, title: 'encrypted tunnel: the kernel encrypts every byte' }, 'tunnel') : ''), h('td', { class: 'r nowrap' }, fmtRate(n.rx)), h('td', { class: 'r nowrap' }, fmtRate(n.tx)))),
          ),
          h('p', { class: 'dr-note' }, 'Traffic through a tunnel also crosses the physical card: the two are not added up.'),
        )
      : '',
    x.disks.length
      ? sec(
          'Disks',
          tbl(
            ['Device', { label: 'Busy', r: true }, { label: 'Read', r: true }, { label: 'Write', r: true }],
            x.disks.slice(0, 10).map((k) => h('tr', { class: k.busy > 0.8 ? 'warn' : '' }, h('td', { class: 'mono small' }, k.device), h('td', { class: 'r' }, `${Math.round(k.busy * 100)}%`), h('td', { class: 'r nowrap' }, fmtRate(k.read)), h('td', { class: 'r nowrap' }, fmtRate(k.write)))),
          ),
          h('p', { class: 'dr-note' }, 'md = software RAID, dm = LVM / dm-crypt; their traffic is also counted on the disks below them.'),
        )
      : '',
  );
}

// Requested (top) and used now (bottom) on one scale, the allocatable; the same part has
// the same colour in both and a band joins its two pieces: a band that narrows is room
// reserved and not used, one that widens is use above the request.
//   parts: [{ label, color, req, use, onClick? }]
function reqUseBars({ title, parts, alloc, fmt, nodeUsed = null, anyUse = true, nodeLabel = 'node total' }) {
  const W = 1000;
  const BAR = 20;
  const GAP = 34;
  const H = BAR * 2 + GAP;
  const totalReq = parts.reduce((acc, p) => acc + p.req, 0);
  const totalUse = anyUse ? parts.reduce((acc, p) => acc + p.use, 0) : null;
  const scale = Math.max(alloc, totalReq, totalUse ?? 0, nodeUsed ?? 0);
  const x = (v) => (v / scale) * W;
  const svg = svgEl('svg', { class: 'rq-svg', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': `${title}: ${fmt(totalReq)} requested, ${totalUse != null ? fmt(totalUse) : 'unknown'} used, of ${fmt(alloc)}` });
  svg.append(svgEl('rect', { x: 0, y: 0, width: x(alloc), height: BAR, class: 'rq-track' }), svgEl('rect', { x: 0, y: BAR + GAP, width: x(alloc), height: BAR, class: 'rq-track' }));
  let r0 = 0;
  let u0 = 0;
  for (const p of parts) {
    const r1 = r0 + p.req;
    const u1 = u0 + (anyUse ? p.use : 0);
    const g = svgEl('g', { class: 'rq-g' });
    const tip = [p.label, `requested ${fmt(p.req)} (${fmtPct((p.req / alloc) * 100)} of allocatable)`, anyUse ? `used now ${fmt(p.use)}${p.req ? ` — ${fmtPct((p.use / p.req) * 100)} of its request` : ' — no request'}` : 'usage unknown (metrics-server)'];
    if (p.req > 0) g.append(svgEl('rect', { x: x(r0), y: 0, width: Math.max(0.5, x(p.req)), height: BAR, fill: p.color, class: 'rq-seg' }));
    if (anyUse && p.use > 0) g.append(svgEl('rect', { x: x(u0), y: BAR + GAP, width: Math.max(0.5, x(p.use)), height: BAR, fill: p.color, class: 'rq-seg' }));
    if (anyUse && (p.req > 0 || p.use > 0)) g.append(svgEl('polygon', { points: `${x(r0)},${BAR} ${x(r1)},${BAR} ${x(u1)},${BAR + GAP} ${x(u0)},${BAR + GAP}`, fill: p.color, class: 'rq-band' }));
    hoverTip(g, () => tip);
    if (p.onClick) {
      g.style.cursor = 'pointer';
      g.addEventListener('click', p.onClick);
    }
    svg.append(g);
    r0 = r1;
    u0 = u1;
  }
  // Allocatable edge, and on the used bar what the nodes use in total (pods + system daemons).
  svg.append(svgEl('line', { x1: x(alloc), x2: x(alloc), y1: -2, y2: H + 2, class: 'rq-alloc' }));
  if (nodeUsed != null && anyUse) svg.append(svgEl('line', { x1: x(nodeUsed), x2: x(nodeUsed), y1: BAR + GAP - 4, y2: H + 4, class: 'rq-node' }));
  const pctOf = (v) => fmtPct((v / alloc) * 100);
  return h(
    'div',
    { class: 'rq-row' },
    h(
      'div',
      { class: 'rq-head' },
      h('b', {}, title),
      h('span', { class: 'muted' }, `requested ${fmt(totalReq)} (${pctOf(totalReq)})${totalUse != null ? ` · pods use ${fmt(totalUse)} (${pctOf(totalUse)})` : ''}${nodeUsed != null ? ` · ${nodeLabel} ${fmt(nodeUsed)}` : ''} · of ${fmt(alloc)} allocatable · ${fmt(Math.max(0, alloc - totalReq))} free for new pods`),
    ),
    h('div', { class: 'rq-pair' }, h('div', { class: 'rq-lbls' }, h('span', {}, 'requested'), h('span', {}, anyUse ? 'used now' : 'used: unknown')), h('div', { class: 'rq-plot' }, svg)),
  );
}

// Nodes tab, per node pool: who reserved the pool (by namespace), and the workloads that
// reserve the most against what they use. Opens by itself when the pool is booked but idle.
// Overview, one block per node pool: requested vs used, coloured by namespace or workload.
// (The per-workload numbers live in the Workloads list: CPU / memory req, used, % of req.)
function poolRequestsSec(role, nodes, d, { manyPools = false } = {}) {
  const names = new Set(nodes.map((n) => n.name));
  const pods = d.pods.filter((p) => names.has(p.node) && !p.terminal && !p.placeholder);
  if (!pods.length) return '';
  const sumN = (f) => nodes.reduce((acc, n) => acc + (f(n) ?? 0), 0);
  const alloc = { cpu: sumN((n) => n.cpu.allocatable), mem: sumN((n) => n.mem.allocatable) };
  const nodeUse = { cpu: nodes.some((n) => n.cpu.usage != null) ? sumN((n) => n.cpu.usage) : null, mem: nodes.some((n) => n.mem.usage != null) ? sumN((n) => n.mem.usage) : null };
  const anyUse = pods.some((p) => p.cpu.usage != null);
  const agg = (keyOf, init) => {
    const m = new Map();
    for (const p of pods) {
      const k = keyOf(p);
      const g = m.get(k) ?? m.set(k, { key: k, pods: 0, noReq: 0, cpuReq: 0, cpuUse: 0, memReq: 0, memUse: 0, ...init(p) }).get(k);
      g.pods++;
      if (!(p.cpu.request > 0) && !(p.mem.request > 0)) g.noReq++;
      g.cpuReq += p.cpu.request ?? 0;
      g.cpuUse += p.cpu.usage ?? 0;
      g.memReq += p.mem.request ?? 0;
      g.memUse += p.mem.usage ?? 0;
    }
    return [...m.values()];
  };
  const share = (g) => Math.max(g.cpuReq / alloc.cpu, g.memReq / alloc.mem);
  const byNs = agg((p) => p.namespace, () => ({})).sort((x, y) => share(y) - share(x));
  const WLK = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob']);
  const wls = agg(
    (p) => `${p.workload?.kind ?? 'Pod'}/${p.namespace}/${p.workload?.name ?? p.name}`,
    (p) => ({ kind: p.workload?.kind ?? 'Pod', ns: p.namespace, name: p.workload?.name ?? p.name, first: p.name }),
  ).sort((x, y) => y.cpuReq - x.cpuReq || y.memReq - x.memReq);
  // Colour by namespace (default) or by workload: the biggest RQ_COLORS by share of the pool, the rest grey.
  const by = state.poolBy === 'workload' ? 'workload' : 'namespace';
  const global = nsColors(d);
  const ranked = by === 'workload' ? [...wls].sort((x, y) => share(y) - share(x)) : byNs;
  const top = by === 'workload' ? ranked.slice(0, RQ_COLORS) : ranked.filter((g) => global.has(g.key));
  const rest = ranked.filter((g) => !top.includes(g));
  const color = by === 'workload' ? new Map(top.map((g, i) => [g.key, `var(--cat-${i + 1})`])) : global;
  const openOf = (g) => (by === 'namespace' ? () => openDrawer('namespace', g.key) : WLK.has(g.kind) ? () => openDrawer('workload', g.key) : () => openDrawer('pod', `${g.ns}/${g.first}`));
  const nameOfG = (g) => (by === 'namespace' ? g.key : `${g.name} (${g.ns})`);
  const parts = (rf, uf) =>
    [
      ...top.map((g) => ({ label: `${by === 'namespace' ? 'namespace' : g.kind === 'Pod' ? 'pod' : g.kind.toLowerCase()} ${nameOfG(g)} · ${g.pods} pod${g.pods === 1 ? '' : 's'}`, color: color.get(g.key), req: g[rf], use: g[uf], onClick: openOf(g) })),
      rest.length ? { label: `${rest.length} other ${by === 'namespace' ? 'namespace(s)' : 'workload(s)'}`, color: 'var(--ink-3)', req: rest.reduce((acc, g) => acc + g[rf], 0), use: rest.reduce((acc, g) => acc + g[uf], 0) } : null,
    ].filter(Boolean);
  const pct = (v, a) => fmtPct((v / a) * 100);
  const legend = h(
    'div',
    { class: 'legend rq-legend' },
    top.map((g) =>
      h(
        'span',
        { class: 'rq-leg', title: `CPU ${fmtCores(g.cpuReq)} requested${anyUse ? `, ${fmtCores(g.cpuUse)} used` : ''} · memory ${fmtBytes(g.memReq, 0)} requested${anyUse ? `, ${fmtBytes(g.memUse, 0)} used` : ''}`, onclick: openOf(g) },
        h('i', { style: { '--c': color.get(g.key) } }),
        midTrunc(nameOfG(g), 40),
        h('small', { class: 'muted' }, ` ${pct(g.cpuReq, alloc.cpu)} / ${pct(g.memReq, alloc.mem)}`),
      ),
    ),
    rest.length ? h('span', {}, h('i', { style: { '--c': 'var(--ink-3)' } }), `${rest.length} other`) : '',
  );
  const byToggle = h(
    'div',
    { class: 'ranges rq-by' },
    h('span', { class: 'muted small' }, 'colour by'),
    ['namespace', 'workload'].map((v) =>
      h(
        'button',
        {
          class: 'range',
          'aria-pressed': String(v === by),
          onclick: () => {
            state.poolBy = v;
            store.set('poolBy', v);
            render();
          },
        },
        v,
      ),
    ),
  );
  const totals = { cpuReq: wls.reduce((acc, g) => acc + g.cpuReq, 0), cpuUse: wls.reduce((acc, g) => acc + g.cpuUse, 0), memReq: wls.reduce((acc, g) => acc + g.memReq, 0), memUse: wls.reduce((acc, g) => acc + g.memUse, 0) };
  const noReq = pods.filter((p) => !(p.cpu.request > 0) && !(p.mem.request > 0)).length;
  // Booked but idle: requests ≥ 80% of the pool, pods use under a third of what they requested.
  const idleCpu = anyUse && totals.cpuReq >= 0.8 * alloc.cpu && totals.cpuUse < totals.cpuReq / 3;
  const idleMem = anyUse && totals.memReq >= 0.8 * alloc.mem && totals.memUse < totals.memReq / 3;
  const msgs = [];
  if (idleCpu) msgs.push(`CPU: ${fmtCores(totals.cpuReq)} of ${fmtCores(alloc.cpu)} cores reserved, pods use ${fmtCores(totals.cpuUse)} — ${fmtCores(totals.cpuReq - totals.cpuUse)} cores reserved and idle. New pods may not fit although the nodes are idle.`);
  if (idleMem) msgs.push(`Memory: ${fmtBytes(totals.memReq, 0)} of ${fmtBytes(alloc.mem, 0)} reserved, pods use ${fmtBytes(totals.memUse, 0)}.`);
  if (noReq) msgs.push(`${noReq} of ${pods.length} pods have no CPU or memory request: the scheduler does not count them, and under pressure they are evicted first.`);
  const summary = h(
    'div',
    { class: 'rq-pool-head' },
    manyPools ? roleChip(role) : '',
    h('span', { class: manyPools ? 'muted' : '' }, `${manyPools ? ' · ' : ''}CPU ${fmtPct((totals.cpuReq / alloc.cpu) * 100)} requested${anyUse ? `, ${fmtPct((totals.cpuUse / alloc.cpu) * 100)} used` : ''} · memory ${fmtPct((totals.memReq / alloc.mem) * 100)} requested${anyUse ? `, ${fmtPct((totals.memUse / alloc.mem) * 100)} used` : ''}`),
    idleCpu || idleMem ? h('span', { class: 'tag warn', style: { marginLeft: '8px' } }, 'booked but idle') : '',
    noReq ? h('span', { class: 'tag', style: { marginLeft: '6px' } }, `${noReq} pod${noReq === 1 ? "" : "s"} without requests`) : '',
  );
  return h(
    'div',
    { class: 'panel rq-pool' },
    summary,
    h(
      'div',
      { class: 'rq-pool-body' },
      msgs.length ? h('div', { class: `banner ${idleCpu || idleMem ? 'warn' : 'info'}`, style: { display: 'block' } }, msgs.map((t) => h('div', {}, t))) : '',
      h('div', { class: 'rq-head' }, h('p', { class: 'dr-note', style: { margin: 0 } }, `All nodes of the pool together. Top: what is requested, bottom: what the pods use now; one colour per ${by} (click to open it), the band joins its two pieces — narrowing = reserved but idle. The dashed line on the used bar is what the nodes use in total.`), byToggle),
      reqUseBars({ title: 'CPU', parts: parts('cpuReq', 'cpuUse'), alloc: alloc.cpu, fmt: fmtCores, nodeUsed: nodeUse.cpu, anyUse, nodeLabel: 'nodes total' }),
      reqUseBars({ title: 'Memory', parts: parts('memReq', 'memUse'), alloc: alloc.mem, fmt: (v) => fmtBytes(v, 0), nodeUsed: nodeUse.mem, anyUse, nodeLabel: 'nodes total' }),
      legend,
      h(
        'button',
        {
          class: 'link small',
          onclick: () => {
            state.wl = { ...state.wl, view: 'list', q: '', ns: '', kind: '', problems: false };
            store.set('wlFilters', state.wl);
            state.wlSort = { key: 'cpuReq', dir: -1 };
            store.set('wlSort', state.wlSort);
            setView('workloads');
          },
        },
        `${wls.length} workloads by CPU requested, with use as % of request →`,
      ),
    ),
  );
}

function nodeRequestsSec(d) {
  const res = Object.fromEntries(d.resources.map((r) => [r.resource, r]));
  const allocCpu = res.cpu?.allocatable;
  const allocMem = res.memory?.allocatable;
  if (!allocCpu || !allocMem || !d.pods.length) return '';
  const WL = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob']);
  const by = state.nodeReqBy === 'pod' ? 'pod' : 'workload';
  const groups = new Map();
  for (const p of d.pods) {
    const kind = p.workload?.kind ?? 'Pod';
    const wlName = p.workload?.name ?? p.name;
    // By pod: every pod its own piece (several replicas of one StatefulSet on this node apart).
    const key = by === 'pod' ? `pod/${p.namespace}/${p.name}` : `${kind}/${p.namespace}/${wlName}`;
    const name = by === 'pod' ? p.name : wlName;
    if (!groups.has(key)) groups.set(key, { key, kind, ns: p.namespace, name, wlKey: `${kind}/${p.namespace}/${wlName}`, wlName, pods: [], cpuReq: 0, memReq: 0, cpuUse: 0, memUse: 0, cpuLim: 0, memLim: 0, restarts: 0, useKnown: false });
    const g = groups.get(key);
    g.pods.push(p);
    g.cpuReq += p.cpu.request ?? 0;
    g.memReq += p.mem.request ?? 0;
    g.cpuLim += p.cpu.limit ?? 0;
    g.memLim += p.mem.limit ?? 0;
    g.restarts += p.restarts ?? 0;
    if (p.cpu.usage != null || p.mem.usage != null) g.useKnown = true;
    g.cpuUse += p.cpu.usage ?? 0;
    g.memUse += p.mem.usage ?? 0;
  }
  const share = (g) => Math.max(g.cpuReq / allocCpu, g.memReq / allocMem);
  const list = [...groups.values()].sort((a, b) => share(b) - share(a));
  const top = list.slice(0, RQ_COLORS);
  const rest = list.slice(RQ_COLORS);
  const color = new Map(top.map((g, i) => [g.key, `var(--cat-${i + 1})`]));
  const label = (g) => (by === 'pod' ? `pod ${g.ns}/${g.name}${g.kind === 'Pod' ? '' : ` (${g.kind} ${g.wlName})`}` : `${g.kind === 'Pod' ? '' : `${g.kind} `}${g.ns}/${g.name}`);
  const openG = (g) => (by === 'workload' && WL.has(g.kind) ? openDrawer('workload', g.key) : openDrawer('pod', `${g.ns}/${g.pods[0].name}`));

  // Requested (top) and used now (bottom) on one scale, the node's allocatable; the same
  // workload has the same colour in both and a band joins its two pieces: a band that
  // narrows is room reserved and not used, one that widens is use above the request.
  const pair = (title, reqField, useField, alloc, fmt, nodeUsed) =>
    reqUseBars({
      title,
      alloc,
      fmt,
      nodeUsed,
      anyUse: list.some((g) => g.useKnown),
      parts: [
        ...top.map((g) => ({ label: label(g), color: color.get(g.key), req: g[reqField], use: g[useField], onClick: () => openG(g) })),
        rest.length ? { label: `${rest.length} other ${by === 'pod' ? 'pod(s)' : 'workload(s)'}`, color: 'var(--ink-3)', req: rest.reduce((acc, g) => acc + g[reqField], 0), use: rest.reduce((acc, g) => acc + g[useField], 0) } : null,
      ].filter(Boolean),
    });
  const used = (x) => (x == null ? null : x);
  const pct = (v, a) => h('small', { class: 'muted' }, ` ${fmtPct((v / a) * 100)}`);
  // Requested a lot, using little: the space others cannot get.
  const idle = (g) => g.useKnown && share(g) >= 0.05 && ((g.cpuReq / allocCpu >= 0.05 && g.cpuUse < g.cpuReq * 0.2) || (g.memReq / allocMem >= 0.05 && g.memUse < g.memReq * 0.3));
  // Uses clearly more memory than it asked for: the node is fuller than the scheduler sees.
  const above = (g) => g.useKnown && g.memReq > 0 && g.memUse > g.memReq * 1.5 && g.memUse - g.memReq > 64 * 1024 * 1024;
  const row = (g) =>
    h(
      'tr',
      { class: worst(g).tone === 'critical' ? 'bad' : worst(g).tone === 'warning' ? 'warn' : '' },
      h('td', { class: 'name' }, h('span', { class: 'rq-dot', style: { background: color.get(g.key) ?? 'var(--ink-3)' } }), by === 'workload' && WL.has(g.kind) ? linkTo('workload', g.key, midTrunc(g.name, 40)) : linkTo('pod', `${g.ns}/${g.pods[0].name}`, midTrunc(g.name, 40)), h('small', {}, by === 'pod' ? (g.kind === 'Pod' ? `pod · ${g.ns}` : h('span', {}, `${g.kind} `, linkTo('workload', g.wlKey, g.wlName, 'link small'), ` · ${g.ns}`)) : `${g.kind === 'Pod' ? 'pod' : g.kind} · ${g.ns}${g.pods.length > 1 ? ` · ${g.pods.length} pods here` : ''}`)),
      h('td', { class: 'status-cell' }, statusCell(g)),
      h('td', { class: 'r' }, g.restarts ? h('b', {}, String(g.restarts)) : h('span', { class: 'muted' }, '0')),
      h('td', { class: 'r nowrap' }, g.cpuReq ? fmtCores(g.cpuReq) : h('span', { class: 'muted' }, '—'), g.cpuReq ? pct(g.cpuReq, allocCpu) : '', limText(g.cpuLim, fmtCores)),
      h('td', { class: 'r nowrap' }, g.useKnown ? fmtCores(g.cpuUse) : '—'),
      h('td', { class: 'r nowrap' }, g.memReq ? fmtBytes(g.memReq, 0) : h('span', { class: 'muted' }, '—'), g.memReq ? pct(g.memReq, allocMem) : '', limText(g.memLim, (v) => fmtBytes(v, 0))),
      h('td', { class: 'r nowrap' }, g.useKnown ? fmtBytes(g.memUse, 0) : '—'),
      h('td', {}, idle(g) ? h('span', { class: 'tag warn', title: 'Requests far above what it uses now: the scheduler keeps this room for it, other pods cannot get it.' }, 'over-requested') : above(g) ? h('span', { class: 'tag', title: `Uses ${fmtBytes(g.memUse, 0)} of memory against ${fmtBytes(g.memReq, 0)} requested: the node is fuller than the scheduler thinks; under memory pressure such pods are evicted first.` }, 'above request') : !g.cpuReq && !g.memReq ? h('span', { class: 'tag', title: 'No requests: BestEffort, first to be evicted under pressure, invisible to the scheduler.' }, 'no requests') : ''),
    );
  const TONE_RANK = { critical: 0, warning: 1, info: 2, none: 3, ok: 4 };
  const worst = (g) => [...g.pods].sort((a, b) => (TONE_RANK[a.tone] ?? 5) - (TONE_RANK[b.tone] ?? 5))[0];
  const statusCell = (g) => {
    const w = worst(g);
    if (g.pods.length === 1 || w.tone === 'critical' || w.tone === 'warning') return toneEl(w.tone, g.pods.length === 1 ? w.status : `${w.status} (${g.pods.filter((p) => p.tone === w.tone).length} of ${g.pods.length})`);
    return toneEl('ok', `${g.pods.length} running`);
  };
  const limText = (lim, fmt) => (lim ? h('small', { class: 'muted', style: { display: 'block' } }, `lim ${fmt(lim)}`) : h('small', { class: 'muted', style: { display: 'block' } }, 'no limit'));
  const cols = [by === 'pod' ? 'Pod' : 'Workload', 'Status', { label: 'Restarts', r: true }, { label: 'CPU req', r: true }, { label: 'used', r: true }, { label: 'Mem req', r: true }, { label: 'used', r: true }, ''];
  const byToggle = h(
    'div',
    { class: 'ranges rq-by' },
    h('span', { class: 'muted small' }, 'by'),
    ['workload', 'pod'].map((v) =>
      h(
        'button',
        {
          class: 'range',
          'aria-pressed': String(v === by),
          onclick: () => {
            state.nodeReqBy = v;
            store.set('nodeReqBy', v);
            renderDrawer();
          },
        },
        v,
      ),
    ),
  );
  const SHOW = 12;
  // The biggest SHOW, plus any with a problem (a crashing pod must not hide under "more").
  const bad = (g) => ['critical', 'warning'].includes(worst(g).tone);
  const shown = list.filter((g, i) => i < SHOW || bad(g));
  const hidden = list.filter((g) => !shown.includes(g));
  const s = d.summary;
  return sec(
    `Requested vs used, by ${by}`,
    h('div', { class: 'rq-head' }, h('p', { class: 'dr-note', style: { margin: 0 } }, `Top: what the scheduler has handed out on this node; bottom: what the pods use now (metrics-server). Same colour = same ${by}, the band joins its two pieces: narrowing = reserved but idle, widening = using more than it asked for. A new pod fits only into what is left of the requests. The dashed line on the used bar is the whole node (pods plus system daemons). Click a piece to open it.`), byToggle),
    pair('CPU', 'cpuReq', 'cpuUse', allocCpu, fmtCores, used(s.cpu.usage)),
    pair('Memory', 'memReq', 'memUse', allocMem, (v) => fmtBytes(v, 0), used(s.mem.usage)),
    tbl(cols, shown.map(row)),
    hidden.length ? details(`${hidden.length} more`, tbl(cols, hidden.map(row))) : '',
  );
}

function renderNodeDrawer(d) {
  const s = d.summary;
  const ni = d.nodeInfo;
  const ready = d.conditions.find((c) => c.type === 'Ready');
  return h(
    'div',
    {},
    h(
      'div',
      { class: 'dr-tags' },
      toneEl(ready?.status === 'True' ? 'ok' : 'critical', ready?.status === 'True' ? 'Ready' : 'NotReady'),
      roleChip(s.role),
      d.unschedulable ? h('span', { class: 'tag warn' }, 'cordoned') : '',
      ...s.pressure.map((c) => toneEl('warning', c.type)),
    ),
    sec(
      'Resources',
      tbl(
        ['Resource', { label: 'Capacity', r: true }, { label: 'Allocatable', r: true }, { label: 'Requests', r: true }, { label: 'Limits', r: true }, { label: 'Used', r: true }],
        d.resources.map((r) => {
          const p = (v) => (v != null && r.allocatable ? ` (${fmtPct((v / r.allocatable) * 100)})` : '');
          return h(
            'tr',
            {},
            h('td', {}, h('b', {}, r.resource)),
            h('td', { class: 'r' }, fmtRes(r.capacity, r.unit)),
            h('td', { class: 'r' }, fmtRes(r.allocatable, r.unit)),
            h('td', { class: 'r' }, r.requests == null ? '—' : `${fmtRes(r.requests, r.unit)}${p(r.requests)}`),
            h('td', { class: 'r' }, r.limits == null ? '—' : `${fmtRes(r.limits, r.unit)}${p(r.limits)}`),
            h('td', { class: 'r' }, r.usage == null ? '—' : `${fmtRes(r.usage, r.unit)}${p(r.usage)}`),
          );
        }),
      ),
      s.disks.length
        ? h(
            'div',
            { class: 'dr-gauges', style: { marginTop: '8px' } },
            s.disks.map((dk) => h('div', { class: 'dr-gauge' }, h('span', { class: 'k mono', title: dk.device ?? '' }, dk.mount), meter(dk.usedPct, { tone: usageTone(dk.usedPct, 80, 90) }), h('span', { class: 'num' }, `${fmtPct(dk.usedPct)} of ${fmtBytes(dk.size, 0)} · ${fmtBytes(dk.avail, 0)} free`))),
          )
        : '',
    ),
    nodeRequestsSec(d),
    chartsSec(d, { cpu: { label: 'allocatable', value: s.cpu.allocatable }, mem: { label: 'allocatable', value: s.mem.allocatable } }),
    kvs([
      ...d.addresses.map((a) => [a.type, a.address]),
      ['Kubelet', ni.kubeletVersion],
      ['OS', ni.osImage],
      ['Kernel', ni.kernelVersion],
      ['Runtime', ni.containerRuntimeVersion],
      ['Arch', ni.architecture],
      ['Pod CIDR', d.podCIDRs.join(', ') || null],
      ['Provider ID', d.providerID],
      ['Age', fmtDur(d.ageMs)],
      ...nodeInfoKvs(d.info),
    ]),
    ...nodeDrainSec(d.info, s),
    nodeHostSec(d),
    conditionsSec(d.conditions),
    d.taints.length ? sec('Taints', h('div', { class: 'taints' }, d.taints.map((t) => h('span', { class: 'tag' }, `${t.key}${t.value ? `=${t.value}` : ''}:${t.effect}`)))) : '',
    eventsSec(d.events),
    d.images.length
      ? details(`Images (${d.imageCount}, ${fmtBytes(d.imageBytes, 0)} on disk) — largest ${d.images.length}`, tbl(['Image', { label: 'Size', r: true }], d.images.map((i) => h('tr', {}, h('td', { class: 'mono small' }, i.name), h('td', { class: 'r' }, fmtBytes(i.size, 0))))))
      : '',
    labelsSec(d.labels),
  );
}

// --- workload ---
// ---- Related objects (workload drawer): what refers to it, what it refers to ----
// Under the related-objects map: every Service and Ingress as a link (the map may hide some hosts).
function relLinks(r, short) {
  const ings = [...new Set(r.routes.map((x) => x.ingress).filter(Boolean))].sort();
  if (!r.services.length && !ings.length) return '';
  const row = (label, items) =>
    items.length ? h('div', { class: 'rel-links' }, h('span', { class: 'muted' }, `${label}: `), ...items.flatMap((it, i) => [i ? ', ' : '', it])) : '';
  return h(
    'div',
    { class: 'small', style: { margin: '6px 0 10px' } },
    row('Services', r.services.map((s) => linkTo('service', s.key, short(s.key), 'link mono small'))),
    row('Ingresses', ings.map((k) => linkTo('ingress', k, short(k), 'link mono small'))),
  );
}

function relatedSec(r) {
  if (!r) return '';
  const g = graph();
  const wid = `w:${r.key}`;
  const [kind, ns, name] = r.key.split('/');
  let route = 0;
  const MAX_HOSTS = 8;
  const short = (k) => (k.split('/')[0] === ns ? k.split('/').slice(1).join('/') : k);

  // hosts (left) → services → workload → volumes / config (right)
  const hostTone = (hh) => {
    const routes = r.routes.filter((x) => x.host === hh.host);
    if (routes.some((x) => x.state === 'down' || x.state === 'missing' || x.state === 'badport')) return 'critical';
    if (hh.served?.error) return 'warning';
    if (hh.served && (!hh.served.chainOk || !hh.served.hostnameOk || (hh.served.daysLeft ?? 99) < 0)) return 'critical';
    if (hh.cert && !hh.cert.ready) return 'warning';
    return 'ok';
  };
  const hostList = r.hosts.slice(0, MAX_HOSTS);
  for (const hh of hostList) {
    const routes = r.routes.filter((x) => x.host === hh.host);
    g.node(`h:${hh.host}`, {
      col: 0,
      kind: 'host',
      title: hh.host,
      sub: `${routes.map((x) => x.path).join(' ')}${hh.tls ? ' · TLS' : ' · no TLS'}${hh.access && hh.access !== 'open' ? ` · ${hh.access}` : ''}`,
      tone: hostTone(hh),
      tip: [
        hh.host,
        ...routes.map((x) => `${x.path} → ${x.service} (${x.state}) · ingress ${x.ingress}`),
        hh.lb ? `load balancer ${hh.lb}` : '',
        hh.cert ? `cert-manager ${hh.cert.key}${hh.cert.ready ? '' : ' — NOT READY'}` : hh.tlsSource ? `TLS from ${hh.tlsSource.kind}` : '',
        hh.served?.error ? `TLS probe failed: ${hh.served.error}` : hh.served ? `serves: ${hh.served.issuer ?? ''}${hh.served.daysLeft != null ? ` · ${Math.round(hh.served.daysLeft)} days left` : ''}${hh.served.hostnameOk === false ? ' · NAME MISMATCH' : ''}${hh.served.chainOk === false ? ' · UNTRUSTED' : ''}` : '',
        `access: ${hh.access}`,
        'click for the ingress',
      ],
      onClick: routes[0]?.ingress ? () => openDrawer('ingress', routes[0].ingress) : undefined,
    });
  }
  if (r.hosts.length > MAX_HOSTS) g.node('h:more', { col: 0, kind: 'host', title: `+${r.hosts.length - MAX_HOSTS} more hosts`, sub: 'see the table below', tone: 'none', tip: r.hosts.slice(MAX_HOSTS).map((x) => x.host) });

  for (const s of r.services) {
    const sid = `s:${s.key}`;
    g.node(sid, {
      col: 1,
      kind: 'service',
      title: short(s.key),
      sub: `${s.headless ? 'headless' : s.type} · ${s.ports.map((p) => p.port).join(', ')} · ${s.endpoints.ready}/${s.endpoints.total} ready`,
      tone: s.endpoints.ready === 0 ? 'critical' : s.endpoints.ready < s.endpoints.total ? 'warning' : 'ok',
      tags: s.type === 'LoadBalancer' ? ['LB'] : [],
      tip: [`Service ${s.key}`, `ports ${s.ports.map((p) => `${p.port}→${p.targetPort}${p.nodePort ? ` (node ${p.nodePort})` : ''}`).join(', ')}`, s.externalIPs.length ? `external ${s.externalIPs.join(', ')}` : '', s.ingresses.length ? `ingresses: ${[...new Set(s.ingresses)].join(', ')}` : '', 'click for details'],
      onClick: () => openDrawer('service', s.key),
    });
    const rr = route++;
    g.edge(sid, wid, rr, { bad: s.endpoints.ready === 0 });
    const chain = [sid, wid];
    for (const x of r.routes.filter((y) => y.service === s.key)) {
      const hid = hostList.some((hh) => hh.host === x.host) ? `h:${x.host}` : 'h:more';
      g.edge(hid, sid, rr, { bad: x.state !== 'ok' });
      chain.push(hid);
    }
    g.route(rr, chain);
  }

  g.node(wid, { col: 2, kind: 'workload', title: name, sub: `${kind.toLowerCase()} · ${ns}${r.nodes.length ? ` · ${r.nodes.length} node${r.nodes.length === 1 ? '' : 's'}` : ''}`, tone: 'ok', tip: [r.key, r.nodes.length ? `on ${r.nodes.join(', ')}` : 'no pods running'] });

  for (const v of r.pvcs) {
    const id = `v:${v.key}`;
    g.node(id, {
      col: 3,
      kind: 'service',
      title: v.key.split('/')[1],
      tail: true,
      sub: `PVC · ${v.class ?? 'no class'} · ${v.capacity ? fmtBytes(v.capacity, 0) : '?'}${v.usedPct != null ? ` · ${Math.round(v.usedPct)}% used` : ''}`,
      tone: v.phase !== 'Bound' ? 'critical' : v.usedPct >= 85 ? 'warning' : 'ok',
      tip: [`PVC ${v.key} (${v.phase})`, v.volumeName ? `PV ${v.volumeName}` : '', v.node ? `local to node ${v.node}` : v.zone ? `zone ${v.zone}` : '', v.daysToFull != null ? `full in ~${Math.round(v.daysToFull)} days` : '', 'click for details'],
      onClick: () => openDrawer('pvc', v.key),
    });
    g.edge(wid, id, route++);
  }
  const { nodes, edges } = g.out();
  const cols = [
    r.hosts.length ? { title: 'Ingress hosts', weight: 1.2, col: 0 } : null,
    r.services.length ? { title: 'Services', weight: 1.1, col: 1 } : null,
    { title: 'Workload', weight: 0.9, col: 2, layout: 'centre' },
    r.pvcs.length ? { title: 'Volumes', weight: 1.2, col: 3 } : null,
  ].filter(Boolean);
  const remap = new Map(cols.map((c, i) => [c.col, i]));
  for (const n of nodes) n.col = remap.get(n.col);

  const wrap = h('div', { class: 'panel nm-panel', style: { padding: '8px 10px' } });
  requestAnimationFrame(() => {
    const width = wrap.getBoundingClientRect().width - 20;
    wrap.replaceChildren(flowMap({ columns: cols.map(({ title, weight, layout }) => ({ title, weight, layout })), nodes, edges, width, minWidth: 640, colGap: 30, label: 'Related objects' }));
  });

  // ---- policies, scaling, monitoring ----
  const none = (t) => h('span', { class: 'muted' }, t);
  const rows = [];
  for (const x of r.hpas)
    rows.push(['HPA', x.name, toneEl(x.tone, x.problem ?? `${x.current ?? '?'} replicas (min ${x.min}, max ${x.max})${x.atMax ? ' · at max' : ''}`), x.metrics.map((m) => `${m.name} ${m.current ?? '?'} / ${m.target}`).join(' · ')]);
  if (!r.hpas.length) rows.push(['HPA', none('none'), none('fixed replica count'), '']);
  for (const x of r.pdbs) rows.push(['PodDisruptionBudget', x.name, toneEl(x.tone, x.blocks ? 'blocks node drain' : `${x.allowed} disruption${x.allowed === 1 ? '' : 's'} allowed`), `${x.rule} · ${x.healthy ?? 0}/${x.expected} healthy`]);
  if (!r.pdbs.length) rows.push(['PodDisruptionBudget', none('none'), none('a drain may evict all pods at once'), '']);
  for (const x of r.netpols)
    rows.push(['NetworkPolicy', x.name, x.types.join(' + '), [x.ingress ? `in: ${x.ingress.rules ? `${x.ingress.from.join('; ') || 'any'}${x.ingress.ports.length ? ` → ${x.ingress.ports.join(', ')}` : ''}` : 'deny all'}` : '', x.egress ? `out: ${x.egress.rules ? `${x.egress.to.join('; ') || 'any'}${x.egress.ports.length ? ` → ${x.egress.ports.join(', ')}` : ''}` : 'deny all'}` : ''].filter(Boolean).join(' · ')]);
  if (!r.netpols.length) rows.push(['NetworkPolicy', none('none'), r.netpolsKnown ? none('all traffic allowed') : none('not readable (RBAC)'), '']);
  for (const x of r.monitors) rows.push([x.kind, short(x.key), toneEl('ok', 'scraped'), `${x.via.length ? `via ${x.via.map(short).join(', ')} · ` : ''}${x.ports.join(', ')}`]);
  if (!r.monitors.length && r.monitoringUsed) rows.push(['ServiceMonitor', none('none'), none(r.services.length ? 'not scraped by Prometheus (no monitor selects its Services)' : 'no Service to scrape'), '']);

  return sec(
    'Related objects',
    h('p', { class: 'dr-note', style: { margin: '0 0 6px' } }, 'Ingress hosts and Services in front of it, volumes behind it (Secrets and ConfigMaps: see Configuration below); hover a box for details, click a host, Service or volume to open it.'),
    wrap,
    relLinks(r, short),
    tbl(['Kind', 'Name', 'State', 'Details'], rows.map(([k, n, st, det]) => h('tr', {}, h('td', { class: 'small nowrap' }, k), h('td', { class: 'mono small' }, n), h('td', {}, st), h('td', { class: 'small' }, det)))),
    r.hosts.length > MAX_HOSTS
      ? details(
          `All ${r.hosts.length} ingress hosts`,
          tbl(['Host', 'Paths', 'TLS', 'Access', 'Ingress'], r.hosts.map((hh) => h('tr', {}, h('td', { class: 'mono small' }, hh.host), h('td', { class: 'small' }, r.routes.filter((x) => x.host === hh.host).map((x) => x.path).join(' ')), h('td', { class: 'small' }, hh.tls ? (hh.cert ? 'cert-manager' : (hh.tlsSource?.kind ?? 'yes')) : 'no'), h('td', { class: 'small' }, hh.access), h('td', { class: 'small' }, [...new Set(r.routes.filter((x) => x.host === hh.host).map((x) => x.ingress))].map((k) => h('div', {}, linkTo('ingress', k, short(k), 'link small'))))))),
        )
      : '',
  );
}

// ---- Configuration of one workload (drawer): Secrets / ConfigMaps / SA → remote keys → stores, and who else uses them ----
function configDrawerSec(d, sel) {
  const w = d?.wiring;
  const x = w?.workloads.find((y) => y.key === sel);
  if (!x) return '';
  const objByKey = new Map(w.objects.map((o) => [`${o.kind}|${o.key}`, o]));
  const objsOf = (y) => [...y.refs.map((r) => objByKey.get(`${r.kind}|${r.key}`)), objByKey.get(`serviceAccount|${y.sa}`)].filter(Boolean);
  const anySource = w.objects.some((o) => o.source);
  const objs = objsOf(x);
  const wrap = h('div', { class: 'panel nm-panel' });
  requestAnimationFrame(() => {
    const width = wrap.getBoundingClientRect().width - 32;
    wrap.replaceChildren(
      wiringMap(w, d, { width, focus: sel, showConfigMaps: true, allServiceAccounts: true, onlySourced: false, showItems: true, minWidth: 640, onOpen: (kind, key) => openDrawer(kind, key) }),
    );
  });
  // Who else depends on the same Secrets / remote keys / vault objects: what a rotation touches.
  const rows = [];
  for (const o of objs.filter((y) => y.kind === 'secret' || y.kind === 'configMap')) {
    const others = o.users.filter((u) => u !== sel);
    rows.push({ what: `${o.kind === 'secret' ? 'Secret' : 'ConfigMap'} ${o.name}`, where: o.source ? o.source.store : o.kind === 'secret' ? 'no known source' : '—', others });
    for (const it of o.source?.items ?? []) {
      const viaOthers = w.objects.filter((y) => y !== o && (y.source?.items ?? []).some((z) => z.id === it.id));
      const users = [...new Set([...others, ...viaOthers.flatMap((y) => y.users)])].filter((u) => u !== sel);
      rows.push({ what: `  ${it.label}`, item: true, where: `${o.source.kind === 'externalsecret' ? 'remote key' : o.source.kind === 'akv2k8s' ? 'Key Vault object' : 'Certificate'}${viaOthers.length ? ` · also in ${viaOthers.map((y) => y.key).join(', ')}` : ''}`, others: users });
    }
  }
  const sa = objs.find((o) => o.kind === 'serviceAccount');
  return sec(
    'Configuration',
    h('p', { class: 'dr-note', style: { margin: '0 0 6px' } }, `ServiceAccount ${sa?.name ?? 'default'}${sa?.identity ? ` → ${sa.identity.label}` : ''} · names only, never values`),
    wrap,
    rows.length
      ? h(
          'div',
          { class: 'table-wrap', style: { marginTop: '10px' } },
          h(
            'table',
            {},
            h('thead', {}, h('tr', {}, ['Secret / key', anySource ? 'Source' : null, 'Also used by (a change or rotation touches them too)'].filter(Boolean).map((c) => h('th', {}, c)))),
            h(
              'tbody',
              {},
              rows.map((r) =>
                h(
                  'tr',
                  { class: r.item ? 'dim' : '' },
                  h('td', { class: `mono small ${r.item ? '' : 'name'}`, style: r.item ? { paddingLeft: '28px' } : null }, r.what.trim()),
                  anySource ? h('td', { class: 'small' }, r.where) : '',
                  h('td', { class: 'small' }, r.others.length ? r.others.map((u) => h('span', { style: { marginRight: '10px' } }, u.startsWith('Pod/') ? u.split('/')[2] : linkTo('workload', u, `${u.split('/')[1]}/${u.split('/')[2]}`, 'link'))) : h('span', { class: 'muted' }, 'only this workload')),
                ),
              ),
            ),
          ),
        )
      : h('p', { class: 'muted' }, 'This workload references no Secret or ConfigMap.'),
);
  }

// ---- ServiceAccount and RBAC of one workload (drawer) ----
function accessSec(a) {
  if (!a) return '';
  const none = (t) => h('span', { class: 'muted' }, t);
  const top = kvs([
    ['ServiceAccount', a.saFound && state.drawer?.kind === 'workload' ? h('span', {}, linkTo('subject', `ServiceAccount/${state.drawer.key.split('/')[1]}/${a.serviceAccount}`, a.serviceAccount), h('span', { class: 'muted' }, ' · all its rights')) : `${a.serviceAccount}${a.saFound ? '' : ' (missing)'}`, !a.saFound],
    ['API token in pods', a.automount ? 'mounted' : 'not mounted', false, a.automount ? 'The pods get a token for this ServiceAccount at /var/run/secrets/kubernetes.io/serviceaccount: anyone inside the container can call the API with these rights.' : 'automountServiceAccountToken: false — the pods cannot call the API.'],
    a.identity && ['Cloud identity', `${a.identity.kind}: ${a.identity.id}`],
    a.imagePullSecrets.length && ['Image pull secrets', a.imagePullSecrets.join(', ')],
  ].filter(Boolean));
  const tag = (t) => h('span', { class: 'tag warn' }, t);
  const body = !a.rbacKnown
    ? h('p', { class: 'muted' }, 'Roles and bindings are not readable (RBAC: list roles / rolebindings / clusterroles / clusterrolebindings).')
    : !a.bindings.length
      ? h('p', { class: 'muted' }, `No Role or ClusterRole is bound to this ServiceAccount: ${a.automount ? 'its token works, but' : ''} it can do nothing beyond discovery.`)
      : tbl(
          ['Role', 'Scope', 'Rules'],
          a.bindings.map((b) =>
            h(
              'tr',
              {},
              h('td', { class: 'mono small', title: `${b.binding}\nvia ${b.via}` }, b.role.replace(/^(Cluster)?Role /, ''), h('small', { class: 'muted', style: { display: 'block' } }, `${b.role.startsWith('ClusterRole') ? 'ClusterRole' : 'Role'}${b.via === 'ServiceAccount' ? '' : ` · via ${b.via}`}`)),
              h('td', { class: 'small nowrap' }, b.scope),
              h(
                'td',
                { class: 'small' },
                b.risks.length ? h('div', { style: { marginBottom: '3px' } }, ...b.risks.map(tag)) : '',
                !b.found
                  ? none('role not found')
                  : b.rules.length <= 3
                    ? h('div', { class: 'mono' }, ...b.rules.map((r) => h('div', {}, r.text)))
                    : details(`${b.rules.length} rules`, h('div', { class: 'mono' }, ...b.rules.map((r) => h('div', {}, r.text)))),
              ),
            ),
          ),
        );
  return sec('Access', h('p', { class: 'dr-note', style: { margin: '0 0 6px' } }, `What this workload may do in the Kubernetes API${a.risks.length ? ` — flagged: ${a.risks.join(', ')}` : ''}.`), top, body);
}

function renderWorkloadDrawer(d) {
  const s = d.summary;
  const k = d.workloadKind;
  const rep = d.replicas;
  const durTxt = (ms) => (ms == null ? '—' : fmtDur(ms));
  return h(
    'div',
    {},
    h('div', { class: 'dr-tags' }, h('span', { class: 'tag' }, k), toneEl(s.tone, s.problem ?? (k === 'CronJob' ? (d.suspended ? 'suspended' : 'scheduled') : 'ok')), ...(s.badges ?? []).map((b) => h('span', { class: `tag${b.tone === 'warning' ? ' warn' : ''}`, title: b.title }, b.label))),
    s.progressMessage || s.failMessage ? h('div', { class: 'banner warn' }, s.progressMessage ?? s.failMessage) : '',
    kvs([
      rep && ['Replicas', `${rep.ready}/${rep.desired} ready · ${rep.updated} updated · ${rep.available} available`, rep.ready < rep.desired],
      d.strategy && ['Update strategy', d.strategy],
      d.paused && ['Paused', 'yes', true],
      k === 'Deployment' && ['Progress deadline', `${d.progressDeadline}s`],
      k === 'StatefulSet' && ['Service', d.serviceName],
      k === 'StatefulSet' && ['Pod management', d.podManagementPolicy],
      k === 'StatefulSet' && d.revisions.current !== d.revisions.update && ['Revisions', `${d.revisions.current} → ${d.revisions.update}`, false, 'With OnDelete, currentRevision stays stale until pods are deleted; compare updated replicas instead.'],
      k === 'DaemonSet' && rep.misscheduled > 0 && ['Misscheduled', String(rep.misscheduled), true],
      k === 'CronJob' && ['Schedule', `${d.schedule}${d.timeZone ? ` (${d.timeZone})` : ''}`],
      k === 'CronJob' && ['Last schedule', ago(d.lastSchedule)],
      k === 'CronJob' && ['Last success', ago(d.lastSuccess)],
      k === 'CronJob' && ['Concurrency', d.concurrencyPolicy],
      k === 'CronJob' && ['History kept', `${d.historyLimits.successful} ok / ${d.historyLimits.failed} failed`],
      k === 'Job' && ['Result', `${d.job.state} · ${d.job.succeeded} succeeded, ${d.job.failed} failed`, d.job.state === 'failed'],
      k === 'Job' && ['Duration', durTxt(d.job.durationMs)],
      k === 'Job' && ['Backoff limit', String(d.backoffLimit)],
      ['Selector', d.selector],
      ['Restarts 1h', String(s.restarts1h), s.restarts1h > 0],
      ['Age', fmtDur(d.ageMs)],
    ]),
    relatedSec(d.related),
    configDrawerSec(state.data, state.drawer?.key),
    accessSec(d.access),
    chartsSec(d),
    sec(
      `Pods (${d.pods.length})`,
      tbl(
        ['Pod', 'Status', { label: 'Ready', r: true }, { label: 'Restarts', r: true }, 'Node', { label: 'CPU used / req / lim', r: true }, { label: 'Mem used / req / lim', r: true }, { label: 'Age', r: true }],
        d.pods.map((p) =>
          h(
            'tr',
            { class: p.tone === 'critical' ? 'bad' : '' },
            h('td', { class: 'name' }, linkTo('pod', `${p.namespace}/${p.name}`, p.name)),
            h('td', {}, toneEl(p.tone, p.status)),
            h('td', { class: 'r' }, p.ready),
            h('td', { class: 'r nowrap' }, String(p.restarts), p.restarts1h ? h('b', {}, ` (+${p.restarts1h})`) : ''),
            h('td', { class: 'nowrap' }, p.node ? linkTo('node', p.node, p.node) : '—'),
            h('td', { class: 'r' }, triple(p.cpu.usage, p.cpu.request, p.cpu.limit, fmtCores)),
            h('td', { class: 'r' }, triple(p.mem.usage, p.mem.request, p.mem.limit, (v) => fmtBytes(v, 0))),
            h('td', { class: 'r nowrap' }, fmtDur(p.ageMs)),
          ),
        ),
        k === 'CronJob' ? 'No pods right now — finished runs’ pods may have been cleaned up.' : 'No pods.',
      ),
    ),
    d.history
      ? sec(
          'Rollout history',
          tbl(
            [{ label: 'Rev', r: true }, 'ReplicaSet', 'Images', { label: 'Ready', r: true }, 'Created'],
            d.history.map((r) =>
              h(
                'tr',
                { class: r.current ? '' : 'dim' },
                h('td', { class: 'r' }, r.revision == null ? '—' : h('b', {}, String(r.revision))),
                h('td', { class: 'mono small' }, r.name, r.current ? h('span', { class: 'tag', style: { marginLeft: '6px' } }, 'current') : ''),
                h('td', {}, r.images.length ? r.images.map((i) => h('span', { class: 'img', title: i }, shortImage(i))) : h('span', { class: 'muted' }, '—')),
                h('td', { class: 'r' }, `${r.ready}/${r.desired}`),
                h('td', { class: 'nowrap muted' }, ago(r.createdAt)),
              ),
            ),
            'No ReplicaSets.',
          ),
        )
      : '',
    d.jobs
      ? sec(
          `Runs (${d.jobs.length} kept)`,
          tbl(
            ['Job', 'Result', 'Started', { label: 'Duration', r: true }, 'Message'],
            d.jobs.map((j) =>
              h(
                'tr',
                { class: j.state === 'failed' ? 'bad' : '' },
                h('td', { class: 'mono small' }, j.name),
                h('td', {}, toneEl(j.state === 'succeeded' ? 'ok' : j.state === 'failed' ? 'critical' : 'info', j.state)),
                h('td', { class: 'nowrap' }, ago(j.start)),
                h('td', { class: 'r' }, durTxt(j.durationMs)),
                h('td', { class: 'small' }, j.message ?? ''),
              ),
            ),
            'No runs kept.',
          ),
        )
      : '',
    d.volumeClaimTemplates?.length
      ? sec('Volume claim templates', tbl(['Name', 'Size', 'Storage class', 'Access'], d.volumeClaimTemplates.map((v) => h('tr', {}, h('td', { class: 'mono small' }, v.name), h('td', {}, v.size ?? '—'), h('td', {}, v.storageClass), h('td', { class: 'small' }, v.accessModes.join(', '))))))
      : '',
    conditionsSec(d.conditions),
    eventsSec(d.events, true),
    sec(`Pod template — containers (${d.containers.length})`, d.containers.map(containerCard)),
    schedulingSec(d.scheduling, d.volumes),
    labelsSec(d.labels),
  );
}

// Deep link: ?d=<kind>:<key>, e.g. pod:<ns>/<name>, node:<name>, workload:<Kind>/<ns>/<name>, ingress:<ns>/<name>
{
  const d = new URLSearchParams(location.search).get('d');
  const m = d && /^([a-z]+):(.+)$/.exec(d);
  if (m && DRAWER_KINDS[m[1]]) openDrawer(m[1], m[2]);
}

// ================================ security (RBAC) ================================
// Who may do what in the Kubernetes API: subjects, roles, bindings and the
// rights they add up to. Computed on the server from the lists it already
// holds (security.js); drawers fetch /api/rbac (no extra API call).
const secLevel = (r) => new Map(state.data?.security?.risks ?? []).get(r) ?? 'info';
function riskTag(r, title = null) {
  const lv = secLevel(r);
  return h('span', { class: `tag ${lv === 'critical' ? 'crit' : lv === 'warning' ? 'warn' : ''}`, title }, r);
}
const reachText = (x) => (x.cluster ? 'every namespace' : x.namespaces.length === 1 ? `namespace ${x.namespaces[0]}` : `${x.namespaces.length} namespaces: ${x.namespaces.join(', ')}`);
// "Kind/ns/name" or "Kind/name" → parts.
const rbacParts = (key) => {
  const [kind, ...rest] = key.split('/');
  const nsd = ['ServiceAccount', 'Role', 'RoleBinding'].includes(kind);
  return { kind, ns: nsd ? rest[0] : null, name: (nsd ? rest.slice(1) : rest).join('/') };
};
const rbacLink = (dkind, key, cls) => linkTo(dkind, key, rbacParts(key).name, cls);
const subjText = (k) => {
  const p = rbacParts(k);
  return `${p.ns ? `${p.ns}/` : ''}${p.name}`;
};
const KIND_SHORT = { ServiceAccount: 'SA', User: 'User', Group: 'Group' };
// What roles allow, as "read: pods, workloads · write: leases" (access from security.js).
function accessLines(access, max = 8) {
  const by = new Map();
  for (const a of access ?? []) (by.get(a.act) ?? by.set(a.act, []).get(a.act)).push(a.area);
  return ['read', 'write', 'delete', 'use']
    .filter((act) => by.has(act))
    .map((act) => {
      const areas = [...new Set(by.get(act))];
      return h('div', { class: 'small', title: areas.join(', ') }, h('b', {}, `${act}: `), areas.slice(0, max).join(', '), areas.length > max ? h('span', { class: 'muted' }, ` +${areas.length - max}`) : '');
    });
}

function viewSecurity(d) {
  const sec = d.security;
  if (!sec) return h('p', { class: 'empty' }, 'No RBAC data yet.');
  if (!sec.known) return h('p', { class: 'empty' }, 'Roles and bindings are not readable: the dashboard needs list on roles, rolebindings, clusterroles and clusterrolebindings (rbac.authorization.k8s.io).');
  const f = state.sec;
  const set = (patch) => {
    state.sec = { ...state.sec, ...patch };
    state.secShown = PAGE;
    store.set('secFilters', state.sec);
    render();
  };
  const s = sec.summary;
  const rank = new Map(sec.risks.map(([r], i) => [r, i]));
  const roleBy = new Map(sec.roles.map((r) => [r.key, r]));
  const nsList = [...new Set([...sec.subjects.map((x) => x.namespace), ...sec.bindings.map((b) => b.namespace)].filter(Boolean))].sort();
  keepKnown(f, { ns: nsList, risk: sec.risks.map(([r]) => r), kind: ['ServiceAccount', 'User', 'Group'] });
  const q = f.q.trim().toLowerCase();
  const issues = d.issues.filter((i) => i.source === 'security');

  const tiles = h(
    'section',
    { class: 'tiles', 'aria-label': 'RBAC totals' },
    tile({ label: 'Flagged subjects', value: String(s.flagged), sub: 'with flagged rights from your own bindings', tone: s.flagged ? 'warning' : null, onclick: () => set({ risk: '', all: false, system: false }) }),
    tile({ label: 'Full access', value: String(s.fullAccess), sub: 'cluster-admin or * on * in every namespace', tone: s.fullAccess ? 'warning' : null, active: f.risk === 'full access', onclick: () => set({ risk: f.risk === 'full access' ? '' : 'full access' }) }),
    tile({ label: 'ServiceAccounts', value: String(s.serviceAccounts), sub: `${s.users} users · ${s.groups} groups named in bindings` }),
    tile({ label: 'Bindings', value: String(s.ownBindings), unit: `of ${s.bindings}`, sub: `yours; the rest are built-in${s.dangling ? ` · ${s.dangling} point at nothing` : ''}`, tone: s.dangling ? 'info' : null }),
    tile({ label: 'Roles', value: String(s.ownRoles), unit: `of ${s.roles}`, sub: `yours${s.unusedRoles ? ` · ${s.unusedRoles} not bound` : ''}` }),
  );

  const filtered = Boolean(f.q || f.ns || f.risk || f.kind);
  // Flagged: only what needs a look. Full overview: every subject, role and binding.
  const modeSwitch = h(
    'div',
    { class: 'seg', role: 'group', 'aria-label': 'Scope' },
    [
      [false, 'Flagged', 'Subjects, roles and bindings with flagged rights, plus unbound roles and broken bindings'],
      [true, 'Full overview', 'Every ServiceAccount (also unused ones), user, group, role and binding, flagged or not; built-in ones with “include built-in”'],
    ].map(([all, label, title]) => h('button', { class: f.all === all ? 'on' : '', 'aria-pressed': String(f.all === all), title, onclick: () => set({ all }) }, label)),
  );
  const filterBar = h(
    'div',
    { class: 'filters net-filterbar' },
    modeSwitch,
    searchInput(f.q, (v) => set({ q: v })),
    select(f.ns, [['', 'all namespaces'], ...nsList.map((x) => [x, x])], (v) => set({ ns: v }), 'Namespace'),
    select(f.risk, [['', 'any right'], ...sec.risks.map(([r]) => [r, r])], (v) => set({ risk: v }), 'Right'),
    select(f.kind, [['', 'all subjects'], ['ServiceAccount', 'ServiceAccounts'], ['User', 'Users'], ['Group', 'Groups']], (v) => set({ kind: v }), 'Subject kind'),
    Object.assign(check('include built-in (Kubernetes, RKE2, cloud)', f.system, (v) => set({ system: v })), { title: "Rights the cluster gives itself: Kubernetes defaults (system:…), the distribution (RKE2 / k3s bundled charts) and the cloud’s add-ons (AKS, GKE, EKS). Recognised by name and by the labels they carry, not by namespace. Hidden by default: they look alarming (cluster-admin, escalate) but every cluster has them and they are not yours to change." }),
    filtered ? h('button', { class: 'link', onclick: () => set({ q: '', ns: '', risk: '', kind: '' }) }, 'clear filters') : '',
    h('span', { class: 'muted', style: { fontSize: '12px' } }, 'filters the map and the tables'),
  );

  // ---- map ----
  const wrap = h('div', { class: 'panel nm-panel' });
  requestAnimationFrame(() => {
    const width = wrap.getBoundingClientRect().width - 32;
    wrap.replaceChildren(
      securityMap(sec, d, {
        width,
        showSystem: f.system,
        allRights: f.all,
        q: f.q,
        ns: f.ns,
        risk: f.risk,
        kind: f.kind,
        onOpen: (kind, key) => openDrawer(kind, key),
        onRisk: (r) => set({ risk: f.risk === r ? '' : r }),
      }),
    );
  });
  const mapSec = h(
    'section',
    {},
    secHead('Map', `how workloads get their rights: workload → subject → role → right${f.all ? ' · flagged rights, then what each role allows by area (read / write / delete)' : ' · flagged rights only'}${f.system ? '' : ' · built-in hidden'}`),
    wrap,
    h(
      'div',
      { class: 'legend nm-legend' },
      h('span', {}, h('i', { style: { '--c': 'var(--ink-3)' } }), 'ClusterRoleBinding: every namespace'),
      h('span', {}, h('i', { class: 'dash', style: { '--c': 'var(--ink-3)' } }), 'RoleBinding: one namespace'),
      h('span', {}, h('i', { style: { '--c': 'var(--critical)' } }), 'critical right in every namespace'),
      h('span', { class: 'muted' }, 'hover to trace · click a right to filter by it · click a box for details'),
    ),
  );

  // ---- subjects ----
  const shownRisks = (x) => x.risks.filter((r) => f.system || r.own);
  const shownGrants = (x) => x.grants.filter((g) => f.system || !g.system);
  const worstRank = (x) => Math.min(99, ...shownRisks(x).map((r) => rank.get(r.risk) ?? 98));
  const subjects = sec.subjects.filter((x) => {
    if (x.system && !f.system) return false;
    if (f.kind && x.kind !== f.kind) return false;
    const risks = shownRisks(x);
    const grants = shownGrants(x);
    if (!f.all && !risks.length) return false;
    if (f.risk && !risks.some((r) => r.risk === f.risk)) return false;
    if (f.ns && x.namespace !== f.ns && !grants.some((g) => g.scope === f.ns)) return false;
    if (q && ![x.key, ...grants.map((g) => g.role), ...x.workloads].some((t) => t.toLowerCase().includes(q))) return false;
    return true;
  });
  const sort = state.secSort;
  const onSort = (k) => {
    state.secSort = toggleSort(k, state.secSort, 'secSort', k === 'name' || k === 'risk' ? 1 : -1);
    render();
  };
  subjects.sort(sorter(sort, { name: (x) => x.key, risk: (x) => worstRank(x) * 1000 - shownRisks(x).length, roles: (x) => shownGrants(x).length, pods: (x) => x.pods }));
  const shown = subjects.slice(0, state.secShown);
  const cols = [
    { label: 'Subject', key: 'name' },
    { label: 'Rights', key: 'risk', title: 'flagged rights, worst first; hover one for where it applies' },
    { label: 'Reach' },
    { label: 'Through', key: 'roles', title: 'roles bound to it' },
    { label: 'Runs', key: 'pods', r: true, title: 'workloads / pods running as this ServiceAccount' },
  ];
  const subjSec = h(
    'section',
    {},
    secHead('Subjects', `ServiceAccounts, users and groups that bindings name · ${subjects.length}${f.all ? '' : ' with flagged rights'}${f.risk ? ` · ${f.risk}` : ''}${f.system ? '' : ' · built-in hidden'}`),
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        {},
        sortable(cols, sort, onSort),
        h(
          'tbody',
          {},
          shown.map((x) => {
            const risks = shownRisks(x);
            const grants = shownGrants(x);
            const wide = risks.some((r) => r.cluster);
            const tone = risks.length ? secLevel(risks[0].risk) : null;
            return h(
              'tr',
              {
                class: `row-click ${tone === 'critical' ? 'bad' : ''} ${state.drawer?.kind === 'subject' && state.drawer.key === x.key ? 'sel' : ''}`,
                onclick: (e) => {
                  if (e.target.closest('a, button') || window.getSelection()?.toString()) return;
                  openDrawer('subject', x.key);
                  render();
                },
              },
              h(
                'td',
                { class: 'name' },
                linkTo('subject', x.key, x.name),
                h('small', {}, `${KIND_SHORT[x.kind] ?? x.kind}${x.namespace ? ` · ${x.namespace}` : ''}${x.broad ? ' · everyone in it' : ''}${x.kind === 'ServiceAccount' && !x.exists ? ' · does not exist' : ''}${x.system ? ' · built-in' : ''}`),
              ),
              h(
                'td',
                {},
                risks.length ? risks.map((r) => riskTag(r.risk, reachText(r))) : h('span', { class: 'muted' }, grants.length ? 'nothing flagged' : 'no roles'),
                // Full overview: what its roles allow, beyond the flags.
                f.all && grants.length ? h('div', { style: { marginTop: '3px' } }, accessLines(grants.flatMap((g) => roleBy.get(g.role)?.access ?? []), 6)) : '',
              ),
              h('td', { class: 'small' }, !risks.length ? '' : wide ? h('b', {}, 'every namespace') : [...new Set(risks.flatMap((r) => r.namespaces))].join(', ')),
              h(
                'td',
                { class: 'small' },
                grants.slice(0, 3).map((g) => h('div', { class: 'nowrap' }, rbacLink('role', g.role, 'link mono'), h('span', { class: 'muted' }, g.scope === '*' ? ' · cluster' : ` · in ${g.scope}`))),
                grants.length > 3 ? h('span', { class: 'muted' }, `+${grants.length - 3} more`) : '',
              ),
              h(
                'td',
                { class: 'r nowrap small' },
                x.kind !== 'ServiceAccount'
                  ? h('span', { class: 'muted' }, '—')
                  : x.workloads.length || x.pods
                    ? `${x.workloads.length} wl · ${x.pods} pod${x.pods === 1 ? '' : 's'}${x.pods && !x.tokenPods ? ' · no token' : ''}`
                    : h('span', { class: 'muted' }, 'unused'),
              ),
            );
          }),
        ),
      ),
      subjects.length > shown.length
        ? h('div', { class: 'more' }, h('button', { class: 'link', onclick: () => { state.secShown += PAGE; render(); } }, `show ${Math.min(PAGE, subjects.length - shown.length)} more of ${subjects.length - shown.length}`))
        : '',
      subjects.length ? '' : h('p', { class: 'empty' }, f.all || filtered ? 'Nothing matches.' : 'No subject has flagged rights from your own bindings.'),
    ),
  );

  // ---- roles ----
  const roleRows = sec.roles.filter((r) => {
    if (r.system && !f.system) return false;
    if (!f.all && !r.risks.length && r.bindings) return false; // unbound ones stay: worth cleaning up
    if (f.risk && !r.risks.includes(f.risk)) return false;
    if (f.ns && r.namespace !== f.ns && !sec.bindings.some((b) => b.role === r.key && b.scope === f.ns)) return false;
    if (q && !r.key.toLowerCase().includes(q)) return false;
    return true;
  });
  const rowSel = (kind, key) => (state.drawer?.kind === kind && state.drawer.key === key ? 'sel' : '');
  const rowOpen = (kind, key) => (e) => {
    if (e.target.closest('a, button') || window.getSelection()?.toString()) return;
    openDrawer(kind, key);
    render();
  };
  const roleSec = h(
    'section',
    {},
    secHead('Roles', `${roleRows.length}${f.all ? '' : ' flagged or not bound'}`),
    roleRows.length
      ? h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            {},
            h('thead', {}, h('tr', {}, h('th', {}, 'Role'), h('th', {}, 'Rights'), h('th', {}, 'Allows'), h('th', { class: 'r' }, 'Rules'), h('th', { class: 'r' }, 'Bindings'))),
            h(
              'tbody',
              {},
              roleRows.map((r) =>
                h(
                  'tr',
                  { class: `row-click ${rowSel('role', r.key)}`, onclick: rowOpen('role', r.key) },
                  h('td', { class: 'name' }, linkTo('role', r.key, r.name), h('small', {}, `${r.kind}${r.namespace ? ` · ${r.namespace}` : ''}${r.system ? ' · built-in' : ''}${r.aggregated ? ' · aggregated' : ''}`)),
                  h('td', {}, r.risks.length ? r.risks.map((x) => riskTag(x)) : h('span', { class: 'muted' }, 'nothing flagged')),
                  h('td', {}, r.access?.length ? accessLines(r.access) : h('span', { class: 'muted' }, 'nothing')),
                  h('td', { class: 'r' }, String(r.rules)),
                  h('td', { class: 'r' }, r.bindings ? String(r.bindings) : h('span', { class: 'tag' }, 'not bound')),
                ),
              ),
            ),
          ),
        )
      : h('p', { class: 'empty' }, 'Nothing matches.'),
  );

  // ---- bindings ----
  const bindRows = sec.bindings.filter((b) => {
    if (b.system && !f.system) return false;
    if (!f.all && !b.risks.length && b.roleFound && !b.missing.length) return false;
    if (f.risk && !b.risks.includes(f.risk)) return false;
    if (f.ns && b.scope !== f.ns && !b.subjects.some((k) => rbacParts(k).ns === f.ns)) return false;
    if (f.kind && !b.subjects.some((k) => k.startsWith(`${f.kind}/`))) return false;
    if (q && ![b.key, b.role, ...b.subjects].some((t) => t.toLowerCase().includes(q))) return false;
    return true;
  });
  bindRows.sort((a, b) => (rank.get(a.risks[0]) ?? 99) - (rank.get(b.risks[0]) ?? 99) || a.key.localeCompare(b.key));
  const bindSec = h(
    'section',
    {},
    secHead('Bindings', `${bindRows.length}${f.all ? '' : ' flagged or broken'}`),
    bindRows.length
      ? h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            {},
            h('thead', {}, h('tr', {}, h('th', {}, 'Binding'), h('th', {}, 'Role'), h('th', {}, 'Subjects'), h('th', {}, 'Where'))),
            h(
              'tbody',
              {},
              bindRows.map((b) =>
                h(
                  'tr',
                  { class: `row-click ${!b.roleFound || b.missing.length ? 'warn' : ''} ${rowSel('binding', b.key)}`, onclick: rowOpen('binding', b.key) },
                  h('td', { class: 'name' }, linkTo('binding', b.key, b.name), h('small', {}, `${b.kind}${b.namespace ? ` · ${b.namespace}` : ''}${b.system ? ' · built-in' : ''}`)),
                  h('td', {}, b.roleFound ? rbacLink('role', b.role, 'link mono') : h('span', { class: 'tag warn' }, `${rbacParts(b.role).name}: not found`), h('div', {}, ...b.risks.map((x) => riskTag(x)))),
                  h(
                    'td',
                    { class: 'small' },
                    b.subjects.slice(0, 4).map((k) => h('div', { class: 'nowrap' }, h('span', { class: 'muted' }, `${KIND_SHORT[rbacParts(k).kind] ?? rbacParts(k).kind} `), linkTo('subject', k, subjText(k)), b.missing.includes(k) ? h('span', { class: 'tag warn' }, 'missing') : '')),
                    b.subjects.length > 4 ? h('span', { class: 'muted' }, `+${b.subjects.length - 4} more`) : '',
                    b.subjects.length ? '' : h('span', { class: 'muted' }, 'no subjects'),
                  ),
                  h('td', { class: 'small nowrap' }, b.scope === '*' ? h('b', {}, 'every namespace') : b.scope),
                ),
              ),
            ),
          ),
        )
      : h('p', { class: 'empty' }, 'Nothing matches.'),
  );

  const note = h(
    'p',
    { class: 'muted small', style: { margin: '4px 0 0' } },
    'Kubernetes RBAC only. Not visible here: users and groups that no binding names (they live in the identity provider; AKS shows Entra ID groups by object ID), cloud IAM that grants cluster access on its own (GKE IAM, Azure RBAC for Kubernetes), and webhook authorizers.',
  );
  return h('div', {}, tiles, filterBar, mapSec, subjSec, roleSec, bindSec, issues.length ? issuesSection({ issues }, 'RBAC findings') : '', note);
}

// ---- drawers: subject / role / binding ----
function rulesTbl(rules) {
  return tbl(
    ['Rule', 'Flags'],
    rules.map((r) => h('tr', { class: r.risks.some((x) => secLevel(x) === 'critical') ? 'bad' : '' }, h('td', { class: 'mono small' }, r.text), h('td', {}, r.risks.map((x) => riskTag(x))))),
    'No rules.',
  );
}
function grantsTbl(grants) {
  return tbl(
    ['Role', 'Where', 'Rules'],
    grants.map((g) =>
      h(
        'tr',
        {},
        h(
          'td',
          { class: 'small' },
          g.roleFound ? rbacLink('role', g.role) : h('span', { class: 'tag warn' }, `${rbacParts(g.role).name}: not found`),
          h('small', { class: 'muted', style: { display: 'block' } }, `${rbacParts(g.role).kind} · `, rbacLink('binding', g.binding, 'link small'), g.via ? ` · via group ${g.via}` : '', g.bindingSystem ? ' · built-in' : ''),
        ),
        h('td', { class: 'small nowrap' }, g.scope === '*' ? h('b', {}, 'every namespace') : g.scope),
        h(
          'td',
          { class: 'small' },
          g.risks.length ? h('div', { style: { marginBottom: '3px' } }, ...g.risks.map((x) => riskTag(x))) : '',
          g.rules.length <= 3 ? h('div', { class: 'mono' }, ...g.rules.map((r) => h('div', {}, r.text))) : details(`${g.rules.length} rules`, h('div', { class: 'mono' }, ...g.rules.map((r) => h('div', {}, r.text)))),
        ),
      ),
    ),
    'None.',
  );
}

function renderSubjectDrawer(d) {
  const sa = d.kind === 'ServiceAccount';
  const own = d.grants.filter((g) => !g.bindingSystem);
  const platform = d.grants.filter((g) => g.bindingSystem);
  const inherited = d.inherited.filter((g) => !g.bindingSystem);
  return h(
    'div',
    {},
    h('div', { class: 'dr-tags' }, h('span', { class: 'tag' }, d.kind), d.system ? h('span', { class: 'tag' }, 'built-in') : '', d.broad ? h('span', { class: 'tag crit' }, 'reaches many identities') : '', sa && !d.exists ? h('span', { class: 'tag warn' }, 'does not exist') : ''),
    sa && !d.exists ? h('div', { class: 'banner warn' }, `Bound but not there${d.nsExists ? '' : ` (namespace ${d.namespace} is gone too)`}: whoever creates a ServiceAccount with this name gets these rights.`) : '',
    kvs([
      sa && ['Namespace', d.namespace],
      sa && ['Runs', `${d.workloads.length} workload(s) · ${d.pods} pod(s)`],
      sa && ['API token in pods', d.pods ? `${d.tokenPods} of ${d.pods} mount it` : d.automount ? 'mounted by default' : 'not mounted (automountServiceAccountToken: false)', false, 'A mounted token lets anything inside the container call the API with these rights.'],
      d.identity && ['Cloud identity', `${d.identity.kind}: ${d.identity.id}`],
      d.pullSecrets?.length && ['Image pull secrets', d.pullSecrets.join(', ')],
      d.created && ['Created', ago(Date.parse(d.created))],
    ]),
    d.risks.length ? sec('Rights', h('div', {}, d.risks.map((r) => h('div', { style: { margin: '3px 0' } }, riskTag(r.risk), h('span', { class: 'small' }, ` in ${reachText(r)}`), r.own ? '' : h('span', { class: 'muted small' }, ' (built-in binding)'))))) : '',
    sec(`Roles (${own.length})`, own.length ? grantsTbl(own) : h('p', { class: 'muted' }, sa ? 'No role bound to it: its token can do little beyond API discovery.' : 'No role bound.')),
    inherited.length ? sec(`Through its groups (${inherited.length})`, h('p', { class: 'dr-note' }, 'Granted to every ServiceAccount (in the namespace or the cluster), this one included.'), grantsTbl(inherited)) : '',
    platform.length ? sec(`Built-in bindings (${platform.length})`, details('show', grantsTbl(platform))) : '',
    sa && d.workloads.length ? sec(`Workloads (${d.workloads.length})`, h('ul', { class: 'dr-list' }, d.workloads.map((k) => h('li', {}, h('span', { class: 'muted small' }, `${k.split('/')[0]} `), linkTo('workload', k, k.split('/').slice(1).join('/')))))) : '',
  );
}

function renderRoleDrawer(d) {
  return h(
    'div',
    {},
    h('div', { class: 'dr-tags' }, h('span', { class: 'tag' }, d.kind), d.system ? h('span', { class: 'tag' }, 'built-in') : '', d.aggregated ? h('span', { class: 'tag' }, 'aggregated') : '', ...d.risks.map((r) => riskTag(r))),
    kvs([
      d.namespace && ['Namespace', d.namespace],
      d.aggregated && ['Aggregates', d.aggregation.join(' · ') || '—', false, 'Its rules are filled in from every ClusterRole with these labels.'],
      ['Bound by', `${d.boundBy.length} binding(s)`, !d.boundBy.length],
      d.created && ['Created', ago(Date.parse(d.created))],
    ]),
    d.access?.length ? sec('Allows', h('div', {}, accessLines(d.access, 50))) : '',
    sec(`Rules (${d.rules.length})`, rulesTbl(d.rules)),
    sec(
      `Bound by (${d.boundBy.length})`,
      tbl(
        ['Binding', 'Where', 'Subjects'],
        d.boundBy.map((b) =>
          h(
            'tr',
            {},
            h('td', { class: 'small' }, rbacLink('binding', b.key), b.system ? h('small', { class: 'muted', style: { display: 'block' } }, 'built-in') : ''),
            h('td', { class: 'small nowrap' }, b.scope === '*' ? h('b', {}, 'every namespace') : b.scope),
            h('td', { class: 'small' }, b.subjects.map((k) => h('div', {}, h('span', { class: 'muted' }, `${KIND_SHORT[rbacParts(k).kind] ?? rbacParts(k).kind} `), linkTo('subject', k, subjText(k)), b.missing.includes(k) ? h('span', { class: 'tag warn' }, 'missing') : ''))),
          ),
        ),
        'Not bound anywhere: no one has these rights.',
      ),
    ),
    Object.keys(d.labels ?? {}).length ? labelsSec(d.labels) : '',
  );
}

function renderBindingDrawer(d) {
  const r = d.roleDetail;
  const rp = rbacParts(d.role);
  return h(
    'div',
    {},
    h('div', { class: 'dr-tags' }, h('span', { class: 'tag' }, d.kind), d.system ? h('span', { class: 'tag' }, 'built-in') : '', ...d.risks.map((x) => riskTag(x))),
    !d.roleFound ? h('div', { class: 'banner warn' }, `${rp.kind} ${rp.name} does not exist: the binding grants nothing until someone creates it — then its subjects get whatever it allows.`) : '',
    kvs([
      ['Role', d.roleFound ? rbacLink('role', d.role) : `${rp.kind} ${rp.name} (missing)`, !d.roleFound],
      ['Where', d.scope === '*' ? 'every namespace (ClusterRoleBinding)' : `namespace ${d.scope}${rp.kind === 'ClusterRole' ? ' (a ClusterRole used in one namespace)' : ''}`],
      d.created && ['Created', ago(Date.parse(d.created))],
    ]),
    sec(
      `Subjects (${d.subjectInfo.length})`,
      tbl(
        ['Subject', 'Kind', 'Runs'],
        d.subjectInfo.map((s) =>
          h(
            'tr',
            { class: s.exists === false || s.broad ? 'warn' : '' },
            h('td', { class: 'small' }, linkTo('subject', s.key, subjText(s.key)), s.exists === false ? h('span', { class: 'tag warn' }, 'missing') : '', s.broad ? h('span', { class: 'tag crit' }, 'everyone in it') : ''),
            h('td', { class: 'small' }, s.kind),
            h('td', { class: 'small' }, s.kind === 'ServiceAccount' ? `${s.workloads} wl · ${s.pods} pods` : '—'),
          ),
        ),
        'No subjects: grants nothing.',
      ),
    ),
    r ? sec(`Rules of ${r.kind} ${r.name} (${r.rules.length})`, rulesTbl(r.rules)) : '',
    Object.keys(d.labels ?? {}).length ? labelsSec(d.labels) : '',
  );
}
