import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { instance } from '@viz-js/viz';
import mermaid from 'mermaid';
import { dotAdapter } from '../src/export/dot.js';
import { mermaidAdapter } from '../src/export/mermaid.js';
import { ExportError } from '../src/export/writer.js';
import type { Graph } from '../src/contracts.js';
import { ent, rel, sample, HOSTILE_NAME, HOSTILE_ID } from './support/sample-graph.js';

let base: string;
let out: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-diagram-'));
  out = join(base, 'out');
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const file = (path: string) => ent(`file:${path}`, { name: path, file_path: path });

/** a and b import each other (a runtime cycle), c imports a, c only types zod, a function in a calls a class in b. */
function view(): Graph {
  return {
    entities: [
      file('a.ts'),
      file('b.ts'),
      file('c.ts'),
      ent('function:a.ts#f', { name: 'f', kind: 'function', file_path: 'a.ts' }),
      ent('class:b.ts#B', { name: 'B', kind: 'class', file_path: 'b.ts' }),
      ent('external-module:zod', { name: 'zod', kind: 'external-module', file_path: undefined, line_start: undefined }),
    ],
    relationships: [
      // a also imports a type from b, and that edge sorts first: the pair must still be drawn solid.
      rel('r0', 'file:a.ts', 'file:b.ts', { relationship_type: 'type-depends-on', weight: 0.1 }),
      rel('r1', 'file:a.ts', 'file:b.ts'),
      rel('r2', 'file:b.ts', 'file:a.ts'),
      rel('r3', 'file:c.ts', 'file:a.ts'),
      rel('r4', 'function:a.ts#f', 'class:b.ts#B', { relationship_type: 'calls', weight: 0.7 }),
      rel('r5', 'file:c.ts', 'external-module:zod', { relationship_type: 'type-depends-on', weight: 0.1 }),
      rel('r6', 'file:a.ts', 'function:a.ts#f', { relationship_type: 'contains', weight: 1 }),
      rel('r7', 'file:a.ts', 'file:c.ts', { relationship_type: 'references', weight: 0.3 }),
    ],
    unresolved: [],
  };
}

const hostile = (): Graph => ({
  entities: [file('a.ts'), ent(HOSTILE_ID, { name: HOSTILE_NAME, file_path: HOSTILE_NAME })],
  relationships: [rel('r1', 'file:a.ts', HOSTILE_ID)],
  unresolved: [],
});

async function read(adapter: typeof dotAdapter, graph: Graph, name: string): Promise<string> {
  await adapter.export(graph, out);
  return readFile(join(out, name), 'utf8');
}

interface VizObject { name: string; label?: string; color?: string; style?: string }
interface VizEdge { tail: number; head: number; style?: string }
async function layout(dot: string): Promise<{ objects: VizObject[]; edges: VizEdge[] }> {
  const viz = await instance();
  const result = viz.render(dot, { format: 'json' });
  expect(result.errors).toEqual([]);
  expect(result.status).toBe('success');
  return JSON.parse((result as { output: string }).output);
}

describe('dot', () => {
  it('is laid out by Graphviz with one node per file or external module and lifted, de-duplicated edges', async () => {
    const g = await layout(await read(dotAdapter, view(), 'graph.dot'));
    const byGvid = g.objects.filter((o) => o.label !== undefined);
    expect(byGvid.map((o) => o.label).sort()).toEqual(['a.ts', 'b.ts', 'c.ts', 'zod']);
    const name = (i: number) => g.objects[i]!.label;
    const edges = g.edges.map((e) => `${name(e.tail)}>${name(e.head)}${e.style === 'dashed' ? ':dashed' : ''}`).sort();
    // r4 lifts onto a>b, which r1 already draws. contains and references are not drawn.
    expect(edges).toEqual(['a.ts>b.ts', 'b.ts>a.ts', 'c.ts>a.ts', 'c.ts>zod:dashed']);
  });

  it('marks exactly the files in a runtime cycle', async () => {
    const g = await layout(await read(dotAdapter, view(), 'graph.dot'));
    const marked = g.objects.filter((o) => o.color === 'red').map((o) => o.label).sort();
    expect(marked).toEqual(['a.ts', 'b.ts']);
  });

  it('does not let a hostile name add a node, an edge or an attribute', async () => {
    const g = await layout(await read(dotAdapter, hostile(), 'graph.dot'));
    expect(g.objects.map((o) => o.label).sort()).toEqual([HOSTILE_NAME, 'a.ts'].sort());
    expect(g.edges).toHaveLength(1);
  });

  it('is byte-identical across input orders and refuses invalid graphs', async () => {
    const a = await read(dotAdapter, view(), 'graph.dot');
    const g = view();
    g.entities.reverse();
    g.relationships.reverse();
    await rm(out, { recursive: true, force: true });
    expect(await read(dotAdapter, g, 'graph.dot')).toBe(a);
    const bad = view();
    bad.relationships.push(rel('r9', 'file:a.ts', 'file:missing.ts'));
    await expect(dotAdapter.export(bad, join(base, 'o2'))).rejects.toBeInstanceOf(ExportError);
  });

  it('says it is a file-level view and lists what it leaves out, and describes itself', async () => {
    const report = await dotAdapter.export(sample(), out);
    expect(report.losses.join('\n')).toMatch(/file-level/);
    expect(report.losses.join('\n')).toContain('1 unresolved references are not exported');
    expect(dotAdapter.getFormatMetadata()).toEqual({ name: 'dot', extension: 'dot', mediaType: 'text/vnd.graphviz' });
    expect(dotAdapter.getSupportedFeatures()).toEqual(['directed']);
  });
});

