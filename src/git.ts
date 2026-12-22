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

export interface HistoryCommit {
  /** Lower-cased author email. Used only to count people; callers must not print it. */
  author: string;
  files: string[];
}

export interface HistoryOptions {
  /** Most recent commits to read. Default 1000. */
  max?: number;
}

const MAX_COMMITS = 50_000;

/**
 * The most recent commits (merges left out) with the files each one touched, as paths relative to `root`, newest first.
 * Runs git with a fixed argument list and no shell. A path git has to quote (a quote, a backslash or a line break in the name) is left out.
 */
export async function commitHistory(root: string, opts: HistoryOptions = {}): Promise<HistoryCommit[]> {
  const max = opts.max ?? 1000;
  if (!Number.isInteger(max) || max < 1 || max > MAX_COMMITS) throw new GitError(`The number of commits must be a whole number from 1 to ${MAX_COMMITS}.`);
  try {
    const { stdout } = await run(
      'git',
      ['-C', root, '-c', 'core.quotepath=false', 'log', '--no-merges', '--no-renames', '--name-only', '--relative', `--max-count=${max}`, '--format=%x1e%ae', '--', '.'],
      { maxBuffer: 256 * 1024 * 1024, windowsHide: true },
    );
    return stdout
      .split('\x1e')
      .filter((chunk) => chunk.trim() !== '')
      .map((chunk) => {
        const [author = '', ...lines] = chunk.split('\n');
        return { author: author.trim().toLowerCase(), files: lines.map((l) => l.replace(/\r$/, '')).filter((l) => l !== '' && !l.startsWith('"')) };
      });
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string };
    if (e.code === 'ENOENT') throw new GitError('git is not installed or not on the PATH.');
    const why = (e.stderr ?? '').split('\n').find((l) => l.trim() !== '') ?? 'git failed';
    throw new GitError(`git could not read the history: ${why.trim().slice(0, 200)}`);
  }
}
