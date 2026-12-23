import { createHash } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import type { KgConfig } from './config.js';
import type { FileRecord } from './contracts.js';
import { loadConfigFile } from './config-file.js';
import { resolveConfig } from './config.js';
import { scan } from './scan.js';
import type { KgStore } from './store.js';

/** Files that differ from what the graph was built from. Paths are relative to the project root. */
export interface Staleness {
  changed: string[];
  deleted: string[];
  added: string[];
}

export interface StalenessOptions {
  /** Called with the relative path just before a stored file is opened. Lets tests prove what was never read. */
  onOpen?: (path: string) => void;
  allowBroadRoot?: boolean;
}

/** File systems keep modification times to the second or two; a file saved in the build's own second is still checked. */
const CLOCK_SLACK_MS = 2000;

/**
 * Compares the project on disk with the stored file list, without building anything.
 *
 * A file is checked only when its size differs from the stored size (changed at once) or it was modified after the build
 * started. Those are then hashed, because a checkout or a copy changes the time and not the content. Files on the secret
 * deny list and other skipped files are never opened, and a stored file that is now a link or a folder is "changed"
 * without being followed. New files come from a listing that opens nothing.
 */
export async function staleness(config: KgConfig, stored: readonly FileRecord[], startedAt: string, opts: StalenessOptions = {}): Promise<Staleness> {
  const since = Date.parse(startedAt) - CLOCK_SLACK_MS;
  const changed: string[] = [];
  const deleted: string[] = [];
  const known = new Set<string>();
  for (const rec of stored) {
    known.add(rec.path);
    if (rec.skipped !== undefined) continue;
    const abs = join(config.root, rec.path);
    const st = await lstat(abs).catch(() => undefined);
    if (st === undefined) {
      deleted.push(rec.path);
    } else if (!st.isFile() || st.size !== rec.size) {
      changed.push(rec.path);
    } else if (!(st.mtimeMs >= since)) {
      continue; // same size, not modified since the build
    } else if ((await hashOf(abs, rec.path, opts)) !== rec.hash) {
      changed.push(rec.path);
    }
  }
  const listing = await scan(config, { listOnly: true, allowBroadRoot: opts.allowBroadRoot });
  const added = (listing.listed ?? []).filter((p) => !known.has(p));
  const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return { changed: changed.sort(byPath), deleted: deleted.sort(byPath), added: added.sort(byPath) };
}

async function hashOf(abs: string, rel: string, opts: StalenessOptions): Promise<string | undefined> {
  opts.onOpen?.(rel);
  const handle = await open(abs, 'r').catch(() => undefined);
  if (handle === undefined) return undefined;
  try {
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk as Buffer);
    return hash.digest('hex');
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

/**
 * How far the stored graph is behind the project, or undefined when that cannot be told: no run on record, or the check
 * itself failed (an unreadable folder, a root the scan refuses). "Unknown" must not read as "up to date", so callers
 * print nothing in that case rather than a clean bill.
 */
export async function staleOf(root: string, store: KgStore): Promise<Staleness | undefined> {
  try {
    const run = await store.lastRun();
    if (run === undefined) return undefined;
    return await staleness(resolveConfig(root, await loadConfigFile(root)), await store.listFiles(), run.startedAt);
  } catch {
    return undefined;
  }
}
