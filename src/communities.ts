import type { Graph } from './contracts.js';
import { checkLayers, type LayerRule } from './layers.js';
import { fileView } from './export/view.js';

export interface Community {
  /** The folder most of its files are in; `(root)` for the project folder. */
  name: string;
  size: number;
  /** File ids, sorted. */
  files: string[];
  /** Dependencies between two files of this group, each pair of files counted once. */
  internalEdges: number;
  /** Dependencies between a file of this group and a file of another group or a file in none. */
  externalEdges: number;
  /** internalEdges / (internalEdges + externalEdges), rounded to two decimals. */
  cohesion: number;
}

export interface CommunityReport {
  /** Groups of two or more files, largest first. */
  communities: Community[];
  /** Files in no group: nothing depends on them and they depend on nothing that counts. */
  unassigned: string[];
  /** How much more the groups keep to themselves than chance would (-0.5 to 1; above 0.3 is a real structure). 0 when there is nothing to group. */
  modularity: number;
}

export interface CommunityOptions {
  /** Count type-only dependencies. Default true. */
  includeTypes?: boolean;
  /** Include test files. Default false: a test imports many modules and ties groups together that the code keeps apart. */
  includeTests?: boolean;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Louvain: move nodes to the neighbouring group that raises modularity most, merge groups into nodes, repeat. Nodes are visited in index order, so the result is stable. */
function louvain(count: number, adjacency: Map<number, number>[]): number[] {
  let adj = adjacency;
  let self: number[] = new Array<number>(count).fill(0);
  /** Final group of each original node, as an index into the current level's nodes. */
  let member = Array.from({ length: count }, (_, i) => i);
  for (;;) {
    const size = adj.length;
    const degree = adj.map((m, i) => [...m.values()].reduce((a, b) => a + b, 0) + 2 * self[i]!);
    const m2 = degree.reduce((a, b) => a + b, 0);
    if (m2 === 0) break;
    const group = Array.from({ length: size }, (_, i) => i);
    const total = [...degree];
    let moved = false;
    for (let pass = 0; pass < 100; pass++) {
      let changed = false;
      for (let i = 0; i < size; i++) {
        const own = group[i]!;
        const toGroup = new Map<number, number>();
        for (const [j, w] of adj[i]!) toGroup.set(group[j]!, (toGroup.get(group[j]!) ?? 0) + w);
        total[own] = total[own]! - degree[i]!;
        let best = own;
        let bestGain = (toGroup.get(own) ?? 0) - (total[own]! * degree[i]!) / m2;
        for (const g of [...toGroup.keys()].sort((a, b) => a - b)) {
          const gain = toGroup.get(g)! - (total[g]! * degree[i]!) / m2;
          if (gain > bestGain + 1e-12) {
            best = g;
            bestGain = gain;
          }
        }
        total[best] = total[best]! + degree[i]!;
        if (best !== own) {
          group[i] = best;
          changed = moved = true;
        }
      }
      if (!changed) break;
    }
    if (!moved) break;
    // Merge each group into one node of the next level.
    const ids = [...new Set(group)].sort((a, b) => a - b);
    const renumber = new Map(ids.map((g, k) => [g, k]));
    const next: Map<number, number>[] = ids.map(() => new Map());
    const nextSelf: number[] = ids.map(() => 0);
    for (let i = 0; i < size; i++) {
      const ci = renumber.get(group[i]!)!;
      nextSelf[ci] = nextSelf[ci]! + self[i]!;
      for (const [j, w] of adj[i]!) {
        const cj = renumber.get(group[j]!)!;
        if (ci === cj) {
          if (j > i) nextSelf[ci] = nextSelf[ci]! + w;
        } else next[ci]!.set(cj, (next[ci]!.get(cj) ?? 0) + w);
      }
    }
    member = member.map((g) => renumber.get(group[g]!)!);
    adj = next;
    self = nextSelf;
  }
  return member;
}

/** The folder of a file path, or "" for the project folder. */
const folderOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));

/**
 * Groups of files that depend on each other more than on the rest, found from the file-level dependency graph
 * (Louvain modularity). A group is named after the folder most of its files are in. This finds what the code does,
 * which can differ from what the folders say; that difference is the point.
 */
