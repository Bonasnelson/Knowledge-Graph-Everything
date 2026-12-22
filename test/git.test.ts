import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changedSince, commitHistory, GitError } from '../src/git.js';

// A throwaway repository with its own committer, so the test never depends on or touches anyone's git settings.
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' });

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'kg-git-'));
  git(dir, 'init', '-q');
  mkdirSync(join(dir, 'pkg', 'src'), { recursive: true });
  writeFileSync(join(dir, 'pkg', 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'pkg', 'src', 'b.ts'), 'export const b = 1;\n');
  writeFileSync(join(dir, 'outside.ts'), 'export const o = 1;\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'one');
  git(dir, 'tag', 'base');
  writeFileSync(join(dir, 'pkg', 'src', 'a.ts'), 'export const a = 2;\n');
  writeFileSync(join(dir, 'outside.ts'), 'export const o = 2;\n');
  rmSync(join(dir, 'pkg', 'src', 'b.ts'));
  writeFileSync(join(dir, 'pkg', 'src', 'new.ts'), 'export const n = 1;\n'); // not added to git
  writeFileSync(join(dir, '.gitignore'), 'ignored.ts\n');
  writeFileSync(join(dir, 'pkg', 'src', 'ignored.ts'), 'x\n');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('changedSince', () => {
  it('lists edited, deleted and new files, but not ignored ones, relative to the project folder, and skips files outside it', async () => {
    expect((await changedSince(join(dir, 'pkg'), 'base')).sort()).toEqual(['src/a.ts', 'src/b.ts', 'src/new.ts']);
  });

  it('lists paths relative to the repository when the project is the repository', async () => {
    expect((await changedSince(dir, 'base')).sort()).toEqual(['.gitignore', 'outside.ts', 'pkg/src/a.ts', 'pkg/src/b.ts', 'pkg/src/new.ts']);
  });

  it('refuses a ref that git would read as an option or a range', async () => {
    await expect(changedSince(dir, '--output=x.txt')).rejects.toThrow(GitError);
    await expect(changedSince(dir, 'base..HEAD')).rejects.toThrow(/does not look like a git ref/);
    await expect(changedSince(dir, '')).rejects.toThrow(GitError);
  });

  it('says so plainly when the ref does not exist', async () => {
    await expect(changedSince(dir, 'no-such-ref')).rejects.toThrow(/could not compare with no-such-ref/);
  });
});

describe('commitHistory', () => {
  let repo: string;
  // Each call gets a later time, so the order of commits made within one second is not left to chance.
  let tick = 0;
  const as = (email: string, ...args: string[]) => {
    const when = `2020-01-01T00:${String(Math.floor(++tick / 60)).padStart(2, '0')}:${String(tick % 60).padStart(2, '0')}Z`;
    return execFileSync('git', ['-c', 'user.name=Test', '-c', `user.email=${email}`, '-c', 'commit.gpgsign=false', ...args], {
      cwd: repo, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
    });
  };
  const put = (rel: string, text: string) => {
    mkdirSync(join(repo, rel, '..'), { recursive: true });
    writeFileSync(join(repo, rel), text);
  };
  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'kg-hist-'));
    as('x@example.invalid', 'init', '-q', '-b', 'main');
    put('pkg/a.ts', '1\n');
    put('pkg/b.ts', '1\n');
    put('top.ts', '1\n');
    as('One@Example.invalid', 'add', '.');
    as('One@Example.invalid', 'commit', '-q', '-m', 'first');
    put('pkg/a.ts', '2\n');
    as('two@example.invalid', 'commit', '-q', '-a', '-m', 'second');
    put('pkg/a.ts', '3\n');
    put('pkg/é ü.ts', '1\n');
    as('two@example.invalid', 'add', '.');
    as('two@example.invalid', 'commit', '-q', '-m', 'third');
    as('x@example.invalid', 'checkout', '-q', '-b', 'side');
    put('side.ts', '1\n');
    as('x@example.invalid', 'add', '.');
    as('x@example.invalid', 'commit', '-q', '-m', 'side work');
    as('x@example.invalid', 'checkout', '-q', 'main');
    // A merge that also changes a file, so history simplification does not hide it.
    as('x@example.invalid', 'merge', '-q', '--no-ff', '--no-commit', 'side');
    put('merged.ts', '1\n');
    as('x@example.invalid', 'add', '.');
    as('x@example.invalid', 'commit', '-q', '-m', 'merge side');
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it('lists commits newest first with their files and a lower-cased author, and leaves merges out', async () => {
    expect(await commitHistory(repo)).toEqual([
      { author: 'x@example.invalid', files: ['side.ts'] },
      { author: 'two@example.invalid', files: ['pkg/a.ts', 'pkg/é ü.ts'] },
      { author: 'two@example.invalid', files: ['pkg/a.ts'] },
      { author: 'one@example.invalid', files: ['pkg/a.ts', 'pkg/b.ts', 'top.ts'] },
    ]);
  });

  it('stops at the number asked for', async () => {
    expect((await commitHistory(repo, { max: 2 })).map((c) => c.files)).toEqual([['side.ts'], ['pkg/a.ts', 'pkg/é ü.ts']]);
  });

  it('gives paths relative to the project folder and skips files outside it', async () => {
    expect(await commitHistory(join(repo, 'pkg'))).toEqual([
      { author: 'two@example.invalid', files: ['a.ts', 'é ü.ts'] },
      { author: 'two@example.invalid', files: ['a.ts'] },
      { author: 'one@example.invalid', files: ['a.ts', 'b.ts'] },
    ]);
  });

  it('refuses a count that is not a whole number from 1 to 50000, and a folder that is not a repository', async () => {
    for (const max of [0, -1, 1.5, 50_001, Number.NaN]) await expect(commitHistory(repo, { max }), String(max)).rejects.toThrow(GitError);
    const plain = mkdtempSync(join(tmpdir(), 'kg-nogit-'));
    try {
      await expect(commitHistory(plain)).rejects.toThrow(/git/);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});

