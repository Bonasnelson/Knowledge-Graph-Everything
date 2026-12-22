import { describe, expect, it } from 'vitest';
import type { Graph } from '../../../src/core/index.js';
import { ent, rel } from '../../../test/support/sample-graph.js';
import { buildView, KIND_COLORS, colorOf } from '../src/lib/view.js';

describe('buildView', () => {
  it('shows everything in a small graph, with a colour per kind and a size by number of edges', () => {
    const g: Graph = {
      entities: [ent('a', { kind: 'file' }), ent('b', { kind: 'person', name: 'Ada' }), ent('c', { kind: 'term' }), ent('d', { kind: 'file' })],
      relationships: [rel('r1', 'a', 'b'), rel('r2', 'a', 'c'), rel('r3', 'a', 'd')],
      unresolved: [],
    };
    const v = buildView(g);
    expect(v.nodes.map((n) => n.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(v.hidden).toBe(0);
    expect(v.notice).toBeUndefined();
    const by = Object.fromEntries(v.nodes.map((n) => [n.id, n]));
    expect(by.b!.label).toBe('Ada');
    expect(by.a!.color).toBe(by.d!.color);
    expect(by.a!.color).not.toBe(by.b!.color);
    expect(by.b!.color).not.toBe(by.c!.color);
    expect(by.a!.degree).toBe(3);
    expect(by.a!.size).toBeGreaterThan(by.b!.size);
    expect(v.kinds).toEqual([{ kind: 'file', count: 2, color: colorOf('file') }, { kind: 'person', count: 1, color: colorOf('person') }, { kind: 'term', count: 1, color: colorOf('term') }]);
  });

  it('gives the same colour on every call, and a neutral one to a kind it does not know', () => {
    expect(colorOf('person')).toBe(colorOf('person'));
    expect(colorOf('person')).toBe(KIND_COLORS.person);
    expect(colorOf('something-new')).toBe(KIND_COLORS.other);
  });

  it('keeps one edge for the same pair and type, and keeps different types between a pair', () => {
    const g: Graph = {
      entities: [ent('a'), ent('b')],
      relationships: [rel('r1', 'a', 'b'), rel('r2', 'a', 'b'), rel('r3', 'a', 'b', { relationship_type: 'calls' }), rel('r4', 'b', 'a')],
      unresolved: [],
    };
    const v = buildView(g);
    expect(v.edges.map((e) => e.id)).toEqual(['r1', 'r3', 'r4']);
  });

  it('drops an edge whose end is not an entity of the graph', () => {
    const v = buildView({ entities: [ent('a')], relationships: [rel('r1', 'a', 'ghost')], unresolved: [] });
    expect(v.edges).toEqual([]);
  });

  it('caps a big graph by number of edges and says how many are hidden', () => {
    const entities = Array.from({ length: 3000 }, (_, i) => ent(`e${i}`));
    const relationships = Array.from({ length: 2999 }, (_, i) => rel(`r${i}`, `e${i + 1}`, 'e0'));
    const v = buildView({ entities, relationships, unresolved: [] });
    expect(v.nodes).toHaveLength(2500);
    expect(v.hidden).toBe(500);
    expect(v.total).toBe(3000);
    expect(v.nodes.some((n) => n.id === 'e0')).toBe(true);
    expect(v.notice).toMatch(/500 of 3,000/);
    const shown = new Set(v.nodes.map((n) => n.id));
    expect(v.edges.length).toBe(2499);
    expect(v.edges.every((e) => shown.has(e.source) && shown.has(e.target))).toBe(true);
    // Deterministic: the same graph gives the same picture.
    expect(buildView({ entities, relationships, unresolved: [] }).nodes.map((n) => n.id)).toEqual(v.nodes.map((n) => n.id));
  });

  it('honours a smaller cap', () => {
    const g: Graph = { entities: [ent('a'), ent('b'), ent('c')], relationships: [rel('r1', 'a', 'b'), rel('r2', 'a', 'c')], unresolved: [] };
    const v = buildView(g, { maxNodes: 2 });
    expect(v.nodes.map((n) => n.id)).toEqual(['a', 'b']);
    expect(v.edges.map((e) => e.id)).toEqual(['r1']);
  });

  it('is empty for an empty graph', () => {
    expect(buildView({ entities: [], relationships: [], unresolved: [] })).toMatchObject({ nodes: [], edges: [], hidden: 0, total: 0 });
  });

  it('passes a hostile name through unchanged: it is text, and is drawn as text', () => {
    const name = '<img src=x onerror=alert(1)>';
    const v = buildView({ entities: [ent('a', { name })], relationships: [], unresolved: [] });
    expect(v.nodes[0]!.label).toBe(name);
  });
});