const NODE_LINE = /^ {2}(n_[0-9a-f]{16})(?:\["|\(\[")((?:[^"<>`#]|#(?:quot|lt|gt|35);)*)(?:"\]|"\]\))$/;
const EDGE_LINE = /^ {2}(n_[0-9a-f]{16}) (-->|-\.->) (n_[0-9a-f]{16})$/;
const CLASS_LINE = /^ {2}class (n_[0-9a-f]{16}(?:,n_[0-9a-f]{16})*) cycle$/;
const decode = (s: string): string => s.replace(/#(quot|lt|gt|35);/g, (_, c: string) => ({ quot: '"', lt: '<', gt: '>', '35': '#' })[c]!);

/** Mermaid's public API only says whether text parses, so a strict line grammar checks the structure. */
function lines(text: string): { nodes: Map<string, string>; edges: string[]; cycle: string[] } {
  const rows = text.split('\n').filter((l) => l !== '');
  expect(rows[0]).toMatch(/^%% /);
  expect(rows[1]).toBe('flowchart LR');
  expect(rows[2]).toBe('  classDef cycle stroke:#c00,stroke-width:3px');
  const nodes = new Map<string, string>();
  const edges: string[] = [];
  let cycle: string[] = [];
  for (const row of rows.slice(3)) {
    const n = NODE_LINE.exec(row);
    const e = EDGE_LINE.exec(row);
    const c = CLASS_LINE.exec(row);
    if (n) nodes.set(n[1]!, decode(n[2]!));
    else if (e) edges.push(`${nodes.get(e[1]!)}${e[2] === '-.->' ? ' -.-> ' : ' --> '}${nodes.get(e[3]!)}`);
    else if (c) cycle = c[1]!.split(',').map((id) => nodes.get(id)!);
    else throw new Error(`line outside the grammar: ${row}`);
  }
  return { nodes, edges, cycle };
}

describe('mermaid', () => {
  it('parses in Mermaid and draws the same file-level edges, dashed for type-only', async () => {
    const text = await read(mermaidAdapter, view(), 'graph.mmd');
    await expect(mermaid.parse(text)).resolves.toMatchObject({ diagramType: 'flowchart-v2' });
    const m = lines(text);
    expect([...m.nodes.values()].sort()).toEqual(['a.ts', 'b.ts', 'c.ts', 'zod']);
    expect(m.edges.sort()).toEqual(['a.ts --> b.ts', 'b.ts --> a.ts', 'c.ts --> a.ts', 'c.ts -.-> zod']);
    expect(m.cycle.sort()).toEqual(['a.ts', 'b.ts']);
  });

  it('keeps a hostile name as one label, with no extra node, edge or syntax', async () => {
    const text = await read(mermaidAdapter, hostile(), 'graph.mmd');
    await expect(mermaid.parse(text)).resolves.toBeDefined();
    const m = lines(text);
    expect([...m.nodes.values()].sort()).toEqual([HOSTILE_NAME, 'a.ts'].sort());
    expect(m.edges).toEqual([`a.ts --> ${HOSTILE_NAME}`]);
  });

  it('flattens line breaks and drops backticks in labels', async () => {
    const g = hostile();
    g.entities[1] = ent(HOSTILE_ID, { name: 'x', file_path: 'one\ntwo\r\nthree `md` \u2028 four' });
    const m = lines(await read(mermaidAdapter, g, 'graph.mmd'));
    expect([...m.nodes.values()]).toContain('one two  three md   four');
  });

  it('warns when a diagram has more edges than Mermaid draws by default', async () => {
    const g: Graph = { entities: [], relationships: [], unresolved: [] };
    for (let i = 0; i <= 501; i++) g.entities.push(file(`f${i}.ts`));
    for (let i = 0; i < 501; i++) g.relationships.push(rel(`r${i}`, `file:f${i}.ts`, `file:f${i + 1}.ts`));
    const report = await mermaidAdapter.export(g, out);
    expect(report.losses.join('\n')).toMatch(/501 edges.*500/);
    const small = await mermaidAdapter.export(view(), join(base, 'o2'));
    expect(small.losses.join('\n')).not.toMatch(/500/);
  });

  it('is byte-identical across input orders, refuses invalid graphs and describes itself', async () => {
    const a = await read(mermaidAdapter, view(), 'graph.mmd');
    const g = view();
    g.entities.reverse();
    g.relationships.reverse();
    await rm(out, { recursive: true, force: true });
    expect(await read(mermaidAdapter, g, 'graph.mmd')).toBe(a);
    const bad = view();
    bad.entities.push(bad.entities[0]!);
    await expect(mermaidAdapter.export(bad, join(base, 'o2'))).rejects.toBeInstanceOf(ExportError);
    expect(mermaidAdapter.getFormatMetadata()).toEqual({ name: 'mermaid', extension: 'mmd', mediaType: 'text/vnd.mermaid' });
    expect(mermaidAdapter.getSupportedFeatures()).toEqual(['directed']);
  });
});
