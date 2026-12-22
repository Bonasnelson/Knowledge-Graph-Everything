import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Parser, type Quad } from 'n3';
import jsonld from 'jsonld';
import { turtleAdapter } from '../src/export/turtle.js';
import { jsonldAdapter } from '../src/export/jsonld.js';
import { ExportError } from '../src/export/writer.js';
import type { Graph } from '../src/contracts.js';
import { ent, rel, sample, HOSTILE_ID } from './support/sample-graph.js';

const V = 'https://github.com/Bonasnelson/Knowledge-Graph-Everything/vocab#';
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const E = (id: string) => `urn:kg:entity:${encodeURIComponent(id)}`;

let base: string;
let out: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-rdf-'));
  out = join(base, 'out');
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

/**
 * One line per triple, with the term kind and datatype, so two parsers' output can be compared as sets.
 * JSON-LD processors rewrite a double to canonical form ("0.1" becomes "1.0E-1"); RDF compares doubles by value.
 */
const show = (q: Quad): string => {
  const lexical = (l: Quad['object']): string => (l.value !== '' && l.termType === 'Literal' && l.datatype.value === `${XSD}double` ? String(Number(l.value)) : l.value);
  const o = q.object.termType === 'Literal' ? `"${lexical(q.object)}"^^${q.object.datatype.value}` : `<${q.object.value}>`;
  return `<${q.subject.value}> <${q.predicate.value}> ${o}`;
};

async function turtleTriples(graph: Graph): Promise<string[]> {
  await turtleAdapter.export(graph, out);
  const quads = new Parser({ format: 'text/turtle' }).parse(await readFile(join(out, 'graph.ttl'), 'utf8'));
  return quads.map(show).sort();
}

async function jsonldTriples(graph: Graph): Promise<string[]> {
  await jsonldAdapter.export(graph, join(base, 'j'));
  const doc = JSON.parse(await readFile(join(base, 'j', 'graph.jsonld'), 'utf8'));
  const nquads = (await jsonld.toRDF(doc, { format: 'application/n-quads' })) as string;
  return new Parser({ format: 'N-Quads' }).parse(nquads).map(show).sort();
}

const tiny = (): Graph => ({
  entities: [ent('file:a.ts', { name: 'a.ts', file_path: 'a.ts' }), ent('file:b.ts', { name: 'b.ts', file_path: 'b.ts', line_start: 7 })],
  relationships: [rel('r1', 'file:a.ts', 'file:b.ts', { relationship_type: 'type-depends-on', weight: 0.1 })],
  unresolved: [],
});

