import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Graph } from '../src/contracts.js';
import { exportGraph, FORMATS } from '../src/export/index.js';
import { MemorySink } from '../src/export/sink.js';
import { termId } from '../src/ids.js';
import { cycles, hubs } from '../src/analysis.js';
import { validateGraph } from '../src/validate.js';
import { ENTITY_KINDS, REL_TYPES, REL_WEIGHTS, type Entity, type Relationship } from '../src/schema.js';

const ent = (id: string, kind: Entity['kind'], extra: Partial<Entity> = {}): Entity => ({ id, name: id.split(':')[1]!, kind, metadata: {}, ...extra });
const rel = (id: string, type: Relationship['relationship_type'], s: string, t: string, extra: Partial<Relationship> = {}): Relationship => ({
  id, source_entity_id: s, target_entity_id: t, relationship_type: type, weight: REL_WEIGHTS[type], confidence: 1,
  source_file: 'notes.txt', line_number: 3, evidence: 'Acme hired Maria in Paris.', metadata: {}, ...extra,
});
const structural = { source_file: undefined, evidence: undefined };

// One graph that uses every entity kind and every relationship type.
function everything(): Graph {
  const entities: Entity[] = [
    ent('project:p', 'project'),
    ent('dir:src', 'directory'),
    ent('file:notes.txt', 'file', { file_path: 'notes.txt', language: 'text' }),
    ent('section:notes.txt#Intro', 'section', { file_path: 'notes.txt' }),
    ent('term:graph', 'term', { name: 'graph' }),
    ent('concept:hiring', 'concept', { name: 'Hiring' }),
    ent('person:maria', 'person', { name: 'Maria' }),
    ent('organization:acme', 'organization', { name: 'Acme' }),
    ent('place:paris', 'place', { name: 'Paris' }),
    ent('function:a.ts#f', 'function', { file_path: 'a.ts' }),
    ent('file:a.ts', 'file', { file_path: 'a.ts', language: 'typescript' }),
    ent('file:b.ts', 'file', { file_path: 'b.ts', language: 'typescript' }),
    ent('class:a.ts#C', 'class', { file_path: 'a.ts' }),
    ent('interface:a.ts#I', 'interface', { file_path: 'a.ts' }),
    ent('method:a.ts#C.m', 'method', { file_path: 'a.ts' }),
    ent('type:a.ts#T', 'type', { file_path: 'a.ts' }),
    ent('enum:a.ts#E', 'enum', { file_path: 'a.ts' }),
    ent('variable:a.ts#v', 'variable', { file_path: 'a.ts' }),
    ent('external-module:zod', 'external-module'),
    ent('dependency:zod', 'dependency'),
    ent('config-property:a.json#x', 'config-property', { file_path: 'a.json' }),
  ];
  const relationships: Relationship[] = [
    rel('c1', 'contains', 'project:p', 'file:notes.txt', structural),
    rel('c2', 'contains', 'file:notes.txt', 'section:notes.txt#Intro', structural),
    rel('c3', 'contains', 'project:p', 'file:a.ts', structural),
    rel('c4', 'contains', 'project:p', 'file:b.ts', structural),
    rel('c5', 'contains', 'file:a.ts', 'function:a.ts#f', structural),
    rel('c6', 'contains', 'file:a.ts', 'class:a.ts#C', structural),
    rel('c7', 'contains', 'file:a.ts', 'interface:a.ts#I', structural),
    rel('c8', 'contains', 'class:a.ts#C', 'method:a.ts#C.m', structural),
    rel('c9', 'contains', 'file:a.ts', 'type:a.ts#T', structural),
    rel('c10', 'contains', 'file:a.ts', 'enum:a.ts#E', structural),
    rel('c11', 'contains', 'file:a.ts', 'variable:a.ts#v', structural),
    rel('c13', 'contains', 'project:p', 'dir:src', structural),
    rel('c14', 'contains', 'project:p', 'dependency:zod', structural),
    rel('c12', 'contains', 'project:p', 'config-property:a.json#x', structural),
    rel('m1', 'mentions', 'section:notes.txt#Intro', 'term:graph', { metadata: { count: 2 } }),
    rel('m2', 'mentions', 'file:notes.txt', 'person:maria'),
    rel('m3', 'mentions', 'section:notes.txt#Intro', 'organization:acme'),
    rel('m4', 'mentions', 'section:notes.txt#Intro', 'place:paris'),
    rel('m5', 'mentions', 'section:notes.txt#Intro', 'concept:hiring'),
    rel('x1', 'relates-to', 'organization:acme', 'person:maria', { metadata: { predicate: 'hired' } }),
    rel('x2', 'relates-to', 'person:maria', 'place:paris'),
    rel('i1', 'imports', 'file:a.ts', 'file:b.ts', { source_file: 'a.ts' }),
    rel('i2', 'type-depends-on', 'file:b.ts', 'external-module:zod', { source_file: 'b.ts' }),
    rel('e1', 'extends', 'class:a.ts#C', 'interface:a.ts#I', { source_file: 'a.ts' }),
    rel('e2', 'implements', 'class:a.ts#C', 'interface:a.ts#I', { source_file: 'a.ts' }),
    rel('d1', 'depends-on', 'project:p', 'dependency:zod', { source_file: 'package.json' }),
    rel('k1', 'calls', 'function:a.ts#f', 'method:a.ts#C.m', { source_file: 'a.ts' }),
    rel('f1', 'references', 'section:notes.txt#Intro', 'file:a.ts'),
  ];
  return { entities, relationships, unresolved: [] };
}

