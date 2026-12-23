import type { Graph } from '../../../../src/core/index.js';

// What the picture shows. The whole graph stays in memory for search, analysis and export; the picture is capped
// so the page stays fast, and says so when it hides anything.

export const DEFAULT_MAX_NODES = 2500;

// Tuned for the near-black canvas: each hue means one kind, mid-lightness so a halo reads without going neon.
export const KIND_COLORS: Record<string, string> = {
  project: '#c6f432',
  directory: '#8b9099',
  file: '#5b9cf5',
  section: '#4fc3e8',
  class: '#f0a63a',
  interface: '#f5c564',
  function: '#3ecf8e',
  method: '#7fdcb1',
  type: '#d29fb4',
  enum: '#e4bccb',
  variable: '#8a97ab',
  'external-module': '#7b756f',
  dependency: '#a39d96',
  'config-property': '#a3c94a',
  person: '#ec6fa8',
  organization: '#ef6a5e',
  place: '#2fb9a8',
  concept: '#f08a4b',
  term: '#b8a58a',
  other: '#80848c',
};
// Colours for groups of files. Ten steps that stay apart on the dark canvas; a graph with more groups reuses them in order.
export const GROUP_COLORS = ['#5b9cf5', '#3ecf8e', '#f0a63a', '#ec6fa8', '#4fc3e8', '#b58cf0', '#e8d44d', '#ef6a5e', '#2fb9a8', '#c4a27a'] as const;
/** Items outside every group stay quiet. */
export const UNGROUPED = '#4a4d54';
export const groupColor = (index: number): string => GROUP_COLORS[index % GROUP_COLORS.length]!;
export const colorOf = (kind: string): string => KIND_COLORS[kind] ?? KIND_COLORS.other!;

export interface ViewNode {
  id: string;
  label: string;
  kind: string;
  color: string;
  size: number;
  degree: number;
  /** Set only in a comparison: whether the item is new, gone, or unchanged context. */
  change?: 'added' | 'removed' | 'context';
}
export interface ViewEdge {
  id: string;
  source: string;
  target: string;
  type: string;
  /** Set only in a comparison. */
  change?: 'added' | 'removed';
}
export interface View {
  nodes: ViewNode[];
  edges: ViewEdge[];
  /** Entities in the graph that the picture leaves out. */
  hidden: number;
  total: number;
  /** Shown nodes per kind, for the legend. */
  kinds: { kind: string; count: number; color: string }[];
  notice?: string;
}

export function buildView(graph: Graph, options: { maxNodes?: number } = {}): View {
  const max = options.maxNodes ?? DEFAULT_MAX_NODES;
  const ids = new Set(graph.entities.map((e) => e.id));
  const degree = new Map<string, number>();
  for (const r of graph.relationships) {
    if (!ids.has(r.source_entity_id) || !ids.has(r.target_entity_id)) continue;
    degree.set(r.source_entity_id, (degree.get(r.source_entity_id) ?? 0) + 1);
    degree.set(r.target_entity_id, (degree.get(r.target_entity_id) ?? 0) + 1);
  }

  let chosen = graph.entities;
  if (chosen.length > max) {
    // Most connected first; ties by id so the same graph always gives the same picture.
    chosen = [...chosen].sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, max);
  }
  const shown = new Set(chosen.map((e) => e.id));
  const nodes: ViewNode[] = chosen.map((e) => {
    const d = degree.get(e.id) ?? 0;
    return { id: e.id, label: e.name, kind: e.kind, color: colorOf(e.kind), size: Math.min(14, 3 + Math.sqrt(d)), degree: d };
  });

  const edges: ViewEdge[] = [];
  const seen = new Set<string>();
  for (const r of graph.relationships) {
    if (!shown.has(r.source_entity_id) || !shown.has(r.target_entity_id)) continue;
    const key = `${r.source_entity_id}\u0000${r.target_entity_id}\u0000${r.relationship_type}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ id: r.id, source: r.source_entity_id, target: r.target_entity_id, type: r.relationship_type });
  }

  const counts = new Map<string, number>();
  for (const n of nodes) counts.set(n.kind, (counts.get(n.kind) ?? 0) + 1);
  const kinds = [...counts].map(([kind, count]) => ({ kind, count, color: colorOf(kind) }));
  const hidden = graph.entities.length - nodes.length;
  const view: View = { nodes, edges, hidden, total: graph.entities.length, kinds };
  if (hidden > 0) {
    view.notice = `${hidden.toLocaleString('en-US')} of ${graph.entities.length.toLocaleString('en-US')} items are not drawn; the ${nodes.length.toLocaleString('en-US')} best connected are. Search, analysis and export use all of them.`;
  }
  return view;
}
