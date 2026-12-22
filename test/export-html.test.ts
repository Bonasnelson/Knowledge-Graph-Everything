import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { htmlAdapter, HTML_MAX_NODES } from '../src/export/html.js';
import { MemorySink } from '../src/export/sink.js';
import type { Graph } from '../src/contracts.js';
import { ent, rel, HOSTILE_ID, HOSTILE_NAME } from './support/sample-graph.js';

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
      rel('r1', 'file:a.ts', 'file:b.ts'),
      rel('r2', 'file:b.ts', 'file:a.ts'),
      rel('r3', 'file:c.ts', 'file:a.ts'),
      rel('r4', 'function:a.ts#f', 'class:b.ts#B', { relationship_type: 'calls', weight: 0.7 }),
      rel('r5', 'file:c.ts', 'external-module:zod', { relationship_type: 'type-depends-on', weight: 0.1 }),
      rel('r6', 'file:a.ts', 'function:a.ts#f', { relationship_type: 'contains', weight: 1 }),
    ],
    unresolved: [],
  };
}

async function render(g: Graph): Promise<{ html: string; losses: string[]; files: string[] }> {
  const sink = new MemorySink();
  const report = await htmlAdapter.export(g, sink);
  return { html: sink.files.get('graph.html') ?? '', losses: report.losses, files: report.files };
}

/** The graph data the page embeds, read back the way the page reads it. */
function data(html: string): { version: number; nodes: Record<string, unknown>[]; edges: number[][]; omitted: number } {
  const m = /<script id="kg-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  expect(m).not.toBeNull();
  return JSON.parse(m![1]!);
}

/** The viewer program: the one script that is not the data. */
function viewerScript(html: string): string {
  const all = [...html.matchAll(/<script(?![^>]*type="application\/json")[^>]*>([\s\S]*?)<\/script>/g)];
  expect(all).toHaveLength(1);
  return all[0]![1]!;
}

const sha = (s: string) => `sha256-${createHash('sha256').update(s, 'utf8').digest('base64')}`;

describe('html export: the data', () => {
  it('is one file with one node per file or used external module, edges lifted onto files, cycles marked', async () => {
    const { html, files } = await render(view());
    expect(files).toEqual(['graph.html']);
    // Nodes sorted by id: external-module:zod, file:a.ts, file:b.ts, file:c.ts. Edges are [from, to, typeOnly].
    expect(data(html)).toEqual({
      version: 1,
      omitted: 0,
      nodes: [
        { id: 'external-module:zod', label: 'zod', external: true, inCycle: false },
        { id: 'file:a.ts', label: 'a.ts', external: false, inCycle: true },
        { id: 'file:b.ts', label: 'b.ts', external: false, inCycle: true },
        { id: 'file:c.ts', label: 'c.ts', external: false, inCycle: false },
      ],
      edges: [
        [1, 2, 0],
        [2, 1, 0],
        [3, 0, 1],
        [3, 1, 0],
      ],
    });
  });

  it('is byte-identical for the same graph, however its entities are ordered', async () => {
    const g = view();
    const shuffled: Graph = { ...g, entities: [...g.entities].reverse(), relationships: [...g.relationships].reverse() };
    expect((await render(g)).html).toBe((await render(shuffled)).html);
  });

  it('still writes a page for a graph with nothing to draw', async () => {
    const { html } = await render({ entities: [], relationships: [], unresolved: [] });
    expect(data(html)).toEqual({ version: 1, omitted: 0, nodes: [], edges: [] });
  });

  it('keeps the best-connected nodes past the cap, says how many it left out, and draws no edge to a left-out node', async () => {
    const entities = [file('hub.ts')];
    const relationships = [];
    for (let i = 0; i < HTML_MAX_NODES + 100; i++) {
      const name = `f${String(i).padStart(4, '0')}.ts`;
      entities.push(file(name));
      relationships.push(rel(`r${i}`, `file:${name}`, 'file:hub.ts'));
    }
    const { html, losses } = await render({ entities, relationships, unresolved: [] });
    const d = data(html);
    // 2,601 files; every file has one edge and the hub has 2,600, so the hub stays and ties go by id.
    expect(d.nodes).toHaveLength(HTML_MAX_NODES);
    expect(d.omitted).toBe(101);
    expect(d.nodes.some((n) => n.id === 'file:hub.ts')).toBe(true);
    expect(d.nodes.some((n) => n.id === 'file:f2598.ts')).toBe(false);
    expect(d.edges).toHaveLength(HTML_MAX_NODES - 1);
    for (const [a, b] of d.edges) {
      expect(d.nodes[a!]).toBeDefined();
      expect(d.nodes[b!]).toBeDefined();
    }
    expect(losses.join('\n')).toContain(`Only ${HTML_MAX_NODES} of ${HTML_MAX_NODES + 101} nodes`);
  });
});

