import { describe, it, expect } from 'vitest';
import { analyzeHistory, type Commit } from '../src/history.js';
import type { Graph } from '../src/contracts.js';
import type { Entity, Relationship } from '../src/schema.js';

const file = (path: string): Entity => ({
  id: `file:${path}`, name: path, kind: 'file', file_path: path, language: 'typescript', metadata: { isTest: /\.test\./.test(path) },
});
let n = 0;
const imp = (from: string, to: string): Relationship => ({
  id: `r${n++}`, source_entity_id: `file:${from}`, target_entity_id: `file:${to}`, relationship_type: 'imports', weight: 0.9, confidence: 1, metadata: {},
});
const graph = (entities: Entity[], relationships: Relationship[]): Graph => ({ entities, relationships, unresolved: [] });

// b, c and d import a, so a has three dependants.
const G = graph(['a.ts', 'b.ts', 'c.ts', 'd.ts', 'a.test.ts'].map(file), [imp('b.ts', 'a.ts'), imp('c.ts', 'a.ts'), imp('d.ts', 'a.ts')]);
const commit = (author: string, ...files: string[]): Commit => ({ author, files });
const COMMITS: Commit[] = [
  commit('x@example.invalid', 'a.ts', 'b.ts'),
  commit('y@example.invalid', 'a.ts', 'b.ts'),
  commit('x@example.invalid', 'a.ts', 'b.ts', 'c.ts'),
  commit('x@example.invalid', 'c.ts'),
  commit('y@example.invalid', 'a.ts'),
  commit('x@example.invalid', 'a.test.ts', 'a.ts', 'README.md'), // the test and the unscanned file are not counted
  commit('y@example.invalid', 'a.ts', 'b.ts', 'c.ts', 'd.ts'), // too many files for maxFilesPerCommit 3
  commit('y@example.invalid', 'c.ts', 'd.ts'),
  commit('y@example.invalid', 'c.ts', 'd.ts'),
];

describe('analyzeHistory: hotspots', () => {
  const r = analyzeHistory(G, COMMITS, { maxFilesPerCommit: 3 });

  it('ranks files by how often they change times how many files depend on them', () => {
    // a: 5 commits (1,2,3,5,6) x (1 + 3 dependants) = 20; c: 4 (3,4,8,9) x 1 = 4; b: 3 x 1 = 3; d: 2 x 1 = 2
    expect(r.hotspots.map((h) => [h.id, h.commits, h.authors, h.dependants, h.score])).toEqual([
      ['file:a.ts', 5, 2, 3, 20],
      ['file:c.ts', 4, 2, 0, 4],
      ['file:b.ts', 3, 2, 0, 3],
      ['file:d.ts', 2, 1, 0, 2],
    ]);
  });

  it('counts the commits it looked at and the bulk ones it set aside', () => {
    expect([r.commits, r.skipped]).toEqual([9, 1]);
  });

  it('keeps a bulk commit out of every count', () => {
    const all = analyzeHistory(G, COMMITS, { maxFilesPerCommit: 50 });
    expect(all.skipped).toBe(0);
    expect(all.hotspots.find((h) => h.id === 'file:a.ts')!.commits).toBe(6);
  });

  it('never puts an author in the output, only how many there are', () => {
    expect(JSON.stringify(r)).not.toMatch(/example\.invalid|@/);
  });

  it('lists nothing when there are no commits', () => {
    expect(analyzeHistory(G, [])).toEqual({ commits: 0, skipped: 0, hotspots: [], coChanges: [] });
  });
});

describe('analyzeHistory: files that change together', () => {
  it('lists pairs seen together at least minTogether times, most alike first, and whether the graph links them', () => {
    const r = analyzeHistory(G, COMMITS, { maxFilesPerCommit: 3, minTogether: 2 });
    // a-b: commits 1,2,3 -> 3 together, 3 / (5 + 3 - 3) = 0.6; b imports a. c-d: commits 8,9 -> 2 together, 2 / (4 + 2 - 2) = 0.5; no edge.
    expect(r.coChanges).toEqual([
      { a: 'file:a.ts', b: 'file:b.ts', together: 3, similarity: 0.6, linked: true },
      { a: 'file:c.ts', b: 'file:d.ts', together: 2, similarity: 0.5, linked: false },
    ]);
  });

  it('asks for three commits together by default', () => {
    expect(analyzeHistory(G, COMMITS, { maxFilesPerCommit: 3 }).coChanges.map((c) => [c.a, c.b])).toEqual([['file:a.ts', 'file:b.ts']]);
  });

  it('does not count a pair that only changed in a bulk commit', () => {
    const bulkOnly = [commit('x@example.invalid', 'a.ts', 'b.ts', 'c.ts', 'd.ts'), commit('x@example.invalid', 'a.ts', 'b.ts', 'c.ts', 'd.ts'), commit('x@example.invalid', 'a.ts', 'b.ts', 'c.ts', 'd.ts')];
    expect(analyzeHistory(G, bulkOnly, { maxFilesPerCommit: 3 }).coChanges).toEqual([]);
    expect(analyzeHistory(G, bulkOnly, { maxFilesPerCommit: 4 }).coChanges).toHaveLength(6);
  });

  it('gives the same answer whatever order the graph lists things in', () => {
    const shuffled = { ...G, entities: [...G.entities].reverse(), relationships: [...G.relationships].reverse() };
    expect(analyzeHistory(shuffled, COMMITS, { maxFilesPerCommit: 3, minTogether: 2 })).toEqual(analyzeHistory(G, COMMITS, { maxFilesPerCommit: 3, minTogether: 2 }));
  });

  it('counts a file once per commit even if git lists it twice', () => {
    const twice = [commit('x@example.invalid', 'a.ts', 'a.ts', 'b.ts'), commit('x@example.invalid', 'a.ts', 'b.ts'), commit('x@example.invalid', 'a.ts', 'b.ts')];
    const r = analyzeHistory(G, twice);
    expect(r.coChanges).toEqual([{ a: 'file:a.ts', b: 'file:b.ts', together: 3, similarity: 1, linked: true }]);
    expect(r.hotspots.find((h) => h.id === 'file:a.ts')!.commits).toBe(3);
  });
});

describe('analyzeHistory: ties', () => {
  const c = (...files: string[]) => commit('x@example.invalid', ...files);

  it('puts the file that changes more often first when scores tie', () => {
    // m: 2 commits x (1 + 1 dependant) = 4; z: 4 commits x 1 = 4. By name m comes first; by commits z does.
    const g = graph(['m.ts', 'z.ts', 'other.ts'].map(file), [imp('other.ts', 'm.ts')]);
    const r = analyzeHistory(g, [c('m.ts'), c('m.ts'), c('z.ts'), c('z.ts'), c('z.ts'), c('z.ts')]);
    expect(r.hotspots.map((h) => [h.id, h.score])).toEqual([['file:z.ts', 4], ['file:m.ts', 4]]);
  });

  it('puts the pair seen together more often first when they are equally alike', () => {
    const g = graph(['p.ts', 'q.ts', 'r.ts', 's.ts'].map(file), []);
    const r = analyzeHistory(g, [c('p.ts', 'q.ts'), c('p.ts', 'q.ts'), c('r.ts', 's.ts'), c('r.ts', 's.ts'), c('r.ts', 's.ts')], { minTogether: 2 });
    expect(r.coChanges.map((x) => [x.a, x.together, x.similarity])).toEqual([['file:r.ts', 3, 1], ['file:p.ts', 2, 1]]);
  });
});
