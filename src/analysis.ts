import type { Graph } from './contracts.js';
import { DEPENDENCY_TYPES, RUNTIME_TYPES, type Entity, type EntityKind, type RelType, type Relationship } from './schema.js';

export class AnalysisError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AnalysisError';
  }
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// ---- cycles ----------------------------------------------------------------------------------

export type CycleScope = 'runtime' | 'type' | 'all';

export interface CycleOptions {
  /** `runtime` (default): value edges only. `type`: type-only edges. `all`: both. `contains` and prose references never count. */
  scope?: CycleScope;
  /** Count dynamic `import()` edges. Off by default, as they are usually deliberate cycle breakers. */
  includeDynamic?: boolean;
}

export interface Cycle {
  /** File entity ids in the cycle, sorted. */
  nodes: string[];
  /** One shortest cycle through the smallest node, first node repeated at the end. */
  path: string[];
  selfLoop: boolean;
}

const SCOPE_TYPES: Record<CycleScope, readonly RelType[]> = {
  runtime: RUNTIME_TYPES,
  type: ['type-depends-on'],
  all: [...RUNTIME_TYPES, 'type-depends-on'],
};

/**
 * Cycles between files. Symbol-level edges (calls, extends) are lifted onto the files that hold them;
 * an edge inside one file is not a cycle. Entities without a file (external modules, the project) are ignored.
 */
/** The file an entity lives in. An external module is outside the repo, whatever path it carries. */
function repoFile(e: Entity | undefined): string | undefined {
  return e === undefined || e.kind === 'external-module' ? undefined : e.file_path;
}

export function cycles(graph: Graph, opts: CycleOptions = {}): Cycle[] {
  const types = new Set<RelType>(SCOPE_TYPES[opts.scope ?? 'runtime']);
  const byId = new Map(graph.entities.map((e) => [e.id, e]));
  const fileIdOf = new Map<string, string>();
  for (const e of graph.entities) if (e.kind === 'file' && e.file_path !== undefined) fileIdOf.set(e.file_path, e.id);

  const adj = new Map<string, Set<string>>();
  const selfLoops = new Set<string>();
  for (const r of graph.relationships) {
    if (!types.has(r.relationship_type)) continue;
    if (r.relationship_type === 'imports' && r.metadata.dynamic === true && !opts.includeDynamic) continue;
    const s = repoFile(byId.get(r.source_entity_id));
    const t = repoFile(byId.get(r.target_entity_id));
    if (s === undefined || t === undefined) continue;
    if (s === t) {
      // Only a file importing itself. A function calling itself is recursion, not a dependency cycle.
      if (r.source_entity_id === r.target_entity_id && byId.get(r.source_entity_id)?.kind === 'file') selfLoops.add(s);
      continue;
    }
    if (!adj.has(s)) adj.set(s, new Set());
    adj.get(s)!.add(t);
    if (!adj.has(t)) adj.set(t, new Set());
  }
  for (const s of selfLoops) if (!adj.has(s)) adj.set(s, new Set());

  const nodes = [...adj.keys()].sort(cmp);
  const next = new Map<string, string[]>(nodes.map((n) => [n, [...adj.get(n)!].sort(cmp)]));
  const toId = (path: string): string => fileIdOf.get(path) ?? `file:${path}`;

  const out: Cycle[] = [];
  for (const comp of stronglyConnected(nodes, next)) {
    const selfLoop = comp.length === 1 && selfLoops.has(comp[0]!);
    if (comp.length < 2 && !selfLoop) continue;
    comp.sort(cmp);
    out.push({ nodes: comp.map(toId), path: shortestCycle(comp[0]!, new Set(comp), next).map(toId), selfLoop });
  }
  return out.sort((a, b) => cmp(a.nodes[0]!, b.nodes[0]!));
}

/** Tarjan's algorithm, iterative so a 30,000-file chain cannot overflow the stack. */
function stronglyConnected(nodes: string[], next: Map<string, string[]>): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const comps: string[][] = [];
  let counter = 0;
  for (const root of nodes) {
    if (index.has(root)) continue;
    const work: { node: string; i: number }[] = [{ node: root, i: 0 }];
    index.set(root, counter);
    low.set(root, counter++);
    stack.push(root);
    onStack.add(root);
    while (work.length > 0) {
      const frame = work[work.length - 1]!;
      const succ = next.get(frame.node)!;
      if (frame.i < succ.length) {
        const w = succ[frame.i++]!;
        if (!index.has(w)) {
          index.set(w, counter);
          low.set(w, counter++);
          stack.push(w);
          onStack.add(w);
          work.push({ node: w, i: 0 });
        } else if (onStack.has(w)) {
          low.set(frame.node, Math.min(low.get(frame.node)!, index.get(w)!));
        }
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent) low.set(parent.node, Math.min(low.get(parent.node)!, low.get(frame.node)!));
      if (low.get(frame.node) === index.get(frame.node)) {
        const comp: string[] = [];
        let w: string;
        do {
          w = stack.pop()!;
          onStack.delete(w);
          comp.push(w);
        } while (w !== frame.node);
        comps.push(comp);
      }
    }
  }
  return comps;
}

function shortestCycle(start: string, members: Set<string>, next: Map<string, string[]>): string[] {
  const prev = new Map<string, string>();
  let frontier = [start];
  const seen = new Set<string>();
  while (frontier.length > 0) {
    const nextFrontier: string[] = [];
    for (const n of frontier) {
      for (const w of next.get(n)!) {
        if (w === start) {
          const path = [start];
          for (let at = n; at !== start; at = prev.get(at)!) path.splice(1, 0, at);
          return [...path, start];
        }
        if (members.has(w) && !seen.has(w)) {
          seen.add(w);
          prev.set(w, n);
          nextFrontier.push(w);
        }
      }
    }
    frontier = nextFrontier;
  }
  return [start, start];
}

