import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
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
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe' });
async function put(rel: string, content: string): Promise<void> {
  await mkdir(join(root, rel, '..'), { recursive: true });
  await writeFile(join(root, rel), content);
}
const commit = async (message: string, files: Record<string, string>) => {
  for (const [rel, text] of Object.entries(files)) await put(rel, text);
  git('add', '.');
  git('commit', '-q', '-m', message);
};

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-hist-cli-'));
  root = join(base, 'demo');
  await mkdir(root);
  git('init', '-q');
  await commit('one', {
    '.gitignore': '.kg\n',
    'package.json': JSON.stringify({ name: 'demo' }),
    'src/a.ts': 'export const a = 1;\n',
    'src/b.ts': "import { a } from './a';\nexport const b = a;\n",
    'src/c.ts': 'export const c = 1;\n',
    'src/d.ts': 'export const d = 1;\n',
  });
  await commit('two', { 'src/a.ts': 'export const a = 2;\n', 'src/b.ts': "import { a } from './a';\nexport const b = a + 1;\n" });
  await commit('three', { 'src/a.ts': 'export const a = 3;\n', 'src/b.ts': "import { a } from './a';\nexport const b = a + 2;\n" });
  await commit('four', { 'src/c.ts': 'export const c = 2;\n', 'src/d.ts': 'export const d = 2;\n' });
  await commit('five', { 'src/c.ts': 'export const c = 3;\n', 'src/d.ts': 'export const d = 3;\n' });
  expect((await kg('build', root)).code).toBe(0);
});
afterAll(() => rm(base, { recursive: true, force: true }));

describe('kg analyze hotspots', () => {
  it('ranks files by commits times dependants, and shows how it got there', async () => {
    const r = await kg('analyze', 'hotspots', '--root', root, '--top', '4');
    expect(r.code).toBe(0);
    // a: 3 commits x (1 + 1 dependant) = 6; b, c, d: 3 x 1; package.json: 1 commit
    expect(r.out.split('\n')).toEqual([
      'Read 5 commits (0 left out as too large). Files that change often and that others depend on come first.',
      '6  src/a.ts  commits 3, authors 1, dependants 1',
      '3  src/b.ts  commits 3, authors 1, dependants 0',
      '3  src/c.ts  commits 3, authors 1, dependants 0',
      '3  src/d.ts  commits 3, authors 1, dependants 0',
      '',
    ]);
  });

  it('reads only the commits asked for', async () => {
    const r = await kg('analyze', 'hotspots', '--root', root, '--commits', '2', '--top', '2');
    // the last two commits touch c and d only
    expect(r.out.split('\n').slice(0, 3)).toEqual([
      'Read 2 commits (0 left out as too large). Files that change often and that others depend on come first.',
      '2  src/c.ts  commits 2, authors 1, dependants 0',
      '2  src/d.ts  commits 2, authors 1, dependants 0',
    ]);
  });

  it('gives the report as JSON without any author', async () => {
    const r = await kg('analyze', 'hotspots', '--root', root, '--json');
    const data = JSON.parse(r.out);
    expect(data.hotspots[0]).toEqual({ id: 'file:src/a.ts', commits: 3, authors: 1, dependants: 1, score: 6 });
    expect(r.out).not.toMatch(/example\.invalid/);
  });

  it('rejects a bad count and a folder that is not a repository', async () => {
    expect((await kg('analyze', 'hotspots', '--root', root, '--commits', '0')).code).not.toBe(0);
    const plain = join(base, 'plain');
    await mkdir(plain);
    await writeFile(join(plain, 'x.ts'), 'export const x = 1;\n');
    expect((await kg('build', plain)).code).toBe(0);
    const r = await kg('analyze', 'hotspots', '--root', plain);
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/git/);
  });
});

describe('kg analyze cochange', () => {
  it('lists the files that change together and says whether the code links them', async () => {
    const r = await kg('analyze', 'cochange', '--root', root);
    expect(r.code).toBe(0);
    expect(r.out.split('\n')).toEqual([
      'Read 5 commits (0 left out as too large). Pairs changed together in at least 3 commits, most alike first.',
      '1  3 together  src/a.ts  src/b.ts  (linked)',
      '1  3 together  src/c.ts  src/d.ts  (no dependency)',
      '',
    ]);
  });

  it('leaves out commits that touch more files than --max-files, and cuts the list with --top', async () => {
    // every commit touches at least two source files, so none is left to count
    const none = await kg('analyze', 'cochange', '--root', root, '--max-files', '1');
    expect(none.out.split('\n')).toEqual(['Read 5 commits (5 left out as too large). Pairs changed together in at least 3 commits, most alike first.', 'No pair of files changed together often enough.', '']);
    const one = await kg('analyze', 'cochange', '--root', root, '--top', '1');
    expect(one.out.split('\n')).toEqual([expect.stringMatching(/^Read 5/), '1  3 together  src/a.ts  src/b.ts  (linked)', '']);
  });

  it('keeps only the pairs with no dependency when asked, and takes the threshold', async () => {
    const hidden = await kg('analyze', 'cochange', '--root', root, '--hidden');
    expect(hidden.out.split('\n').slice(1, 3)).toEqual(['1  3 together  src/c.ts  src/d.ts  (no dependency)', '']);
    const strict = await kg('analyze', 'cochange', '--root', root, '--min-together', '4');
    expect(strict.out).toContain('No pair of files changed together often enough.');
  });
});

describe('kg export html --history', () => {
  const page = async (...extra: string[]) => {
    const out = join(base, `html-${extra.length}`);
    const r = await kg('export', 'html', '--root', root, '--out', out, '--force', ...extra);
    expect(r.code).toBe(0);
    const html = await readFile(join(out, 'graph.html'), 'utf8');
    return { html, data: JSON.parse(/<script id="kg-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html)![1]!) };
  };

  it('sizes the files that change most where much depends on them, with counts and no author', async () => {
    const { html, data } = await page('--history');
    expect(data.history).toEqual({ commits: 5, skipped: 0 });
    const a = data.nodes.find((n: { id: string }) => n.id === 'file:src/a.ts');
    // The same numbers "kg analyze hotspots" gives: 3 commits x (1 + 1 dependant).
    expect(a.risk).toEqual({ commits: 3, dependants: 1, score: 6 });
    expect(html).not.toMatch(/example\.invalid/);
  });

  it('reads only the commits asked for', async () => {
    const { data } = await page('--history', '--commits', '2');
    expect(data.history).toEqual({ commits: 2, skipped: 0 });
    expect(data.nodes.find((n: { id: string }) => n.id === 'file:src/a.ts').risk).toBeUndefined();
  });

  it('adds nothing about history without the flag', async () => {
    const { data } = await page();
    expect(data.history).toBeUndefined();
    expect(data.nodes.some((n: { risk?: unknown }) => n.risk !== undefined)).toBe(false);
  });

  it('refuses the flag for another format, and a folder that is not a repository', async () => {
    const r = await kg('export', 'mermaid', '--root', root, '--out', join(base, 'm'), '--history');
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/html format only/);
    const plain = join(base, 'plain');
    const p = await kg('export', 'html', '--root', plain, '--out', join(base, 'p'), '--history');
    expect(p.code).not.toBe(0);
    expect(p.err).toMatch(/git/);
  });
});
