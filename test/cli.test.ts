import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../src/cli.js';
import type { Embedder } from '../src/embed.js';

let base: string;
let root: string;

async function put(rel: string, content: string): Promise<void> {
  const p = join(root, rel);
  await mkdir(join(p, '..'), { recursive: true });
  await writeFile(p, content);
}

async function kg(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const code = await runCli(args, { out: (s) => (out += s), err: (s) => (err += s), cwd: base });
  return { code, out, err };
}

async function kgIn(stdin: string | Uint8Array[], ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const chunks = typeof stdin === 'string' ? [new TextEncoder().encode(stdin)] : stdin;
  const code = await runCli(args, {
    out: (s) => (out += s),
    err: (s) => (err += s),
    cwd: base,
    stdin: async function* () {
      yield* chunks;
    },
  });
  return { code, out, err };
}

/** Two dimensions: how often "lone" and "types" occur in the text. */
function fakeModel(active: Embedder['active'] = 'transformers'): Embedder {
  const vec = (t: string) => new Float32Array(['lone', 'types'].map((w) => t.toLowerCase().split(w).length - 1));
  return { model: 'fake-2', dimension: 2, active, embedPassages: async (ts) => ts.map(vec), embedQuery: async (t) => vec(t) };
}
async function kgWith(embedder: Embedder, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const code = await runCli(args, { out: (s) => (out += s), err: (s) => (err += s), cwd: base, embedder: async () => embedder });
  return { code, out, err };
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-cli-'));
  root = join(base, 'demo');
  await mkdir(root);
  await put('package.json', JSON.stringify({ name: 'demo' }));
  await put('src/a.ts', "import { b } from './b';\nexport const a = b;\n");
  await put('src/b.ts', "import { a } from './a';\nexport const b = 1;\nexport const c = a;\n");
  await put('src/lone.ts', "import type { T } from './types';\nexport const lone = 1;\n");
  await put('src/types.ts', 'export interface T { x: number }\n');
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('kg build and update', () => {
  it('builds, prints counts, and --json parses to the same numbers', async () => {
    const text = await kg('build', 'demo');
    expect(text.code).toBe(0);
    expect(text.out).toContain('Built "demo"');
    const json = await kg('update', 'demo', '--json');
    expect(json.code).toBe(0);
    const r = JSON.parse(json.out);
    // package.json + 4 sources = 5 files; nothing changed on the second run
    expect(r.filesScanned).toBe(5);
    expect(r.filesChanged).toBe(0);
    expect(r.projectName).toBe('demo');
    expect(r.relationships).toBeGreaterThan(0);
  });

  it('applies kg.config.json excludes and ignores values that would raise limits', async () => {
    await put('kg.config.json', JSON.stringify({ exclude: ['src/lone.ts'], limits: { maxFiles: 99999999 } }));
    const r = JSON.parse((await kg('build', 'demo', '--json')).out);
    // package.json, kg.config.json, a.ts, b.ts, types.ts
    expect(r.filesScanned).toBe(5);
    const files = JSON.parse((await kg('export', 'json', '--root', 'demo', '--out', 'out', '--json')).out);
    expect(files.files).toContain('graph.json');
    const g = JSON.parse(await readFile(join(base, 'out', 'graph.json'), 'utf8'));
    expect(g.entities.some((e: { id: string }) => e.id === 'file:src/lone.ts')).toBe(false);
  });

  it('fails with exit 1 and a plain message on a malformed config file', async () => {
    await put('kg.config.json', '{ nope');
    const r = await kg('build', 'demo');
    expect(r.code).toBe(1);
    expect(r.err).toContain('kg.config.json is not valid JSON');
  });

  it('fails with exit 1 when the root does not exist', async () => {
    const r = await kg('build', 'missing');
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^error: /);
  });
});

