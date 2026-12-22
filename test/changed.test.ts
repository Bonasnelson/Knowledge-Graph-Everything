import { describe, it, expect } from 'vitest';
import { affectedByChange } from '../src/change.js';
import type { Graph } from '../src/contracts.js';
import type { Entity, Relationship, RelType } from '../src/schema.js';

const file = (path: string, isTest = false): Entity => ({ id: `file:${path}`, name: path, kind: 'file', file_path: path, metadata: { isTest } });
const fn = (path: string, name: string): Entity => ({ id: `function:${path}#${name}`, name, kind: 'function', file_path: path, metadata: {} });
let n = 0;
const rel = (type: RelType, s: string, t: string, extra: Partial<Relationship> = {}): Relationship => ({
  id: `r${n++}`, source_entity_id: s, target_entity_id: t, relationship_type: type, weight: 0.5, confidence: 1, metadata: {}, ...extra,
});
const graph = (entities: Entity[], relationships: Relationship[]): Graph => ({ entities, relationships, unresolved: [] });

// lib <- svc <- app ; lib <- lib.test ; other <- other.test ; svc.test -> svc (type only)
const G = graph(
  [file('src/lib.ts'), file('src/svc.ts'), file('src/app.ts'), file('src/other.ts'), file('test/lib.test.ts', true), file('test/other.test.ts', true), file('test/svc.test.ts', true), fn('src/svc.ts', 'run'), fn('src/lib.ts', 'x')],
  [
    rel('imports', 'file:src/svc.ts', 'file:src/lib.ts'),
    rel('calls', 'function:src/svc.ts#run', 'function:src/lib.ts#x'),
    rel('imports', 'file:src/app.ts', 'file:src/svc.ts', { confidence: 0.6 }),
    rel('imports', 'file:test/lib.test.ts', 'file:src/lib.ts'),
    rel('imports', 'file:test/other.test.ts', 'file:src/other.ts'),
    rel('type-depends-on', 'file:test/svc.test.ts', 'file:src/svc.ts'),
  ],
);

describe('affectedByChange', () => {
  it('lists the files that depend on a changed file, nearest first, and the tests among them', () => {
    const r = affectedByChange(G, ['src/lib.ts']);
    expect(r.changed).toEqual(['file:src/lib.ts']);
    expect(r.affected.map((a) => `${a.id} ${a.depth} ${a.confidence}`)).toEqual([
      'file:src/svc.ts 1 1',
      'file:test/lib.test.ts 1 1',
      'file:src/app.ts 2 0.6',
      'file:test/svc.test.ts 2 1',
    ]);
    expect(r.tests.map((t) => `${t.id} ${t.reason}`)).toEqual(['file:test/lib.test.ts affected', 'file:test/svc.test.ts affected']);
  });

  it('leaves out tests that do not reach the change', () => {
    expect(affectedByChange(G, ['src/lib.ts']).tests.map((t) => t.id)).not.toContain('file:test/other.test.ts');
  });

  it('does not count type-only dependants when asked for run time only', () => {
    const r = affectedByChange(G, ['src/lib.ts'], { includeTypes: false });
    expect(r.affected.map((a) => a.id)).not.toContain('file:test/svc.test.ts');
  });

  it('includes a changed test file itself, and does not list changed files as affected', () => {
    const r = affectedByChange(G, ['test/other.test.ts', 'src/other.ts']);
    expect(r.affected).toEqual([]);
    expect(r.tests).toEqual([{ id: 'file:test/other.test.ts', reason: 'changed' }]);
  });

  it('reports paths the graph does not know instead of dropping them, and normalises separators', () => {
    const r = affectedByChange(G, ['.\\src\\lib.ts', 'src/deleted.ts', 'README.md']);
    expect(r.changed).toEqual(['file:src/lib.ts']);
    expect(r.unknown).toEqual(['README.md', 'src/deleted.ts']);
  });

  it('keeps the nearest, then the surest, route when several changed files reach the same file', () => {
    const g = graph(
      [file('c0.ts'), file('c1.ts'), file('c2.ts'), file('mid.ts'), file('near.ts'), file('sure.ts')],
      [
        // near.ts: 2 steps from c0.ts, 1 step from c1.ts
        rel('imports', 'file:near.ts', 'file:mid.ts'), rel('imports', 'file:mid.ts', 'file:c0.ts'), rel('imports', 'file:near.ts', 'file:c1.ts'),
        // sure.ts: 1 step from c0.ts at 0.6 and 1 step from c2.ts at 1
        rel('imports', 'file:sure.ts', 'file:c0.ts', { confidence: 0.6 }), rel('imports', 'file:sure.ts', 'file:c2.ts'),
      ],
    );
    const r = affectedByChange(g, ['c0.ts', 'c1.ts', 'c2.ts']);
    expect(r.affected.filter((a) => a.id === 'file:near.ts' || a.id === 'file:sure.ts').map((a) => `${a.id} ${a.depth} ${a.confidence}`)).toEqual(['file:near.ts 1 1', 'file:sure.ts 1 1']);
  });

  it('returns nothing for an empty change', () => {
    expect(affectedByChange(G, [])).toEqual({ changed: [], unknown: [], affected: [], tests: [] });
  });
});
