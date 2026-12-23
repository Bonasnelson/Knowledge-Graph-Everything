import type { Graph } from './contracts.js';
import { fileView } from './export/view.js';

/** One commit as far as this analysis cares: who made it (only to count people, never reported) and which files it touched. */
export interface Commit {
  author: string;
  /** Paths relative to the project root. */
  files: string[];
}

export interface Hotspot {
  id: string;
  /** Commits that touched the file. */
  commits: number;
  /** How many different people made them. Only the number is kept. */
  authors: number;
  /** Files that depend on this one. */
  dependants: number;
  /** commits x (1 + dependants): a file that changes often and that much else rests on. */
  score: number;
}

export interface CoChange {
  a: string;
  b: string;
  /** Commits that touched both. */
  together: number;
  /** together / commits that touched either, rounded to two decimals; 1 means they never change apart. */
  similarity: number;
  /** The graph has a dependency between them, either way. A pair that is not linked is coupling the code does not show. */
  linked: boolean;
}

export interface HistoryReport {
  /** Commits looked at. */
  commits: number;
  /** Commits left out because they touch too many files to say anything (a mass rename, a vendored update). */
  skipped: number;
  hotspots: Hotspot[];
  coChanges: CoChange[];
}

export interface HistoryOptions {
  /** A commit that touches more files than this is left out of every count. Default 50. */
  maxFilesPerCommit?: number;
  /** Fewest shared commits for a pair to be listed. Default 3. */
  minTogether?: number;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Who depends on each file, and which pairs are linked either way. */
function fileLinks(graph: Graph): { dependants: Map<string, Set<string>>; linked: Set<string> } {
  const dependants = new Map<string, Set<string>>();
  const linked = new Set<string>();
  for (const e of fileView(graph).edges) {
    linked.add(`${e.from}\u0000${e.to}`);
    linked.add(`${e.to}\u0000${e.from}`);
    if (!dependants.has(e.to)) dependants.set(e.to, new Set());
    dependants.get(e.to)!.add(e.from);
  }
  return { dependants, linked };
}

const rank = (a: Hotspot, b: Hotspot): number => b.score - a.score || b.commits - a.commits || cmp(a.id, b.id);

/**
 * What the commit history says about the files in the graph: which ones change most where much depends on them
 * (hotspots), and which ones change together. Test files and files the graph does not hold are not counted.
 * The history decides nothing about the graph; it is read next to it.
 */
export function analyzeHistory(graph: Graph, commits: readonly Commit[], opts: HistoryOptions = {}): HistoryReport {
  const maxFiles = opts.maxFilesPerCommit ?? 50;
  const minTogether = opts.minTogether ?? 3;
  const idOf = new Map<string, string>();
  for (const e of graph.entities) if (e.kind === 'file' && e.file_path !== undefined && e.metadata.isTest !== true) idOf.set(e.file_path, e.id);

  const { dependants, linked } = fileLinks(graph);

  const touched = new Map<string, { commits: number; authors: Set<string> }>();
  const pairs = new Map<string, number>();
  let skipped = 0;
  for (const c of commits) {
    const ids = [...new Set(c.files.map((p) => idOf.get(p)).filter((id): id is string => id !== undefined))].sort(cmp);
    if (ids.length > maxFiles) {
      skipped++;
      continue;
    }
    for (const id of ids) {
      const t = touched.get(id) ?? { commits: 0, authors: new Set<string>() };
      t.commits++;
      t.authors.add(c.author);
      touched.set(id, t);
    }
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) pairs.set(`${ids[i]}\u0000${ids[j]}`, (pairs.get(`${ids[i]}\u0000${ids[j]}`) ?? 0) + 1);
  }

  const hotspots: Hotspot[] = [...touched].map(([id, t]) => {
    const deps = dependants.get(id)?.size ?? 0;
    return { id, commits: t.commits, authors: t.authors.size, dependants: deps, score: t.commits * (1 + deps) };
  });
  hotspots.sort(rank);

  const coChanges: CoChange[] = [];
  for (const [key, together] of pairs) {
    if (together < minTogether) continue;
    const [a, b] = key.split('\u0000') as [string, string];
    const either = touched.get(a)!.commits + touched.get(b)!.commits - together;
    coChanges.push({ a, b, together, similarity: Math.round((together / either) * 100) / 100, linked: linked.has(key) });
  }
  coChanges.sort((x, y) => y.similarity - x.similarity || y.together - x.together || cmp(x.a, y.a) || cmp(x.b, y.b));
  return { commits: commits.length, skipped, hotspots, coChanges };
}

/**
 * What is kept of the history in the graph database: how often each file changed and by how many people, and nothing else.
 * No author name or email, no commit message and no hash. Dependants are not kept: they come from the graph the snapshot is read against.
 */
export interface HistorySnapshot {
  version: 1;
  capturedAt: string;
  /** Commits read. */
  commits: number;
  /** Commits left out as too large. */
  skipped: number;
  files: { path: string; commits: number; authors: number }[];
}

export function snapshotHistory(graph: Graph, commits: readonly Commit[], opts: HistoryOptions = {}, capturedAt: string = new Date().toISOString()): HistorySnapshot {
  const report = analyzeHistory(graph, commits, opts);
  const pathOf = new Map<string, string>();
  for (const e of graph.entities) if (e.kind === 'file' && e.file_path !== undefined) pathOf.set(e.id, e.file_path);
  const files = report.hotspots.flatMap((h) => {
    const path = pathOf.get(h.id);
    return path === undefined ? [] : [{ path, commits: h.commits, authors: h.authors }];
  });
  files.sort((a, b) => cmp(a.path, b.path));
  return { version: 1, capturedAt, commits: report.commits, skipped: report.skipped, files };
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/** A stored snapshot, or undefined when the text is not one: the database is not trusted to hold what was written. */
export function parseSnapshot(text: string): HistorySnapshot | undefined {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof v !== 'object' || v === null) return undefined;
  const o = v as Record<string, unknown>;
  if (o.version !== 1 || typeof o.capturedAt !== 'string' || !isCount(o.commits) || !isCount(o.skipped) || !Array.isArray(o.files)) return undefined;
  const files: HistorySnapshot['files'] = [];
  for (const f of o.files as unknown[]) {
    if (typeof f !== 'object' || f === null) return undefined;
    const r = f as Record<string, unknown>;
    if (typeof r.path !== 'string' || !isCount(r.commits) || !isCount(r.authors)) return undefined;
    files.push({ path: r.path, commits: r.commits, authors: r.authors });
  }
  return { version: 1, capturedAt: o.capturedAt, commits: o.commits, skipped: o.skipped, files };
}

/** The stored counts ranked like `analyzeHistory`, with dependants counted from `graph` as it is now. Files the graph no longer holds are dropped. */
export function hotspotsFromSnapshot(graph: Graph, snapshot: HistorySnapshot): Hotspot[] {
  const idOf = new Map<string, string>();
  for (const e of graph.entities) if (e.kind === 'file' && e.file_path !== undefined && e.metadata.isTest !== true) idOf.set(e.file_path, e.id);
  const { dependants } = fileLinks(graph);
  const out: Hotspot[] = [];
  for (const f of snapshot.files) {
    const id = idOf.get(f.path);
    if (id === undefined) continue;
    const deps = dependants.get(id)?.size ?? 0;
    out.push({ id, commits: f.commits, authors: f.authors, dependants: deps, score: f.commits * (1 + deps) });
  }
  return out.sort(rank);
}
