import { watch, type FSWatcher } from 'node:fs';
import { isAbsolute, relative } from 'node:path';

/** Folders whose changes never matter: an update writes `.kg` itself, and an install or a commit touches the others in bulk. */
const ALWAYS_IGNORED = new Set(['.git', '.kg', 'node_modules']);

export interface WatchOptions {
  root: string;
  /** Brings the graph up to date. Called once at the start and again after changes. */
  update(): Promise<void>;
  /** Called when `update` throws. Watching goes on, because a half-saved file usually fixes itself with the next save. */
  onError(error: unknown): void;
  /** How long changes must stop before an update runs. Default 300 ms. */
  debounceMs?: number;
  /** True for a path under the root (relative, with `/`) whose changes must not cause an update. Used for the graph's own files when they live inside the project. */
  ignore?(path: string): boolean;
  /** Stops the watch. */
  signal?: AbortSignal;
}

/**
 * Updates the graph now and again after every burst of changes under `root`, until `signal` aborts.
 * One update runs at a time; a change made while one runs causes exactly one more afterwards.
 * Resolves once stopped and the running update has finished. Rejects if the folder cannot be watched.
 */
export function watchProject(o: WatchOptions): Promise<void> {
  const debounceMs = o.debounceMs ?? 300;

  return new Promise<void>((resolve, reject) => {
    if (o.signal?.aborted) return resolve();

    let watcher: FSWatcher;
    let timer: NodeJS.Timeout | undefined;
    let running = false;
    let pending = false;
    let stopped = false;
    let failure: { error: unknown } | undefined;

    const finish = () => {
      if (failure) reject(failure.error);
      else resolve();
    };
    const stop = (error?: { error: unknown }) => {
      if (stopped) return;
      stopped = true;
      failure = error;
      if (timer) clearTimeout(timer);
      watcher.close();
      if (!running) finish();
    };
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void run(), debounceMs);
    };
    const run = async () => {
      timer = undefined;
      running = true;
      pending = false;
      try {
        await o.update();
      } catch (e) {
        o.onError(e);
      }
      running = false;
      if (stopped) finish();
      else if (pending) schedule();
    };

    try {
      watcher = watch(o.root, { recursive: true }, (_event, name) => {
        if (stopped) return;
        if (name !== null) {
          const rel = String(name).replace(/\\/g, '/');
          if (ALWAYS_IGNORED.has(rel.split('/')[0]!)) return;
          if (o.ignore?.(rel)) return;
        }
        if (running) pending = true;
        else schedule();
      });
    } catch (e) {
      return reject(e);
    }
    watcher.on('error', (e) => stop({ error: e }));
    o.signal?.addEventListener('abort', () => stop(), { once: true });

    // Watch first and update second, so a change made during the first update is not missed.
    void run();
  });
}

/**
 * The files an update itself writes when the graph database lives inside the project: the database, the
 * SQLite side files (`-journal`, `-wal`), the temporary copy and `.lock` file the sql.js engine uses, the build lock,
 * and the folders that hold them. Without this each update would start the next one.
 */
export function ignoreGraphFiles(root: string, dbPath: string): (path: string) => boolean {
  const db = relative(root, dbPath).replace(/\\/g, '/');
  if (db === '..' || db.startsWith('../') || isAbsolute(db)) return () => false;
  const slash = db.lastIndexOf('/');
  const dir = db.slice(0, slash + 1);
  const name = db.slice(slash + 1);
  return (p) => p === db || p.startsWith(db + '-') || (p.startsWith(`${dir}.${name}.`) && p.endsWith('.tmp')) || p === `${dir}lock` || p === `${db}.lock` || db.startsWith(p + '/');
}
