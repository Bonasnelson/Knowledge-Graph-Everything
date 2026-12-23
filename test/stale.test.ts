import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, utimes, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../src/cli.js';
import { staleness } from '../src/stale.js';
import { openStore } from '../src/store.js';
import { formatSummary, summarize } from '../src/report.js';
import { resolveConfig } from '../src/config.js';

let base: string;
let root: string;
const db = () => join(root, '.kg', 'graph.db');

async function put(rel: string, text: string): Promise<void> {
  await mkdir(join(root, rel, '..'), { recursive: true });
  await writeFile(join(root, rel), text);
}
async function kg(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const code = await runCli(args, { out: (s) => (out += s), err: (s) => (err += s), cwd: base });
  return { code, out, err };
}
/** Stale files as the stored graph sees them. */
async function check() {
  const store = await openStore(db());
  try {
    const run = (await store.lastRun())!;
    return await staleness(resolveConfig(root), await store.listFiles(), run.startedAt);
  } finally {
    await store.close();
  }
}
const later = (ms: number) => new Date(Date.now() + ms);

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-stale-'));
  root = join(base, 'demo');
  await mkdir(root);
  await put('package.json', JSON.stringify({ name: 'demo' }));
  await put('src/a.ts', 'export const a = 1;\n');
  await put('src/b.ts', 'export const b = 2;\n');
  await put('src/c.ts', 'export const c = 3;\n');
  expect((await kg('build', root)).code).toBe(0);
});
afterEach(() => rm(base, { recursive: true, force: true }));

describe('staleness', () => {
  it('finds nothing right after a build', async () => {
    expect(await check()).toEqual({ changed: [], deleted: [], added: [] });
  });

  it('names a changed, a deleted and a new file, each once', async () => {
    // Bug it catches: a count that mixes the three, or lists a file twice.
    await put('src/a.ts', 'export const a = 100;\n');
    await rm(join(root, 'src/b.ts'));
    await put('src/new.ts', 'export const n = 1;\n');
    expect(await check()).toEqual({ changed: ['src/a.ts'], deleted: ['src/b.ts'], added: ['src/new.ts'] });
  });

  it('does not call a file stale when it was only touched', async () => {
    // Bug it catches: trusting the modification time alone, so a git checkout makes every file look edited.
    await utimes(join(root, 'src/a.ts'), later(5000), later(5000));
    expect(await check()).toEqual({ changed: [], deleted: [], added: [] });
  });

  it('sees an edit that keeps the size', async () => {
    // Bug it catches: comparing sizes only, which misses "1" becoming "9".
    await put('src/a.ts', 'export const a = 9;\n');
    expect((await check()).changed).toEqual(['src/a.ts']);
  });

  it('trusts a file whose size is the same and whose time is older than the build (a stated limit)', async () => {
    // Content that changed behind an old time stamp cannot be seen without reading every file, which is what kg update does.
    await put('src/a.ts', 'export const a = 9;\n');
    const old = new Date(Date.now() - 3_600_000);
    await utimes(join(root, 'src/a.ts'), old, old);
    expect(await check()).toEqual({ changed: [], deleted: [], added: [] });
  });

  it('still checks a file whose time is a second before the build started', async () => {
    // Bug it catches: a file saved in the same second as the build start, on a disk that rounds times down, looking older than the build.
    const store = await openStore(db());
    const startedAt = (await store.lastRun())!.startedAt;
    await store.close();
    await put('src/a.ts', 'export const a = 9;\n');
    const t = new Date(Date.parse(startedAt) - 1000);
    await utimes(join(root, 'src/a.ts'), t, t);
    expect((await check()).changed).toEqual(['src/a.ts']);
  });

  it('sees a size change even when the time was set back', async () => {
    await put('src/a.ts', 'export const a = 12345;\n');
    const old = new Date(Date.now() - 3_600_000);
    await utimes(join(root, 'src/a.ts'), old, old);
    expect((await check()).changed).toEqual(['src/a.ts']);
  });

  it('ignores a new file that the scan would ignore, and one on the secret deny list', async () => {
    // Bug it catches: reporting node_modules or .env as new files, or opening them to find out.
    await put('node_modules/pkg/index.js', 'x\n');
    await put('.env', 'TOKEN=not-a-real-secret\n');
    await put('notes.bin', 'x');
    expect((await check()).added).toEqual([]);
  });

  it('never opens a file on the secret deny list', async () => {
    await put('.env', 'TOKEN=not-a-real-secret\n');
    expect((await kg('update', root)).code).toBe(0);
    await put('.env', 'TOKEN=still-not-a-real-secret-and-longer\n');
    const opened: string[] = [];
    const store = await openStore(db());
    try {
      const run = (await store.lastRun())!;
      const s = await staleness(resolveConfig(root), await store.listFiles(), run.startedAt, { onOpen: (p) => opened.push(p) });
      // Bug it catches: a skipped file compared with the size 0 stored for it, which reports it as changed.
      expect(s).toEqual({ changed: [], deleted: [], added: [] });
    } finally {
      await store.close();
    }
    expect(opened).not.toContain('.env');
  });

  it('calls a file replaced by a symbolic link changed, without following the link', async () => {
    // Bug it catches: hashing whatever the link points at, which can be outside the project.
    const outside = join(base, 'outside.ts');
    await writeFile(outside, 'export const a = 1;\n');
    await rm(join(root, 'src/a.ts'));
    try {
      await symlink(outside, join(root, 'src/a.ts'));
    } catch {
      return; // no permission to make links on this machine
    }
    const opened: string[] = [];
    const store = await openStore(db());
    try {
      const run = (await store.lastRun())!;
      const s = await staleness(resolveConfig(root), await store.listFiles(), run.startedAt, { onOpen: (p) => opened.push(p) });
      expect(s.changed).toEqual(['src/a.ts']);
    } finally {
      await store.close();
    }
    expect(opened).not.toContain('src/a.ts');
  });

  it('is clean again after kg update', async () => {
    await put('src/a.ts', 'export const a = 100;\n');
    expect((await kg('update', root)).code).toBe(0);
    expect(await check()).toEqual({ changed: [], deleted: [], added: [] });
  });
});

