import { describe, it, expect } from 'vitest';
import { communities, suggestLayers } from '../src/communities.js';
import { checkLayers, parseLayers } from '../src/layers.js';
import type { Graph } from '../src/contracts.js';
import type { Entity, Relationship, RelType } from '../src/schema.js';

const file = (path: string, extra: Record<string, unknown> = {}): Entity => ({
  id: `file:${path}`, name: path, kind: 'file', file_path: path, language: 'typescript', metadata: { isTest: /\.test\./.test(path), ...extra },
});
let n = 0;
const rel = (type: RelType, from: string, to: string): Relationship => ({
  id: `r${n++}`, source_entity_id: `file:${from}`, target_entity_id: `file:${to}`, relationship_type: type, weight: 0.5, confidence: 1, metadata: {},
});
const imp = (from: string, to: string) => rel('imports', from, to);
const graph = (entities: Entity[], relationships: Relationship[]): Graph => ({ entities, relationships, unresolved: [] });

/** Two triangles, one edge between them. */
const UI = ['src/ui/a.ts', 'src/ui/b.ts', 'src/ui/c.ts'];
const CORE = ['src/core/x.ts', 'src/core/y.ts', 'src/core/z.ts'];
const triangles = (): Graph =>
  graph(
    [...UI, ...CORE].map((p) => file(p)),
    [imp(UI[0]!, UI[1]!), imp(UI[1]!, UI[2]!), imp(UI[2]!, UI[0]!), imp(CORE[0]!, CORE[1]!), imp(CORE[1]!, CORE[2]!), imp(CORE[2]!, CORE[0]!), imp(UI[0]!, CORE[0]!)],
  );