describe('kg analyze', () => {
  beforeEach(async () => {
    await kg('build', 'demo');
  });

  it('exits 2 and names the cycle when a runtime cycle exists', async () => {
    const r = await kg('analyze', 'cycles', '--root', 'demo', '--json');
    expect(r.code).toBe(2);
    const cycles = JSON.parse(r.out);
    expect(cycles).toHaveLength(1);
    expect(cycles[0].nodes).toEqual(['file:src/a.ts', 'file:src/b.ts']);
  });

  it('exits 0 when the cycle is gone and a type-only import is not a runtime cycle', async () => {
    await put('src/b.ts', 'export const b = 1;\n');
    await kg('update', 'demo');
    const r = await kg('analyze', 'cycles', '--root', 'demo');
    expect(r.code).toBe(0);
    expect(r.out).toContain('No cycles');
  });

  const layersConfig = (layers: unknown) => put('kg.config.json', JSON.stringify({ layers }));

  it('layers exits 2 and names the layers, files and line when a dependency is not allowed', async () => {
    await layersConfig([
      { name: 'app', paths: ['src/a.ts', 'src/b.ts', 'src/lone.ts'] },
      { name: 'types', paths: ['src/types.ts'] },
    ]);
    const r = await kg('analyze', 'layers', '--root', 'demo');
    expect(r.code).toBe(2);
    expect(r.out).toContain('app -> types: file:src/lone.ts -> file:src/types.ts (type-depends-on, src/lone.ts:1)');
    const json = JSON.parse((await kg('analyze', 'layers', '--root', 'demo', '--json')).out);
    expect(json).toHaveLength(1);
    expect(json[0]).toMatchObject({ fromLayer: 'app', toLayer: 'types', from: 'file:src/lone.ts', to: 'file:src/types.ts', type: 'type-depends-on', line: 1 });
  });

  it('layers exits 0 when every dependency stays inside a layer or is allowed', async () => {
    await layersConfig([
      { name: 'app', paths: ['src/a.ts', 'src/b.ts', 'src/lone.ts'], allow: ['types'] },
      { name: 'types', paths: ['src/types.ts'] },
    ]);
    const r = await kg('analyze', 'layers', '--root', 'demo');
    expect(r.code).toBe(0);
    expect(r.out).toContain('No layer violations');
  });

  it('layers says so, and exits 1, when no layers are configured or the setting is invalid', async () => {
    const none = await kg('analyze', 'layers', '--root', 'demo');
    expect(none.code).toBe(1);
    expect(none.err).toContain('No layers are configured');
    await layersConfig([{ name: 'app', paths: ['../outside/**'] }]);
    const bad = await kg('analyze', 'layers', '--root', 'demo');
    expect(bad.code).toBe(1);
    expect(bad.err).toContain('kg.config.json layers');
    expect(bad.err).toContain('inside the project');
  });

  it('a layers setting does not stop a build, even when it is invalid', async () => {
    await layersConfig('not a list');
    expect((await kg('build', 'demo')).code).toBe(0);
  });

  it('impact takes a relative path and lists dependants with depth', async () => {
    await put('src/b.ts', 'export const b = 1;\n');
    await kg('update', 'demo');
    const r = await kg('analyze', 'impact', 'src/b.ts', '--root', 'demo', '--json');
    expect(r.code).toBe(0);
    const hits = JSON.parse(r.out);
    expect(hits.map((h: { id: string; depth: number }) => [h.id, h.depth])).toContainEqual(['file:src/a.ts', 1]);
  });

  it('impact on an unknown name exits 1 without a stack trace', async () => {
    const r = await kg('analyze', 'impact', 'src/nope.ts', '--root', 'demo');
    expect(r.code).toBe(1);
    expect(r.err).toContain('No entity matches');
    expect(r.err).not.toContain('    at ');
  });

  it('neighbors and hubs run and report the file graph', async () => {
    const n = JSON.parse((await kg('analyze', 'neighbors', 'file:src/a.ts', '--root', 'demo', '--json')).out);
    expect(n.map((e: { id: string }) => e.id)).toContain('file:src/b.ts');
    const h = JSON.parse((await kg('analyze', 'hubs', '--root', 'demo', '--top', '2', '--kind', 'file', '--json')).out);
    expect(h).toHaveLength(2);
  });

  it('rejects a non-numeric --top instead of passing NaN on', async () => {
    const r = await kg('analyze', 'hubs', '--root', 'demo', '--top', 'abc');
    expect(r.code).toBe(1);
    expect(r.err).toContain('--top');
  });

  it('searches by words, filters by kind, and rejects bad input', async () => {
    await kg('build', 'demo');
    const r = JSON.parse((await kg('search', 'lone', '--root', 'demo', '--json')).out);
    // The variable is named exactly `lone` (5 + 10 bonus); the file `lone.ts` scores 5.
    expect(r.slice(0, 2).map((h: { id: string }) => h.id)).toEqual(['variable:src/lone.ts#lone', 'file:src/lone.ts']);
    const k = JSON.parse((await kg('search', 'lone', '--root', 'demo', '--kind', 'variable', '--json')).out);
    expect(k.map((h: { id: string }) => h.id)).toEqual(['variable:src/lone.ts#lone']);
    const text = await kg('search', 'zzzqqq', '--root', 'demo');
    expect([text.code, text.out]).toEqual([0, 'No matches.\n']);
    const empty = await kg('search', '--root', 'demo', '--', '!!');
    expect(empty.code).toBe(1);
    expect(empty.err).toContain('no searchable words');
    expect((await kg('search', 'a', '--root', 'demo', '--limit', '101')).err).toContain('limit');
  });

  it('embeds, searches by meaning, and refuses without vectors or with a mock model', async () => {
    await kg('build', 'demo');
    const none = await kgWith(fakeModel(), 'search', 'lone', '--semantic', '--root', 'demo');
    expect([none.code, none.err]).toEqual([1, 'error: No embeddings are stored for this graph. Run "kg embed" first.\n']);

    const mock = await kgWith(fakeModel('mock'), 'embed', '--root', 'demo');
    expect(mock.code).toBe(1);
    expect(mock.err).toContain('did not load');

    const first = JSON.parse((await kgWith(fakeModel(), 'embed', '--root', 'demo', '--json')).out);
    expect(first.embedded).toBeGreaterThan(5);
    expect(first).toMatchObject({ kept: 0, removed: 0 });
    const again = JSON.parse((await kgWith(fakeModel(), 'embed', '--root', 'demo', '--json')).out);
    expect(again).toEqual({ embedded: 0, kept: first.embedded, removed: 0 });

    // "lone" occurs twice in both the file and the variable text, so both are parallel to the query.
    const hits = JSON.parse((await kgWith(fakeModel(), 'search', 'lone', '--semantic', '--root', 'demo', '--json')).out);
    expect(hits.map((h: { id: string; score: number }) => [h.id, h.score])).toEqual([
      ['file:src/lone.ts', 1],
      ['variable:src/lone.ts#lone', 1],
    ]);
  });

  it('mcp refuses to start without a graph and creates nothing', async () => {
    await mkdir(join(base, 'plain'));
    const r = await kg('mcp', 'plain');
    expect(r.code).toBe(1);
    expect(r.err).toContain('kg build');
    await expect(readdir(join(base, 'plain', '.kg'))).rejects.toThrow();
  });

  it('does not create a database when none exists', async () => {
    const r = await kg('analyze', 'hubs', '--root', 'nowhere');
    expect(r.code).toBe(1);
    expect(r.err).toContain('kg build');
    await expect(readdir(join(base, 'nowhere'))).rejects.toThrow();
  });
});

