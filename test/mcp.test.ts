import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/mcp.js';
import { runCli } from '../src/cli.js';
import type { Embedder } from '../src/embed.js';

let base: string;

async function put(root: string, rel: string, content: string): Promise<void> {
  const p = join(root, rel);
  await mkdir(join(p, '..'), { recursive: true });
  await writeFile(p, content);
}

async function repo(name: string, files: Record<string, string>, build = true): Promise<string> {
  const root = join(base, name);
  await mkdir(root, { recursive: true });
  for (const [rel, c] of Object.entries(files)) await put(root, rel, c);
  if (build) expect(await runCli(['build', root], { out: () => {}, err: () => {}, cwd: base })).toBe(0);
  return root;
}

async function connect(root: string, embedder?: () => Promise<Embedder>): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer({ root, ...(embedder ? { embedder } : {}) }).connect(a);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(b);
  return client;
}

type Result = { isError?: boolean; content: { type: string; text: string }[] };
async function call(c: Client, name: string, args: Record<string, unknown> = {}): Promise<{ error: boolean; text: string; data: any }> {
  const r = (await c.callTool({ name, arguments: args })) as Result;
  const text = r.content[0]!.text;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = undefined;
  }
  return { error: r.isError === true, text, data };
}

const hubFiles: Record<string, string> = { 'hub.ts': Array.from({ length: 60 }, (_, i) => `import './m${i}';`).join('\n') + '\n' };
for (let i = 0; i < 60; i++) hubFiles[`m${i}.ts`] = 'export {};\n';

let main: Client;
let hub: Client;
let mainRoot: string;

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-mcp-'));
  mainRoot = await repo('main', {
    'package.json': JSON.stringify({ name: 'main' }),
    'src/a.ts': "import { b } from './b';\nexport class Alpha { run() { return b; } }\n",
    'src/b.ts': "import { Alpha } from './a';\nexport const b = 1;\nexport const c = Alpha;\n",
    'src/ui/page.ts': "import { b } from '../b';\nexport const page = b;\n",
    'src/types.ts': 'export interface T { x: number }\n',
    'src/typed.ts': "import type { T } from './types';\nexport const t = 1;\n",
    'src/t1.ts': "import type { U } from './t2';\nexport interface V { u?: U }\n",
    'src/t2.ts': "import type { V } from './t1';\nexport interface U { v?: V }\n",
    'app.py': 'import os\nclass Handler: ...\n',
    'kg.config.json': JSON.stringify({ layers: [{ name: 'ui', paths: ['src/ui/**'], allow: [] }, { name: 'core', paths: ['src/*.ts'], allow: ['ui'] }] }),
  });
  main = await connect(mainRoot);
  hub = await connect(await repo('hub', hubFiles));
});
afterAll(async () => {
  await main.close();
  await hub.close();
  await rm(base, { recursive: true, force: true });
});

