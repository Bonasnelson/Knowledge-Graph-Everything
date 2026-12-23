import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/mcp.js';
import { runCli } from '../src/cli.js';
import { openStore } from '../src/store.js';
import { hotspotsFromSnapshot, parseSnapshot, snapshotHistory, type Commit } from '../src/history.js';
import type { Graph } from '../src/contracts.js';
import type { Entity, Relationship } from '../src/schema.js';

const file = (path: string): Entity => ({
  id: `file:${path}`, name: path, kind: 'file', file_path: path, language: 'typescript', metadata: { isTest: /\.test\./.test(path) },
});
let n = 0;
const imp = (from: string, to: string): Relationship => ({
  id: `r${n++}`, source_entity_id: `file:${from}`, target_entity_id: `file:${to}`, relationship_type: 'imports', weight: 0.9, confidence: 1, metadata: {},
});
const graph = (entities: Entity[], relationships: Relationship[]): Graph => ({ entities, relationships, unresolved: [] });
const commit = (author: string, ...files: string[]): Commit => ({ author, files });

// b, c and d import a, so a has three dependants.
const G = graph(['a.ts', 'b.ts', 'c.ts', 'd.ts', 'a.test.ts'].map(file), [imp('b.ts', 'a.ts'), imp('c.ts', 'a.ts'), imp('d.ts', 'a.ts')]);
const COMMITS: Commit[] = [
  commit('x@example.invalid', 'a.ts', 'b.ts'),
  commit('y@example.invalid', 'a.ts', 'b.ts'),
  commit('x@example.invalid', 'a.ts', 'b.ts', 'c.ts'),
  commit('x@example.invalid', 'c.ts'),
  commit('y@example.invalid', 'a.ts'),
  commit('x@example.invalid', 'a.test.ts', 'a.ts', 'README.md'), // the test and the unscanned file are not counted
  commit('y@example.invalid', 'a.ts', 'b.ts', 'c.ts', 'd.ts'), // too many files for maxFilesPerCommit 3
  commit('y@example.invalid', 'c.ts', 'd.ts'),
  commit('y@example.invalid', 'c.ts', 'd.ts'),
];
const AT = '2026-12-22T10:00:00.000Z';

describe('history snapshot', () => {
  const snap = snapshotHistory(G, COMMITS, { maxFilesPerCommit: 3 }, AT);

  it('keeps counts per file and nothing that names a person', () => {
    expect(snap).toEqual({
      version: 1,
      capturedAt: AT,
      commits: 9,
      skipped: 1,
      files: [
        { path: 'a.ts', commits: 5, authors: 2 },
        { path: 'b.ts', commits: 3, authors: 2 },
        { path: 'c.ts', commits: 4, authors: 2 },
        { path: 'd.ts', commits: 2, authors: 1 },
      ],
    });
    expect(JSON.stringify(snap)).not.toContain('example.invalid');
  });

  it('ranks like a live analysis, with dependants counted from the graph it is read against', () => {
    expect(hotspotsFromSnapshot(G, snap).map((h) => [h.id, h.commits, h.authors, h.dependants, h.score])).toEqual([
      ['file:a.ts', 5, 2, 3, 20],
      ['file:c.ts', 4, 2, 0, 4],
      ['file:b.ts', 3, 2, 0, 3],
      ['file:d.ts', 2, 1, 0, 2],
    ]);
    // d stops importing a and e starts to: a now has two dependants, and d's file is gone from the graph
    const later = graph(['a.ts', 'b.ts', 'c.ts'].map(file), [imp('b.ts', 'a.ts'), imp('c.ts', 'a.ts')]);
    expect(hotspotsFromSnapshot(later, snap).map((h) => [h.id, h.dependants, h.score])).toEqual([
      ['file:a.ts', 2, 15],
      ['file:c.ts', 0, 4],
      ['file:b.ts', 0, 3],
    ]);
  });

  it('is read back only when it is well formed', () => {
    expect(parseSnapshot(JSON.stringify(snap))).toEqual(snap);
    for (const bad of [
      'not json',
      'null',
      '[]',
      JSON.stringify({ ...snap, version: 2 }),
      JSON.stringify({ ...snap, capturedAt: 5 }),
      JSON.stringify({ ...snap, commits: -1 }),
      JSON.stringify({ ...snap, skipped: 'many' }),
      JSON.stringify({ ...snap, files: 'x' }),
      JSON.stringify({ ...snap, files: [{ path: 'a.ts', commits: 1.5, authors: 1 }] }),
      JSON.stringify({ ...snap, files: [{ path: 3, commits: 1, authors: 1 }] }),
    ]) expect(parseSnapshot(bad), bad).toBeUndefined();
  });
});

