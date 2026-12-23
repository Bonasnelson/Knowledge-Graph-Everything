import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { resolveConfig, type UserConfig } from './config.js';
import { projectNameOf, resolveAndValidate } from './core/pipeline.js';
import { applyOverlay, parseOverlay } from './scip.js';
import { validateGraph } from './validate.js';
import type { FileRecord, Problem, RunRecord } from './contracts.js';
import type { Entity } from './schema.js';
import { parseEntityId } from './ids.js';
import type { PdfJs } from './core/documents/pdf.js';
import { extractFile } from './extract/index.js';
import { initGo } from './extract/go-node.js';
import { initCSharp, initJava, initPhp, initRust } from './extract/grammars-node.js';
import { initPython } from './extract/python-node.js';
import { safePrint } from './redact.js';
import { scan, type ScanFile, type SkipReason } from './scan.js';
import { openStore } from './store.js';

/** Bump when an extractor or the resolver changes what it produces, so stored raw records are re-extracted. */
const EXTRACTOR_VERSION = '1';
const LOCK_STALE_MS = 60 * 60 * 1000;

export class BuildError extends Error {
  constructor(
    readonly code: 'locked' | 'invalid-graph',
    message: string,
    readonly problems: Problem[] = [],
  ) {
    super(message);
    this.name = 'BuildError';
  }
}

export interface BuildOptions {
  root: string;
  /** Where the graph database lives. Defaults to `<root>/.kg/graph.db`. */
  dbPath?: string;
  user?: UserConfig;
  /** Allow a filesystem root or home directory as the scan root. */
  allowBroadRoot?: boolean;
  /** Read `.txt`, `.pdf` and `.docx` files and mine documents for terms. Default: off. */
  documents?: boolean;
  /** Files that exist only in memory, such as pasted text. They replace a scanned file with the same path. */
  extraFiles?: ScanFile[];
  /** The pdf.js runtime for PDFs. Default: the optional `pdfjs-dist` package. Tests only. */
  pdfjs?: PdfJs | (() => Promise<PdfJs>);
  /** Called with the relative path just before a source file is opened. Lets tests prove what was never read. */
  onOpen?: (path: string) => void;
  /** Called at the end of each phase; throwing from it simulates a crash. Tests only. */
  onPhase?: (phase: 'extracted' | 'resolved') => void;
}

export interface BuildReport {
  projectName: string;
  engine: 'better-sqlite3' | 'sql.js';
  filesScanned: number;
  /** Files added or modified, i.e. re-extracted this run. */
  filesChanged: number;
  filesDeleted: number;
  filesMoved: number;
  /** Files seen but not read (secrets, binary, too large, ...). Never includes their content. */
  skipped: { path: string; reason: SkipReason }[];
  /** True when the file limit stopped the scan; files past the limit are neither added nor deleted. */
  truncated: boolean;
  entities: number;
  relationships: number;
  unresolved: number;
  /** Validator warnings. Validator errors abort the run instead. */
  warnings: Problem[];
  /** Present when an imported SCIP index is stored: what it added to this graph. */
  scip?: { added: number; confirmed: number; stale: number };
}

export async function acquireLock(path: string): Promise<() => Promise<void>> {
  await mkdir(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fh = await open(path, 'wx');
      await fh.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }));
      await fh.close();
      return async () => {
        await rm(path, { force: true });
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (attempt === 0 && (await lockIsStale(path))) {
        await rm(path, { force: true });
        continue;
      }
      throw new BuildError('locked', 'another kg run is using this graph (lock file present)');
    }
  }
  throw new BuildError('locked', 'another kg run is using this graph (lock file present)');
}

async function lockIsStale(path: string): Promise<boolean> {
  try {
    const held = JSON.parse(await readFile(path, 'utf8')) as { pid?: unknown; at?: unknown };
    if (typeof held.at === 'number' && Date.now() - held.at > LOCK_STALE_MS) return true;
    if (typeof held.pid !== 'number') return true;
    try {
      process.kill(held.pid, 0);
      return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ESRCH';
    }
  } catch {
    return true; // unreadable or half-written lock: nobody is going to finish it
  }
}