describe('html export: a page that cannot run what the scanned project writes', () => {
  const hostile = (): Graph => ({
    entities: [file('a.ts'), ent(HOSTILE_ID, { name: HOSTILE_NAME, file_path: HOSTILE_NAME })],
    relationships: [rel('r1', 'file:a.ts', HOSTILE_ID)],
    unresolved: [],
  });
  const breakout = '</script><img src=x onerror=alert(1)>\u2028<!--';
  const sneaky = (): Graph => ({
    entities: [file('a.ts'), ent('file:x', { name: breakout, file_path: breakout })],
    relationships: [rel('r1', 'file:a.ts', 'file:x')],
    unresolved: [],
  });

  it('keeps a label that closes the script tag inside the data, and reads it back unchanged', async () => {
    const { html } = await render(sneaky());
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('</script><img');
    expect(html).not.toContain('\u2028');
    expect(html).not.toContain('<!--"');
    expect(html.match(/<script/g)).toHaveLength(2);
    expect(html.match(/<\/script>/g)).toHaveLength(2);
    expect(data(html).nodes.map((n) => n.label)).toContain(breakout);
  });

  it('reads back every hostile label and id exactly', async () => {
    const d = data((await render(hostile())).html);
    expect(d.nodes.map((n) => n.label)).toContain(HOSTILE_NAME);
    expect(d.nodes.map((n) => n.id)).toContain(HOSTILE_ID);
  });

  it('allows only the two inline blocks it wrote, by hash, and nothing from the network', async () => {
    const { html } = await render(view());
    const script = viewerScript(html);
    const style = /<style>([\s\S]*?)<\/style>/.exec(html)![1]!;
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(html)![1]!;
    expect(csp).toBe(`default-src 'none'; script-src '${sha(script)}'; style-src '${sha(style)}'`);
    // No way to load or send anything: no external address, no resource attribute, no network call in the program.
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toMatch(/\s(src|href|action)=/i);
    expect(script).not.toMatch(/\b(fetch|XMLHttpRequest|WebSocket|sendBeacon|eval|import)\b|new Function|innerHTML|outerHTML|document\.write/);
  });

  it('puts the labels on the page only as text, never as markup', async () => {
    const { html } = await render(view());
    const script = viewerScript(html);
    expect(script).toContain('textContent');
    expect(script).not.toMatch(/\.innerHTML|insertAdjacentHTML/);
  });

  it('says what it left out', async () => {
    const { losses } = await render(view());
    expect(losses.join('\n')).toContain('file-level view');
  });
});

/** What the page's program offers without a document: the parts that need no browser. */
interface Viewer {
  layout(n: number, edges: number[][], iterations: number): number[];
  matches(labels: string[], query: string): number[];
  neighbours(edges: number[][], i: number): { out: number[]; inn: number[] };
}
async function viewer(): Promise<Viewer> {
  const sandbox: { kgViewer?: Viewer } = {};
  runInNewContext(viewerScript((await render(view())).html), sandbox);
  expect(sandbox.kgViewer).toBeDefined();
  return sandbox.kgViewer!;
}