let base: string;
let root: string;
const quiet = { out: () => {}, err: () => {} };
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe' });
async function put(rel: string, content: string): Promise<void> {
  await mkdir(join(root, rel, '..'), { recursive: true });
  await writeFile(join(root, rel), content);
}
const save = async (message: string, files: Record<string, string>) => {
  for (const [rel, text] of Object.entries(files)) await put(rel, text);
  git('add', '.');
  git('commit', '-q', '-m', message);
};
const kg = async (...args: string[]) => {
  let out = '';
  let err = '';
  const code = await runCli(args, { out: (s) => (out += s), err: (s) => (err += s), cwd: base });
  return { code, out, err };
};
const storedHistory = async (): Promise<string | undefined> => {
  const store = await openStore(join(root, '.kg', 'graph.db'));
  try {
    return await store.getMeta('history');
  } finally {
    await store.close();
  }
};
async function connect(dir: string): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer({ root: dir }).connect(a);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(b);
  return client;
}
const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => {
  const r = await c.callTool({ name, arguments: args });
  const text = (r.content as { text: string }[])[0]!.text;
  return { isError: r.isError === true, text, data: r.isError ? undefined : JSON.parse(text) };
};

describe('kg build --history and the MCP hotspots tool', () => {
  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'kg-hist-snap-'));
    root = join(base, 'demo');
    await mkdir(root);
    git('init', '-q');
    await save('one', {
      '.gitignore': '.kg\n',
      'package.json': JSON.stringify({ name: 'demo' }),
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': "import { a } from './a';\nexport const b = a;\n",
    });
    await save('two', { 'src/a.ts': 'export const a = 2;\n' });
    await save('three', { 'src/a.ts': 'export const a = 3;\n' });
  });
  afterAll(() => rm(base, { recursive: true, force: true }));

  it('stores no history on a plain build, and the tool says how to get one', async () => {
    expect((await kg('build', root)).code).toBe(0);
    expect(await storedHistory()).toBeUndefined();
    const c = await connect(root);
    const r = await call(c, 'hotspots');
    expect(r.isError).toBe(true);
    expect(r.text).toContain('kg build --history');
    await c.close();
  });

  it('stores counts with --history, and the tool serves them with current dependants', async () => {
    const r = await kg('build', root, '--history');
    expect(r.code).toBe(0);
    const stored = parseSnapshot((await storedHistory()) ?? '');
    // a.ts changed in commits one, two and three; b.ts and package.json in commit one only
    expect(stored?.commits).toBe(3);
    expect(stored?.files).toEqual([
      { path: 'package.json', commits: 1, authors: 1 },
      { path: 'src/a.ts', commits: 3, authors: 1 },
      { path: 'src/b.ts', commits: 1, authors: 1 },
    ]);
    const c = await connect(root);
    const t = await call(c, 'hotspots');
    expect(t.isError).toBe(false);
    expect(t.data.commits).toBe(3);
    expect(t.data.capturedAt).toBe(stored?.capturedAt);
    // a: 3 commits x (1 + 1 dependant) = 6; b and package.json: 1 x 1
    expect(t.data.items.map((h: { id: string; score: number; dependants: number }) => [h.id, h.score, h.dependants])).toEqual([
      ['file:src/a.ts', 6, 1],
      ['file:package.json', 1, 0],
      ['file:src/b.ts', 1, 0],
    ]);
    expect((await call(c, 'hotspots', { top: 1 })).data.items).toHaveLength(1);
    expect((await call(c, 'hotspots', { top: 1 })).data.truncated).toBe(true);
    await c.close();
  });

  it('keeps the stored history when a later update leaves --history out', async () => {
    const before = await storedHistory();
    expect((await kg('update', root)).code).toBe(0);
    expect(await storedHistory()).toBe(before);
  });

  it('reads only the commits asked for', async () => {
    expect((await kg('update', root, '--history', '--commits', '1')).code).toBe(0);
    const stored = parseSnapshot((await storedHistory()) ?? '');
    expect(stored?.commits).toBe(1);
    expect(stored?.files).toEqual([{ path: 'src/a.ts', commits: 1, authors: 1 }]);
  });

  it('treats a damaged snapshot as missing', async () => {
    const store = await openStore(join(root, '.kg', 'graph.db'));
    await store.setMeta('history', '{"version":1,"files":"oops"}');
    await store.close();
    const c = await connect(root);
    const r = await call(c, 'hotspots');
    expect(r.isError).toBe(true);
    expect(r.text).toContain('kg build --history');
    await c.close();
  });

  it('builds the graph but says so when git cannot give a history', async () => {
    const plain = join(base, 'nogit');
    await mkdir(plain);
    await writeFile(join(plain, 'x.ts'), 'export const x = 1;\n');
    const r = await kg('build', plain, '--history');
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/graph was built/i);
    expect(await kg('report', '--root', plain)).toMatchObject({ code: 0 });
  });

  it('refuses --commits without --history', async () => {
    const r = await kg('build', root, '--commits', '5');
    expect(r.code).not.toBe(0);
  });
});
