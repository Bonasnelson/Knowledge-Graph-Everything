// Questions about change: how two things are connected, what a change reaches, what differs between two graphs,
// and what looks unused. Pure functions over a Graph; the CLI and the MCP server add the I/O.
import { AnalysisError, cycles, impact, type Cycle } from './analysis.js';
import type { Graph } from './contracts.js';
import { checkLayers, type LayerRule, type LayerViolation } from './layers.js';
import { safePrint } from './redact.js';
import { RUNTIME_TYPES, type Entity, type EntityKind, type RelType, type Relationship } from './schema.js';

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

// ---- diff ------------------------------------------------------------------------------------

export interface EntityChange {
  id: string;
  kind: EntityKind;
}

export interface RelationshipChange {
  from: string;
  to: string;
  type: RelType;
  confidence: number;
  sourceFile?: string;
  line?: number;
  evidence?: string;
}

export interface Delta<T> {
  added: T[];
  removed: T[];
}

export interface GraphDiff {
  entities: Delta<EntityChange>;
  /** Dependency-like edges only; structural `contains` edges follow from the entities. */
  relationships: Delta<RelationshipChange>;
  /** A cycle counts as new when no cycle in the base has exactly the same files. */
  cycles: Delta<Cycle>;
  /** Present only when layer rules were given. */
  layerViolations?: Delta<LayerViolation>;
}

export interface DiffOptions {
  layers?: readonly LayerRule[];
}

/** Relationship ids are not stable between builds, so an edge is identified by what it connects. */
const edgeKey = (from: string, type: string, to: string): string => `${from}\0${type}\0${to}`;

function delta<T>(base: readonly T[], head: readonly T[], key: (t: T) => string, order: (a: T, b: T) => number): Delta<T> {
  const inBase = new Set(base.map(key));
  const inHead = new Set(head.map(key));
  return {
    added: head.filter((t) => !inBase.has(key(t))).sort(order),
    removed: base.filter((t) => !inHead.has(key(t))).sort(order),
  };
}

function edges(graph: Graph): RelationshipChange[] {
  const seen = new Set<string>();
  const out: RelationshipChange[] = [];
  for (const r of graph.relationships) {
    if (r.relationship_type === 'contains') continue;
    const k = edgeKey(r.source_entity_id, r.relationship_type, r.target_entity_id);
    if (seen.has(k)) continue; // two lines importing the same file are one dependency
    seen.add(k);
    const c: RelationshipChange = { from: r.source_entity_id, to: r.target_entity_id, type: r.relationship_type, confidence: r.confidence };
    if (r.source_file !== undefined) c.sourceFile = r.source_file;
    if (r.line_number !== undefined) c.line = r.line_number;
    if (r.evidence !== undefined) c.evidence = r.evidence;
    out.push(c);
  }
  return out;
}

/** What differs between two graphs of the same project: entities, dependencies, cycles and, with rules, layer violations. */
export function diffGraphs(base: Graph, head: Graph, opts: DiffOptions = {}): GraphDiff {
  const entityOrder = (a: EntityChange, b: EntityChange) => cmp(a.id, b.id);
  const edgeOrder = (a: RelationshipChange, b: RelationshipChange) => cmp(a.from, b.from) || cmp(a.type, b.type) || cmp(a.to, b.to);
  const cycleKey = (c: Cycle) => c.nodes.join('\0');
  const violationKey = (v: LayerViolation) => edgeKey(v.from, v.type, v.to);
  const diff: GraphDiff = {
    entities: delta(base.entities.map((e) => ({ id: e.id, kind: e.kind })), head.entities.map((e) => ({ id: e.id, kind: e.kind })), (e) => e.id, entityOrder),
    relationships: delta(edges(base), edges(head), (r) => edgeKey(r.from, r.type, r.to), edgeOrder),
    cycles: delta(cycles(base), cycles(head), cycleKey, (a, b) => cmp(cycleKey(a), cycleKey(b))),
  };
  if (opts.layers !== undefined) {
    diff.layerViolations = delta(checkLayers(base, opts.layers), checkLayers(head, opts.layers), violationKey, (a, b) => cmp(violationKey(a), violationKey(b)));
  }
  return diff;
}

// ---- markdown --------------------------------------------------------------------------------

/** Names come from the repository's own files, so they go in code spans and cannot add links, images or HTML. */
const code = (text: string): string => `\`${safePrint(text).replace(/\s+/g, ' ').replace(/`/g, "'")}\``;