describe('turtle', () => {
  it('parses with an RDF parser into exactly the hand-written triples', async () => {
    const got = await turtleTriples(tiny());
    const lit = (s: string, p: string, v: string, t = 'string') => `<${s}> <${V}${p}> "${v}"^^${t === 'string' ? 'http://www.w3.org/2001/XMLSchema#string' : XSD + t}`;
    const a = E('file:a.ts');
    const b = E('file:b.ts');
    const r = 'urn:kg:rel:r1';
    const type = (s: string, c: string) => `<${s}> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <${V}${c}>`;
    const expected = [
      type(a, 'Entity'), lit(a, 'id', 'file:a.ts'), lit(a, 'name', 'a.ts'), lit(a, 'kind', 'file'), lit(a, 'filePath', 'a.ts'), lit(a, 'lineStart', '1', 'integer'),
      type(b, 'Entity'), lit(b, 'id', 'file:b.ts'), lit(b, 'name', 'b.ts'), lit(b, 'kind', 'file'), lit(b, 'filePath', 'b.ts'), lit(b, 'lineStart', '7', 'integer'),
      type(r, 'Relationship'), lit(r, 'id', 'r1'), lit(r, 'type', 'type-depends-on'), lit(r, 'weight', '0.1', 'double'), lit(r, 'confidence', '1', 'double'),
      `<${r}> <${V}source> <${a}>`, `<${r}> <${V}target> <${b}>`, lit(r, 'sourceFile', 'a.ts'), lit(r, 'lineNumber', '3', 'integer'), lit(r, 'evidence', 'import x'),
      `<${a}> <${V}typeDependsOn> <${b}>`,
    ].sort();
    expect(got).toEqual(expected);
  });

  it('keeps hostile text as literal values and never as extra triples', async () => {
    await turtleAdapter.export(sample(), out);
    const quads = new Parser({ format: 'text/turtle' }).parse(await readFile(join(out, 'graph.ttl'), 'utf8'));
    const desc = quads.find((q) => q.subject.value === E(HOSTILE_ID) && q.predicate.value === `${V}description`)!;
    // The lone surrogate is the one character RDF cannot hold, so it is replaced. Everything else, NUL included, survives.
    expect(desc.object.value).toBe('line1\nline2\r\n\ttab \\ back "dq" \u2028 end \u0000 nul \ufffd lone');
    // 4 entities and 3 relationships: the hostile text made no other subject.
    expect(new Set(quads.map((q) => q.subject.value)).size).toBe(7);
  });

  it('writes one direct triple for two relationships of the same type, and both relationship resources', async () => {
    const g = tiny();
    g.relationships = [rel('r1', 'file:a.ts', 'file:b.ts'), rel('r2', 'file:a.ts', 'file:b.ts', { line_number: 9 })];
    const got = await turtleTriples(g);
    expect(got.filter((t) => t === `<${E('file:a.ts')}> <${V}imports> <${E('file:b.ts')}>`)).toHaveLength(1);
    expect(got.filter((t) => t.includes(`<${V}type> "imports"`))).toHaveLength(2);
  });

  it('refuses an id that cannot be an IRI and any invalid graph, before writing', async () => {
    const g = tiny();
    g.entities[0] = ent('file:\ud800.ts', { name: 'x' });
    g.relationships = [];
    await expect(turtleAdapter.export(g, out)).rejects.toBeInstanceOf(ExportError);
    const bad = tiny();
    bad.relationships.push(rel('r2', 'file:a.ts', 'file:nope'));
    await expect(turtleAdapter.export(bad, out)).rejects.toBeInstanceOf(ExportError);
  });

  it('is byte-identical across input orders', async () => {
    await turtleAdapter.export(sample(), out);
    const a = await readFile(join(out, 'graph.ttl'), 'utf8');
    const g = sample();
    g.entities.reverse();
    g.relationships.reverse();
    await rm(out, { recursive: true, force: true });
    await turtleAdapter.export(g, out);
    expect(await readFile(join(out, 'graph.ttl'), 'utf8')).toBe(a);
  });

  it('reports what it changes and describes itself', async () => {
    const report = await turtleAdapter.export(sample(), out);
    const notes = report.losses.join('\n');
    expect(notes).toContain('1 unresolved references are not exported');
    expect(notes).toMatch(/1 unpaired surrogate/);
    expect(turtleAdapter.getFormatMetadata()).toEqual({ name: 'turtle', extension: 'ttl', mediaType: 'text/turtle' });
    expect(turtleAdapter.getSupportedFeatures()).toEqual(['directed', 'weights', 'properties', 'multi-edges', 'provenance']);
  });
});

describe('jsonld', () => {
  it('expands with a JSON-LD processor into the same triples as the Turtle export', async () => {
    for (const g of [tiny(), sample()]) {
      const fromTurtle = await turtleTriples(g);
      await rm(out, { recursive: true, force: true });
      await rm(join(base, 'j'), { recursive: true, force: true });
      expect(await jsonldTriples(g)).toEqual(fromTurtle);
    }
  });

  it('is plain JSON with a context, keeps metadata and unresolved honest, and describes itself', async () => {
    const report = await jsonldAdapter.export(sample(), out);
    const doc = JSON.parse(await readFile(join(out, 'graph.jsonld'), 'utf8'));
    expect(doc['@context']).toEqual({ kg: V, xsd: XSD });
    expect(doc['@graph']).toHaveLength(7);
    expect(report.losses.join('\n')).toContain('1 unresolved references are not exported');
    expect(jsonldAdapter.getFormatMetadata()).toEqual({ name: 'jsonld', extension: 'jsonld', mediaType: 'application/ld+json' });
  });

  it('is byte-identical across input orders and refuses invalid graphs', async () => {
    await jsonldAdapter.export(sample(), out);
    const a = await readFile(join(out, 'graph.jsonld'), 'utf8');
    const g = sample();
    g.entities.reverse();
    g.relationships.reverse();
    await rm(out, { recursive: true, force: true });
    await jsonldAdapter.export(g, out);
    expect(await readFile(join(out, 'graph.jsonld'), 'utf8')).toBe(a);
    const bad = sample();
    bad.entities.push(bad.entities[0]!);
    await expect(jsonldAdapter.export(bad, join(base, 'o2'))).rejects.toBeInstanceOf(ExportError);
  });
});