describe('kg report', () => {
  it('says nothing about staleness right after a build', async () => {
    const r = await kg('report', '--root', root);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain('Stale');
    expect(JSON.parse((await kg('report', '--root', root, '--json')).out).stale).toBeUndefined();
  });

  it('tells what differs, with the command that fixes it', async () => {
    await put('src/a.ts', 'export const a = 100;\n');
    await rm(join(root, 'src/b.ts'));
    await put('src/new.ts', 'export const n = 1;\n');
    const text = (await kg('report', '--root', root)).out;
    expect(text).toContain('Stale: 3 files differ from the build (1 changed, 1 deleted, 1 new). Run "kg update".');
    expect(text).toContain('  changed: src/a.ts');
    expect(text).toContain('  deleted: src/b.ts');
    expect(text).toContain('  new: src/new.ts');
    expect(JSON.parse((await kg('report', '--root', root, '--json')).out).stale).toEqual({ changed: 1, deleted: 1, added: 1, sample: { changed: ['src/a.ts'], deleted: ['src/b.ts'], added: ['src/new.ts'] } });
  });

  it('lists only a few paths and counts the rest', async () => {
    for (let i = 0; i < 8; i++) await put(`src/n${i}.ts`, `export const n${i} = 1;\n`);
    const r = JSON.parse((await kg('report', '--root', root, '--json')).out).stale;
    expect(r.added).toBe(8);
    expect(r.sample.added).toEqual(['src/n0.ts', 'src/n1.ts', 'src/n2.ts', 'src/n3.ts', 'src/n4.ts']);
    expect((await kg('report', '--root', root)).out).toContain('... and 3 more new');
  });

  it('is quiet after kg update', async () => {
    await put('src/a.ts', 'export const a = 100;\n');
    await kg('update', root);
    expect((await kg('report', '--root', root)).out).not.toContain('Stale');
  });

  it.skipIf(process.platform === 'win32')('prints a path with control characters safely (Windows cannot create such a file name)', async () => {
    // Bug it catches: a hostile file name written raw to the terminal.
    await put('src/evil\u001b[31m.ts', 'export const e = 1;\n');
    const out = (await kg('report', '--root', root)).out;
    expect(out).toContain('Stale: 1 file differs from the build');
    expect(out).not.toContain('\u001b');
  });
});

describe('formatSummary stale lines', () => {
  it('prints a path with control characters without the control characters', () => {
    // Bug it catches: a hostile file name written raw to the terminal.
    const graph = { entities: [], relationships: [], unresolved: [] } as never;
    const text = formatSummary(summarize(graph, undefined, { changed: ['src/\u001b[31mred.ts'], deleted: [], added: [] }));
    expect(text).toContain('Stale: 1 file differs from the build (1 changed, 0 deleted, 0 new).');
    expect(text).not.toContain('\u001b');
  });
});