export interface MarkdownOptions {
  /** Most items listed in each section; the rest are counted. */
  limit?: number;
}

/** A pull-request comment: the counts, then each kind of change, most important first. */
export function formatDiffMarkdown(diff: GraphDiff, opts: MarkdownOptions = {}): string {
  const limit = opts.limit ?? 30;
  const lines: string[] = ['## Knowledge graph changes', ''];

  const section = <T>(title: string, items: readonly T[], show: (t: T) => string) => {
    if (items.length === 0) return;
    lines.push(`### ${title} (${items.length})`, '');
    for (const t of items.slice(0, limit)) lines.push(`- ${show(t)}`);
    if (items.length > limit) lines.push(`- ...and ${items.length - limit} more`);
    lines.push('');
  };
  const where = (r: { type: string; sourceFile?: string; line?: number }) => `${r.type}${r.sourceFile === undefined ? '' : `, ${code(r.sourceFile)}${r.line === undefined ? '' : `:${r.line}`}`}`;
  const edge = (r: RelationshipChange) => `${code(r.from)} → ${code(r.to)} (${where(r)})`;
  const cyclePath = (c: Cycle) => c.path.map(code).join(' → ');
  const violation = (v: LayerViolation) => `${code(v.fromLayer)} → ${code(v.toLayer)}: ${code(v.from)} → ${code(v.to)} (${where(v)})`;
  const entity = (e: EntityChange) => code(e.id);

  const rows: [string, number, number][] = [
    ['Entities', diff.entities.added.length, diff.entities.removed.length],
    ['Dependencies', diff.relationships.added.length, diff.relationships.removed.length],
    ['Cycles', diff.cycles.added.length, diff.cycles.removed.length],
  ];
  if (diff.layerViolations) rows.push(['Layer violations', diff.layerViolations.added.length, diff.layerViolations.removed.length]);
  if (rows.every(([, a, r]) => a === 0 && r === 0)) {
    lines.push('No structural change.', '');
    return lines.join('\n');
  }
  lines.push('| | Added | Removed |', '| --- | ---: | ---: |', ...rows.map(([name, a, r]) => `| ${name} | ${a} | ${r} |`), '');

  section('New cycles', diff.cycles.added, cyclePath);
  if (diff.layerViolations) section('New layer violations', diff.layerViolations.added, violation);
  section('Added dependencies', diff.relationships.added, edge);
  section('Removed dependencies', diff.relationships.removed, edge);
  section('Added entities', diff.entities.added, entity);
  section('Removed entities', diff.entities.removed, entity);
  section('Cycles removed', diff.cycles.removed, cyclePath);
  if (diff.layerViolations) section('Layer violations removed', diff.layerViolations.removed, violation);
  return lines.join('\n');
}

// ---- unused ----------------------------------------------------------------------------------

export interface UnusedCandidate {
  id: string;
  kind: EntityKind;
  file: string;
  line?: number;
  /** `no-dependants`: nothing depends on it. `tests-only`: only test files do. */
  reason: 'no-dependants' | 'tests-only';
  /** Prose (a README, a doc) mentions it. That is not a use, but it often means a public API. */
  documented: boolean;
}

export interface UnusedReport {
  /** Exported functions, classes, types and variables with no dependant. */
  symbols: UnusedCandidate[];
  /** Source files nothing imports. */
  files: UnusedCandidate[];
}

const SYMBOL_KINDS: readonly EntityKind[] = ['function', 'class', 'enum', 'variable'];
/** Interfaces and type aliases are erased at run time and are often used only as annotations, which leave few edges. */
const TYPE_KINDS: readonly EntityKind[] = ['interface', 'type'];
const CODE_LANGUAGES = new Set(['typescript', 'javascript', 'python', 'go', 'java', 'csharp', 'php', 'rust']);
/** Files that nothing imports by design: entry points, declarations, tool configuration. */
const ENTRY_FILE = /(^|\/)((index|main|cli|setup|conftest|__init__|__main__)\.[^/.]+|[^/]+\.d\.ts|[^/]+\.config\.[^/.]+)$/;
const USE_TYPES = new Set<RelType>([...RUNTIME_TYPES, 'type-depends-on']);

/**
 * Code that looks unused: no edge in the graph depends on it. This is a list of places to look, not of things to delete.
 * A dynamic import, a framework that finds files by name, a public API or a script run by hand all leave no edge.
 */
export interface UnusedOptions {
  /** Also list exported interfaces and type aliases. Off by default: they produce many false alarms. */
  includeTypes?: boolean;
}