const codes = (g: Graph) => validateGraph(g).map((p) => p.code);

describe('document kinds and types', () => {
  it('are in the schema, and the fixture really covers all of them', () => {
    const g = everything();
    expect(new Set(g.entities.map((e) => e.kind))).toEqual(new Set(ENTITY_KINDS));
    expect(new Set(g.relationships.map((r) => r.relationship_type))).toEqual(new Set(REL_TYPES));
    expect(ENTITY_KINDS).toEqual(expect.arrayContaining(['concept', 'person', 'organization', 'place', 'term']));
  });

  it('validate cleanly: global entities are roots, not orphans', () => {
    expect(validateGraph(everything())).toEqual([]);
  });

  it('reject a mention that points the wrong way or at the wrong kind', () => {
    const g = everything();
    g.relationships.push(rel('bad1', 'mentions', 'term:graph', 'section:notes.txt#Intro'));
    g.relationships.push(rel('bad2', 'mentions', 'section:notes.txt#Intro', 'file:a.ts'));
    expect(codes(g)).toEqual(['endpoint-kind', 'endpoint-kind']);
  });

  it('reject relates-to between a file and a term, and a container for a term', () => {
    const g = everything();
    g.relationships.push(rel('bad1', 'relates-to', 'file:notes.txt', 'term:graph'));
    g.relationships.push(rel('bad2', 'contains', 'section:notes.txt#Intro', 'term:graph', structural));
    expect(codes(g)).toEqual(['endpoint-kind', 'endpoint-kind']);
  });

  it('need provenance: a mention without evidence is an error', () => {
    const g = everything();
    g.relationships.push(rel('bad', 'mentions', 'section:notes.txt#Intro', 'term:graph', { evidence: undefined }));
    expect(codes(g)).toEqual(['missing-provenance']);
  });

  it('keep the same weight as the schema, so a wrong weight is caught', () => {
    const g = everything();
    g.relationships.push(rel('bad', 'relates-to', 'person:maria', 'organization:acme', { weight: 0.5 }));
    expect(codes(g)).toEqual(['weight-mismatch']);
  });

  it('do not take part in cycles or hubs', () => {
    const g = everything();
    g.relationships.push(rel('back', 'relates-to', 'person:maria', 'organization:acme'));
    expect(cycles(g, { scope: 'all' })).toEqual([]);
    expect(hubs(g).map((h) => h.id)).not.toContain('term:graph');
  });
});

describe('termId', () => {
  it('is one id per normalised key, with separators encoded', () => {
    expect(termId('knowledge graph')).toBe('term:knowledge graph');
    expect(termId('a:b#c%')).toBe('term:a%3Ab%23c%25');
    expect(termId('U\u0308')).toBe(termId('\u00dc'));
  });
});

describe('export with the new kinds and types', () => {
  let base: string;
  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'kg-doc-'));
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  for (const format of FORMATS) {
    it(`${format}: accepts every kind and type, disk and memory agree`, async () => {
      const g = everything();
      const sink = new MemorySink();
      const inMemory = await exportGraph(g, format, sink);
      const onDisk = await exportGraph(g, format, join(base, format));
      expect(inMemory.files).toEqual(onDisk.files);
      expect(sink.files.size).toBeGreaterThan(0);
      for (const [name, text] of sink.files) expect(text, name).toBe(await readFile(join(base, format, name), 'utf8'));
    });
  }

  it('json keeps the predicate and count of document edges', async () => {
    const sink = new MemorySink();
    await exportGraph(everything(), 'json', sink);
    const json = JSON.parse(sink.files.get('graph.json')!) as { relationships: Relationship[]; entities: Entity[] };
    expect(json.relationships.find((r) => r.id === 'x1')).toMatchObject({ relationship_type: 'relates-to', metadata: { predicate: 'hired' } });
    expect(json.relationships.find((r) => r.id === 'm1')).toMatchObject({ relationship_type: 'mentions', metadata: { count: 2 } });
    expect(json.entities.find((e) => e.id === 'organization:acme')).toMatchObject({ kind: 'organization', name: 'Acme' });
  });

  it('neo4j labels the new kinds and types', async () => {
    const sink = new MemorySink();
    await exportGraph(everything(), 'neo4j-cypher', sink);
    const all = [...sink.files.values()].join('\n');
    expect(all).toContain('Organization');
    expect(all).toContain('RELATES_TO');
    expect(all).toContain('MENTIONS');
  });
});
