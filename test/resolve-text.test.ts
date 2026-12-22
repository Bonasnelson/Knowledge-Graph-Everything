import { describe, it, expect } from 'vitest';
import { extractDocument } from '../src/extract/text-graph.js';
import { deriveResolverConfig, resolveGraph } from '../src/resolve.js';
import { validateGraph } from '../src/validate.js';
import { termId } from '../src/ids.js';
import type { RawRef } from '../src/contracts.js';
import type { Entity } from '../src/schema.js';

function build(files: Record<string, string>, extraRefs: RawRef[] = [], reverse = false) {
  let paths = Object.keys(files).sort();
  if (reverse) paths = paths.reverse();
  const entities: Entity[] = [];
  const refs: RawRef[] = [...extraRefs];
  const scanned = paths.map((path) => ({ path, content: files[path]!, language: 'text' }));
  for (const f of scanned) {
    const ex = extractDocument({ ...f, hash: 'h', size: f.content.length });
    entities.push(...ex.entities);
    refs.push(...ex.refs);
  }
  const config = deriveResolverConfig(scanned);
  return resolveGraph({ projectName: 'proj', filePaths: paths, entities, refs, config }).graph;
}
type G = ReturnType<typeof build>;
const edges = (g: G, type: string) =>
  g.relationships.filter((r) => r.relationship_type === type).map((r) => `${r.source_entity_id} -> ${r.target_entity_id}`).sort();

const A = ['# Notes', '', 'We met Ada Lovelace and Charles Babbage.', '', 'Later Ada Lovelace praised Charles Babbage.'].join('\n');
const B = ['Ada Lovelace wrote to Charles Babbage.', '', 'Then Ada Lovelace met Charles Babbage.', '', 'She met Ada Lovelace.'].join('\n');

describe('resolveGraph: documents', () => {
  const g = build({ 'a.txt': A, 'b.txt': B });

  it('makes one term entity per key across documents', () => {
    const terms = g.entities.filter((e) => e.kind === 'term').map((e) => [e.id, e.name]);
    expect(terms).toEqual([
      [termId('ada lovelace'), 'Ada Lovelace'],
      [termId('charles babbage'), 'Charles Babbage'],
    ]);
    expect(g.entities.find((e) => e.id === termId('ada lovelace'))!.file_path).toBeUndefined();
  });

  it('adds one mentions edge from each section or file that mentions a term', () => {
    expect(edges(g, 'mentions')).toEqual([
      `file:b.txt -> ${termId('ada lovelace')}`,
      `file:b.txt -> ${termId('charles babbage')}`,
      `section:a.txt#notes -> ${termId('ada lovelace')}`,
      `section:a.txt#notes -> ${termId('charles babbage')}`,
    ]);
    const m = g.relationships.find((r) => r.source_entity_id === 'file:b.txt' && r.target_entity_id === termId('ada lovelace'))!;
    expect(m).toMatchObject({ weight: 0.5, source_file: 'b.txt', line_number: 1 });
    expect(m.metadata.count).toBe(3);
  });

  it('adds one relates-to edge with the counts of every document added up', () => {
    expect(edges(g, 'relates-to')).toEqual([`${termId('ada lovelace')} -> ${termId('charles babbage')}`]);
    const r = g.relationships.find((x) => x.relationship_type === 'relates-to')!;
    expect(r.weight).toBe(0.3);
    // Provenance is the earliest document, by path: a.txt, whose pair first shows on line 3.
    expect(r).toMatchObject({ source_file: 'a.txt', line_number: 3 });
    expect(r.metadata).toMatchObject({ predicate: 'co-occurs', count: 4 }); // 2 paragraphs in a.txt, 2 in b.txt
  });

  it('gives a graph the validator accepts, with no contains edge to a term', () => {
    expect(validateGraph(g)).toEqual([]);
    expect(g.relationships.some((r) => r.relationship_type === 'contains' && r.target_entity_id.startsWith('term:'))).toBe(false);
  });

  it('gives the same graph whatever order the files come in', () => {
    const h = build({ 'a.txt': A, 'b.txt': B }, [], true);
    expect(JSON.stringify(h)).toBe(JSON.stringify(g));
  });

  it('adds nothing when no document refs are present', () => {
    const plain = build({ 'c.txt': 'nothing here' });
    expect(plain.entities.some((e) => e.kind === 'term')).toBe(false);
    expect(plain.relationships.filter((r) => r.relationship_type === 'mentions' || r.relationship_type === 'relates-to')).toEqual([]);
  });
});

describe('resolveGraph: documents, bad refs', () => {
  const ref = (type: RawRef['type'], sourceId: string, targetText: string): RawRef => ({ type, sourceId, targetText, line: 1, evidence: 'x', metadata: { term: 'X', key: targetText, count: 1 } });

  it('reports a relates-to whose term nobody mentions as unresolved, without an edge', () => {
    const g = build({ 'a.txt': A }, [{ ...ref('relates-to', termId('ada lovelace'), 'ghost term'), metadata: { predicate: 'co-occurs', count: 2 } }]);
    expect(g.unresolved.map((u) => [u.relationship_type, u.target_text, u.reason])).toEqual([['relates-to', 'ghost term', 'term-not-found']]);
    // Only the real pair from a.txt itself becomes an edge; nothing points at the ghost term.
    expect(edges(g, 'relates-to')).toEqual([`${termId('ada lovelace')} -> ${termId('charles babbage')}`]);
  });

  it('drops a mention whose source entity does not exist', () => {
    const g = build({ 'a.txt': A }, [ref('mentions', 'file:gone.txt', 'ada lovelace')]);
    expect(edges(g, 'mentions').some((e) => e.startsWith('file:gone.txt'))).toBe(false);
    expect(validateGraph(g)).toEqual([]);
  });

  it('does not let a mention from a code entity through', () => {
    const g = build({ 'a.txt': A }, [ref('mentions', 'file:a.txt#none', 'ada lovelace')]);
    expect(validateGraph(g)).toEqual([]);
  });
});

describe('resolveGraph: term names', () => {
  const mention = (term: string, count: number): RawRef => ({ type: 'mentions', sourceId: 'file:a.txt', targetText: 'ada lovelace', line: 1, evidence: 'x', metadata: { term, key: 'ada lovelace', count } });
  const nameOf = (refs: RawRef[]) => build({ 'a.txt': 'plain' }, refs).entities.find((e) => e.id === termId('ada lovelace'))!.name;

  it('uses the spelling mentioned most, counting each ref by its count', () => {
    expect(nameOf([mention('Ada Lovelace', 2), mention('ADA LOVELACE', 5)])).toBe('ADA LOVELACE');
  });

  it('breaks a tie by sorting the spellings', () => {
    expect(nameOf([mention('Ada Lovelace', 3), mention('ADA Lovelace', 3)])).toBe('ADA Lovelace');
  });

  it('prints hostile names safely and caps them', () => {
    const name = nameOf([mention('Ada\u0007 Lovelace' + 'x'.repeat(500), 1)]);
    expect(name.length).toBeLessThanOrEqual(200);
    expect(name).not.toMatch(/[\u0000-\u001f]/);
  });
});