export function unusedCandidates(graph: Graph, opts: UnusedOptions = {}): UnusedReport {
  const symbolKinds = opts.includeTypes ? [...SYMBOL_KINDS, ...TYPE_KINDS] : SYMBOL_KINDS;
  const byId = new Map(graph.entities.map((e) => [e.id, e]));
  const testFiles = new Set(graph.entities.filter((e) => e.kind === 'file' && e.metadata.isTest === true).map((e) => e.file_path));
  const isTestFile = (path: string | undefined): boolean => path !== undefined && testFiles.has(path);

  // Who depends on each entity, as the files they sit in (an entity without a file counts as a non-test source).
  const users = new Map<string, Set<string | undefined>>();
  const mentioned = new Set<string>();
  const usersOfFile = new Map<string, Set<string | undefined>>();
  // An import names what it takes from a file but points at the file, so the names are kept per file: file -> name -> importers.
  // `*` stands for "everything": a namespace import, a re-export of everything, or an import that names nothing.
  const importedNames = new Map<string, Map<string, Set<string | undefined>>>();
  const addSource = <K>(m: Map<K, Set<string | undefined>>, key: K, source: string | undefined) => {
    const set = m.get(key) ?? new Set();
    set.add(source);
    m.set(key, set);
  };
  for (const r of graph.relationships) {
    const s = byId.get(r.source_entity_id);
    const t = byId.get(r.target_entity_id);
    if (!s || !t || s.id === t.id) continue;
    if (r.relationship_type === 'references') {
      mentioned.add(t.id);
      continue;
    }
    if (!USE_TYPES.has(r.relationship_type)) continue;
    addSource(users, t.id, s.file_path);
    if (t.file_path !== undefined && t.file_path !== s.file_path) {
      addSource(usersOfFile, t.file_path, s.file_path);
      if (t.kind === 'file' && (r.relationship_type === 'imports' || r.relationship_type === 'type-depends-on')) {
        const named = Array.isArray(r.metadata.specifiers) ? (r.metadata.specifiers as unknown[]).filter((n): n is string => typeof n === 'string') : [];
        // An import that names nothing is a side effect only when the extractor says so; otherwise it may use any export.
        const names = named.length > 0 ? named : r.metadata.form === 'side-effect' ? [] : ['*'];
        const perFile = importedNames.get(t.file_path) ?? new Map<string, Set<string | undefined>>();
        for (const n of names) addSource(perFile, n, s.file_path);
        importedNames.set(t.file_path, perFile);
      }
    }
  }
  const usersOfSymbol = (e: Entity): Set<string | undefined> => {
    const all = new Set(users.get(e.id));
    const perFile = importedNames.get(e.file_path ?? '');
    const exportNames = Array.isArray(e.metadata.exportNames) ? (e.metadata.exportNames as string[]) : [e.name];
    for (const n of [...exportNames, '*']) for (const f of perFile?.get(n) ?? []) all.add(f);
    return all;
  };

  const reasonOf = (sources: Set<string | undefined> | undefined): UnusedCandidate['reason'] | undefined => {
    if (sources === undefined || sources.size === 0) return 'no-dependants';
    return [...sources].every(isTestFile) ? 'tests-only' : undefined;
  };
  const candidate = (e: Entity, reason: UnusedCandidate['reason']): UnusedCandidate => {
    const c: UnusedCandidate = { id: e.id, kind: e.kind, file: e.file_path ?? '', reason, documented: mentioned.has(e.id) };
    if (e.line_start !== undefined) c.line = e.line_start;
    return c;
  };

  const symbols: UnusedCandidate[] = [];
  const files: UnusedCandidate[] = [];
  for (const e of graph.entities) {
    if (e.file_path === undefined || isTestFile(e.file_path)) continue;
    if (e.kind === 'file') {
      if (e.language === undefined || !CODE_LANGUAGES.has(e.language) || ENTRY_FILE.test(e.file_path)) continue;
      const reason = reasonOf(usersOfFile.get(e.file_path));
      if (reason !== undefined) files.push(candidate(e, reason));
    } else if (symbolKinds.includes(e.kind) && e.metadata.exported === true) {
      const reason = reasonOf(usersOfSymbol(e));
      if (reason !== undefined) symbols.push(candidate(e, reason));
    }
  }
  const order = (a: UnusedCandidate, b: UnusedCandidate) => cmp(a.id, b.id);
  return { symbols: symbols.sort(order), files: files.sort(order) };
}
