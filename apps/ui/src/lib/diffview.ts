import type { Graph, GraphDiff } from '../../../../src/core/index.js';
import { DEFAULT_MAX_NODES, type View, type ViewEdge, type ViewNode } from './view.js';

// The picture of a comparison. Items that were removed are not in the current graph, so the comparison draws a
// small graph of its own: the items that changed, the links that changed, and the unchanged items those links
// touch (grey, for orientation). Everything else stays out, which is what keeps a large project readable.

// Same hues as the semantic colours in styles/tokens.css; literals because Sigma draws them in WebGL.
export const CHANGE_COLORS = { added: '#3ecf8e', removed: '#ef6a5e', context: '#4a4d54' } as const;

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function buildDiffView(base: Graph, head: Graph, diff: GraphDiff, options: { maxNodes?: number } = {}): View {
  const max = options.maxNodes ?? DEFAULT_MAX_NODES;
  const inHead = new Map(head.entities.map((e) => [e.id, e]));
  const inBase = new Map(base.entities.map((e) => [e.id, e]));
  const look = (id: string) => inHead.get(id) ?? inBase.get(id);

  type Change = 'added' | 'removed';
  const state = new Map<string, ViewNode['change']>();
  for (const e of diff.entities.added) state.set(e.id, 'added');
  for (const e of diff.entities.removed) state.set(e.id, 'removed');

  // A changed link brings its two ends, so it can be drawn; ends that did not change are context.
  const links: { change: Change; from: string; to: string; type: string }[] = [
    ...diff.relationships.added.map((r) => ({ change: 'added' as const, from: r.from, to: r.to, type: r.type })),
    ...diff.relationships.removed.map((r) => ({ change: 'removed' as const, from: r.from, to: r.to, type: r.type })),
  ];
  const touches = new Map<string, number>();
  for (const l of links) {
    for (const id of [l.from, l.to]) {
      if (look(id) === undefined) continue;
      touches.set(id, (touches.get(id) ?? 0) + 1);
      if (!state.has(id)) state.set(id, 'context');
    }
  }
  const total = state.size;

  // When the picture has to be cut, changed items come first, then the context touching the most changed links.
  const order = [...state.keys()].sort((a, b) => {
    const rank = (id: string) => (state.get(id) === 'context' ? 1 : 0);
    return rank(a) - rank(b) || (touches.get(b) ?? 0) - (touches.get(a) ?? 0) || cmp(a, b);
  });
  const shown = new Set(order.slice(0, max));

  const edges: ViewEdge[] = [];
  const degree = new Map<string, number>();
  for (const l of links) {
    if (!shown.has(l.from) || !shown.has(l.to) || l.from === l.to) continue;
    edges.push({ id: `${l.change}:${l.from}|${l.type}|${l.to}`, source: l.from, target: l.to, type: l.type, change: l.change });
    degree.set(l.from, (degree.get(l.from) ?? 0) + 1);
    degree.set(l.to, (degree.get(l.to) ?? 0) + 1);
  }

  const nodes: ViewNode[] = order.slice(0, max).map((id) => {
    const e = look(id)!;
    const change = state.get(id)!;
    const d = degree.get(id) ?? 0;
    return { id, label: e.name, kind: e.kind, color: CHANGE_COLORS[change], size: Math.min(14, 3 + Math.sqrt(d)), degree: d, change };
  });

  const count = (c: ViewNode['change']) => nodes.filter((n) => n.change === c).length;
  const kinds = [
    { kind: 'added', count: count('added'), color: CHANGE_COLORS.added },
    { kind: 'removed', count: count('removed'), color: CHANGE_COLORS.removed },
    { kind: 'unchanged', count: count('context'), color: CHANGE_COLORS.context },
  ].filter((k) => k.count > 0);

  const hidden = total - nodes.length;
  const view: View = { nodes, edges, hidden, total, kinds };
  if (hidden > 0) {
    view.notice = `${hidden.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} changed or linked items are not drawn; changed items come first. The list and the counts cover all of them.`;
  }
  return view;
}
