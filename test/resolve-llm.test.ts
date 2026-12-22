import { describe, it, expect } from 'vitest';
import { extractDocument } from '../src/extract/text-graph.js';
import { deriveResolverConfig, resolveGraph } from '../src/resolve.js';
import { validateGraph } from '../src/validate.js';
import { termId } from '../src/ids.js';
import type { Entity } from '../src/schema.js';
import type { ScanFile } from '../src/scan.js';
import type { LlmExtraction } from '../src/core/llm/types.js';

const A = ['# Notes', 'Ada Lovelace worked with Charles Babbage.', 'Babbage founded the Analytical Society.', 'Ada Lovelace wrote about it.'].join('\n');

const llmA: LlmExtraction = {
  model: 'test-model',
  notes: [],
  entities: [
    { name: 'Ada Lovelace', type: 'person', aliases: ['Lovelace', 'Ada'], description: 'Mathematician', mentions: [{ line: 2, evidence: 'Ada Lovelace worked with Charles Babbage.' }, { line: 4, evidence: 'Ada Lovelace wrote about it.' }] },
    { name: 'Charles Babbage', type: 'person', aliases: ['Babbage'], description: 'Inventor', mentions: [{ line: 2, evidence: 'Charles Babbage' }] },
    { name: 'Analytical Society', type: 'organization', aliases: [], description: 'A club', mentions: [{ line: 3, evidence: 'Analytical Society' }] },
  ],
  relations: [
    { source: 'Charles Babbage', target: 'Analytical Society', predicate: 'founded', line: 3, evidence: 'Babbage founded the Analytical Society.' },
    { source: 'Analytical Society', target: 'Charles Babbage', predicate: 'employed', line: 3, evidence: 'Babbage founded the Analytical Society.' },
    { source: 'Ada Lovelace', target: 'Charles Babbage', predicate: 'worked with', line: 2, evidence: 'Ada Lovelace worked with Charles Babbage.' },
  ],
};

function build(files: { path: string; content: string; llm?: LlmExtraction }[]) {
  const entities: Entity[] = [];
  const refs = [] as ReturnType<typeof extractDocument>['refs'];
  const scanned: ScanFile[] = files.map((f) => ({ ...f, language: 'text', hash: 'h', size: f.content.length }));
  for (const f of scanned) {
    const ex = extractDocument(f);
    entities.push(...ex.entities);
    refs.push(...ex.refs);
  }
  const config = deriveResolverConfig(scanned);
  return resolveGraph({ projectName: 'proj', filePaths: scanned.map((f) => f.path), entities, refs, config }).graph;
}

describe('resolveGraph: LLM extraction', () => {
  const g = build([{ path: 'a.txt', content: A, llm: llmA }]);
  const ent = (key: string) => g.entities.find((e) => e.id === termId(key));

  it('gives each entity the kind the model chose, with its description and aliases', () => {
    expect(g.entities.filter((e) => e.id.startsWith('term:')).map((e) => [e.id, e.kind, e.name])).toEqual([
      [termId('ada lovelace'), 'person', 'Ada Lovelace'],
      [termId('analytical society'), 'organization', 'Analytical Society'],
      [termId('charles babbage'), 'person', 'Charles Babbage'],
    ]);
    expect(ent('ada lovelace')!.metadata).toMatchObject({ description: 'Mathematician', aliases: ['Ada', 'Lovelace'] });
  });

  it('mentions come from the section that holds the line, with the quote and count', () => {
    const m = g.relationships.find((r) => r.relationship_type === 'mentions' && r.target_entity_id === termId('ada lovelace'))!;
    expect(m).toMatchObject({ source_entity_id: 'section:a.txt#notes', source_file: 'a.txt', line_number: 2, evidence: 'Ada Lovelace worked with Charles Babbage.' });
    expect(m.metadata.count).toBe(2);
  });

  it('keeps the direction and the predicate of a relation, and one edge per predicate', () => {
    const rel = g.relationships
      .filter((r) => r.relationship_type === 'relates-to')
      .map((r) => `${r.source_entity_id} -[${r.metadata.predicate}]-> ${r.target_entity_id}`)
      .sort();
    expect(rel).toEqual(
      [
        `${termId('analytical society')} -[employed]-> ${termId('charles babbage')}`,
        `${termId('ada lovelace')} -[worked with]-> ${termId('charles babbage')}`,
        `${termId('charles babbage')} -[founded]-> ${termId('analytical society')}`,
      ].sort(),
    );
    const f = g.relationships.find((r) => r.metadata.predicate === 'founded')!;
    expect(f).toMatchObject({ source_file: 'a.txt', line_number: 3, evidence: 'Babbage founded the Analytical Society.' });
  });

  it('passes the validator', () => {
    expect(validateGraph(g).filter((p) => p.severity === 'error')).toEqual([]);
  });

  it('one entity when another document names it as a plain term; the typed kind wins', () => {
    const g2 = build([
      { path: 'a.txt', content: A, llm: llmA },
      { path: 'b.txt', content: 'Ada Lovelace wrote to Charles Babbage.\n\nThen Ada Lovelace met Charles Babbage.\n\nShe met Ada Lovelace.' },
    ]);
    const ada = g2.entities.filter((e) => e.id === termId('ada lovelace'));
    expect(ada.map((e) => e.kind)).toEqual(['person']);
    expect(g2.relationships.filter((r) => r.relationship_type === 'mentions' && r.target_entity_id === termId('ada lovelace')).map((r) => r.source_entity_id).sort()).toEqual(['file:b.txt', 'section:a.txt#notes']);
  });

  it('the same document twice (two paths) does not duplicate entities', () => {
    const g2 = build([
      { path: 'a.txt', content: A, llm: llmA },
      { path: 'copy.txt', content: A, llm: llmA },
    ]);
    expect(g2.entities.filter((e) => e.id.startsWith('term:'))).toHaveLength(3);
  });

  it('ignores a relation whose names are not among the entities, and an entity without a mention', () => {
    const odd: LlmExtraction = {
      ...llmA,
      entities: [...llmA.entities, { name: 'Ghost', type: 'person', aliases: [], description: '', mentions: [] }],
      relations: [{ source: 'Nobody', target: 'Ada Lovelace', predicate: 'knew', line: 2, evidence: 'x' }],
    };
    const g2 = build([{ path: 'a.txt', content: A, llm: odd }]);
    expect(g2.entities.some((e) => e.id === termId('ghost'))).toBe(false);
    expect(g2.relationships.some((r) => r.relationship_type === 'relates-to')).toBe(false);
  });

  it('puts the file note on the file entity', () => {
    const g2 = build([{ path: 'a.txt', content: A, llm: { ...llmA, notes: ['1 of 2 parts failed'] } }]);
    expect(g2.entities.find((e) => e.id === 'file:a.txt')!.metadata.llmNotes).toEqual(['1 of 2 parts failed']);
  });

  it('does not change the local result when there is no llm field', () => {
    const plain = build([{ path: 'a.txt', content: A }]);
    expect(plain.entities.some((e) => e.kind === 'person')).toBe(false);
  });
});