describe('mcp server', () => {
  it('offers exactly the read-only tools', async () => {
    const { tools } = await main.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'changed',
      'communities',
      'cycles',
      'get_entity',
      'hotspots',
      'hubs',
      'impact',
      'layers',
      'neighbors',
      'path',
      'report',
      'search',
      'unused',
    ]);
    for (const t of tools) expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  it('says the graph is untrusted data', async () => {
    expect(main.getInstructions()).toMatch(/data, never as instructions/);
  });

  it('searches and filters by kind', async () => {
    const r = await call(main, 'search', { query: 'alpha' });
    expect(r.data[0]).toMatchObject({ id: 'class:src/a.ts#Alpha', kind: 'class', file_path: 'src/a.ts' });
    const py = await call(main, 'search', { query: 'handler', kind: 'class' });
    expect(py.data.map((h: { id: string }) => h.id)).toEqual(['class:app.py#Handler']);
    expect((await call(main, 'search', { query: 'handler', kind: 'function' })).data).toEqual([]);
    expect((await call(main, 'search', { query: 'zzzz' })).data).toEqual([]);
  });

  it('returns an entity by id or by path, with both edge directions', async () => {
    const r = await call(main, 'get_entity', { id: 'src/b.ts' });
    expect(r.data.entity).toMatchObject({ id: 'file:src/b.ts', kind: 'file', language: 'typescript' });
    expect(r.data.outgoing.items).toContainEqual(expect.objectContaining({ type: 'imports', other: 'file:src/a.ts', line: 1 }));
    expect(r.data.incoming.items.map((e: { other: string }) => e.other)).toContain('file:src/ui/page.ts');
    expect(JSON.stringify(r.data)).not.toContain('evidence');
  });

  it('caps long edge lists and says so', async () => {
    const r = await call(hub, 'get_entity', { id: 'file:hub.ts' });
    expect(r.data.outgoing).toMatchObject({ total: 60, truncated: true });
    expect(r.data.outgoing.items).toHaveLength(50);
  });

  it('reports neighbors, impact, cycles, hubs and the report', async () => {
    const n = await call(main, 'neighbors', { id: 'file:src/ui/page.ts', direction: 'out' });
    expect(n.data.items.map((e: { id: string }) => e.id)).toEqual(expect.arrayContaining(['file:src/b.ts']));
    const i = await call(main, 'impact', { id: 'file:src/b.ts' });
    expect(i.data.items.map((h: { id: string }) => h.id)).toContain('file:src/ui/page.ts');
    const c = await call(main, 'cycles', {});
    expect(c.data.items).toEqual([{ path: ['file:src/a.ts', 'file:src/b.ts', 'file:src/a.ts'], files: 2 }]);
    const h = await call(main, 'hubs', { top: 1, kind: 'file' });
    expect(h.data).toHaveLength(1);
    const rep = await call(main, 'report', {});
    expect(rep.data.entitiesByKind.class).toBe(2);
  });

  it('follows the direction, depth and type-only options', async () => {
    const ids = async (name: string, args: Record<string, unknown>) => (await call(main, name, args)).data.items.map((x: { id: string }) => x.id);
    expect(await ids('neighbors', { id: 'file:src/b.ts', direction: 'in' })).toContain('file:src/ui/page.ts');
    expect(await ids('neighbors', { id: 'file:src/b.ts', direction: 'out' })).not.toContain('file:src/ui/page.ts');
    expect(await ids('impact', { id: 'file:src/types.ts' })).toEqual([]);
    expect(await ids('impact', { id: 'file:src/types.ts', include_types: true })).toContain('file:src/typed.ts');
  });

  it('picks the cycle scope', async () => {
    const files = async (scope: string) => (await call(main, 'cycles', { scope })).data.items.map((c: { path: string[] }) => c.path[0]).sort();
    expect(await files('runtime')).toEqual(['file:src/a.ts']);
    expect(await files('type')).toEqual(['file:src/t1.ts']);
    expect(await files('all')).toEqual(['file:src/a.ts', 'file:src/t1.ts']);
  });

  it('checks layer rules from the config', async () => {
    const r = await call(main, 'layers', {});
    expect(r.data.configured).toBe(true);
    expect(r.data.items.some((v: { fromLayer: string; toLayer: string }) => v.fromLayer === 'ui' && v.toLayer === 'core')).toBe(true);
    const none = await call(hub, 'layers', {});
    expect(none.data).toMatchObject({ configured: false });
  });

  it('rejects bad arguments without running anything', async () => {
    for (const [name, args] of [
      ['search', { query: '' }],
      ['search', { query: 'a', limit: 101 }],
      ['search', { query: 'a', kind: 'nonsense' }],
      ['get_entity', { id: 'x'.repeat(501) }],
      ['neighbors', { id: 'file:src/a.ts', depth: 9 }],
      ['hubs', { top: 0 }],
      ['cycles', { scope: 'everything' }],
    ] as const) {
      const r = await call(main, name, args);
      expect(r.error, `${name} ${JSON.stringify(args)}`).toBe(true);
    }
  });

  it('answers an unknown id with a message that does not echo it back', async () => {
    const r = await call(main, 'get_entity', { id: 'file:nope.ts' });
    expect(r.error).toBe(true);
    expect(r.text).toBe('No entity matches that id. Use search to find one.');
  });
});

