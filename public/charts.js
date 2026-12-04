// Small SVG chart kit — no dependencies. Every chart returns an element and
// wires its own hover (crosshair or per-mark tooltip) through `tip`.

const NS = 'http://www.w3.org/2000/svg';

export function svgEl(tag, attrs = {}, children = []) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, v);
  for (const c of children) el.append(c);
  return el;
}

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') {
      // Custom properties (--c) need setProperty; Object.assign silently drops them.
      for (const [sk, sv] of Object.entries(v)) {
        if (sk.startsWith('--')) el.style.setProperty(sk, sv);
        else el.style[sk] = sv;
      }
    }
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'html') el.innerHTML = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

// ---------- tooltip ----------
const tipEl = () => document.getElementById('tip');
export function showTip(evt, lines) {
  const t = tipEl();
  t.replaceChildren(...lines.map((l, i) => (i === 0 ? h('b', {}, l) : h('span', {}, l))));
  t.hidden = false;
  const pad = 14;
  const { innerWidth: W, innerHeight: H } = window;
  const r = t.getBoundingClientRect();
  let x = evt.clientX + pad;
  let y = evt.clientY + pad;
  if (x + r.width > W - 8) x = evt.clientX - r.width - pad;
  if (y + r.height > H - 8) y = evt.clientY - r.height - pad;
  t.style.left = `${Math.max(8, x)}px`;
  t.style.top = `${Math.max(8, y)}px`;
}
export function hideTip() {
  tipEl().hidden = true;
}
export function hoverTip(el, linesFn) {
  el.addEventListener('mousemove', (e) => showTip(e, linesFn()));
  el.addEventListener('mouseleave', hideTip);
  return el;
}

