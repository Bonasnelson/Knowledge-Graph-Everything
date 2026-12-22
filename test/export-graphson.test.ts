import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { graphsonAdapter } from '../src/export/graphson.js';
import { ExportError } from '../src/export/writer.js';
import { sample, HOSTILE_ID, HOSTILE_NAME } from './support/sample-graph.js';

let base: string;
let out: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-graphson-'));
  out = join(base, 'out');
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

interface Typed { '@type': string; '@value': unknown }
interface EdgeEnd { id: string; inV?: string; outV?: string; properties?: Record<string, unknown> }
interface Vertex {
  id: string;
  label: string;
  outE?: Record<string, EdgeEnd[]>;
  inE?: Record<string, EdgeEnd[]>;
  properties?: Record<string, { id: Typed; value: unknown }[]>;
}

async function run(graph = sample()): Promise<{ vertices: Vertex[]; text: string }> {
  await graphsonAdapter.export(graph, out);
  const text = await readFile(join(out, 'graph.graphson'), 'utf8');
  const lines = text.split('\n').filter((l) => l !== '');
  return { vertices: lines.map((l) => JSON.parse(l) as Vertex), text };
}
const prop = (v: Vertex, name: string): unknown => v.properties?.[name]?.[0]?.value;

describe('graphson', () => {
  it('writes one JSON vertex per line, with the entity id and kind as id and label', async () => {
    const { vertices } = await run();
    expect(vertices.map((v) => [v.id, v.label]).sort()).toEqual(
      [
        ['class:a.ts#Foo', 'class'],
        ['external-module:zod', 'external-module'],
        ['file:a.ts', 'file'],
        [HOSTILE_ID, 'file'],
      ].sort(),
    );
  });

  it('types numbers as g:Int64 and g:Double and keeps strings plain', async () => {
    const { vertices } = await run();
    const foo = vertices.find((v) => v.id === 'class:a.ts#Foo')!;
    expect(prop(foo, 'line_start')).toEqual({ '@type': 'g:Int64', '@value': 4 });
    expect(prop(foo, 'line_end')).toEqual({ '@type': 'g:Int64', '@value': 9 });
    expect(prop(foo, 'visibility')).toBe('public');
    const a = vertices.find((v) => v.id === 'file:a.ts')!;
    expect(a.outE!['imports']![0]).toEqual({
      id: 'r1',
      inV: HOSTILE_ID,
      properties: {
        weight: { '@type': 'g:Double', '@value': 0.9 },
        confidence: { '@type': 'g:Double', '@value': 1 },
        source_file: 'a.ts',
        line_number: { '@type': 'g:Int64', '@value': 3 },
        evidence: 'import "</data>" // \u0001',
        metadata_json: '{"dynamic":true}',
      },
    });
    expect(a.outE!['type-depends-on']![0]!.properties!['weight']).toEqual({ '@type': 'g:Double', '@value': 0.1 });
  });

  it('lists every edge once under its source and once under its target, with matching ids and ends', async () => {
    const { vertices } = await run();
    const byId = new Map(vertices.map((v) => [v.id, v]));
    const edges: [string, string, string, string][] = [];
    for (const v of vertices) for (const [label, list] of Object.entries(v.outE ?? {})) for (const e of list) edges.push([e.id, label, v.id, e.inV!]);
    expect(edges.map((e) => e.join('|')).sort()).toEqual(
      [`r1|imports|file:a.ts|${HOSTILE_ID}`, 'r2|type-depends-on|file:a.ts|external-module:zod', 'r3|contains|file:a.ts|class:a.ts#Foo'].sort(),
    );
    for (const [id, label, from, to] of edges) {
      const back = byId.get(to)!.inE![label]!.filter((e) => e.id === id);
      expect(back).toEqual([expect.objectContaining({ id, outV: from })]);
    }
    const inCount = vertices.reduce((n, v) => n + Object.values(v.inE ?? {}).reduce((m, l) => m + l.length, 0), 0);
    expect(inCount).toBe(3);
  });

  it('keeps hostile text as one value and replaces only the unpaired surrogate', async () => {
    const { vertices, text } = await run();
    const hostile = vertices.find((v) => v.id === HOSTILE_ID)!;
    expect(prop(hostile, 'name')).toBe(HOSTILE_NAME);
    expect(prop(hostile, 'description')).toBe('line1\nline2\r\n\ttab \\ back "dq" \u2028 end \u0000 nul \ufffd lone');
    expect(text.split('\n').filter((l) => l !== '')).toHaveLength(4);
    expect(text).not.toMatch(/\\ud800/i);
  });

  it('gives vertex properties distinct integer ids, in a stable order', async () => {
    const { vertices } = await run();
    const ids = vertices.flatMap((v) => Object.values(v.properties ?? {}).flat().map((p) => JSON.stringify(p.id)));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids[0]).toBe('{"@type":"g:Int64","@value":0}');
  });

  it('is byte-identical across input orders and refuses invalid graphs before writing', async () => {
    const a = (await run()).text;
    const g = sample();
    g.entities.reverse();
    g.relationships.reverse();
    await rm(out, { recursive: true, force: true });
    expect((await run(g)).text).toBe(a);
    const bad = sample();
    bad.relationships.push({ ...bad.relationships[0]!, id: 'r9', target_entity_id: 'file:missing.ts' });
    await expect(graphsonAdapter.export(bad, join(base, 'o2'))).rejects.toBeInstanceOf(ExportError);
  });

  it('reports what it changes and describes itself', async () => {
    const report = await graphsonAdapter.export(sample(), out);
    const notes = report.losses.join('\n');
    expect(notes).toContain('1 unresolved references are not exported');
    expect(notes).toMatch(/1 unpaired surrogate/);
    expect(graphsonAdapter.getFormatMetadata()).toEqual({ name: 'graphson', extension: 'graphson', mediaType: 'application/vnd.gremlin-v3.0+json' });
    expect(graphsonAdapter.getSupportedFeatures()).toEqual(['directed', 'weights', 'properties', 'multi-edges', 'provenance']);
  });
});