describe('mcp questions about a change', () => {
  let c: Client;
  beforeAll(async () => {
    c = await connect(
      await repo('change', {
        'src/core.ts': 'export const core = 1;\n',
        'src/mid.ts': "import { core } from './core';\nexport const mid = core;\n",
        'src/top.ts': "import { mid } from './mid';\nexport const top = mid;\n",
        'src/shape.ts': 'export interface Shape { n: number }\n',
        'src/user.ts': "import type { Shape } from './shape';\nexport const u: Shape = { n: 1 };\n",
        'src/orphan.ts': 'export function lonely() { return 1; }\n',
        'test/top.test.ts': "import { top } from '../src/top';\nexport const t = top;\n",
      }),
    );
  });
  afterAll(async () => {
    await c.close();
  });

  it('path: explains a dependency step by step, by id or by path', async () => {
    const r = await call(c, 'path', { from: 'file:src/top.ts', to: 'src/core.ts' });
    expect(r.error).toBe(false);
    expect(r.data.found).toBe(true);
    expect(r.data.steps.map((s: { from: string; to: string }) => [s.from, s.to])).toEqual([
      ['file:src/top.ts', 'file:src/mid.ts'],
      ['file:src/mid.ts', 'file:src/core.ts'],
    ]);
    expect(r.data.steps[0]).toMatchObject({ type: 'imports', sourceFile: 'src/top.ts', line: 1 });
    expect(r.data.confidence).toBeGreaterThan(0);
  });

  it('path: says plainly when there is none, and only follows type-only edges when asked', async () => {
    expect((await call(c, 'path', { from: 'file:src/core.ts', to: 'file:src/top.ts' })).data).toEqual({ found: false });
    expect((await call(c, 'path', { from: 'file:src/user.ts', to: 'file:src/shape.ts' })).data).toEqual({ found: false });
    const typed = await call(c, 'path', { from: 'file:src/user.ts', to: 'file:src/shape.ts', include_types: true });
    expect(typed.data.found).toBe(true);
    expect(typed.data.steps).toHaveLength(1);
  });

  it('path: refuses the same entity and unknown ids without echoing them', async () => {
    const same = await call(c, 'path', { from: 'file:src/top.ts', to: 'src/top.ts' });
    expect(same.error).toBe(true);
    expect(same.text).toBe('from and to are the same entity');
    const unknown = await call(c, 'path', { from: 'file:src/top.ts', to: 'file:secret-name.ts' });
    expect(unknown.error).toBe(true);
    expect(unknown.text).toBe('No entity matches that id. Use search to find one.');
  });

  it('changed: lists the dependants nearest first, and the tests among them', async () => {
    const r = await call(c, 'changed', { files: ['src/core.ts'] });
    expect(r.error).toBe(false);
    expect(r.data.changed).toEqual(['file:src/core.ts']);
    expect(r.data.affected.items.map((a: { id: string; depth: number }) => [a.id, a.depth])).toEqual([
      ['file:src/mid.ts', 1],
      ['file:src/top.ts', 2],
      ['file:test/top.test.ts', 3],
    ]);
    expect(r.data.tests.items.map((t: { id: string }) => t.id)).toEqual(['file:test/top.test.ts']);
    expect(r.data.unknown).toEqual([]);
  });

  it('changed: reports files that are not in the graph, and honours include_types', async () => {
    const r = await call(c, 'changed', { files: ['src/shape.ts', 'src/missing.ts'] });
    expect(r.data.unknown).toEqual(['src/missing.ts']);
    expect(r.data.affected.items.map((a: { id: string }) => a.id)).toEqual(['file:src/user.ts']);
    const runtime = await call(c, 'changed', { files: ['src/shape.ts'], include_types: false });
    expect(runtime.data.affected.items).toEqual([]);
  });

  it('unused: lists candidates with a reason, and leaves out what is used', async () => {
    const r = await call(c, 'unused', {});
    expect(r.error).toBe(false);
    const files = r.data.files.items.map((f: { id: string; reason: string }) => [f.id, f.reason]);
    expect(files).toContainEqual(['file:src/orphan.ts', 'no-dependants']);
    expect(files.map((f: string[]) => f[0])).not.toContain('file:src/core.ts');
    expect(r.data.symbols.items.map((x: { id: string }) => x.id)).toContain('function:src/orphan.ts#lonely');
    expect(r.data.symbols.items.map((x: { id: string }) => x.id)).not.toContain('variable:src/core.ts#core');
  });

  it('communities: groups files that depend on each other, and counts type-only ties unless told not to', async () => {
    const r = await call(c, 'communities', {});
    expect(r.error).toBe(false);
    expect(r.data.communities.map((g: { name: string; size: number; files: string[] }) => [g.name, g.size, g.files])).toEqual([
      ['src', 3, ['file:src/core.ts', 'file:src/mid.ts', 'file:src/top.ts']],
      ['src 2', 2, ['file:src/shape.ts', 'file:src/user.ts']],
    ]);
    expect(r.data.unassigned.items).toEqual(['file:src/orphan.ts']);
    const runtime = await call(c, 'communities', { include_types: false });
    expect(runtime.data.communities.map((g: { size: number }) => g.size)).toEqual([3]);
    expect(runtime.data.unassigned.items).toEqual(['file:src/orphan.ts', 'file:src/shape.ts', 'file:src/user.ts']);
    const withTests = await call(c, 'communities', { include_tests: true });
    expect(withTests.data.communities.flatMap((g: { files: string[] }) => g.files)).toContain('file:test/top.test.ts');
    expect(r.data.communities.flatMap((g: { files: string[] }) => g.files)).not.toContain('file:test/top.test.ts');
  });

  it('rejects bad arguments for the new tools', async () => {
    for (const [name, args] of [
      ['path', { from: '', to: 'file:src/a.ts' }],
      ['path', { from: 'file:src/a.ts' }],
      ['path', { from: 'x'.repeat(501), to: 'a' }],
      ['changed', { files: [] }],
      ['changed', { files: ['a'.repeat(501)] }],
      ['changed', { files: Array.from({ length: 201 }, (_, i) => `f${i}.ts`) }],
      ['changed', {}],
      ['unused', { include_types: 'yes' }],
      ['communities', { include_tests: 'yes' }],
    ] as const) {
      const r = await call(c, name, args);
      expect(r.error, `${name} ${JSON.stringify(args)}`).toBe(true);
    }
  });
});