// ---------- scales ----------
export function niceMax(v) {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

const fmtTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
// Over a day and a half, the axis needs the date; the tooltip always gets the day once it is not today.
const fmtDay = (ms) => new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' });
const fmtTip = (ms, long) => (long ? new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : new Date(ms).toLocaleTimeString());

/**
 * Line chart over time. series: [{ key, label, color (css var), values: [{t, v}] }]
 * opts: { start, end, max (fixed y max, e.g. 100), format(v), height, unit }
 * One y-axis only; several series share it.
 */
export function lineChart(series, opts = {}) {
  const W = 600;
  const H = opts.height ?? 120;
  const start = opts.start;
  const end = opts.end;
  const all = series.flatMap((s) => s.values.map((p) => p.v)).filter((v) => v != null);
  const yMax = opts.max ?? niceMax(Math.max(...all, opts.minMax ?? 0) * 1.1);
  const x = (t) => ((t - start) / (end - start || 1)) * W;
  const y = (v) => H - (v / yMax) * H;
  const fmt = opts.format ?? ((v) => v.toFixed(1));

  const svg = svgEl('svg', { class: 'lc', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': opts.label ?? '' });
  for (const f of [0.25, 0.5, 0.75]) svg.append(svgEl('line', { class: 'lc-grid', x1: 0, x2: W, y1: H * f, y2: H * f }));
  svg.append(svgEl('line', { class: 'lc-base', x1: 0, x2: W, y1: H, y2: H }));

  for (const s of series) {
    // Break the line at gaps (nulls, or holes > 3 samples wide).
    const segs = [];
    let cur = [];
    let prevT = null;
    const gap = (opts.step ?? 20_000) * 3.5;
    for (const p of s.values) {
      if (p.v == null || (prevT != null && p.t - prevT > gap)) {
        if (cur.length) segs.push(cur);
        cur = [];
      }
      if (p.v != null) cur.push(p);
      prevT = p.t;
    }
    if (cur.length) segs.push(cur);
    for (const seg of segs) {
      const d = seg.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(Math.min(p.v, yMax)).toFixed(1)}`).join('');
      if (series.length === 1 && seg.length > 1) {
        svg.append(svgEl('path', { class: 'lc-area', d: `${d}L${x(seg.at(-1).t).toFixed(1)},${H}L${x(seg[0].t).toFixed(1)},${H}Z`, style: `fill: var(${s.color})` }));
      }
      svg.append(svgEl('path', { class: 'lc-line', d, style: `stroke: var(${s.color})` }));
    }
  }
  const xh = svgEl('line', { class: 'lc-xh', y1: 0, y2: H, visibility: 'hidden' });
  svg.append(xh);

  const ticks = h('div', { class: 'lc-y' }, h('span', { style: { top: '0%' } }, fmt(yMax)), h('span', { style: { top: '50%' } }, fmt(yMax / 2)), h('span', { style: { top: '100%' } }, '0'));
  const plot = h('div', { class: 'lc-plot' }, svg);
  const dots = series.map((s) => h('i', { class: 'lc-dot', style: { background: `var(${s.color})` }, hidden: true }));
  plot.append(...dots);
  const long = end - start > 36 * 3600_000;
  const fx = long ? fmtDay : fmtTime;
  const xAxis = h('div', { class: 'lc-x' }, h('span', {}, fx(start)), h('span', {}, fx((start + end) / 2)), h('span', {}, 'now'));

  plot.addEventListener('mousemove', (e) => {
    const r = plot.getBoundingClientRect();
    const t = start + ((e.clientX - r.left) / r.width) * (end - start);
    const lines = [fmtTip(t, long)];
    let any = false;
    series.forEach((s, i) => {
      let best = null;
      for (const p of s.values) if (p.v != null && (!best || Math.abs(p.t - t) < Math.abs(best.t - t))) best = p;
      if (!best || Math.abs(best.t - t) > (opts.step ?? 20_000) * 2) {
        dots[i].hidden = true;
        return;
      }
      any = true;
      lines[0] = fmtTip(best.t, long);
      lines.push(`${series.length > 1 ? `${s.label}: ` : ''}${fmt(best.v)}${opts.unit ? ` ${opts.unit}` : ''}`);
      dots[i].hidden = false;
      dots[i].style.left = `${(x(best.t) / W) * 100}%`;
      dots[i].style.top = `${(y(Math.min(best.v, yMax)) / H) * 100}%`;
    });
    if (!any) return hideTip();
    const px = ((e.clientX - r.left) / r.width) * W;
    xh.setAttribute('x1', px);
    xh.setAttribute('x2', px);
    xh.setAttribute('visibility', 'visible');
    showTip(e, lines);
  });
  plot.addEventListener('mouseleave', () => {
    xh.setAttribute('visibility', 'hidden');
    dots.forEach((d) => (d.hidden = true));
    hideTip();
  });

  return h('div', { class: 'lc-wrap', style: { '--lc-h': `${H}px` } }, h('div', { class: 'lc-body' }, ticks, plot), xAxis);
}

/** Tiny sparkline (no axes), values: [{t, v}], fixed or auto max. */
export function sparkline(values, { color = '--series-1', max, height = 28, start, end } = {}) {
  const W = 200;
  const H = height;
  const vs = values.filter((p) => p.v != null);
  const svg = svgEl('svg', { class: 'sp', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  if (vs.length < 2) return svg;
  const t0 = start ?? vs[0].t;
  const t1 = end ?? vs.at(-1).t;
  const m = max ?? niceMax(Math.max(...vs.map((p) => p.v)) * 1.15);
  const pts = vs.map((p) => `${(((p.t - t0) / (t1 - t0 || 1)) * W).toFixed(1)},${(H - (Math.min(p.v, m) / m) * (H - 2) - 1).toFixed(1)}`);
  svg.append(svgEl('path', { class: 'sp-area', d: `M${pts[0].split(',')[0]},${H}L${pts.join('L')}L${pts.at(-1).split(',')[0]},${H}Z`, style: `fill: var(${color})` }));
  svg.append(svgEl('path', { class: 'sp-line', d: `M${pts.join('L')}`, style: `stroke: var(${color})` }));
  return svg;
}

/** Horizontal meter with optional threshold ticks: thresholds [{at, label}] */
export function meter(pct, { tone, thresholds = [], label } = {}) {
  const v = pct == null ? 0 : Math.max(0, Math.min(100, pct));
  const el = h('div', { class: `meter ${tone ? `tone-${tone}` : ''}`, role: 'meter', 'aria-valuenow': Math.round(v), 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-label': label ?? '' }, h('i', { style: { width: `${v}%` } }));
  for (const t of thresholds) if (t.at != null && t.at < 100) el.append(h('b', { style: { left: `${t.at}%` }, title: t.label }));
  return el;
}

/** Vertical column chart for a handful of categories. bars: [{label, value, tone?, tip}] */
export function columns(bars, { height = 120, color = '--series-1' } = {}) {
  const max = niceMax(Math.max(...bars.map((b) => b.value), 1));
  return h(
    'div',
    { class: 'cols', style: { height: `${height}px` } },
    bars.map((b) =>
      hoverTip(
        h(
          'div',
          { class: 'col' },
          h('span', { class: 'col-v' }, b.value ? (b.text ?? String(b.value)) : ''),
          h('i', { style: { height: `${(b.value / max) * 100}%`, background: `var(${b.color ?? color})` } }),
          h('span', { class: 'col-l' }, b.label),
        ),
        () => b.tip ?? [b.label, String(b.value)],
      ),
    ),
  );
}