function skipKey(limits: unknown): string {
  return createHash('sha256').update(EXTRACTOR_VERSION).update(JSON.stringify(limits)).digest('hex').slice(0, 16);
}

/** Match old entities to new ones by kind and qualified name, so a moved file's symbols keep an alias. */
function moveAliases(oldIds: string[], newEntities: Entity[]): Record<string, string> {
  const key = (id: string): string => {
    const p = parseEntityId(id);
    return `${p.kind}#${p.qualified ?? ''}`;
  };
  const byKey = new Map(newEntities.map((e) => [key(e.id), e.id]));
  const out: Record<string, string> = {};
  for (const oldId of oldIds) {
    const next = byKey.get(key(oldId));
    if (next !== undefined && next !== oldId) out[oldId] = next;
  }
  return out;
}

async function run(opts: BuildOptions, force: boolean): Promise<BuildReport> {
  const root = resolve(opts.root);
  // Without this a typo in the path would silently create `<typo>/.kg` and report an empty graph.
  if (!(await stat(root).then((s) => s.isDirectory(), () => false))) throw new Error(`The project folder does not exist or is not a folder: ${safePrint(root)}`);
  const config = resolveConfig(root, opts.user);
  const dbPath = opts.dbPath ?? join(root, '.kg', 'graph.db');
  const release = await acquireLock(join(dirname(dbPath), 'lock'));
  try {
    await mkdir(dirname(dbPath), { recursive: true });
    const store = await openStore(dbPath);
    try {
      const startedAt = new Date().toISOString();
      const scanned = await scan(config, { allowBroadRoot: opts.allowBroadRoot, onOpen: opts.onOpen, documents: opts.documents, pdfjs: opts.pdfjs });
      // The default key must not change: it would make every existing graph re-extract once.
      if (opts.extraFiles !== undefined && opts.extraFiles.length > 0) {
        const extra = new Map(opts.extraFiles.map((f) => [f.path, f]));
        scanned.files = [...scanned.files.filter((f) => !extra.has(f.path)), ...extra.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      }
      const key = skipKey(opts.documents === true ? { limits: config.limits, documents: true } : config.limits);

      return await store.transaction(async () => {
        const reextractAll = force || (await store.getMeta('skip_key')) !== key;
        const stored = new Map((await store.listFiles()).map((f) => [f.path, f]));
        const present = new Set(scanned.files.map((f) => f.path));
        // `unsupported` files are only counted; recording every png would swamp the table.
        const recorded = scanned.skipped.filter((s) => s.reason !== 'unsupported');
        for (const s of recorded) present.add(s.path);

        const removed = scanned.truncated ? [] : [...stored.keys()].filter((p) => !present.has(p)).sort();
        const changed = scanned.files.filter((f) => {
          const old = stored.get(f.path);
          return reextractAll || old === undefined || old.hash !== f.hash || old.skipped !== undefined;
        });

        // A removed file and an added file with the same content is a move, not a delete plus an add.
        const unmatched = new Map<string, string[]>(); // hash -> removed paths
        for (const p of removed) {
          const rec = stored.get(p)!;
          if (rec.skipped === undefined) unmatched.set(rec.hash, [...(unmatched.get(rec.hash) ?? []), p]);
        }
        const newAliases: Record<string, string> = {};
        let moved = 0;
        if (changed.some((f) => f.language === 'python')) await initPython();
        if (changed.some((f) => f.language === 'go')) await initGo();
        if (changed.some((f) => f.language === 'java')) await initJava();
        if (changed.some((f) => f.language === 'csharp')) await initCSharp();
        if (changed.some((f) => f.language === 'php')) await initPhp();
        if (changed.some((f) => f.language === 'rust')) await initRust();
        for (const file of changed) {
          const wasStored = stored.get(file.path);
          const candidates = wasStored === undefined ? unmatched.get(file.hash) : undefined;
          const from = candidates?.shift();
          const extraction = extractFile(file, { documents: opts.documents === true });
          const rec: FileRecord = { path: file.path, hash: file.hash, size: file.size, language: file.language };
          if (extraction.error !== undefined) rec.error = extraction.error;
          if (from !== undefined) {
            Object.assign(newAliases, moveAliases(await store.rawEntityIds(from), extraction.entities));
            moved++;
          }
          await store.putFile(rec, extraction.entities, extraction.refs);
        }
        for (const s of recorded) {
          const old = stored.get(s.path);
          if (old === undefined || old.skipped !== s.reason) {
            await store.putFile({ path: s.path, hash: '', size: 0, skipped: s.reason }, [], []);
          }
        }
        for (const p of removed) await store.deleteFile(p);
        opts.onPhase?.('extracted');

        const raw = await store.rawRecords();
        const rootPkg = scanned.files.find((f) => f.path === 'package.json')?.content;
        const projectName = projectNameOf(rootPkg, basename(root));
        const resolved = resolveAndValidate({ projectName, files: scanned.files, entities: raw.entities, refs: raw.refs });
        let graph = resolved.graph;
        let problems = resolved.problems;
        // Edges from an imported SCIP index are re-applied on every run; the ones whose files changed fall away until the next import.
        const overlay = parseOverlay(await store.getMeta('scip'));
        let scip: BuildReport['scip'];
        if (overlay !== undefined) {
          const applied = applyOverlay(graph, overlay, new Map(scanned.files.map((f) => [f.path, f.hash])));
          graph = applied.graph;
          problems = validateGraph(graph);
          scip = { added: applied.added, confirmed: applied.confirmed, stale: applied.stale };
        }
        const errors = problems.filter((p) => p.severity === 'error');
        if (errors.length > 0) {
          throw new BuildError('invalid-graph', `graph failed validation (${errors.length} errors)`, errors);
        }
        opts.onPhase?.('resolved');

        // An alias that pointed at a file's old id now follows the file to its new id.
        const aliases: Record<string, string> = { ...(await store.aliases()) };
        for (const [oldId, nextId] of Object.entries(newAliases)) {
          for (const [a, target] of Object.entries(aliases)) if (target === oldId) aliases[a] = nextId;
          aliases[oldId] = nextId;
        }
        await store.replaceDerived({ ...graph, aliases });
        await store.setMeta('skip_key', key);
        await store.setMeta('project_name', projectName);
        await store.setMeta('truncated', scanned.truncated ? '1' : '0');
        const run: RunRecord = {
          startedAt,
          finishedAt: new Date().toISOString(),
          filesScanned: scanned.files.length,
          filesChanged: changed.length,
          entities: graph.entities.length,
          relationships: graph.relationships.length,
          unresolved: graph.unresolved.length,
        };
        await store.recordRun(run);

        return {
          projectName,
          engine: store.engine,
          filesScanned: scanned.files.length,
          filesChanged: changed.length,
          filesDeleted: removed.length - moved,
          filesMoved: moved,
          skipped: scanned.skipped,
          truncated: scanned.truncated,
          entities: graph.entities.length,
          relationships: graph.relationships.length,
          unresolved: graph.unresolved.length,
          warnings: problems.filter((p) => p.severity === 'warning'),
          ...(scip === undefined ? {} : { scip }),
        };
      });
    } finally {
      await store.close();
    }
  } finally {
    await release();
  }
}

/** Scan the project and rebuild every stored record from scratch. */
export function buildGraph(opts: BuildOptions): Promise<BuildReport> {
  return run(opts, true);
}

/** Scan the project and re-extract only files whose content changed. The result equals a full build. */
export function updateGraph(opts: BuildOptions): Promise<BuildReport> {
  return run(opts, false);
}