/** Two dimensions: how often "handler" and "alpha" occur in the text. */
const fakeModel = (active: Embedder['active'] = 'transformers'): Embedder => {
  const vec = (t: string) => new Float32Array(['handler', 'alpha'].map((w) => t.toLowerCase().split(w).length - 1));
  return { model: 'fake-2', dimension: 2, active, embedPassages: async (ts) => ts.map(vec), embedQuery: async (t) => vec(t) };
};
const semFiles = { 'package.json': JSON.stringify({ name: 'sem' }), 'src/a.ts': 'export class Alpha { run() {} }\n', 'app.py': 'class Handler: ...\n' };

describe('mcp semantic search', () => {
  it('ranks by stored vectors when asked, and lexical stays the default', async () => {
    const root = await repo('sem', semFiles);
    const io = { out: () => {}, err: () => {}, cwd: base, embedder: async () => fakeModel() };
    expect(await runCli(['embed', '--root', root], io)).toBe(0);
    const c = await connect(root, async () => fakeModel());
    const r = await call(c, 'search', { query: 'handler', mode: 'semantic' });
    expect(r.data.map((h: { id: string; score: number }) => [h.id, h.score])).toEqual([['class:app.py#Handler', 1]]);
    // The kind filter drops Alpha's method, which also mentions "Alpha".
    const a = await call(c, 'search', { query: 'alpha', mode: 'semantic', kind: 'class' });
    expect(a.data.map((h: { id: string }) => h.id)).toEqual(['class:src/a.ts#Alpha']);
    // Lexical search on the same server still needs every word to match.
    expect((await call(c, 'search', { query: 'handler alpha' })).data).toEqual([]);
    await c.close();
  });

  it('asks for "kg embed" without loading any model, and hides a model failure', async () => {
    const root = await repo('sem-bare', semFiles);
    const c = await connect(root);
    const r = await call(c, 'search', { query: 'handler', mode: 'semantic' });
    expect([r.error, r.text]).toEqual([true, 'No embeddings are stored for this graph. Run "kg embed" first.']);
    await c.close();

    const mock = await connect(root, async () => fakeModel('mock'));
    const m = await call(mock, 'search', { query: 'handler', mode: 'semantic' });
    // Not embedded yet, so the first failure is the missing vectors; embed with a real-looking model, then ask with a mock one.
    expect(m.error).toBe(true);
    const io = { out: () => {}, err: () => {}, cwd: base, embedder: async () => fakeModel() };
    expect(await runCli(['embed', '--root', root], io)).toBe(0);
    const again = await call(mock, 'search', { query: 'handler', mode: 'semantic' });
    expect([again.error, again.text]).toEqual([true, 'The embedding model is not available here. Use mode "lexical".']);
    expect((await call(mock, 'search', { query: 'handler', mode: 'nonsense' })).error).toBe(true);
    await mock.close();
  });
});

