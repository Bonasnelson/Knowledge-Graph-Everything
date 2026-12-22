import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../src/cli.js';

let base: string;
let root: string;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(15);
  }
}
async function kg(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const code = await runCli(args, { out: (s) => (out += s), err: (s) => (err += s), cwd: base });
  return { code, out, err };
}
async function put(rel: string, text: string): Promise<void> {
  await mkdir(join(root, rel, '..'), { recursive: true });
  await writeFile(join(root, rel), text);
}
async function entities(): Promise<number> {
  return JSON.parse((await kg('report', '--root', root, '--json')).out).entities;
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-cliwatch-'));
  root = join(base, 'demo');
  await mkdir(root);
  await put('package.json', JSON.stringify({ name: 'demo' }));
  await put('src/a.ts', 'export const a = 1;\n');
});
afterEach(() => rm(base, { recursive: true, force: true }));

/** Runs `kg watch` until the returned stop function is called. */
function startWatch(...args: string[]) {
  const stop = new AbortController();
  const io = { out: '', err: '' };
  const done = runCli(['watch', ...args], { out: (s) => (io.out += s), err: (s) => (io.err += s), cwd: base, signal: stop.signal });
  return { io, done, stop: () => { stop.abort(); return done; } };
}

describe('kg watch', () => {
  it('builds the graph at the start when there is none, then follows edits', async () => {
    const w = startWatch(root, '--debounce', '80');
    await until(() => w.io.out.includes('Updated'));
    const first = await entities();
    expect(first).toBeGreaterThan(0);
    await put('src/b.ts', 'export const b = 2;\nexport function f() { return b; }\n');
    await until(() => (w.io.out.match(/Updated/g) ?? []).length === 2);
    expect(await entities()).toBe(first + 3); // the file, b and f
    expect(w.io.out).toContain('Watching');
    // the full report (with the list of skipped files) is for the first update; later ones are one line
    expect(w.io.out.match(/Files:/g)).toHaveLength(1);
    expect(w.io.out).toMatch(/^Updated: 1 changed, 0 deleted, 0 moved\. \d+ entities, \d+ relationships, \d+ unresolved\.$/m);
    expect(await w.stop()).toBe(0);
    expect(w.io.err).toBe('');
  });

  it('reports a deleted file', async () => {
    const w = startWatch(root, '--debounce', '80');
    await until(() => w.io.out.includes('Updated'));
    const first = await entities();
    await rm(join(root, 'src/a.ts'));
    await until(() => (w.io.out.match(/Updated/g) ?? []).length === 2);
    expect(await entities()).toBe(first - 3); // the file, a, and the src folder, now empty
    expect(w.io.out).toMatch(/1 deleted/);
    await w.stop();
  });

  it('stays quiet when a change leaves the graph as it was', async () => {
    const w = startWatch(root, '--debounce', '80');
    await until(() => w.io.out.includes('Updated'));
    await put('src/a.ts', 'export const a = 1;\n'); // same content
    await sleep(500);
    expect((w.io.out.match(/Updated/g) ?? []).length).toBe(1);
    await w.stop();
  });

  it('keeps a custom database inside the project from re-triggering itself', async () => {
    const db = join(root, 'data', 'my.db');
    const w = startWatch(root, '--debounce', '80', '--db', db);
    await until(() => w.io.out.includes('Updated'));
    // Each update rewrites the file, so a file that never stops changing means the updates feed themselves.
    // A late change event for the files made just before the watch began may cause one more update, so
    // the file may change a few times; it must then be still for a while.
    let last = (await stat(db)).mtimeMs;
    let since = Date.now();
    const end = Date.now() + 6000;
    while (Date.now() - since < 900) {
      expect(Date.now(), 'the database keeps changing').toBeLessThan(end);
      await sleep(100);
      const m = (await stat(db)).mtimeMs;
      if (m !== last) {
        last = m;
        since = Date.now();
      }
    }
    await w.stop();
  });

  it('waits for --debounce after the last change before it updates', async () => {
    const w = startWatch(root, '--debounce', '700');
    await until(() => w.io.out.includes('Updated'));
    await put('src/b.ts', 'export const b = 2;\n');
    await sleep(300);
    expect((w.io.out.match(/Updated/g) ?? []).length).toBe(1);
    await until(() => (w.io.out.match(/Updated/g) ?? []).length === 2);
    await w.stop();
  });

  it('shows a failed update on the error stream, without a stack trace, and keeps watching', async () => {
    await mkdir(join(root, '.kg', 'graph.db'), { recursive: true }); // a folder where the database should be
    const w = startWatch(root, '--debounce', '80');
    await until(() => w.io.err.includes('Update failed'));
    expect(w.io.err).not.toMatch(/\n\s+at /);
    expect(w.io.out).not.toContain('Updated');
    expect(w.io.out).toContain('Watching');
    const before = w.io.err.split('Update failed').length;
    await put('src/c.ts', 'export const c = 3;\n');
    await until(() => w.io.err.split('Update failed').length > before); // it tried again
    expect(await w.stop()).toBe(0);
  });

  it('refuses a folder that does not exist', async () => {
    const r = await kg('watch', join(base, 'missing'));
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/does not exist|not a folder/);
  });

  it('refuses a bad --debounce', async () => {
    for (const bad of ['0', '-5', 'abc', '1.5', '999999']) {
      const r = await kg('watch', root, '--debounce', bad);
      expect(r.code, bad).toBe(1);
      expect(r.err, bad).toMatch(/--debounce/);
    }
  });
});
