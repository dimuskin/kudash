import assert from 'node:assert/strict';
import { test } from 'node:test';

import { graph } from '../public/flowmap.js';

test('graph: edges and routes to boxes created later are attached, not lost', () => {
  const g = graph();
  g.node('w:a', { col: 1 });
  // the service box does not exist yet
  g.edge('w:a', 's:x', 1);
  g.route(1, ['w:a', 's:x', 'h:host']);
  g.node('s:x', { col: 2 });
  g.node('h:host', { col: 3 });
  const { nodes, edges } = g.out();
  assert.deepEqual(edges.map((e) => [e.a, e.b, [...e.routes]]), [['w:a', 's:x', [1]]]);
  assert.deepEqual(nodes.map((n) => [n.id, [...n.routes]]), [
    ['w:a', [1]],
    ['s:x', [1]],
    ['h:host', [1]],
  ]);
});

test('graph: edges to boxes that never appear (filtered out) are dropped', () => {
  const g = graph();
  g.node('w:a', {});
  g.edge('w:a', 's:gone', 1);
  g.edge('w:a', null, 1);
  assert.deepEqual(g.out().edges, []);
});
