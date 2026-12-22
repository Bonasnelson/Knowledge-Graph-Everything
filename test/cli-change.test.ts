import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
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

describe('kg analyze unused', () => {
  it('lists exported symbols and files nothing depends on, and says when only tests do', async () => {
    const r = await kg('analyze', 'unused', '--root', root);
    expect(r.code).toBe(0);
    // app is exported and nobody imports app.ts; other is imported only by a test; run and load are used by name
    expect(r.out.split('\n').slice(0, 9)).toEqual([
      'Exported symbols nothing depends on (2)',
      '  variable:src/app.ts#app  src/app.ts:2',
      '  variable:src/other.ts#other  src/other.ts:1  [only tests use it]',
      '',
      'Files nothing imports (2)',
      '  file:src/app.ts  src/app.ts:1',
      '  file:src/other.ts  src/other.ts:1  [only tests use it]',
      '',
      expect.stringMatching(/^These have no dependency edge/),
    ]);
  });

  it('gives the same as JSON', async () => {
    const r = JSON.parse((await kg('analyze', 'unused', '--root', root, '--json')).out);
    expect(r.symbols.map((s: { id: string }) => s.id)).toEqual(['variable:src/app.ts#app', 'variable:src/other.ts#other']);
    expect(r.files.map((f: { id: string; reason: string }) => `${f.id} ${f.reason}`)).toEqual(['file:src/app.ts no-dependants', 'file:src/other.ts tests-only']);
  });
});

describe('kg diff', () => {
  let dir: string;
  const w = async (rel: string, content: string) => {
    await mkdir(join(dir, rel, '..'), { recursive: true });
    await writeFile(join(dir, rel), content);
  };
  beforeAll(async () => {
    dir = join(base, 'diffdemo');
    await mkdir(dir);
    await w('package.json', JSON.stringify({ name: 'diffdemo' }));
    await w('kg.config.json', JSON.stringify({ layers: [{ name: 'core', paths: ['src/core/**'], allow: [] }, { name: 'ui', paths: ['src/ui/**'], allow: ['core'] }] }));
    await w('src/core/model.ts', 'export const model = 1;\n');
    await w('src/ui/page.ts', "import { model } from '../core/model';\nexport const page = model;\n");
    expect((await kg('build', dir)).code).toBe(0);
    await copyFile(join(dir, '.kg', 'graph.db'), join(base, 'base.db'));
    // the change: core now imports ui (a layer violation) and ui imports core back (a cycle)
    await w('src/core/model.ts', "import { page } from '../ui/page';\nexport const model = page;\n");
    expect((await kg('build', dir)).code).toBe(0);
  });

  it('lists what the change added, in text', async () => {
    const r = await kg('diff', 'base.db', '--root', dir);
    expect(r.code).toBe(0);
    expect(r.out).toContain('Cycles: +1 -0');
    expect(r.out).toContain('Layer violations: +1 -0');
    expect(r.out).toContain('file:src/core/model.ts -> file:src/ui/page.ts');
  });

  it('exits 2 for a new cycle or layer violation only when asked to', async () => {
    expect((await kg('diff', 'base.db', '--root', dir, '--fail-on', 'cycles')).code).toBe(2);
    expect((await kg('diff', 'base.db', '--root', dir, '--fail-on', 'layers,cycles')).code).toBe(2);
    expect((await kg('diff', 'base.db', '--root', dir, '--fail-on', 'layers')).code).toBe(2);
  });

  it('exits 0 when comparing a graph with itself, even with the gate on', async () => {
    const r = await kg('diff', 'base.db', 'base.db', '--root', dir, '--fail-on', 'cycles,layers');
    expect(r.code).toBe(0);
    expect(r.out).toContain('Cycles: +0 -0');
  });

  it('writes a pull-request comment with --markdown', async () => {
    const r = await kg('diff', 'base.db', '--root', dir, '--markdown');
    expect(r.out).toContain('## Knowledge graph changes');
    expect(r.out).toContain('### New cycles (1)');
    expect(r.out).toContain('### New layer violations (1)');
  });

  it('gates on each finding separately: a violation without a cycle trips layers only', async () => {
    const d = join(base, 'gatedemo');
    const put2 = async (rel: string, content: string) => {
      await mkdir(join(d, rel, '..'), { recursive: true });
      await writeFile(join(d, rel), content);
    };
    await mkdir(d);
    await put2('package.json', JSON.stringify({ name: 'gatedemo' }));
    await put2('kg.config.json', JSON.stringify({ layers: [{ name: 'core', paths: ['src/core/**'], allow: [] }, { name: 'ui', paths: ['src/ui/**'], allow: ['core'] }] }));
    await put2('src/core/model.ts', 'export const model = 1;\n');
    await put2('src/ui/page.ts', 'export const page = 1;\n');
    await kg('build', d);
    await copyFile(join(d, '.kg', 'graph.db'), join(base, 'gate-base.db'));
    await put2('src/core/model.ts', "import { page } from '../ui/page';\nexport const model = page;\n"); // core -> ui, no way back
    await kg('build', d);
    expect((await kg('diff', 'gate-base.db', '--root', d, '--fail-on', 'layers')).code).toBe(2);
    expect((await kg('diff', 'gate-base.db', '--root', d, '--fail-on', 'cycles')).code).toBe(0);
  });

  it('refuses a gate it cannot evaluate, and a missing graph', async () => {
    const bad = await kg('diff', 'base.db', '--root', dir, '--fail-on', 'speed');
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/--fail-on takes cycles and\/or layers/);
    const noLayers = await kg('diff', 'base.db', 'base.db', '--root', root, '--fail-on', 'layers');
    expect(noLayers.err).toMatch(/needs "layers" in kg\.config\.json/);
    const missing = await kg('diff', 'nope.db', '--root', dir);
    expect(missing.code).toBe(1);
    expect(missing.err).toMatch(/No graph found at/);
  });
});