describe('kg export and report', () => {
  beforeEach(async () => {
    await kg('build', 'demo');
  });

  it('exports every format into its own folder', async () => {
    for (const f of ['json', 'jsonl', 'neo4j-cypher', 'neo4j-csv', 'obsidian']) {
      const r = await kg('export', f, '--root', 'demo', '--out', `out-${f}`);
      expect(r.code, r.err).toBe(0);
      expect((await readdir(join(base, `out-${f}`))).length).toBeGreaterThan(1);
    }
  });

  it('refuses an unknown format and a non-empty foreign folder', async () => {
    const bad = await kg('export', 'frobnicate', '--root', 'demo', '--out', 'o');
    expect(bad.code).toBe(1);
    expect(bad.err).toContain('Unknown export format');
    await mkdir(join(base, 'mine'));
    await writeFile(join(base, 'mine', 'notes.txt'), 'keep');
    const r = await kg('export', 'json', '--root', 'demo', '--out', 'mine');
    expect(r.code).toBe(1);
    expect(await readFile(join(base, 'mine', 'notes.txt'), 'utf8')).toBe('keep');
  });

  it('report counts match the stored graph', async () => {
    const r = JSON.parse((await kg('report', '--root', 'demo', '--json')).out);
    await kg('export', 'json', '--root', 'demo', '--out', 'o2');
    const g = JSON.parse(await readFile(join(base, 'o2', 'graph.json'), 'utf8'));
    expect(r.entities).toBe(g.entities.length);
    expect(r.relationships).toBe(g.relationships.length);
    expect(r.relationshipsByType.imports).toBe(2);
    expect(r.relationshipsByType['type-depends-on']).toBe(1);
  });

  it('strips terminal control characters from text output', async () => {
    await put('src/evil.ts', "import x from './\u001b[2Jgone';\nexport const e = x;\n");
    await kg('update', 'demo');
    const r = await kg('report', '--root', 'demo');
    expect(r.out).toContain('gone');
    expect(r.out).not.toContain('\u001b');
  });
});

