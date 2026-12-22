import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watchProject } from '../src/watch.js';

let root: string;
let stop: AbortController;
const running: Promise<void>[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'kg-watch-'));
  stop = new AbortController();
});
afterEach(async () => {
  stop.abort();
  await Promise.allSettled(running.splice(0));
  await rm(root, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(10);
  }
}
async function put(rel: string, text: string): Promise<void> {
  await mkdir(join(root, rel, '..'), { recursive: true });
  await writeFile(join(root, rel), text);
}

/** Starts a watcher whose update only counts its calls. */
function start(extra: Partial<Parameters<typeof watchProject>[0]> = {}) {
  const calls = { n: 0, active: 0, maxActive: 0 };
  const errors: unknown[] = [];
  const update = async () => {
    calls.n++;
    calls.active++;
    calls.maxActive = Math.max(calls.maxActive, calls.active);
    await sleep(0);
    calls.active--;
  };
  const done = watchProject({ root, update, onError: (e) => errors.push(e), debounceMs: 80, signal: stop.signal, ...extra });
  running.push(done);
  return { calls, errors, done };
}

describe('watchProject', () => {
  it('updates once at the start, so the graph is fresh before the first edit', async () => {
    const w = start();
    await until(() => w.calls.n === 1);
    await sleep(300);
    expect(w.calls.n).toBe(1);
  });

  it('updates after a file changes', async () => {
    const w = start();
    await until(() => w.calls.n === 1);
    await put('src/a.ts', 'export const a = 1;\n');
    await until(() => w.calls.n === 2);
  });

  it('sees a change in a folder created after the watch began', async () => {
    const w = start();
    await until(() => w.calls.n === 1);
    await put('later/deep/b.ts', 'export const b = 1;\n');
    await until(() => w.calls.n === 2);
  });

  it('runs one update for a burst of writes, not one per write', async () => {
    const w = start();
    await until(() => w.calls.n === 1);
    for (let i = 0; i < 8; i++) await put(`src/f${i}.ts`, `export const v = ${i};\n`);
    await until(() => w.calls.n >= 2);
    await sleep(400);
    expect(w.calls.n).toBe(2);
  });

  it('ignores .kg, .git and node_modules, which an update or an install writes itself', async () => {
    const w = start();
    await until(() => w.calls.n === 1);
    await put('.kg/graph.db', 'x');
    await put('.git/index', 'x');
    await put('node_modules/pkg/index.js', 'x');
    await sleep(400);
    expect(w.calls.n).toBe(1);
  });

  it('ignores extra paths, such as a database kept inside the project', async () => {
    const w = start({ ignore: ['data/graph.db', 'data/lock'] });
    await until(() => w.calls.n === 1);
    await put('data/graph.db', 'x');
    await put('data/graph.db-journal', 'x');
    await put('data/lock/owner', 'x'); // a folder inside an ignored path
    await sleep(400);
    expect(w.calls.n).toBe(1);
    await put('data/other.txt', 'x');
    await until(() => w.calls.n === 2);
    await put('data/graph.dbx', 'x'); // a different name that merely starts the same
    await until(() => w.calls.n === 3);
  });

  it('never runs two updates at once, and runs one more for a change made meanwhile', async () => {
    const calls = { n: 0, active: 0, maxActive: 0 };
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const update = async () => {
      calls.n++;
      calls.active++;
      calls.maxActive = Math.max(calls.maxActive, calls.active);
      if (calls.n === 2) await gate;
      calls.active--;
    };
    running.push(watchProject({ root, update, onError: () => {}, debounceMs: 40, signal: stop.signal }));
    await until(() => calls.n === 1);
    await put('a.ts', '1');
    await until(() => calls.n === 2); // now blocked on the gate
    await put('b.ts', '2');
    await sleep(300); // long past the debounce
    expect(calls.n).toBe(2);
    release();
    await until(() => calls.n === 3);
    await sleep(300);
    expect(calls.n).toBe(3);
    expect(calls.maxActive).toBe(1);
  });

  it('reports a failed update and keeps watching', async () => {
    let n = 0;
    const errors: unknown[] = [];
    const update = async () => {
      n++;
      if (n === 2) throw new Error('boom');
    };
    running.push(watchProject({ root, update, onError: (e) => errors.push(e), debounceMs: 40, signal: stop.signal }));
    await until(() => n === 1);
    await put('a.ts', '1');
    await until(() => errors.length === 1);
    expect((errors[0] as Error).message).toBe('boom');
    await put('b.ts', '2');
    await until(() => n === 3);
  });

  it('reports a failure of the first update and keeps watching', async () => {
    let n = 0;
    const errors: unknown[] = [];
    const update = async () => {
      n++;
      if (n === 1) throw new Error('first');
    };
    running.push(watchProject({ root, update, onError: (e) => errors.push(e), debounceMs: 40, signal: stop.signal }));
    await until(() => errors.length === 1);
    await put('a.ts', '1');
    await until(() => n === 2);
  });

  it('stops on abort: resolves, waits for a running update, and ignores later changes', async () => {
    let n = 0;
    let finished = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const update = async () => {
      n++;
      if (n === 2) {
        await gate;
        finished = true;
      }
    };
    const done = watchProject({ root, update, onError: () => {}, debounceMs: 40, signal: stop.signal });
    running.push(done);
    await until(() => n === 1);
    await put('a.ts', '1');
    await until(() => n === 2);
    stop.abort();
    let resolved = false;
    void done.then(() => (resolved = true));
    await sleep(200);
    expect(resolved).toBe(false); // the update is still running
    release();
    await done;
    expect(finished).toBe(true);
    await put('b.ts', '2');
    await sleep(300);
    expect(n).toBe(2);
  });

  it('does not even start when already aborted', async () => {
    stop.abort();
    let n = 0;
    await watchProject({ root, update: async () => void n++, onError: () => {}, signal: stop.signal });
    expect(n).toBe(0);
  });

  it('rejects when the folder does not exist', async () => {
    await expect(watchProject({ root: join(root, 'missing'), update: async () => {}, onError: () => {} })).rejects.toThrow();
  });
});
