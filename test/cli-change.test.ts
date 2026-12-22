import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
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
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe' });

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-change-'));
  root = join(base, 'demo');
  await mkdir(root);
  await put('package.json', JSON.stringify({ name: 'demo' }));
  await put('.gitignore', '.kg\n');
  await put('src/app.ts', "import { run } from './svc';\nexport const app = run();\n");
  await put('src/svc.ts', "import { load } from './lib';\nexport const run = () => load();\n");
  await put('src/lib.ts', 'export const load = () => 1;\n');
  await put('src/other.ts', 'export const other = 1;\n');
  await put('test/lib.test.ts', "import { load } from '../src/lib';\nexport const t = load;\n");
  await put('test/other.test.ts', "import { other } from '../src/other';\nexport const t = other;\n");
  git('init', '-q');
  git('add', '.');
  git('commit', '-q', '-m', 'one');
  git('tag', 'base');
  await put('src/lib.ts', 'export const load = () => 2;\n'); // the change under test
  const built = await kg('build', root);
  if (built.code !== 0) throw new Error(built.err);
});
afterAll(() => rm(base, { recursive: true, force: true }));

describe('kg path', () => {
  it('prints each step with its line, and the lowest confidence', async () => {
    const r = await kg('path', 'src/app.ts', 'src/lib.ts', '--root', root);
    expect(r.code).toBe(0);
    expect(r.out.split('\n').filter((l) => l !== '')).toEqual([
      expect.stringMatching(/^file:src\/app\.ts -> file:src\/svc\.ts {2}\(imports, src\/app\.ts:1, confidence 1\)/),
      expect.stringMatching(/^file:src\/svc\.ts -> file:src\/lib\.ts {2}\(imports, src\/svc\.ts:1, confidence 1\)/),
      '2 steps, lowest confidence 1',
    ]);
  });

  it('says there is no path, and exits 0, because that is an answer', async () => {
    const r = await kg('path', 'src/lib.ts', 'src/app.ts', '--root', root);
    expect(r).toMatchObject({ code: 0, out: 'No dependency path from src/lib.ts to src/app.ts.\n' });
  });

  it('gives the steps as JSON', async () => {
    const r = await kg('path', 'src/app.ts', 'src/svc.ts', '--root', root, '--json');
    expect(JSON.parse(r.out).steps.map((s: { from: string; to: string }) => `${s.from}>${s.to}`)).toEqual(['file:src/app.ts>file:src/svc.ts']);
  });

  it('refuses an unknown entity', async () => {
    const r = await kg('path', 'src/nope.ts', 'src/lib.ts', '--root', root);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/No entity matches "src\/nope\.ts"/);
  });
});

describe('kg changed', () => {
  it('lists what a git change reaches and only the tests that reach it', async () => {
    const r = await kg('changed', '--since', 'base', '--root', root, '--json');
    const report = JSON.parse(r.out);
    expect(report.changed).toEqual(['file:src/lib.ts']);
    expect(report.affected.map((a: { id: string; depth: number }) => `${a.id} ${a.depth}`)).toEqual(['file:src/svc.ts 1', 'file:test/lib.test.ts 1', 'file:src/app.ts 2']);
    expect(report.tests).toEqual([{ id: 'file:test/lib.test.ts', reason: 'affected' }]);
  });

  it('takes files given on the command line', async () => {
    const r = await kg('changed', 'src/other.ts', 'gone.ts', '--root', root);
    expect(r.out).toBe(
      ['1 changed file in the graph.', 'Depend on them (1)', '  1  file:test/other.test.ts', 'Tests to run (1)', '  file:test/other.test.ts  (affected)', 'Not in the graph (1)', '  gone.ts'].join('\n') + '\n',
    );
  });

  it('asks what changed instead of guessing', async () => {
    const r = await kg('changed', '--root', root);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/Say what changed/);
  });

  it('rejects a ref that git would read as an option, without running git', async () => {
    const r = await kg('changed', '--since=--output=x', '--root', root);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/does not look like a git ref/);
  });
});