export function communities(graph: Graph, opts: CommunityOptions = {}): CommunityReport {
  const includeTypes = opts.includeTypes ?? true;
  const view = fileView(graph);
  const entities = new Map(graph.entities.map((e) => [e.id, e]));
  const counted = view.nodes
    .map((n) => entities.get(n.id)!)
    .filter((e) => e.kind === 'file' && (opts.includeTests === true || e.metadata.isTest !== true))
    .map((e) => e.id)
    .sort(cmp);
  const index = new Map(counted.map((id, i) => [id, i]));
  const adj: Map<number, number>[] = counted.map(() => new Map());
  let edges = 0;
  for (const e of view.edges) {
    const a = index.get(e.from);
    const b = index.get(e.to);
    if (a === undefined || b === undefined || (e.typeOnly && !includeTypes) || adj[a]!.has(b)) continue;
    // A pair that depends on each other both ways is still one tie.
    adj[a]!.set(b, 1);
    adj[b]!.set(a, 1);
    edges++;
  }

  const member = louvain(counted.length, adj);
  const byGroup = new Map<number, number[]>();
  member.forEach((g, i) => byGroup.set(g, [...(byGroup.get(g) ?? []), i]));
  const stats = [...byGroup.values()].map((nodes) => {
    const set = new Set(nodes);
    let internal = 0;
    let external = 0;
    let degrees = 0;
    for (const i of nodes) {
      for (const j of adj[i]!.keys()) {
        degrees++;
        if (set.has(j)) internal += i < j ? 1 : 0;
        else external++;
      }
    }
    return { nodes, internal, external, degrees };
  });
  const raw = stats
    .filter((g) => g.nodes.length >= 2)
    .map((g) => {
      const files = g.nodes.map((i) => counted[i]!);
      const tally = new Map<string, number>();
      for (const id of files) {
        const f = folderOf(entities.get(id)!.file_path ?? '');
        tally.set(f, (tally.get(f) ?? 0) + 1);
      }
      const folder = [...tally].sort((x, y) => y[1] - x[1] || cmp(x[0], y[0]))[0]![0];
      return { ...g, folder: folder === '' ? '(root)' : folder, files };
    });
  const inGroup = new Set(raw.flatMap((g) => g.nodes));
  raw.sort((a, b) => b.files.length - a.files.length || cmp(a.folder, b.folder) || cmp(a.files[0]!, b.files[0]!));
  const seen = new Map<string, number>();
  const result: Community[] = raw.map((g) => {
    const k = (seen.get(g.folder) ?? 0) + 1;
    seen.set(g.folder, k);
    return {
      name: k === 1 ? g.folder : `${g.folder} ${k}`,
      size: g.files.length,
      files: g.files,
      internalEdges: g.internal,
      externalEdges: g.external,
      cohesion: Math.round((g.internal / (g.internal + g.external)) * 100) / 100,
    };
  });

  let modularity = 0;
  // Every group counts, a single file included: it adds no internal edge but its degree still weighs against the others.
  if (edges > 0) for (const g of stats) modularity += g.internal / edges - (g.degrees / (2 * edges)) ** 2;
  return {
    communities: result,
    unassigned: counted.filter((_, i) => !inGroup.has(i)),
    modularity: Math.round(modularity * 1e6) / 1e6,
  };
}

/** A layer name the config accepts: letters, digits, spaces, dots, dashes and underscores, at most 64. */
function layerName(community: string, taken: Set<string>): string {
  const base = (community === '(root)' ? 'root' : community.replace(/[^\w .-]/g, '-')).slice(0, 60) || 'group';
  let name = base;
  for (let k = 2; taken.has(name); k++) name = `${base} ${k}`;
  taken.add(name);
  return name;
}

/**
 * A `layers` block for kg.config.json that matches the groups: a folder glob where one group owns every file
 * directly in the folder, a file path otherwise. `allow` lists the layers each one depends on today, so the rules pass
 * on this graph and anything new that crosses a boundary shows up. Cycles between groups are allowed as they are:
 * tighten the list by hand.
 */
export function suggestLayers(graph: Graph, report: CommunityReport): LayerRule[] {
  const pathOf = new Map(graph.entities.filter((e) => e.kind === 'file' && e.file_path !== undefined).map((e) => [e.id, e.file_path!]));
  const filesIn = new Map<string, string[]>();
  for (const p of pathOf.values()) filesIn.set(folderOf(p), [...(filesIn.get(folderOf(p)) ?? []), p]);
  const taken = new Set<string>();
  const rules: LayerRule[] = report.communities.slice(0, 50).map((c) => {
    const mine = new Set(c.files.map((id) => pathOf.get(id)!));
    const paths: string[] = [];
    const folders = new Set([...mine].map(folderOf));
    for (const folder of [...folders].sort(cmp)) {
      const there = filesIn.get(folder)!;
      if (there.every((p) => mine.has(p))) paths.push(folder === '' ? '*' : `${folder}/*`);
      else paths.push(...there.filter((p) => mine.has(p)).sort(cmp));
    }
    return { name: layerName(c.name, taken), paths: paths.slice(0, 50), allow: [] };
  });
  // The dependencies that exist now are the ones to allow.
  for (const v of checkLayers(graph, rules)) {
    const from = rules.find((r) => r.name === v.fromLayer)!;
    if (!from.allow.includes(v.toLayer)) from.allow.push(v.toLayer);
  }
  for (const r of rules) r.allow.sort(cmp);
  return rules;
}
