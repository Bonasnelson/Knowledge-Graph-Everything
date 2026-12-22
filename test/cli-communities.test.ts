import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../src/cli.js';

let base: string;
let root: string;

async function kg(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const code = await runCli(args, { out: (s) => (out += s), err: (s) => (err += s), cwd: base });
  return { code, out, err };
}
async function put(rel: string, content: string): Promise<void> {
  await mkdir(join(root, rel, '..'), { recursive: true });
  await writeFile(join(root, rel), content);
}

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-comm-'));
  root = join(base, 'demo');
  await mkdir(root);
  await put('package.json', JSON.stringify({ name: 'demo' }));
  await put('src/app.ts', "import { run } from './svc';\nexport const app = run();\n");
  await put('src/svc.ts', "import { load } from './lib';\nexport const run = () => load();\n");
  await put('src/lib.ts', 'export const load = () => 1;\n');
  await put('src/other.ts', 'export const other = 1;\n');
  await put('test/other.test.ts', "import { other } from '../src/other';\nexport const t = other;\n");
  expect((await kg('build', root)).code).toBe(0);
});
afterAll(() => rm(base, { recursive: true, force: true }));

describe('kg analyze communities', () => {
  it('lists the groups with their files, and the files in none', async () => {
    const r = await kg('analyze', 'communities', '--root', root);
    expect(r.code).toBe(0);
    expect(r.out.split('\n')).toEqual([
      '1 group, 3 files (modularity 0); 2 files in no group.',
      '',
      'src  3 files, cohesion 1',
      '  src/app.ts',
      '  src/lib.ts',
      '  src/svc.ts',
      '',
      'No group: package.json, src/other.ts',
      '',
    ]);
  });

  it('counts tests when asked, and cuts a long list with --limit', async () => {
    const r = await kg('analyze', 'communities', '--root', root, '--include-tests', '--limit', '1');
    expect(r.out.split('\n')).toEqual([
      '2 groups, 5 files (modularity 0.44); 1 file in no group.',
      '',
      'src  3 files, cohesion 1',
      '  src/app.ts',
      '  ...and 2 more',
      '',
      'src 2  2 files, cohesion 1',
      '  src/other.ts',
      '  ...and 1 more',
      '',
      'No group: package.json',
      '',
    ]);
  });

  it('gives the same as JSON', async () => {
    const r = JSON.parse((await kg('analyze', 'communities', '--root', root, '--json')).out);
    expect(r.communities.map((c: { name: string; size: number }) => [c.name, c.size])).toEqual([['src', 3]]);
    expect(r.unassigned).toEqual(['file:package.json', 'file:src/other.ts']);
  });

  it('prints a layers block for kg.config.json with --suggest-layers', async () => {
    const r = await kg('analyze', 'communities', '--root', root, '--suggest-layers');
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ layers: [{ name: 'src', paths: ['src/app.ts', 'src/lib.ts', 'src/svc.ts'], allow: [] }] });
  });

  it('asks for a build first, and rejects a bad --limit', async () => {
    expect((await kg('analyze', 'communities', '--root', join(base, 'nothing'))).code).not.toBe(0);
    expect((await kg('analyze', 'communities', '--root', root, '--limit', '0')).code).not.toBe(0);
  });
});
