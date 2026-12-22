import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changedSince, GitError } from '../src/git.js';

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
