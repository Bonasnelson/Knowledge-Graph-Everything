import { mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { acquireLock, updateGraph, type BuildReport } from './build.js';
import type { UserConfig } from './config.js';
import { buildOverlay, decodeScip, ScipError, type ScipSummary } from './scip.js';
import { safePrint } from './redact.js';
import { openStore } from './store.js';

/** An index larger than this is not read: it is held in memory whole. */
const MAX_INDEX_BYTES = 512 * 1024 * 1024;

export interface ScipImportOptions {
  root: string;
  dbPath?: string;
  user?: UserConfig;
  allowBroadRoot?: boolean;
}

export interface ScipImportResult {
  tool?: string;
  summary: ScipSummary;
  /** The update that applied the edges. */
  report: BuildReport;
}

async function existingDb(opts: ScipImportOptions): Promise<string> {
  const dbPath = opts.dbPath ?? join(resolve(opts.root), '.kg', 'graph.db');
  if (!(await stat(dbPath).then((s) => s.isFile(), () => false))) throw new ScipError(`No graph found at ${safePrint(dbPath)}. Run "kg build" first.`);
  return dbPath;
}

/** Store the compiler-resolved edges of a SCIP index next to the graph and apply them with an update. */
export async function importScip(file: string, opts: ScipImportOptions): Promise<ScipImportResult> {
  const dbPath = await existingDb(opts);
  const info = await stat(file).catch(() => undefined);
  if (info === undefined || !info.isFile()) throw new ScipError(`The SCIP index does not exist or is not a file: ${safePrint(file)}`);
  if (info.size > MAX_INDEX_BYTES) throw new ScipError(`The SCIP index is larger than ${MAX_INDEX_BYTES / 1024 / 1024} MB, which is more than this importer reads.`);
  const index = decodeScip(await readFile(file));

  const release = await acquireLock(join(dirname(dbPath), 'lock'));
  let result: { tool?: string; summary: ScipSummary };
  try {
    await mkdir(dirname(dbPath), { recursive: true });
    const store = await openStore(dbPath);
    try {
      const { overlay, summary } = buildOverlay(index, await store.entities(), await store.listFiles(), new Date().toISOString());
      if (summary.matched === 0) {
        throw new ScipError(`None of the ${summary.documents} documents in the index is a file in this graph. Was the index made for this folder, from the same root?`);
      }
      await store.setMeta('scip', JSON.stringify(overlay));
      result = { summary, ...(overlay.tool === undefined ? {} : { tool: overlay.tool }) };
    } finally {
      await store.close();
    }
  } finally {
    await release();
  }
  const report = await updateGraph({ root: opts.root, dbPath, user: opts.user, allowBroadRoot: opts.allowBroadRoot });
  return { ...result, report };
}

/** Forget the stored index; the next update no longer adds its edges. */
export async function clearScip(opts: ScipImportOptions): Promise<BuildReport> {
  const dbPath = await existingDb(opts);
  const release = await acquireLock(join(dirname(dbPath), 'lock'));
  try {
    const store = await openStore(dbPath);
    try {
      await store.setMeta('scip', '');
    } finally {
      await store.close();
    }
  } finally {
    await release();
  }
  return updateGraph({ root: opts.root, dbPath, user: opts.user, allowBroadRoot: opts.allowBroadRoot });
}