// ---- impact ----------------------------------------------------------------------------------

export interface ImpactOptions {
  /** Also follow compile-time `type-depends-on` edges. Off by default: they do not exist at run time. */
  includeTypes?: boolean;
  maxDepth?: number;
  /** Old id -> new id for entities that moved, from the store. */
  aliases?: Record<string, string>;
}

export interface ImpactHit {
  id: string;
  kind: EntityKind;
  file_path?: string;
  /** Number of dependency edges between this entity and the one asked about. */
  depth: number;
  /** The edge type that first reached this entity. */
  via: RelType;
  /** Lowest edge confidence on the path that reached it; below 1 means a heuristic edge is involved. */
  confidence: number;
}

/**
 * Everything that depends on `id`, directly or through other dependants. Asking about a file includes the
 * symbols declared in it, because other files call those symbols rather than the file.
 */
export function impact(graph: Graph, id: string, opts: ImpactOptions = {}): ImpactHit[] {
  const byId = new Map(graph.entities.map((e) => [e.id, e]));
  const start = byId.has(id) ? id : (opts.aliases?.[id] ?? id);
  const origin = byId.get(start);
  if (!origin) throw new AnalysisError(`no entity with id ${id}`);

  const seeds = new Set([start]);
  if (origin.kind === 'file' && origin.file_path !== undefined) {
    for (const e of graph.entities) if (e.file_path === origin.file_path) seeds.add(e.id);
  }

  const types = new Set<RelType>(opts.includeTypes ? [...RUNTIME_TYPES, 'type-depends-on'] : RUNTIME_TYPES);
  const incoming = new Map<string, Relationship[]>();
  for (const r of graph.relationships) {
    if (!types.has(r.relationship_type)) continue;
    const list = incoming.get(r.target_entity_id) ?? [];
    list.push(r);
    incoming.set(r.target_entity_id, list);
  }

  const best = new Map<string, ImpactHit>();
  let frontier = [...seeds].sort(cmp).map((s) => ({ id: s, confidence: 1 }));
  const visited = new Set(seeds);
  const limit = opts.maxDepth ?? Infinity;
  for (let depth = 1; depth <= limit && frontier.length > 0; depth++) {
    const nextFrontier: typeof frontier = [];
    for (const node of frontier) {
      const edges = (incoming.get(node.id) ?? []).slice().sort((a, b) => cmp(a.source_entity_id, b.source_entity_id) || cmp(a.relationship_type, b.relationship_type));
      for (const r of edges) {
        const src = byId.get(r.source_entity_id);
        if (!src || visited.has(src.id)) continue;
        visited.add(src.id);
        const confidence = Math.min(node.confidence, r.confidence);
        best.set(src.id, hit(src, depth, r.relationship_type, confidence));
        nextFrontier.push({ id: src.id, confidence });
      }
    }
    frontier = nextFrontier.sort((a, b) => cmp(a.id, b.id));
  }
  return [...best.values()].sort((a, b) => a.depth - b.depth || cmp(a.id, b.id));
}

function hit(e: Entity, depth: number, via: RelType, confidence: number): ImpactHit {
  const h: ImpactHit = { id: e.id, kind: e.kind, depth, via, confidence };
  if (e.file_path !== undefined) h.file_path = e.file_path;
  return h;
}

// ---- hubs ------------------------------------------------------------------------------------

export interface HubOptions {
  top?: number;
  /** Only entities of this kind. */
  kind?: EntityKind;
  /** Edge types to count; defaults to every dependency type (never `contains`). */
  types?: readonly RelType[];
}

export interface Hub {
  id: string;
  kind: EntityKind;
  /** Distinct entities that depend on this one. */
  fanIn: number;
  /** Distinct entities this one depends on. */
  fanOut: number;
  total: number;
}

/** The most connected entities. Counts distinct neighbours, so a value and a type import of one file count once. */
export function hubs(graph: Graph, opts: HubOptions = {}): Hub[] {
  const types = new Set<RelType>(opts.types ?? DEPENDENCY_TYPES);
  const kinds = new Map(graph.entities.map((e) => [e.id, e.kind]));
  const fanIn = new Map<string, Set<string>>();
  const fanOut = new Map<string, Set<string>>();
  const add = (m: Map<string, Set<string>>, k: string, v: string) => {
    if (!m.has(k)) m.set(k, new Set());
    m.get(k)!.add(v);
  };
  for (const r of graph.relationships) {
    const s = r.source_entity_id, t = r.target_entity_id;
    if (!types.has(r.relationship_type) || s === t || !kinds.has(s) || !kinds.has(t)) continue;
    add(fanOut, s, t);
    add(fanIn, t, s);
  }
  const rows: Hub[] = [];
  for (const [id, kind] of kinds) {
    if (kind === 'project' || kind === 'directory') continue; // structural roots, not design hubs
    if (opts.kind !== undefined && kind !== opts.kind) continue;
    const i = fanIn.get(id)?.size ?? 0;
    const o = fanOut.get(id)?.size ?? 0;
    if (i + o > 0) rows.push({ id, kind, fanIn: i, fanOut: o, total: i + o });
  }
  rows.sort((a, b) => b.total - a.total || cmp(a.id, b.id));
  return rows.slice(0, opts.top ?? 10);
}
