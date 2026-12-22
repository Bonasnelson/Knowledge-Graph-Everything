import { describe, it, expect } from 'vitest';
import { cycles, impact, hubs, AnalysisError } from '../src/analysis.js';
import type { Graph } from '../src/contracts.js';
import type { Entity, Relationship, RelType } from '../src/schema.js';

const file = (path: string): Entity => ({ id: `file:${path}`, name: path, kind: 'file', file_path: path, metadata: {} });
const sym = (path: string, name: string, kind: Entity['kind'] = 'function'): Entity => ({
  id: `${kind}:${path}#${name}`,
  name,
  kind,
  file_path: path,
  metadata: {},
});
const ext = (name: string): Entity => ({ id: `external-module:${name}`, name, kind: 'external-module', metadata: {} });

const WEIGHT: Record<RelType, number> = {
  imports: 0.9, 'type-depends-on': 0.1, extends: 0.9, implements: 0.7, 'depends-on': 0.8, calls: 0.7, references: 0.3, contains: 1,
};
let n = 0;
const rel = (type: RelType, s: string, t: string, extra: Partial<Relationship> = {}): Relationship => ({
  id: `r${n++}`,
  source_entity_id: s,
  target_entity_id: t,
  relationship_type: type,
  weight: WEIGHT[type],
  confidence: 1,
  metadata: {},
  ...extra,
});
const graph = (entities: Entity[], relationships: Relationship[]): Graph => ({ entities, relationships, unresolved: [] });

const A = 'file:a.ts', B = 'file:b.ts', C = 'file:c.ts', D = 'file:d.ts';
const files = (...p: string[]) => p.map(file);

describe('cycles', () => {
  it('does not report a recursive function as a cycle', () => {
    const f = sym('a.ts', 'walk');
    const g = graph([file('a.ts'), f], [rel('calls', f.id, f.id)]);
    expect(cycles(g, { scope: 'all' })).toEqual([]);
  });

  it('does not build a cycle through an external module, even one that wrongly carries a file path', () => {
    // Real bug: the resolver once gave `node:crypto` the path of its first importer, so b.ts -> crypto "was" a.ts -> a.ts imports b.ts.
    const crypto: Entity = { ...ext('node:crypto'), file_path: 'a.ts' };
    const g = graph([...files('a.ts', 'b.ts'), crypto], [rel('imports', A, B), rel('imports', B, 'external-module:node:crypto')]);
    expect(cycles(g)).toEqual([]);
  });

  it('finds a cycle made of value imports and reports one witness path', () => {
    const g = graph(files('a.ts', 'b.ts', 'c.ts', 'd.ts'), [rel('imports', A, B), rel('imports', B, C), rel('imports', C, A), rel('imports', D, A)]);
    const found = cycles(g);
    expect(found).toEqual([{ nodes: [A, B, C], path: [A, B, C, A], selfLoop: false }]);
  });

  it('does not count a type-only cycle as a runtime cycle', () => {
    const g = graph(files('a.ts', 'b.ts'), [rel('type-depends-on', A, B), rel('type-depends-on', B, A)]);
    expect(cycles(g)).toEqual([]);
    expect(cycles(g, { scope: 'type' })).toEqual([{ nodes: [A, B], path: [A, B, A], selfLoop: false }]);
  });

  it('does not let a type edge close a value cycle', () => {
    const g = graph(files('a.ts', 'b.ts'), [rel('imports', A, B), rel('type-depends-on', B, A)]);
    expect(cycles(g)).toEqual([]);
    expect(cycles(g, { scope: 'all' })).toHaveLength(1);
  });

  it('ignores contains edges', () => {
    const g = graph(files('a.ts', 'b.ts'), [rel('imports', A, B), rel('contains', B, A)]);
    expect(cycles(g, { scope: 'all' })).toEqual([]);
  });

  it('counts a file importing itself, but not a call inside one file', () => {
    const self = graph(files('a.ts'), [rel('imports', A, A)]);
    expect(cycles(self)).toEqual([{ nodes: [A], path: [A, A], selfLoop: true }]);
    const f = sym('a.ts', 'f'), g2 = sym('a.ts', 'g');
    const inner = graph([file('a.ts'), f, g2], [rel('calls', f.id, g2.id), rel('calls', g2.id, f.id)]);
    expect(cycles(inner)).toEqual([]);
  });

  it('lifts symbol edges onto their files', () => {
    const x = sym('a.ts', 'X', 'class'), y = sym('b.ts', 'Y', 'class');
    const g = graph([...files('a.ts', 'b.ts'), x, y], [rel('imports', A, B), rel('extends', y.id, x.id)]);
    expect(cycles(g)).toEqual([{ nodes: [A, B], path: [A, B, A], selfLoop: false }]);
  });

  it('leaves dynamic imports out unless asked', () => {
    const g = graph(files('a.ts', 'b.ts'), [rel('imports', A, B), rel('imports', B, A, { metadata: { dynamic: true } })]);
    expect(cycles(g)).toEqual([]);
    expect(cycles(g, { includeDynamic: true })).toHaveLength(1);
  });

  it('ignores external modules and the project', () => {
    const g = graph([...files('a.ts'), ext('left-pad')], [rel('imports', A, 'external-module:left-pad')]);
    expect(cycles(g)).toEqual([]);
  });

  it('gives the same answer for any input order and survives a very long chain', () => {
    const g = graph(files('a.ts', 'b.ts', 'c.ts'), [rel('imports', A, B), rel('imports', B, C), rel('imports', C, A)]);
    const shuffled = graph([...g.entities].reverse(), [...g.relationships].reverse());
    expect(cycles(shuffled)).toEqual(cycles(g));
    const N = 30_000;
    const ents = Array.from({ length: N }, (_, i) => file(`f${i}.ts`));
    const rels = Array.from({ length: N - 1 }, (_, i) => rel('imports', `file:f${i}.ts`, `file:f${i + 1}.ts`));
    expect(cycles(graph(ents, rels))).toEqual([]);
    rels.push(rel('imports', `file:f${N - 1}.ts`, 'file:f0.ts'));
    expect(cycles(graph(ents, rels))[0]!.nodes).toHaveLength(N);
  });
});