describe('communities', () => {
  it('finds the two tight groups joined by one edge, and says how tight each is', () => {
    const r = communities(triangles());
    expect(r.communities.map((c) => [c.name, c.files])).toEqual([
      ['src/core', CORE.map((p) => `file:${p}`)],
      ['src/ui', UI.map((p) => `file:${p}`)],
    ]);
    // 3 edges inside, 1 edge out: 3 / (3 + 1)
    expect(r.communities.map((c) => [c.size, c.internalEdges, c.externalEdges, c.cohesion])).toEqual([[3, 3, 1, 0.75], [3, 3, 1, 0.75]]);
    // Q = 2 * (3/7 - (7/14)^2)
    expect(r.modularity).toBeCloseTo(0.357, 3);
    expect(r.unassigned).toEqual([]);
  });

  it('gives the same answer whatever order the graph lists things in', () => {
    const g = triangles();
    const shuffled = { ...g, entities: [...g.entities].reverse(), relationships: [...g.relationships].reverse() };
    expect(communities(shuffled)).toEqual(communities(g));
  });

  it('leaves out files with no dependency, external modules and test files unless asked', () => {
    const g = triangles();
    g.entities.push(file('src/lonely.ts'), file('test/ui.test.ts'), { id: 'external-module:lodash', name: 'lodash', kind: 'external-module', metadata: {} });
    g.relationships.push(imp('test/ui.test.ts', UI[0]!), imp('test/ui.test.ts', UI[1]!), imp('test/ui.test.ts', CORE[0]!));
    g.relationships.push({ ...rel('imports', UI[0]!, 'x'), target_entity_id: 'external-module:lodash' });
    const r = communities(g);
    expect(r.unassigned).toEqual(['file:src/lonely.ts']);
    expect(r.communities.flatMap((c) => c.files)).not.toContain('file:test/ui.test.ts');
    expect(r.communities.flatMap((c) => c.files)).not.toContain('external-module:lodash');
    expect(communities(g, { includeTests: true }).communities.flatMap((c) => c.files)).toContain('file:test/ui.test.ts');
  });

  it('counts a type-only dependency unless told to ignore it', () => {
    const g = graph([file('a.ts'), file('b.ts')], [rel('type-depends-on', 'a.ts', 'b.ts')]);
    expect(communities(g).communities.map((c) => c.files)).toEqual([['file:a.ts', 'file:b.ts']]);
    const r = communities(g, { includeTypes: false });
    expect(r.communities).toEqual([]);
    expect(r.unassigned).toEqual(['file:a.ts', 'file:b.ts']);
  });

  it('names a group after the folder most of its files are in, and numbers a repeated name', () => {
    const g = graph(
      ['lib/a.ts', 'lib/b.ts', 'other/c.ts', 'p/lib/d.ts', 'p/lib/e.ts', 'top.ts', 'top2.ts'].map((p) => file(p)),
      [imp('lib/a.ts', 'lib/b.ts'), imp('lib/b.ts', 'other/c.ts'), imp('lib/a.ts', 'other/c.ts'), imp('p/lib/d.ts', 'p/lib/e.ts'), imp('top.ts', 'top2.ts')],
    );
    expect(communities(g).communities.map((c) => c.name)).toEqual(['lib', '(root)', 'p/lib']);
  });

  it('does not merge a small group into a bigger one it is only loosely tied to', () => {
    // A = {0,1,2,5} holds 5 of the 8 dependencies, B = {3,6} holds 1; two ties join them.
    // Q = 5/8 + 1/8 - (12/16)^2 - (4/16)^2 = 0.125, against 0 for one big group.
    const f = (i: number) => `src/n${i}.ts`;
    const pairs = [[0, 2], [0, 5], [0, 6], [1, 2], [1, 5], [2, 5], [3, 5], [3, 6]];
    const g = graph([0, 1, 2, 3, 5, 6].map((i) => file(f(i))), pairs.map(([a, b]) => imp(f(a!), f(b!))));
    const r = communities(g);
    expect(r.communities.map((c) => c.files)).toEqual([[0, 1, 2, 5].map((i) => `file:${f(i)}`), [3, 6].map((i) => `file:${f(i)}`)]);
    expect(r.modularity).toBeCloseTo(0.125, 3);
  });

  it('names a group after the first folder in name order when its files are spread evenly (a-b sorts before a/ as a file id, after a as a name)', () => {
    const g = graph([file('a-b/x.ts'), file('a/y.ts')], [imp('a-b/x.ts', 'a/y.ts')]);
    expect(communities(g).communities.map((c) => c.name)).toEqual(['a']);
  });

  it('returns nothing for an empty graph', () => {
    expect(communities(graph([], []))).toEqual({ communities: [], unassigned: [], modularity: 0 });
  });
});

describe('suggestLayers', () => {
  it('writes a folder glob when a group owns the whole folder, and lists files otherwise', () => {
    const g = triangles();
    g.entities.push(file('src/ui/d.ts')); // in the ui folder, but depends on nothing and nothing on it
    const rules = suggestLayers(g, communities(g));
    expect(rules.map((r) => [r.name, r.paths])).toEqual([
      ['src-core', ['src/core/*']],
      ['src-ui', ['src/ui/a.ts', 'src/ui/b.ts', 'src/ui/c.ts']],
    ]);
  });

  it('allows exactly the dependencies that exist, so the rules pass on the graph they came from', () => {
    const g = triangles();
    const rules = suggestLayers(g, communities(g));
    expect(rules.map((r) => [r.name, r.allow])).toEqual([['src-core', []], ['src-ui', ['src-core']]]);
    expect(checkLayers(g, parseLayers(JSON.parse(JSON.stringify(rules))))).toEqual([]);
  });

  it('writes names the config accepts', () => {
    const g = graph(['a b/x.ts', 'a b/y.ts', 'top.ts', 'top2.ts'].map((p) => file(p)), [imp('a b/x.ts', 'a b/y.ts'), imp('top.ts', 'top2.ts')]);
    expect(suggestLayers(g, communities(g)).map((r) => r.name)).toEqual(['root', 'a b']);
  });
});
