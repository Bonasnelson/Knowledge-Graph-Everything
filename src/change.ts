// Questions about change: how two things are connected, what a change reaches, what differs between two graphs,
// and what looks unused. Pure functions over a Graph; the CLI and the MCP server add the I/O.
import { AnalysisError, impact } from './analysis.js';
import type { Graph } from './contracts.js';
import { RUNTIME_TYPES, type Entity, type RelType, type Relationship } from './schema.js';

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// ---- path ------------------------------------------------------------------------------------

export interface PathStep {
  /** The edge as stored: a symbol-level edge keeps the symbols, so the evidence line makes sense. */
  from: string;
  to: string;
  type: RelType;
  confidence: number;
  sourceFile?: string;
  line?: number;
  evidence?: string;
}

export interface PathResult {
  steps: PathStep[];
  /** Lowest edge confidence on the chain; below 1 means a heuristic edge is involved. */
  confidence: number;
}

export interface PathOptions {
  /** Also follow compile-time `type-depends-on` edges. */
  includeTypes?: boolean;
  /** Old id -> new id for entities that moved, from the store. */
  aliases?: Record<string, string>;
}

/**
 * The shortest chain of dependency edges by which `from` depends on `to`, measured in files: reaching a file lets the
 * chain continue from any symbol it declares, because a call is made by a symbol, not by the file. When an end is a
 * symbol, the chain must start or end on that exact symbol.
 */
export function shortestPath(graph: Graph, from: string, to: string, opts: PathOptions = {}): PathResult | null {
  const byId = new Map(graph.entities.map((e) => [e.id, e]));
  const resolve = (id: string): Entity => {
    const e = byId.get(id) ?? byId.get(opts.aliases?.[id] ?? '');
    if (!e) throw new AnalysisError(`no entity with id ${id}`);
    return e;
  };
  const start = resolve(from);
  const goal = resolve(to);
  if (start.id === goal.id) throw new AnalysisError('from and to are the same entity');

  // An external module or dependency is its own node even if a bug gave it a file path.
  const unit = (e: Entity): string => (e.file_path !== undefined && e.kind !== 'external-module' && e.kind !== 'dependency' ? `file\0${e.file_path}` : `id\0${e.id}`);
  const startUnit = unit(start);
  const goalUnit = unit(goal);
  if (startUnit === goalUnit) throw new AnalysisError('from and to are in the same file');
  const startExact = start.kind !== 'file';
  const goalExact = goal.kind !== 'file';

  const types = new Set<RelType>(opts.includeTypes ? [...RUNTIME_TYPES, 'type-depends-on'] : RUNTIME_TYPES);
  const outgoing = new Map<string, Map<string, Relationship>>(); // unit -> next unit -> the edge that shows it
  const better = (a: Relationship, b: Relationship) => b.confidence > a.confidence || (b.confidence === a.confidence && cmp(b.id, a.id) < 0);
  for (const r of graph.relationships) {
    if (!types.has(r.relationship_type)) continue;
    const s = byId.get(r.source_entity_id);
    const t = byId.get(r.target_entity_id);
    if (!s || !t) continue;
    const su = unit(s), tu = unit(t);
    if (su === tu) continue;
    if (su === startUnit && startExact && s.id !== start.id) continue;
    if (tu === goalUnit && goalExact && t.id !== goal.id) continue;
    const row = outgoing.get(su) ?? new Map<string, Relationship>();
    const have = row.get(tu);
    if (have === undefined || better(have, r)) row.set(tu, r);
    outgoing.set(su, row);
  }

  const parent = new Map<string, { prev: string; edge: Relationship }>();
  const seen = new Set([startUnit]);
  let frontier = [startUnit];
  while (frontier.length > 0 && !seen.has(goalUnit)) {
    const next: string[] = [];
    for (const u of frontier) {
      const row = outgoing.get(u);
      if (!row) continue;
      for (const v of [...row.keys()].sort(cmp)) {
        if (seen.has(v)) continue;
        seen.add(v);
        parent.set(v, { prev: u, edge: row.get(v)! });
        next.push(v);
      }
    }
    frontier = next.sort(cmp);
  }
  if (!seen.has(goalUnit)) return null;

  const edges: Relationship[] = [];
  for (let u = goalUnit; u !== startUnit; ) {
    const p = parent.get(u)!;
    edges.unshift(p.edge);
    u = p.prev;
  }
  const steps = edges.map((r): PathStep => {
    const step: PathStep = { from: r.source_entity_id, to: r.target_entity_id, type: r.relationship_type, confidence: r.confidence };
    if (r.source_file !== undefined) step.sourceFile = r.source_file;
    if (r.line_number !== undefined) step.line = r.line_number;
    if (r.evidence !== undefined) step.evidence = r.evidence;
    return step;
  });
  return { steps, confidence: Math.min(...steps.map((s) => s.confidence)) };
}