describe('html export: the viewer program', () => {
  it('lays a chain out with neighbours closer than the ends, no two nodes on one spot, and the same every time', async () => {
    const v = await viewer();
    const edges = [[0, 1, 0], [1, 2, 0], [2, 3, 0]];
    const p = v.layout(4, edges, 200);
    expect(p).toHaveLength(8);
    expect(p.every(Number.isFinite)).toBe(true);
    const dist = (a: number, b: number) => Math.hypot(p[2 * a]! - p[2 * b]!, p[2 * a + 1]! - p[2 * b + 1]!);
    for (const [a, b] of [[0, 1], [1, 2], [2, 3]] as const) expect(dist(a, b)).toBeLessThan(dist(0, 3));
    for (let a = 0; a < 4; a++) for (let b = a + 1; b < 4; b++) expect(dist(a, b)).toBeGreaterThan(1);
    expect(v.layout(4, edges, 200)).toEqual(p);
  });

  it('settles two nodes that depend on each other at the ideal edge length', async () => {
    const v = await viewer();
    const gap = (p: number[]) => Math.hypot(p[0]! - p[2]!, p[1]! - p[3]!);
    // 40 units is where the pull along an edge and the push between nodes balance.
    expect(gap(v.layout(2, [[0, 1, 0]], 200))).toBeGreaterThan(35);
    expect(gap(v.layout(2, [[0, 1, 0]], 200))).toBeLessThan(46);
  });

  it('puts nodes that nothing connects to in a tidy grid below the connected ones, not in a ring around them', async () => {
    const v = await viewer();
    // Nodes 0 and 1 depend on each other; 2 to 5 have no dependency at all.
    const p = v.layout(6, [[0, 1, 0]], 100);
    const at = (i: number) => [p[2 * i]!, p[2 * i + 1]!] as const;
    const coreBottom = Math.max(at(0)[1], at(1)[1]);
    const coreMiddle = (at(0)[0] + at(1)[0]) / 2;
    // Four loose nodes: two columns, two rows, 30 units apart, centred under the pair, 60 below it.
    expect(at(2)[0]).toBeCloseTo(coreMiddle - 15, 6);
    expect(at(2)[1]).toBeCloseTo(coreBottom + 60, 6);
    expect(at(3)[0]).toBeCloseTo(coreMiddle + 15, 6);
    expect(at(3)[1]).toBeCloseTo(coreBottom + 60, 6);
    expect(at(4)[0]).toBeCloseTo(coreMiddle - 15, 6);
    expect(at(4)[1]).toBeCloseTo(coreBottom + 90, 6);
    expect(at(5)[0]).toBeCloseTo(coreMiddle + 15, 6);
    expect(at(5)[1]).toBeCloseTo(coreBottom + 90, 6);
  });

  it('keeps a small separate group beside the big one instead of flinging it away', async () => {
    const v = await viewer();
    // A star of 30 nodes around node 0, and a separate pair (30, 31).
    const star: number[][] = [];
    for (let i = 1; i <= 29; i++) star.push([0, i, 0]);
    const p = v.layout(32, [...star, [30, 31, 0]], 150);
    const xs = Array.from({ length: 30 }, (_, i) => p[2 * i]!);
    const ys = Array.from({ length: 30 }, (_, i) => p[2 * i + 1]!);
    const width = Math.max(...xs) - Math.min(...xs);
    const height = Math.max(...ys) - Math.min(...ys);
    const centre = [(Math.max(...xs) + Math.min(...xs)) / 2, (Math.max(...ys) + Math.min(...ys)) / 2];
    for (const i of [30, 31]) {
      expect(Math.abs(p[2 * i]! - centre[0]!)).toBeLessThan(width / 2 + 150);
      expect(Math.abs(p[2 * i + 1]! - centre[1]!)).toBeLessThan(height / 2 + 150);
    }
    // The pair is clear of the star's box by about the 60-unit gap between groups, not touching it.
    for (const i of [30, 31]) {
      const gapX = Math.max(Math.min(...xs) - p[2 * i]!, 0, p[2 * i]! - Math.max(...xs));
      const gapY = Math.max(Math.min(...ys) - p[2 * i + 1]!, 0, p[2 * i + 1]! - Math.max(...ys));
      expect(Math.max(gapX, gapY)).toBeGreaterThanOrEqual(50);
    }
  });

  it('wraps many groups into rows no wider than the biggest group allows, with loose nodes below them all', async () => {
    const v = await viewer();
    // A star of 30 (nodes 0..29), twenty pairs (30..69), and one node with no dependency (70).
    const edges: number[][] = [];
    for (let i = 1; i <= 29; i++) edges.push([0, i, 0]);
    for (let k = 0; k < 20; k++) edges.push([30 + 2 * k, 31 + 2 * k, 0]);
    const p = v.layout(71, edges, 100);
    const grouped = Array.from({ length: 70 }, (_, i) => i);
    const xs = grouped.map((i) => p[2 * i]!);
    const ys = grouped.map((i) => p[2 * i + 1]!);
    const star = Array.from({ length: 30 }, (_, i) => p[2 * i]!);
    const rowLimit = Math.max(1.5 * (Math.max(...star) - Math.min(...star)), 300);
    expect(Math.max(...xs) - Math.min(...xs)).toBeLessThanOrEqual(rowLimit + 1e-6);
    // The pairs that did not fit start a second row, 60 units below the first.
    const starY = Array.from({ length: 30 }, (_, i) => p[2 * i + 1]!);
    expect(Math.max(...ys) - Math.min(...ys)).toBeGreaterThanOrEqual(Math.max(...starY) - Math.min(...starY) + 60);
    expect(p[2 * 70 + 1]).toBeCloseTo(Math.max(...ys) + 60, 6);
  });

  it('lays out a single node and no node without failing', async () => {
    const v = await viewer();
    expect(v.layout(0, [], 50)).toEqual([]);
    const one = v.layout(1, [], 50);
    expect(one).toHaveLength(2);
    expect(one.every(Number.isFinite)).toBe(true);
  });

  it('finds labels by the words typed, ignoring case, treating every character literally', async () => {
    const v = await viewer();
    const labels = ['src/App.ts', 'lib/x.ts', 'zod', 'a+b(c)', 'two  spaces'];
    expect(v.matches(labels, 'app')).toEqual([0]);
    expect(v.matches(labels, 'X.ts')).toEqual([1]);
    expect(v.matches(labels, '.*')).toEqual([]);
    expect(v.matches(labels, 'a+b(')).toEqual([3]);
    expect(v.matches(labels, '')).toEqual([]);
    expect(v.matches(labels, '  ')).toEqual([]);
    expect(v.matches(labels, '  app  ')).toEqual([0]);
    expect(v.matches(labels, '.ts')).toEqual([0, 1]);
  });

  it('lists what a node depends on and what depends on it', async () => {
    const v = await viewer();
    const edges = [[0, 1, 0], [2, 0, 1], [3, 0, 0], [0, 3, 0]];
    expect(v.neighbours(edges, 0)).toEqual({ out: [1, 3], inn: [2, 3] });
    expect(v.neighbours(edges, 1)).toEqual({ out: [], inn: [0] });
  });
});
