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

  const view = fileView(graph);
  const dependants = new Map<string, Set<string>>();
  const linked = new Set<string>();
  for (const e of view.edges) {
    linked.add(`${e.from}\u0000${e.to}`);
    linked.add(`${e.to}\u0000${e.from}`);
    if (!dependants.has(e.to)) dependants.set(e.to, new Set());
    dependants.get(e.to)!.add(e.from);
  }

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
  hotspots.sort((a, b) => b.score - a.score || b.commits - a.commits || cmp(a.id, b.id));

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
