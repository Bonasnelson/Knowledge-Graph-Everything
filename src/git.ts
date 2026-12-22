import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export class GitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitError';
  }
}

/** A branch, tag, commit or relative ref such as `origin/main`, `HEAD~3` or `v1.2.0`. Never an option, never a pathspec. */
const SAFE_REF = /^[A-Za-z0-9_][A-Za-z0-9._/~^@{}+-]{0,199}$/;
const MAX_PATHS = 100_000;

/**
 * Files that differ between `ref` and the working tree, including new files git does not track yet, as paths relative to `root`. Runs git with a fixed argument
 * list and no shell. The ref is checked first because git would read a leading dash as an option.
 */
export async function changedSince(root: string, ref: string): Promise<string[]> {
  if (!SAFE_REF.test(ref) || ref.includes('..')) throw new GitError(`"${ref.slice(0, 80)}" does not look like a git ref. Use a branch, tag or commit such as origin/main.`);
  try {
    const opts = { maxBuffer: 64 * 1024 * 1024, windowsHide: true };
    const edited = await run('git', ['-C', root, 'diff', '--name-only', '--no-renames', '--relative', '-z', ref, '--'], opts);
    // `git diff` does not list files git has not seen yet, and a new file is a change too.
    const added = await run('git', ['-C', root, 'ls-files', '--others', '--exclude-standard', '-z', '--'], opts);
    const paths = [...new Set([...edited.stdout.split('\0'), ...added.stdout.split('\0')].filter((p) => p !== ''))];
    if (paths.length > MAX_PATHS) throw new GitError(`More than ${MAX_PATHS} files changed; refusing to list them.`);
    return paths;
  } catch (err) {
    if (err instanceof GitError) throw err;
    const e = err as NodeJS.ErrnoException & { stderr?: string };
    if (e.code === 'ENOENT') throw new GitError('git is not installed or not on the PATH.');
    const why = (e.stderr ?? '').split('\n').find((l) => l.trim() !== '') ?? 'git failed';
    throw new GitError(`git could not compare with ${ref}: ${why.trim().slice(0, 200)}`);
  }
}
