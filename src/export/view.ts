import { cycles } from '../analysis.js';
import type { Graph } from '../contracts.js';
import { RUNTIME_TYPES } from '../schema.js';
import { byId } from './common.js';

export interface ViewNode {
  id: string;
  label: string;
  inCycle: boolean;
  external: boolean;
}
export interface ViewEdge {
  from: string;
  to: string;
  /** True when every edge between the two files is type-only. */
  typeOnly: boolean;
}
export interface FileView {
  nodes: ViewNode[];
  edges: ViewEdge[];
  /** Entities and relationships the view does not draw on their own. */
  hiddenEntities: number;
  hiddenRelationships: number;
}

const DRAWN = new Set<string>([...RUNTIME_TYPES, 'type-depends-on']);

/**
 * The file-level dependency view that DOT and Mermaid draw: one node per file and per external module that
 * something depends on. Symbol-level edges are lifted onto the files that hold the symbols. Edges inside one
 * file, `contains` and prose `references` are not drawn. Nodes and edges are sorted so the output is stable.
 */
export function fileView(graph: Graph): FileView {
  const entities = new Map(graph.entities.map((e) => [e.id, e]));
  const fileIdOf = new Map<string, string>();
  for (const e of graph.entities) if (e.kind === 'file' && e.file_path !== undefined) fileIdOf.set(e.file_path, e.id);

  /** The node an entity is drawn as, if any. */
  const owner = (id: string): string | undefined => {
    const e = entities.get(id);
    if (e === undefined) return undefined;
    if (e.kind === 'file' || e.kind === 'external-module') return e.id;
    return e.file_path === undefined ? undefined : fileIdOf.get(e.file_path);
  };

  const pairs = new Map<string, ViewEdge>();
  const used = new Set<string>();
  let drawn = 0;
  for (const r of byId(graph.relationships)) {
    if (!DRAWN.has(r.relationship_type)) continue;
    const from = owner(r.source_entity_id);
    const to = owner(r.target_entity_id);
    if (from === undefined || to === undefined || from === to) continue;
    drawn++;
    const key = `${from}\u0000${to}`;
    const typeOnly = r.relationship_type === 'type-depends-on';
    const seen = pairs.get(key);
    if (seen === undefined) pairs.set(key, { from, to, typeOnly });
    else if (!typeOnly) seen.typeOnly = false;
    used.add(from);
    used.add(to);
  }

  const inCycle = new Set<string>();
  for (const c of cycles(graph)) for (const n of c.nodes) inCycle.add(n);

  const nodes: ViewNode[] = byId(graph.entities)
    .filter((e) => e.kind === 'file' || (e.kind === 'external-module' && used.has(e.id)))
    .map((e) => ({
      id: e.id,
      label: e.kind === 'file' ? (e.file_path ?? e.name) : e.name,
      inCycle: inCycle.has(e.id),
      external: e.kind === 'external-module',
    }));
  const edges = [...pairs.values()].sort((a, b) => (a.from + a.to < b.from + b.to ? -1 : a.from + a.to > b.from + b.to ? 1 : 0));
  return { nodes, edges, hiddenEntities: graph.entities.length - nodes.length, hiddenRelationships: graph.relationships.length - drawn };
}

/** Text made safe for a one-line label: line breaks and control characters become spaces, lone surrogates U+FFFD. Counts what it changed. */
export class LabelText {
  changed = 0;
  flat(s: string): string {
    let out = '';
    for (const ch of s) {
      const c = ch.codePointAt(0)!;
      if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029) out += ' ';
      else if (c >= 0xd800 && c <= 0xdfff) {
        out += '\ufffd';
        this.changed++;
      } else out += ch;
    }
    return out;
  }
}

export function viewLosses(graph: Graph, view: FileView, text: LabelText, kind: string): string[] {
  const out = [
    `${kind} is a file-level view: ${view.hiddenEntities} of ${graph.entities.length} entities (symbols, directories, the project) and ${view.hiddenRelationships} of ${graph.relationships.length} relationships (structural, prose and same-file edges) are not drawn on their own; symbol edges appear lifted onto their files.`,
    'Line breaks and control characters in labels are replaced with spaces; weights, confidence, evidence and metadata are not included.',
  ];
  if (graph.unresolved.length > 0) out.push(`${graph.unresolved.length} unresolved references are not exported: they have no target node.`);
  if (text.changed > 0) out.push(`${text.changed} unpaired surrogate characters in labels were replaced with U+FFFD.`);
  return out;
}