describe('impact', () => {
  it('walks dependants transitively with depth and skips type-only edges', () => {
    const g = graph(files('a.ts', 'b.ts', 'c.ts', 'd.ts'), [rel('imports', B, A), rel('imports', C, B), rel('type-depends-on', D, A)]);
    expect(impact(g, A).map((h) => [h.id, h.depth])).toEqual([[B, 1], [C, 2]]);
    expect(impact(g, A, { includeTypes: true }).map((h) => [h.id, h.depth])).toEqual([[B, 1], [D, 1], [C, 2]]);
  });

  it('reports the lowest confidence on the path and the edge type that reached it', () => {
    const f = sym('b.ts', 'f'), t = sym('a.ts', 't');
    const g = graph([...files('a.ts', 'b.ts', 'c.ts'), f, t], [
      rel('calls', f.id, t.id, { confidence: 0.6 }),
      rel('imports', C, B),
    ]);
    const hit = impact(g, t.id);
    expect(hit).toEqual([{ id: f.id, kind: 'function', file_path: 'b.ts', depth: 1, via: 'calls', confidence: 0.6 }]);
  });

  it('treats a file as its own symbols too', () => {
    const t = sym('a.ts', 't'), f = sym('b.ts', 'f');
    const g = graph([...files('a.ts', 'b.ts'), t, f], [rel('calls', f.id, t.id, { confidence: 0.6 })]);
    expect(impact(g, A).map((h) => h.id)).toEqual([f.id]);
  });

  it('follows an alias for a moved entity and refuses an unknown id', () => {
    const g = graph(files('lib/a.ts', 'b.ts'), [rel('imports', B, 'file:lib/a.ts')]);
    expect(impact(g, 'file:src/a.ts', { aliases: { 'file:src/a.ts': 'file:lib/a.ts' } }).map((h) => h.id)).toEqual([B]);
    expect(() => impact(g, 'file:nope.ts')).toThrow(AnalysisError);
  });

  it('respects maxDepth and survives a cycle', () => {
    const g = graph(files('a.ts', 'b.ts', 'c.ts'), [rel('imports', B, A), rel('imports', C, B), rel('imports', A, C)]);
    expect(impact(g, A, { maxDepth: 1 }).map((h) => h.id)).toEqual([B]);
    expect(impact(g, A).map((h) => h.id)).toEqual([B, C]); // A itself is never its own dependant
  });
});

describe('hubs', () => {
  it('ranks by distinct neighbours, not edges, and ignores contains', () => {
    const g = graph(files('a.ts', 'b.ts', 'c.ts', 'd.ts'), [
      rel('imports', B, A), rel('type-depends-on', B, A), // same pair twice counts once
      rel('imports', C, A),
      rel('imports', D, A),
      rel('imports', D, B),
      rel('contains', A, B),
    ]);
    expect(hubs(g, { top: 2 })).toEqual([
      { id: A, kind: 'file', fanIn: 3, fanOut: 0, total: 3 },
      { id: B, kind: 'file', fanIn: 1, fanOut: 1, total: 2 },
    ]);
  });

  it('breaks ties by id and can be limited to a kind', () => {
    const g = graph([...files('a.ts', 'b.ts'), ext('zod')], [rel('imports', A, 'external-module:zod'), rel('imports', B, 'external-module:zod')]);
    expect(hubs(g, { kind: 'external-module' })).toEqual([{ id: 'external-module:zod', kind: 'external-module', fanIn: 2, fanOut: 0, total: 2 }]);
    expect(hubs(g).map((h) => h.id)).toEqual(['external-module:zod', A, B]);
  });

  it('leaves out entities with no dependency edges', () => {
    expect(hubs(graph(files('a.ts'), []))).toEqual([]);
  });
});
