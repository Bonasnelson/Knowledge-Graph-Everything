import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { neo4jCypherAdapter, neo4jCsvAdapter } from '../src/export/neo4j.js';
import { ExportError } from '../src/export/writer.js';
import type { Graph } from '../src/contracts.js';
import type { Entity, Relationship } from '../src/schema.js';

let base: string;
let out: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-neo-'));
  out = join(base, 'out');
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});
const read = (name: string) => readFile(join(out, name), 'utf8');

const HOSTILE = "x'}) DETACH DELETE n //";
const HOSTILE_ID = "file:evil'\\.ts";

const ent = (id: string, extra: Partial<Entity> = {}): Entity => ({ id, name: id, kind: 'file', file_path: 'a.ts', line_start: 1, metadata: {}, ...extra });
const rel = (id: string, s: string, t: string, extra: Partial<Relationship> = {}): Relationship => ({
  id, source_entity_id: s, target_entity_id: t, relationship_type: 'imports', weight: 0.9, confidence: 1,
  source_file: 'a.ts', line_number: 3, evidence: 'import x', metadata: {}, ...extra,
});

function sample(): Graph {
  return {
    entities: [
      ent('file:a.ts', { name: 'a.ts', language: 'typescript' }),
      ent(HOSTILE_ID, { name: HOSTILE, description: 'line1\nline2\r\n\ttab \\ back "dq" \u2028 end \u0000 nul', metadata: { k: ["it's", { n: 1 }] } }),
      ent('external-module:zod', { name: 'zod', kind: 'external-module', file_path: undefined, line_start: undefined }),
      ent('class:a.ts#Foo', { name: 'Foo', kind: 'class', line_start: 4, line_end: 9, visibility: 'public' }),
    ],
    relationships: [
      rel('r1', 'file:a.ts', HOSTILE_ID, { evidence: "import '}) MATCH (n) DETACH DELETE n; //", metadata: { dynamic: true } }),
      rel('r2', 'file:a.ts', 'external-module:zod', { relationship_type: 'type-depends-on', weight: 0.1 }),
      rel('r3', 'file:a.ts', 'class:a.ts#Foo', { relationship_type: 'contains', weight: 1, evidence: undefined, source_file: undefined, line_number: undefined }),
    ],
    unresolved: [{ id: 'u1', source_entity_id: 'file:a.ts', relationship_type: 'imports', target_text: './x', reason: 'module-not-found' }],
  };
}

/** Tiny Cypher reader: splits statements outside strings, decodes string literals, replaces them with §n§. */
function readCypher(text: string): { skeleton: string; strings: string[] }[] {
  const statements: { skeleton: string; strings: string[] }[] = [];
  let skeleton = '', strings: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (c === "'") {
      let v = '';
      for (i++; text[i] !== "'"; i++) {
        if (i >= text.length) throw new Error('unterminated string');
        if (text[i] === '\n') throw new Error('raw newline inside a string');
        if (text[i] !== '\\') { v += text[i]; continue; }
        const e = text[++i]!;
        if (e === 'n') v += '\n';
        else if (e === 'r') v += '\r';
        else if (e === 't') v += '\t';
        else if (e === 'u') { v += String.fromCharCode(parseInt(text.slice(i + 1, i + 5), 16)); i += 4; }
        else if (e === '\\' || e === "'") v += e;
        else throw new Error(`bad escape \\${e}`);
      }
      skeleton += `§${strings.length}§`;
      strings.push(v);
    } else if (c === ';') {
      statements.push({ skeleton: skeleton.trim(), strings });
      skeleton = '';
      strings = [];
    } else skeleton += c;
  }
  if (skeleton.trim() !== '') throw new Error('statement without a semicolon');
  return statements;
}

/** RFC 4180 reader. */
function readCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (q) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\r' && text[i + 1] === '\n') { row.push(field); rows.push(row); row = []; field = ''; i++; }
    else field += c;
  }
  if (field !== '' || row.length > 0) throw new Error('missing final CRLF');
  return rows;
}

