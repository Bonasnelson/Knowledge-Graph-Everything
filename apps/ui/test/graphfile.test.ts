import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { exportGraph, MemorySink, type Graph } from '../../../src/core/index.js';
import { GraphFileError, MAX_GRAPH_FILE_BYTES, parseGraphFile } from '../src/lib/graphfile.js';

const rel = (id: string, a: string, b: string) => ({
  id, source_entity_id: a, target_entity_id: b, relationship_type: 'imports' as const,
  weight: 0.9, confidence: 1, source_file: a, line_number: 3, evidence: `import ${b}`, metadata: {},
});
const entity = (id: string, name = id) => ({ id, name, kind: 'file' as const, file_path: name, metadata: {} });
const SAMPLE: Graph = {
  entities: [entity('a.ts'), entity('b.ts')],
  relationships: [rel('r1', 'a.ts', 'b.ts')],
  unresolved: [{ id: 'u1', source_entity_id: 'a.ts', relationship_type: 'imports', target_text: './gone', reason: 'not found', source_file: 'a.ts', line_number: 1, evidence: "import './gone'" }],
};
const text = (o: unknown) => strToU8(JSON.stringify(o));
const file = (g: Record<string, unknown> = {}) => text({ format: 'kg-json', schemaVersion: 1, entities: SAMPLE.entities, relationships: SAMPLE.relationships, unresolved: SAMPLE.unresolved, ...g });
const fails = (bytes: Uint8Array, message: RegExp) => {
  expect(() => parseGraphFile(bytes)).toThrow(GraphFileError);
  expect(() => parseGraphFile(bytes)).toThrow(message);
};

describe('parseGraphFile', () => {
  it('reads what the JSON exporter writes, so a Studio export can be opened again', async () => {
    const sink = new MemorySink();
    await exportGraph(SAMPLE, 'json', sink, {});
    const g = parseGraphFile(strToU8(sink.files.get('graph.json')!));
    expect(g.entities.map((e) => e.id)).toEqual(['a.ts', 'b.ts']);
    expect(g.relationships.map((r) => [r.source_entity_id, r.target_entity_id, r.relationship_type])).toEqual([['a.ts', 'b.ts', 'imports']]);
    expect(g.unresolved.map((u) => u.target_text)).toEqual(['./gone']);
  });

  it('opens the zip Studio offers, reading only graph.json from it', () => {
    const zip = zipSync({ 'README.txt': strToU8('hi'), 'graph.json': file() });
    expect(parseGraphFile(zip).entities).toHaveLength(2);
  });

  it('says so when a zip has no graph.json', () => {
    fails(zipSync({ 'other.txt': strToU8('x') }), /graph\.json/);
  });

  it('refuses text that is not JSON, and JSON that is not an object', () => {
    fails(strToU8('not json {'), /not valid JSON/);
    fails(strToU8('[1,2]'), /not a graph file/);
    fails(strToU8('null'), /not a graph file/);
  });

  it('refuses another format or schema version', () => {
    fails(file({ format: 'kg-jsonl' }), /kg export json/);
    fails(file({ schemaVersion: 2 }), /schema version 2/);
  });

  it('refuses lists of the wrong shape', () => {
    fails(file({ entities: 'x' }), /entities/);
    fails(file({ entities: [{ id: 5, name: 'n', kind: 'file' }] }), /Entity 1/);
    fails(file({ relationships: [{ id: 'r' }] }), /Relationship 1/);
    fails(file({ unresolved: {} }), /unresolved/);
  });

  it('refuses duplicate ids, unknown kinds and edges to missing items, naming the problem', () => {
    fails(file({ entities: [entity('a.ts'), entity('a.ts')] }), /more than once/);
    fails(file({ entities: [{ ...entity('a.ts'), kind: 'spaceship' }, entity('b.ts')] }), /Unknown entity kind/);
    fails(file({ relationships: [rel('r1', 'a.ts', 'nope.ts')] }), /missing/);
  });

  it('refuses a file over the size limit before reading it', () => {
    expect(() => parseGraphFile(new Uint8Array(MAX_GRAPH_FILE_BYTES + 1))).toThrow(/too large/);
  });

  it('keeps names with markup or a key called __proto__ as plain data', () => {
    const name = '<img src=x onerror=alert(1)>' + 'x'.repeat(60);
    const raw = `{"format":"kg-json","schemaVersion":1,"entities":[{"id":"a.ts","name":${JSON.stringify(name)},"kind":"file","metadata":{"__proto__":{"polluted":true}}}],"relationships":[],"unresolved":[]}`;
    const g = parseGraphFile(strToU8(raw));
    expect(g.entities[0]!.name).toBe(name);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((g.entities[0]!.metadata as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('drops fields it does not know instead of passing them on', () => {
    const g = parseGraphFile(file({ entities: [{ ...entity('a.ts'), extra: 'x' }, entity('b.ts')] }));
    expect('extra' in g.entities[0]!).toBe(false);
  });
});
