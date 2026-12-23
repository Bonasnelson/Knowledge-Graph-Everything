import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { createHash } from 'node:crypto';
import { scan } from '../src/scan.js';
import { resolveConfig } from '../src/config.js';

let root: string;
let outside: string;

async function put(rel: string, content: string | Buffer): Promise<void> {
  const p = join(root, rel);
  await mkdir(join(p, '..'), { recursive: true });
  await writeFile(p, content);
}

beforeEach(async () => {
  const base = await mkdtemp(join(tmpdir(), 'kg-scan-'));
  root = join(base, 'repo');
  outside = join(base, 'outside');
  await mkdir(root);
  await mkdir(outside);
});
afterEach(async () => {
  await rm(join(root, '..'), { recursive: true, force: true });
});

const run = (user = {}, opts = {}) => scan(resolveConfig(root, user), opts);

describe('scan', () => {
  it('returns supported files sorted, with language, sha256 hash and content', async () => {
    await put('src/b.ts', 'export const b = 1;\n');
    await put('src/a.js', 'module.exports = 1;\n');
    await put('README.md', '# Hi\n');
    await put('package.json', '{}');
    await put('ci.yml', 'a: 1\n');
    const r = await run();
    expect(r.files.map((f) => f.path)).toEqual(['README.md', 'ci.yml', 'package.json', 'src/a.js', 'src/b.ts']);
    const b = r.files.find((f) => f.path === 'src/b.ts')!;
    expect(b.language).toBe('typescript');
    expect(b.hash).toBe(createHash('sha256').update('export const b = 1;\n').digest('hex'));
    expect(b.content).toBe('export const b = 1;\n');
    expect(b.size).toBe(20);
  });

  it('never opens secret files and reports them as skipped', async () => {
    const secretValue = ['tok', 'en-', 'value-', String(Date.now())].join('');
    await put('.env', `API=${secretValue}\n`);
    await put('config/.env.production', `X=${secretValue}\n`);
    await put('keys/server.pem', secretValue);
    await put('secrets/a.json', `{"k":"${secretValue}"}`);
    await put('ok.ts', 'export {};\n');
    const opened: string[] = [];
    const r = await run({}, { onOpen: (p: string) => opened.push(p) });
    expect(opened).toEqual(['ok.ts']);
    expect(r.files.map((f) => f.path)).toEqual(['ok.ts']);
    const denied = r.skipped.filter((s) => s.reason === 'secret-deny-list').map((s) => s.path).sort();
    expect(denied).toEqual(['.env', 'config/.env.production', 'keys/server.pem', 'secrets/a.json']);
    expect(JSON.stringify(r)).not.toContain(secretValue);
  });

  it('repo config cannot remove the deny-list', async () => {
    await put('.env', 'A=1\n');
    const r = await run({ exclude: [], denyList: [], allow: ['.env'] });
    expect(r.files).toEqual([]);
    expect(r.skipped.map((s) => s.reason)).toContain('secret-deny-list');
  });

  it('does not follow a directory link to outside the root', async () => {
    await put('../outside/leak.ts', 'export const leaked = 1;\n');
    await symlink(outside, join(root, 'linked'), 'junction');
    await put('real.ts', 'export {};\n');
    const r = await run();
    expect(r.files.map((f) => f.path)).toEqual(['real.ts']);
    expect(r.skipped).toContainEqual({ path: 'linked', reason: 'symlink' });
  });

  it('does not follow a file symlink', async () => {
    await put('../outside/t.ts', 'export {};\n');
    try {
      await symlink(join(outside, 't.ts'), join(root, 'l.ts'), 'file');
    } catch {
      return; // creating file symlinks needs privileges on some Windows setups
    }
    const r = await run();
    expect(r.files).toEqual([]);
    expect(r.skipped).toContainEqual({ path: 'l.ts', reason: 'symlink' });
  });

  it('skips oversize, binary and very long-line files with a reason', async () => {
    await put('big.ts', 'x'.repeat(2000));
    await put('bin.ts', Buffer.concat([Buffer.from('export {};'), Buffer.from([0, 1, 2])]));
    await put('long.ts', 'a'.repeat(10_001));
    await put('fine.ts', 'export {};\n');
    const r = await run({ limits: { maxFileBytes: 1000 } });
    expect(r.files.map((f) => f.path)).toEqual(['fine.ts']);
    const reasons = Object.fromEntries(r.skipped.map((s) => [s.path, s.reason]));
    expect(reasons['big.ts']).toBe('too-large');
    expect(reasons['bin.ts']).toBe('binary');
    expect(reasons['long.ts']).toBe('too-large'); // 10,001 bytes also exceeds the 1000 limit
  });

  it('skips a long-line file that is under the size limit', async () => {
    await put('long.ts', 'a'.repeat(10_001));
    const r = await run();
    expect(r.files).toEqual([]);
    expect(r.skipped).toContainEqual({ path: 'long.ts', reason: 'long-line' });
  });

  it('honours .gitignore, nested .gitignore and the default excludes', async () => {
    await put('.gitignore', 'ignored.ts\nbuild-out/\n');
    await put('ignored.ts', 'export {};\n');
    await put('build-out/x.ts', 'export {};\n');
    await put('pkg/.gitignore', 'local.ts\n');
    await put('pkg/local.ts', 'export {};\n');
    await put('pkg/keep.ts', 'export {};\n');
    await put('node_modules/dep/index.js', 'x\n');
    await put('.kg/graph.json', '{}');
    await put('.git/config', 'x');
    const r = await run();
    expect(r.files.map((f) => f.path)).toEqual(['pkg/keep.ts']);
  });

  it('reports unsupported files without reading them', async () => {
    await put('main.zig', 'fn main() {}\n');
    await put('a.ts', 'export {};\n');
    const opened: string[] = [];
    const r = await run({}, { onOpen: (p: string) => opened.push(p) });
    expect(opened).toEqual(['a.ts']);
    expect(r.skipped).toContainEqual({ path: 'main.zig', reason: 'unsupported' });
  });

  it('reads Go sources and go.mod, and nothing else named like them', async () => {
    await put('main.go', 'package main\n');
    await put('sub/go.mod', 'module m\n');
    await put('go.sum', 'x v1 h1:y\n');
    const r = await run({});
    expect(r.files.map((f) => [f.path, f.language])).toEqual([['main.go', 'go'], ['sub/go.mod', 'gomod']]);
    expect(r.skipped).toContainEqual({ path: 'go.sum', reason: 'unsupported' });
  });

  it('stops at maxFiles and says so', async () => {
    for (const n of ['a', 'b', 'c', 'd']) await put(`${n}.ts`, 'export {};\n');
    const r = await run({ limits: { maxFiles: 2 } });
    expect(r.files.map((f) => f.path)).toEqual(['a.ts', 'b.ts']);
    expect(r.truncated).toBe(true);
  });

  it('refuses a filesystem root or home directory unless allowed', async () => {
    const home = (await import('node:os')).homedir();
    await expect(scan(resolveConfig(home))).rejects.toThrow(/refus/i);
    await expect(scan(resolveConfig(parse(root).root))).rejects.toThrow(/refus/i);
  });
});
