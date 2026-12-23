import { describe, expect, it } from 'vitest';
import { diffGraphs, validateGraph, type Graph } from '../src/core/index.js';

const file = (id: string) => ({ id, name: id, kind: 'file' as const, file_path: id, metadata: {} });
const imp = (a: string, b: string) => ({
  id: `${a}>${b}`, source_entity_id: a, target_entity_id: b, relationship_type: 'imports' as const,
  weight: 0.9, confidence: 1, source_file: a, line_number: 1, evidence: `import ${b}`, metadata: {},
});
const graph = (ids: string[], links: [string, string][]): Graph => ({ entities: ids.map(file), relationships: links.map(([a, b]) => imp(a, b)), unresolved: [] });

describe('core diff', () => {
  it('is reachable from the browser-safe core and finds added items and a new cycle', () => {
    const base = graph(['a', 'b'], [['a', 'b']]);
    const head = graph(['a', 'b', 'c'], [['a', 'b'], ['b', 'a'], ['b', 'c']]);
    const d = diffGraphs(base, head);
    expect(d.entities.added.map((e) => e.id)).toEqual(['c']);
    expect(d.entities.removed).toEqual([]);
    expect(d.relationships.added.map((r) => `${r.from}>${r.to}`)).toEqual(['b>a', 'b>c']);
    expect(d.cycles.added).toHaveLength(1);
  });

  it('exposes validateGraph so a file can be checked in the browser', () => {
    const g = graph(['a'], [['a', 'zzz']]);
    expect(validateGraph(g).some((p) => p.code === 'dangling-edge')).toBe(true);
  });
});
