// A small engine for left-to-right maps (Network, Storage, node impact): boxes
// in columns, curved edges between neighbouring columns, and "routes" — chains
// of boxes that light up together when you hover any box on them.
//
// The caller decides what the boxes are and in which order; the engine lays
// them out, draws them and wires hover / focus / click.
//
//   columns: [{ title, weight = 1, layout: 'stack' | 'centre' }]
//     stack:  boxes one under another, in the given order
//     centre: each box at the average height of the boxes it links to
//             (laid out after the stacked columns), overlaps pushed down
//   nodes:   [{ id, col, kind, title, sub, tone, tags[], tip[], onClick, routes: Set, tail }]
//            tail: truncate the title from the start, keeping its end
//   edges:   [{ a, b, routes: Set, bad, dashed, stale }]   a → b, a in a column left of b

import { h, hideTip, showTip, svgEl } from './charts.js';

const BOX_H = 48;
const GAP = 10;
const HEAD = 30;
const PAD = 8;
const TONE_VAR = { ok: '--good', warning: '--warning', critical: '--critical', info: '--accent', none: '--neutral' };

// tail: keep the end (names that differ at the end, like …-master-0 / …-master-1).
function truncate(text, px, tail = false) {
  const s = String(text ?? '');
  const max = Math.max(4, Math.floor(px / 6.7));
  if (s.length <= max) return s;
  return tail ? `…${s.slice(-(max - 1))}` : `${s.slice(0, max - 1)}…`;
}

