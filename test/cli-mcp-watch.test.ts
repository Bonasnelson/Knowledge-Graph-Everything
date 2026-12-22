import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { runCli } from '../src/cli.js';

let base: string;
let root: string;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function put(rel: string, text: string): Promise<void> {
  await mkdir(join(root, rel, '..'), { recursive: true });
  await writeFile(join(root, rel), text);
}
async function search(c: Client, query: string): Promise<string> {
  const r = (await c.callTool({ name: 'search', arguments: { query } })) as { content: { text: string }[] };
  return r.content[0]!.text;
}
/** Asks again until the answer contains `text`: the update that follows an edit is asynchronous. */
async function eventually(c: Client, query: string, text: string, ms = 8000): Promise<string> {
  const end = Date.now() + ms;
  for (;;) {
    const a = await search(c, query);
    if (a.includes(text) || Date.now() > end) return a;
    await sleep(40);
  }
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-mcpwatch-'));
  root = join(base, 'demo');
  await mkdir(root);
  await put('package.json', JSON.stringify({ name: 'demo' }));
  await put('src/a.ts', 'export const alpha = 1;\n');
  expect(await runCli(['build', root], { out: () => {}, err: () => {}, cwd: base })).toBe(0);
});
afterEach(() => rm(base, { recursive: true, force: true }));

/** Runs `kg mcp --watch` on an in-memory transport and connects a client to it. */
async function start(...args: string[]) {
  const [server, clientSide] = InMemoryTransport.createLinkedPair();
  const stop = new AbortController();
  const io = { out: '', err: '' };
  const done = runCli(['mcp', root, '--watch', ...args], {
    out: (s) => (io.out += s),
    err: (s) => (io.err += s),
    cwd: base,
    signal: stop.signal,
    mcpTransport: server,
  });
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  return { client, io, done, stop };
}

describe('kg mcp --watch', () => {
  it('answers from the graph as it is after an edit, with no other process running', async () => {
    // Bug it catches: the server keeps answering from the graph as it was when it started.
    const s = await start();
    expect(await search(s.client, 'alpha')).toContain('alpha');
    expect(await search(s.client, 'beta')).not.toContain('beta');
    await put('src/b.ts', 'export function beta() { return 2; }\n');
    expect(await eventually(s.client, 'beta', 'beta')).toContain('beta');
    s.stop.abort();
    expect(await s.done).toBe(0);
  });

  it('catches up at the start with edits made since the last build', async () => {
    // Bug it catches: watching only later changes, so a file saved before the server started stays unseen.
    await put('src/early.ts', 'export const gamma = 3;\n');
    const s = await start();
    expect(await eventually(s.client, 'gamma', 'gamma')).toContain('gamma');
    s.stop.abort();
    await s.done;
  });

  it('ends when the client disconnects, so no watcher is left running', async () => {
    // Bug it catches: a live file watcher keeps the process alive after the client has gone.
    const s = await start();
    await search(s.client, 'alpha');
    await s.client.close();
    expect(await Promise.race([s.done, sleep(5000).then(() => 'hung')])).toBe(0);
  });

  it('writes nothing to the output stream, which belongs to the protocol', async () => {
    // Bug it catches: "Watching ..." or an update line printed on stdout, which corrupts the protocol for a real client.
    const s = await start();
    await put('src/c.ts', 'export const delta = 4;\n');
    await eventually(s.client, 'delta', 'delta');
    s.stop.abort();
    await s.done;
    expect(s.io.out).toBe('');
  });

  it('keeps serving when an update fails, and says so on the error stream', async () => {
    // Bug it catches: one failed update takes the server down.
    const s = await start();
    await search(s.client, 'alpha');
    const db = join(root, '.kg', 'graph.db');
    // A folder where the database should be: the next update cannot work. An update that is still finishing
    // may write the file again between the two calls, so repeat until the folder is in place.
    for (let i = 0; ; i++) {
      await rm(db, { recursive: true, force: true });
      try {
        await mkdir(db);
        break;
      } catch (e) {
        if (i > 50) throw e;
        await sleep(30);
      }
    }
    await put('src/d.ts', 'export const epsilon = 5;\n');
    const end = Date.now() + 8000;
    while (!s.io.err.includes('Update failed') && Date.now() < end) await sleep(40);
    expect(s.io.err).toContain('Update failed');
    // The server still answers: the tool reports the trouble instead of the connection dropping.
    const r = (await s.client.callTool({ name: 'search', arguments: { query: 'alpha' } })) as { isError?: boolean };
    expect(r.isError).toBe(true);
    s.stop.abort();
    expect(await s.done).toBe(0);
  });

  it('refuses a bad --debounce', async () => {
    let err = '';
    const code = await runCli(['mcp', root, '--watch', '--debounce', '5'], { out: () => {}, err: (s) => (err += s), cwd: base });
    expect(code).toBe(1);
    expect(err).toContain('--debounce');
  });

  it('still refuses when there is no graph', async () => {
    await rm(join(root, '.kg'), { recursive: true, force: true });
    let err = '';
    const code = await runCli(['mcp', root, '--watch'], { out: () => {}, err: (s) => (err += s), cwd: base });
    expect(code).toBe(1);
    expect(err).toContain('No graph found');
  });
});