// ---- changed ---------------------------------------------------------------------------------

export interface AffectedFile {
  id: string;
  /** Number of dependency edges between this file and the nearest changed file. */
  depth: number;
  /** Lowest edge confidence on the shortest chain; below 1 means a heuristic edge is involved. */
  confidence: number;
}

export interface TestToRun {
  id: string;
  /** `changed`: the test file itself was edited. `affected`: it depends on something that was. */
  reason: 'changed' | 'affected';
}

export interface ChangeReport {
  /** Ids of the changed files the graph knows. */
  changed: string[];
  /** Changed paths with no file in the graph: deleted, ignored, or not source. They are reported, never guessed at. */
  unknown: string[];
  /** Files that depend on a changed file, nearest first. */
  affected: AffectedFile[];
  tests: TestToRun[];
}

export interface ChangeOptions {
  /** Follow compile-time `type-depends-on` edges too. Default true: a type change can break a dependant. */
  includeTypes?: boolean;
}

const normalizePath = (p: string): string => p.replace(/\\/g, '/').replace(/^(\.\/)+/, '');

/** What a set of edited files reaches: the files that depend on them and the test files among those. */
export function affectedByChange(graph: Graph, paths: readonly string[], opts: ChangeOptions = {}): ChangeReport {
  const fileIds = new Map<string, Entity>();
  for (const e of graph.entities) if (e.kind === 'file' && e.file_path !== undefined) fileIds.set(e.file_path, e);

  const changed = new Map<string, Entity>();
  const unknown = new Set<string>();
  for (const raw of paths) {
    const path = normalizePath(raw);
    const e = fileIds.get(path);
    if (e) changed.set(e.id, e);
    else unknown.add(path);
  }

  const affected = new Map<string, AffectedFile>();
  for (const id of [...changed.keys()].sort(cmp)) {
    for (const h of impact(graph, id, { includeTypes: opts.includeTypes ?? true })) {
      const f = h.file_path === undefined ? undefined : fileIds.get(h.file_path);
      if (!f || changed.has(f.id)) continue;
      const have = affected.get(f.id);
      if (have === undefined || h.depth < have.depth || (h.depth === have.depth && h.confidence > have.confidence)) {
        affected.set(f.id, { id: f.id, depth: h.depth, confidence: h.confidence });
      }
    }
  }

  const testIds = new Set(graph.entities.filter((e) => e.kind === 'file' && e.metadata.isTest === true).map((e) => e.id));
  const isTest = (id: string): boolean => testIds.has(id);
  const affectedList = [...affected.values()].sort((a, b) => a.depth - b.depth || cmp(a.id, b.id));
  const tests: TestToRun[] = [
    ...[...changed.keys()].filter(isTest).map((id): TestToRun => ({ id, reason: 'changed' })),
    ...affectedList.filter((a) => isTest(a.id)).map((a): TestToRun => ({ id: a.id, reason: 'affected' })),
  ].sort((a, b) => cmp(a.id, b.id));
  return { changed: [...changed.keys()].sort(cmp), unknown: [...unknown].sort(cmp), affected: affectedList, tests };
}