export function flowMap({ columns, nodes: list, edges: edgeList, width, label = 'map', colGap = 46, minWidth = 980, headNote = {} }) {
  const W = Math.max(minWidth, width);
  const weights = columns.map((c) => c.weight ?? 1);
  const unit = (W - colGap * (columns.length - 1)) / weights.reduce((a, b) => a + b, 0);
  const widths = weights.map((w) => w * unit);
  const x = (c) => widths.slice(0, c).reduce((a, b) => a + b, 0) + c * colGap;

  const nodes = new Map(list.map((n) => [n.id, { routes: new Set(), tags: [], tip: [], ...n }]));
  const cols = columns.map(() => []);
  for (const n of nodes.values()) cols[n.col].push(n);
  const edges = edgeList.filter((e) => nodes.has(e.a) && nodes.has(e.b));

  // ---- layout ----
  columns.forEach((c, i) => {
    if ((c.layout ?? 'stack') === 'stack') cols[i].forEach((n, k) => (n.y = HEAD + k * (BOX_H + GAP)));
  });
  const neighbours = (n) => edges.filter((e) => !e.stale && (e.a === n.id || e.b === n.id)).map((e) => nodes.get(e.a === n.id ? e.b : e.a));
  columns.forEach((c, i) => {
    if (c.layout !== 'centre') return;
    for (const n of cols[i]) {
      const ys = neighbours(n).map((m) => m.y).filter((v) => v != null);
      n.want = ys.length ? ys.reduce((s, v) => s + v, 0) / ys.length : Infinity;
    }
    let next = HEAD;
    const placed = cols[i].map((n, k) => ({ n, k })).sort((a, b) => a.n.want - b.n.want || a.k - b.k);
    for (const { n } of placed) {
      n.y = Math.max(next, Number.isFinite(n.want) ? n.want : next);
      next = n.y + BOX_H + GAP;
    }
  });
  const H = Math.max(HEAD + BOX_H, ...[...nodes.values()].map((n) => n.y + BOX_H)) + PAD;

  // ---- draw ----
  const svg = svgEl('svg', { class: 'nm', width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': label });
  columns.forEach((c, i) => svg.append(svgEl('text', { x: x(i), y: 14, class: 'nm-col' }, [document.createTextNode(`${c.title.toUpperCase()} (${cols[i].length})${headNote[i] ? `  ·  ${headNote[i]}` : ''}`)])));

  const edgeEls = [];
  const gEdges = svgEl('g');
  svg.append(gEdges);
  for (const e of edges) {
    const a = nodes.get(e.a);
    const b = nodes.get(e.b);
    const x1 = x(a.col) + widths[a.col];
    const y1 = a.y + BOX_H / 2;
    const x2 = x(b.col);
    const y2 = b.y + BOX_H / 2;
    const mx = (x1 + x2) / 2;
    const path = svgEl('path', { d: `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`, class: `nm-edge${e.bad ? ' bad' : ''}${e.dashed ? ' dashed' : ''}${e.stale ? ' stale' : ''}` });
    path.__routes = e.routes ?? new Set();
    edgeEls.push(path);
    gEdges.append(path);
  }

  const boxEls = [];
  for (const n of nodes.values()) {
    const colW = widths[n.col];
    const g = svgEl('g', { class: `nm-box nm-${n.kind ?? 'box'}`, transform: `translate(${x(n.col)},${n.y})`, tabindex: 0 });
    g.append(svgEl('rect', { width: colW, height: BOX_H, rx: 7, class: 'nm-rect' }));
    g.append(svgEl('rect', { width: 4, height: BOX_H, rx: 2, class: 'nm-tone', style: `fill: var(${TONE_VAR[n.tone] ?? '--neutral'})` }));
    const tags = n.tags.filter(Boolean).map((t) => (typeof t === 'string' ? { text: t } : t));
    const tagW = tags.reduce((s, t) => s + t.text.length * 6 + 12, 0);
    g.append(svgEl('text', { x: 12, y: 19, class: 'nm-title' }, [document.createTextNode(truncate(n.title, colW - 18, n.tail))]));
    g.append(svgEl('text', { x: 12, y: 37, class: 'nm-sub' }, [document.createTextNode(truncate(n.sub, colW - 20 - tagW))]));
    let tx = colW - 6;
    for (const t of [...tags].reverse()) {
      const w = t.text.length * 6 + 8;
      tx -= w;
      g.append(svgEl('rect', { x: tx, y: 26, width: w, height: 15, rx: 4, class: `nm-tag${t.cls ? ` ${t.cls}` : ''}` }));
      g.append(svgEl('text', { x: tx + 4, y: 37, class: `nm-tagt${t.cls ? ` ${t.cls}` : ''}` }, [document.createTextNode(t.text)]));
      tx -= 4;
    }
    g.__node = n;
    g.addEventListener('mouseenter', () => highlight(n));
    g.addEventListener('mousemove', (ev) => showTip(ev, n.tip.filter(Boolean)));
    g.addEventListener('mouseleave', () => {
      highlight(null);
      hideTip();
    });
    g.addEventListener('focus', () => highlight(n));
    g.addEventListener('blur', () => highlight(null));
    if (n.onClick) {
      g.addEventListener('click', n.onClick);
      g.addEventListener('keydown', (ev) => ev.key === 'Enter' && n.onClick());
    } else g.style.cursor = 'default';
    boxEls.push(g);
    svg.append(g);
  }

  function highlight(n) {
    svg.classList.toggle('focused', Boolean(n));
    const rs = n ? n.routes : null;
    for (const g of boxEls) g.classList.toggle('hl', Boolean(rs && (g.__node === n || [...g.__node.routes].some((r) => rs.has(r)))));
    for (const p of edgeEls) p.classList.toggle('hl', Boolean(rs && [...p.__routes].some((r) => rs.has(r))));
  }

  return h('div', { class: 'nm-wrap' }, svg);
}

/** Helpers for builders: add a box once, add an edge once, attach a route to boxes and edges. */
//
// Order does not matter: an edge or a route that names a box not created yet
// is kept and attached in out(), once every box exists. Edges and routes to
// boxes that never appear (filtered out) are dropped there.
export function graph() {
  const nodes = new Map();
  const edges = new Map();
  const later = []; // edges / routes waiting for a box
  const addEdge = (a, b, route, extra) => {
    const k = `${a}>${b}`;
    if (!edges.has(k)) edges.set(k, { a, b, routes: new Set(), ...extra });
    const e = edges.get(k);
    if (route != null) e.routes.add(route);
    if (extra.bad) e.bad = true;
    return e;
  };
  return {
    nodes,
    edges,
    node(id, data) {
      if (!nodes.has(id)) nodes.set(id, { id, routes: new Set(), ...data });
      return nodes.get(id);
    },
    has: (id) => nodes.has(id),
    edge(a, b, route, extra = {}) {
      if (!a || !b) return null;
      if (!nodes.has(a) || !nodes.has(b)) {
        later.push(() => nodes.has(a) && nodes.has(b) && addEdge(a, b, route, extra));
        return null;
      }
      return addEdge(a, b, route, extra);
    },
    route(route, ids) {
      for (const id of ids) {
        if (nodes.has(id)) nodes.get(id).routes.add(route);
        else later.push(() => nodes.get(id)?.routes.add(route));
      }
    },
    out() {
      for (const f of later.splice(0)) f();
      return { nodes: [...nodes.values()], edges: [...edges.values()] };
    },
  };
}
