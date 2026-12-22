import { describe, it, expect } from 'vitest';
import { shortestPath } from '../src/change.js';
import { AnalysisError } from '../src/analysis.js';
import type { Graph } from '../src/contracts.js';
import type { Entity, Relationship, RelType } from '../src/schema.js';

const file = (path: string): Entity => ({ id: `file:${path}`, name: path, kind: 'file', file_path: path, metadata: {} });
const fn = (path: string, name: string): Entity => ({ id: `function:${path}#${name}`, name, kind: 'function', file_path: path, metadata: {} });
const ext = (name: string): Entity => ({ id: `external-module:${name}`, name, kind: 'external-module', metadata: {} });
let n = 0;
const rel = (type: RelType, s: string, t: string, extra: Partial<Relationship> = {}): Relationship => ({
  id: `r${n++}`, source_entity_id: s, target_entity_id: t, relationship_type: type, weight: 0.5, confidence: 1, metadata: {}, ...extra,
});
const graph = (entities: Entity[], relationships: Relationship[]): Graph => ({ entities, relationships, unresolved: [] });

describe('shortestPath', () => {
  it('returns the fewest edges, with the evidence of each', () => {
    const g = graph(
      [file('a.ts'), file('b.ts'), file('c.ts'), file('d.ts')],
      [
        rel('imports', 'file:a.ts', 'file:b.ts', { source_file: 'a.ts', line_number: 1, evidence: "import './b'" }),
        rel('imports', 'file:b.ts', 'file:c.ts', { source_file: 'b.ts', line_number: 2, evidence: "import './c'" }),
        rel('imports', 'file:a.ts', 'file:d.ts'),
        rel('imports', 'file:d.ts', 'file:x.ts'),
      ],
    );
    const p = shortestPath(g, 'file:a.ts', 'file:c.ts');
    expect(p?.steps.map((s) => `${s.from}>${s.to} ${s.type} ${s.sourceFile}:${s.line} ${s.evidence}`)).toEqual([
      "file:a.ts>file:b.ts imports a.ts:1 import './b'",
      "file:b.ts>file:c.ts imports b.ts:2 import './c'",
    ]);
    expect(p?.confidence).toBe(1);
  });

  it('reports the lowest confidence on the chain', () => {
    const g = graph([file('a.ts'), file('b.ts'), file('c.ts')], [rel('imports', 'file:a.ts', 'file:b.ts', { confidence: 0.6 }), rel('imports', 'file:b.ts', 'file:c.ts')]);
    expect(shortestPath(g, 'file:a.ts', 'file:c.ts')?.confidence).toBe(0.6);
  });

  it('answers in the direction of dependence: a depends on b, not the other way', () => {
    const g = graph([file('a.ts'), file('b.ts')], [rel('imports', 'file:a.ts', 'file:b.ts')]);
    expect(shortestPath(g, 'file:b.ts', 'file:a.ts')).toBeNull();
  });

  it('continues from a file into the symbols it declares, as a call does', () => {
    // a imports b, and a function in b calls a function in c: the file-level chain a > b > c
    const g = graph(
      [file('a.ts'), file('b.ts'), file('c.ts'), fn('b.ts', 'run'), fn('c.ts', 'helper')],
      [rel('imports', 'file:a.ts', 'file:b.ts'), rel('calls', 'function:b.ts#run', 'function:c.ts#helper', { line_number: 7 })],
    );
    const p = shortestPath(g, 'file:a.ts', 'file:c.ts');
    expect(p?.steps.map((s) => `${s.from}>${s.to} ${s.type}`)).toEqual([
      'file:a.ts>file:b.ts imports',
      'function:b.ts#run>function:c.ts#helper calls',
    ]);
  });

  it('ignores type-only edges unless asked, because they do not exist at run time', () => {
    const g = graph([file('a.ts'), file('b.ts')], [rel('type-depends-on', 'file:a.ts', 'file:b.ts')]);
    expect(shortestPath(g, 'file:a.ts', 'file:b.ts')).toBeNull();
    expect(shortestPath(g, 'file:a.ts', 'file:b.ts', { includeTypes: true })?.steps).toHaveLength(1);
  });

  it('does not treat an external module as part of a file, even one that wrongly carries a file path', () => {
    // Real bug (see analysis tests): the resolver once gave `node:crypto` the path of its first importer.
    const crypto: Entity = { ...ext('node:crypto'), file_path: 'a.ts' };
    const g = graph([file('a.ts'), file('b.ts'), crypto], [rel('imports', 'file:b.ts', 'external-module:node:crypto')]);
    expect(shortestPath(g, 'file:b.ts', 'file:a.ts')).toBeNull();
  });

  it('ends on the symbol asked for, not on any symbol in its file', () => {
    const g = graph(
      [file('a.ts'), file('c.ts'), fn('a.ts', 'go'), fn('c.ts', 'one'), fn('c.ts', 'two')],
      [rel('calls', 'function:a.ts#go', 'function:c.ts#one')],
    );
    expect(shortestPath(g, 'function:a.ts#go', 'function:c.ts#two')).toBeNull();
    expect(shortestPath(g, 'function:a.ts#go', 'function:c.ts#one')?.steps).toHaveLength(1);
  });

  it('starts only from the symbol asked for', () => {
    const g = graph(
      [file('a.ts'), file('c.ts'), fn('a.ts', 'go'), fn('a.ts', 'other')],
      [rel('imports', 'file:a.ts', 'file:c.ts'), rel('calls', 'function:a.ts#other', 'file:c.ts')],
    );
    // the file-level import does not start at `go`, and `other` is not `go`
    expect(shortestPath(g, 'function:a.ts#go', 'file:c.ts')).toBeNull();
  });

  it('shows the strongest of several edges between the same two files', () => {
    const g = graph(
      [file('a.ts'), file('b.ts')],
      [rel('imports', 'file:a.ts', 'file:b.ts', { confidence: 0.6, line_number: 9 }), rel('imports', 'file:a.ts', 'file:b.ts', { confidence: 1, line_number: 3 })],
    );
    const p = shortestPath(g, 'file:a.ts', 'file:b.ts');
    expect(p?.steps.map((s) => s.line)).toEqual([3]);
    expect(p?.confidence).toBe(1);
  });

  it('does not loop on a cycle', () => {
    const g = graph([file('a.ts'), file('b.ts'), file('c.ts')], [rel('imports', 'file:a.ts', 'file:b.ts'), rel('imports', 'file:b.ts', 'file:a.ts')]);
    expect(shortestPath(g, 'file:a.ts', 'file:c.ts')).toBeNull();
  });

  it('refuses an unknown entity and a path from an entity to itself', () => {
    const g = graph([file('a.ts')], []);
    expect(() => shortestPath(g, 'file:a.ts', 'file:zzz.ts')).toThrow(AnalysisError);
    expect(() => shortestPath(g, 'file:a.ts', 'file:a.ts')).toThrow(/same/);
  });
});