describe('neo4j cypher', () => {
  it('writes additive statements only: constraint, node merges, relationship merges', async () => {
    const report = await neo4jCypherAdapter.export(sample(), out);
    expect(report.files).toEqual(['graph.cypher']);
    const st = readCypher(await read('graph.cypher'));
    expect(st).toHaveLength(1 + 4 + 3);
    expect(st[0]!.skeleton).toBe('CREATE CONSTRAINT kg_entity_id IF NOT EXISTS FOR (n:Entity) REQUIRE n.id IS UNIQUE');
    for (const s of st.slice(1, 5)) expect(s.skeleton).toMatch(/^MERGE \(n:Entity \{id: §0§\}\) SET n:[A-Za-z]+ SET n \+= \{[^;]*\}$/);
    for (const s of st.slice(5)) expect(s.skeleton).toMatch(/^MATCH \(a:Entity \{id: §0§\}\), \(b:Entity \{id: §1§\}\) MERGE \(a\)-\[r:[A-Z_]+ \{id: §2§\}\]->\(b\) SET r \+= \{[^;]*\}$/);
    // with strings removed, no destructive or data-reading keyword is left anywhere
    const all = st.map((s) => s.skeleton).join(' ');
    expect(all).not.toMatch(/\b(DELETE|DETACH|DROP|REMOVE|LOAD|CALL|FOREACH|UNWIND|WITH|RETURN|DETACH)\b/);
  });

  it('keeps hostile text inside string literals and decodes back to the original', async () => {
    await neo4jCypherAdapter.export(sample(), out);
    const st = readCypher(await read('graph.cypher'));
    const evil = st.find((s) => s.strings[0] === HOSTILE_ID)!;
    expect(evil.strings).toContain(HOSTILE);
    expect(evil.strings).toContain('line1\nline2\r\n\ttab \\ back "dq" \u2028 end \u0000 nul');
    expect(evil.strings).toContain(JSON.stringify({ k: ["it's", { n: 1 }] }));
    const edge = st.find((s) => s.strings[2] === 'r1')!;
    expect(edge.strings).toEqual(['file:a.ts', HOSTILE_ID, 'r1', 'a.ts', "import '}) MATCH (n) DETACH DELETE n; //", '{"dynamic":true}']);
  });

  it('maps kinds and types through allowlists and writes numbers as numbers', async () => {
    await neo4jCypherAdapter.export(sample(), out);
    const text = await read('graph.cypher');
    expect(text).toContain('SET n:ExternalModule');
    expect(text).toContain('SET n:Class');
    expect(text).toContain('r:TYPE_DEPENDS_ON');
    expect(text).toContain('r:CONTAINS');
    expect(text).toMatch(/weight: 0\.1\b/);
    expect(text).toMatch(/line_start: 4\b/);
    expect(text).not.toMatch(/weight: '/);
  });

  it('is identical across runs and input orders, and notes what it cannot hold', async () => {
    const g = sample();
    const a = await neo4jCypherAdapter.export(g, out);
    const first = await read('graph.cypher');
    await neo4jCypherAdapter.export({ ...g, entities: [...g.entities].reverse(), relationships: [...g.relationships].reverse() }, out);
    expect(await read('graph.cypher')).toBe(first);
    expect(a.losses.join('\n')).toMatch(/unresolved/i);
    expect(a.losses.join('\n')).toMatch(/stale|additive/i);
  });

  it('refuses unknown kinds, unknown types, dangling edges and duplicate ids', async () => {
    const bad = sample();
    bad.entities.push(ent('x:1', { kind: 'bogus' as never }), ent('file:a.ts'));
    bad.relationships.push(rel('r9', 'file:a.ts', 'file:missing.ts'), rel('r10', 'file:a.ts', 'file:a.ts', { relationship_type: 'DROP' as never }));
    expect(neo4jCypherAdapter.validate(bad).map((p) => p.code).sort()).toEqual(['bad-kind', 'bad-type', 'dangling-edge', 'duplicate-id']);
    const err = await neo4jCypherAdapter.export(bad, out).catch((e: unknown) => e);
    expect((err as ExportError).code).toBe('invalid-graph');
    await expect(readdir(out)).rejects.toThrow();
  });
});

describe('neo4j csv', () => {
  it('writes admin-import files that parse back to the graph', async () => {
    const report = await neo4jCsvAdapter.export(sample(), out);
    expect(report.files).toEqual(['nodes.csv', 'relationships.csv']);
    const nodes = readCsv(await read('nodes.csv'));
    expect(nodes[0]).toEqual(['id:ID', 'name', 'kind', 'description', 'file_path', 'line_start:int', 'line_end:int', 'language', 'module', 'namespace', 'visibility', 'source_hash', 'metadata_json', ':LABEL']);
    expect(nodes).toHaveLength(5);
    const evil = nodes.find((r) => r[0] === HOSTILE_ID)!;
    expect(evil[1]).toBe(HOSTILE);
    expect(evil[3]).toBe('line1\nline2\r\n\ttab \\ back "dq" \u2028 end \u0000 nul');
    expect(evil[12]).toBe('{"k":["it\'s",{"n":1}]}');
    expect(evil[13]).toBe('Entity;File');
    const foo = nodes.find((r) => r[0] === 'class:a.ts#Foo')!;
    expect(foo.slice(5, 7)).toEqual(['4', '9']);
    expect(foo[13]).toBe('Entity;Class');
    const rels = readCsv(await read('relationships.csv'));
    expect(rels[0]).toEqual([':START_ID', ':END_ID', ':TYPE', 'id', 'weight:float', 'confidence:float', 'source_file', 'line_number:int', 'evidence', 'metadata_json']);
    expect(rels.slice(1)).toEqual([
      ['file:a.ts', HOSTILE_ID, 'IMPORTS', 'r1', '0.9', '1', 'a.ts', '3', "import '}) MATCH (n) DETACH DELETE n; //", '{"dynamic":true}'],
      ['file:a.ts', 'external-module:zod', 'TYPE_DEPENDS_ON', 'r2', '0.1', '1', 'a.ts', '3', 'import x', '{}'],
      ['file:a.ts', 'class:a.ts#Foo', 'CONTAINS', 'r3', '1', '1', '', '', '', '{}'],
    ]);
  });

  it('quotes commas, quotes and line breaks and ends rows with CRLF', async () => {
    await neo4jCsvAdapter.export(sample(), out);
    const text = await read('nodes.csv');
    expect(text.endsWith('\r\n')).toBe(true);
    expect(text).toContain('"line1\nline2\r\n\ttab \\ back ""dq"" \u2028 end \u0000 nul"');
  });

  it('leaves formula-looking text alone by default and guards it with --safe-csv', async () => {
    const g = sample();
    g.entities.push(ent('file:f.ts', { name: '=HYPERLINK("http://x","y")', description: '-2+3', file_path: '@x.ts' }));
    await neo4jCsvAdapter.export(g, out);
    const plain = readCsv(await read('nodes.csv')).find((r) => r[0] === 'file:f.ts')!;
    expect(plain[1]).toBe('=HYPERLINK("http://x","y")');
    const second = join(base, 'safe');
    const report = await neo4jCsvAdapter.export(g, second, { safeCsv: true });
    const safe = readCsv(await readFile(join(second, 'nodes.csv'), 'utf8')).find((r) => r[0] === 'file:f.ts')!;
    expect([safe[1], safe[3], safe[4]]).toEqual(["'=HYPERLINK(\"http://x\",\"y\")", "'-2+3", "'@x.ts"]);
    expect(report.losses.join('\n')).toMatch(/safe-csv/);
  });

  it('is identical across runs and input orders', async () => {
    const g = sample();
    await neo4jCsvAdapter.export(g, out);
    const a = await read('nodes.csv'), b = await read('relationships.csv');
    await neo4jCsvAdapter.export({ ...g, entities: [...g.entities].reverse(), relationships: [...g.relationships].reverse() }, out);
    expect([await read('nodes.csv'), await read('relationships.csv')]).toEqual([a, b]);
  });

  it('reports its format', () => {
    expect(neo4jCypherAdapter.getFormatMetadata()).toEqual({ name: 'neo4j-cypher', extension: 'cypher', mediaType: 'text/plain' });
    expect(neo4jCsvAdapter.getFormatMetadata()).toEqual({ name: 'neo4j-csv', extension: 'csv', mediaType: 'text/csv' });
    expect(neo4jCsvAdapter.getSupportedFeatures()).toEqual(['directed', 'weights', 'properties', 'multi-edges', 'provenance']);
  });
});
