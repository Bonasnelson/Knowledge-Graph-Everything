import { describe, expect, it } from 'vitest';
import { diffGraphs, type Graph } from '../../../src/core/index.js';
import { buildDiffView, CHANGE_COLORS } from '../src/lib/diffview.js';

const file = (id: string, name = id) => ({ id, name, kind: 'file' as const, file_path: name, metadata: {} });
const imp = (a: string, b: string) => ({
  id: `${a}>${b}`, source_entity_id: a, target_entity_id: b, relationship_type: 'imports' as const,
  weight: 0.9, confidence: 1, source_file: a, line_number: 1, evidence: `import ${b}`, metadata: {},
});
const graph = (names: Record<string, string>, links: [string, string][]): Graph => ({
  entities: Object.entries(names).map(([id, name]) => file(id, name)), relationships: links.map(([a, b]) => imp(a, b)), unresolved: [],
});
const view = (base: Graph, head: Graph, maxNodes?: number) => buildDiffView(base, head, diffGraphs(base, head), { maxNodes });
const byId = (v: ReturnType<typeof view>) => Object.fromEntries(v.nodes.map((n) => [n.id, n]));

// base: a -> b -> c      head: a -> b, b -> d, with c gone and d new
const BASE = graph({ a: 'a.ts', b: 'b.ts', c: 'c.ts' }, [['a', 'b'], ['b', 'c']]);
const HEAD = graph({ a: 'a.ts', b: 'b.ts', d: 'd.ts' }, [['a', 'b'], ['b', 'd']]);

describe('buildDiffView', () => {
  it('draws added, removed and the unchanged items next to a changed link, and nothing else', () => {
    const v = view(BASE, HEAD);
    const n = byId(v);
    expect(Object.keys(n).sort()).toEqual(['b', 'c', 'd']);
    expect(n.d!.change).toBe('added');
    expect(n.c!.change).toBe('removed');
    expect(n.b!.change).toBe('context');
    expect(n.d!.color).toBe(CHANGE_COLORS.added);
    expect(n.c!.color).toBe(CHANGE_COLORS.removed);
    expect(n.b!.color).toBe(CHANGE_COLORS.context);
  });

  it('takes the name of a removed item from the earlier graph', () => {
    expect(byId(view(BASE, HEAD)).c!.label).toBe('c.ts');
  });

  it('marks each link as added or removed and links only drawn items', () => {
    const edges = view(BASE, HEAD).edges.map((e) => `${e.change} ${e.source}>${e.target}`).sort();
    expect(edges).toEqual(['added b>d', 'removed b>c']);
  });

  it('counts each state for the legend', () => {
    expect(view(BASE, HEAD).kinds.map((k) => [k.kind, k.count])).toEqual([['added', 1], ['removed', 1], ['unchanged', 1]]);
  });

  it('is empty when nothing changed, comparing a graph with itself', () => {
    const v = view(HEAD, HEAD);
    expect(v.nodes).toEqual([]);
    expect(v.edges).toEqual([]);
    expect(v.hidden).toBe(0);
  });

  it('puts every changed item ahead of context when it has to cut, and says how many are not drawn', () => {
    // Four new files, each linked from the unchanged hub.
    const head = graph({ hub: 'hub.ts', n1: 'n1', n2: 'n2', n3: 'n3', n4: 'n4' }, [['hub', 'n1'], ['hub', 'n2'], ['hub', 'n3'], ['hub', 'n4']]);
    const base = graph({ hub: 'hub.ts' }, []);
    const v = view(base, head, 3);
    expect(v.nodes).toHaveLength(3);
    expect(v.nodes.every((n) => n.change === 'added')).toBe(true);
    expect(v.edges).toEqual([]); // the hub is cut, so no link has both ends drawn
    expect(v.hidden).toBe(2); // one new file and the hub
    expect(v.notice).toMatch(/2 of 5/);
  });

  it('shows an unrelated graph as all removed and all added, with no links between them', () => {
    const v = view(graph({ x: 'x', y: 'y' }, [['x', 'y']]), graph({ p: 'p', q: 'q' }, [['p', 'q']]));
    expect(v.nodes.map((n) => n.change).sort()).toEqual(['added', 'added', 'removed', 'removed']);
    expect(v.edges.map((e) => e.change).sort()).toEqual(['added', 'removed']);
  });

  it('keeps long markup-like names as plain label text', () => {
    const name = '<b onmouseover=x>' + 'y'.repeat(60);
    const v = view(graph({ a: 'a' }, []), graph({ a: 'a', z: name }, []));
    expect(byId(v).z!.label).toBe(name);
  });
});
