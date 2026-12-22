import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/mcp.js';
import { runCli } from '../src/cli.js';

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

async function connect(root: string): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer({ root }).connect(a);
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
    expect(tools.map((t) => t.name).sort()).toEqual(['cycles', 'get_entity', 'hubs', 'impact', 'layers', 'neighbors', 'report', 'search']);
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