describe('kg usage', () => {
  it('shows help with exit 0 and an unknown command with exit 1', async () => {
    expect((await kg('--help')).code).toBe(0);
    const bad = await kg('frobnicate');
    expect(bad.code).toBe(1);
  });
});

describe('kg build --documents and --text', () => {
  it('reads text files only with --documents', async () => {
    await put('notes.txt', 'Ada Lovelace met Charles Babbage.\n\nAda Lovelace wrote to Charles Babbage.\n');
    const off = JSON.parse((await kg('build', 'demo', '--json')).out);
    const on = JSON.parse((await kg('build', 'demo', '--documents', '--json')).out);
    expect(on.filesScanned).toBe(off.filesScanned + 1);
    expect(on.entities).toBeGreaterThan(off.entities + 2); // the file and two terms
  });

  it('builds a graph from piped text as pasted-text.txt', async () => {
    const base0 = JSON.parse((await kg('build', 'demo', '--json')).out);
    const r = await kgIn('Ada Lovelace met Charles Babbage.\n\nAda Lovelace wrote to Charles Babbage.\n', 'build', 'demo', '--text', '--json');
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).filesScanned).toBe(base0.filesScanned + 1);
    const found = await kg('search', 'pasted-text', '--root', 'demo');
    expect(found.out).toContain('pasted-text.txt');
  });

  it('refuses empty or blank piped text with a clear message', async () => {
    for (const text of ['', '  \n\t\n']) {
      const r = await kgIn(text, 'build', 'demo', '--text');
      expect(r.code).not.toBe(0);
      expect(r.err).toContain('No text on standard input');
    }
  });

  it('refuses piped text over 5 MB without reading it all', async () => {
    const mb = new Uint8Array(1024 * 1024).fill(97);
    const r = await kgIn(Array.from({ length: 7 }, () => mb), 'build', 'demo', '--text');
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('more than 5 MB');
  });

  it('works together with --documents and keeps the folder files', async () => {
    await put('notes.txt', 'Plain notes about a project.\n');
    const base0 = JSON.parse((await kg('build', 'demo', '--json')).out);
    const r = await kgIn('Pasted words here.\n', 'build', 'demo', '--documents', '--text', '--json');
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).filesScanned).toBe(base0.filesScanned + 2);
  });

  it('does not touch the folder it builds from', async () => {
    const before = (await readdir(root)).sort();
    await kgIn('Some text.\n', 'build', 'demo', '--text');
    expect((await readdir(root)).sort()).toEqual([...before, '.kg'].sort());
  });
});