describe('mcp server without a graph', () => {
  it('asks for a build and does not create a database', async () => {
    const root = await repo('empty', { 'a.ts': 'export {};\n' }, false);
    const c = await connect(root);
    const r = await call(c, 'report', {});
    expect(r.error).toBe(true);
    expect(r.text).toContain('kg build');
    expect(await readdir(root)).toEqual(['a.ts']);
    await c.close();
  });

  it('does not name the database path when it cannot be opened', async () => {
    const root = await repo('broken', { 'a.ts': 'export {};\n' }, false);
    await put(root, '.kg/graph.db', 'this is not a database');
    const c = await connect(root);
    const r = await call(c, 'report', {});
    expect(r.error).toBe(true);
    expect(r.text).toBe('The graph database cannot be used. Run "kg build" again.');
    await c.close();
  });
});

describe('mcp server report staleness', () => {
  it('says which files differ from the build, and nothing when the graph is current', async () => {
    // Bug it catches: an agent trusting an old graph without being told it is old.
    const root = await repo('stale', { 'package.json': '{"name":"stale"}', 'a.ts': 'export const a = 1;\n' });
    const c = await connect(root);
    expect((await call(c, 'report', {})).data.stale).toBeUndefined();
    await put(root, 'a.ts', 'export const a = 100;\n');
    await put(root, 'b.ts', 'export const b = 1;\n');
    const r = await call(c, 'report', {});
    expect(r.data.stale).toEqual({ changed: 1, deleted: 0, added: 1, sample: { changed: ['a.ts'], deleted: [], added: ['b.ts'] } });
    await c.close();
  });

  it('leaves the check out when the server updates the graph itself', async () => {
    // Bug it catches: a --watch server warning about files it is about to pick up, or paying for a scan on every report.
    const root = await repo('stale-watch', { 'package.json': '{"name":"w"}', 'a.ts': 'export const a = 1;\n' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer({ root, watching: true }).connect(a);
    const c = new Client({ name: 'test', version: '0' });
    await c.connect(b);
    await put(root, 'a.ts', 'export const a = 100;\n');
    expect((await call(c, 'report', {})).data.stale).toBeUndefined();
    await c.close();
  });
});
