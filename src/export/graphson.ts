import type { ExportAdapter, Feature, Graph } from '../contracts.js';
import { byId, FEATURES, stable, structuralProblems, writeFiles } from './common.js';

/**
 * GraphSON 3.0 in TinkerPop's adjacency-list layout: one vertex per line, each with its outgoing and incoming edges.
 * The files follow the layout of TinkerPop's own sample graph; they have not been loaded into a TinkerPop server.
 * Entity and relationship ids are the element ids, so nothing is hashed: JSON has no syntax a name can break.
 */
type Json = string | number | { '@type': string; '@value': number } | Record<string, unknown>;

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const int = (n: number): Json => ({ '@type': 'g:Int64', '@value': n });
const dbl = (n: number): Json => ({ '@type': 'g:Double', '@value': n });

function graphson(g: Graph): { body: string; replaced: number } {
  let replaced = 0;
  const str = (s: string): string => s.replace(LONE_SURROGATE, () => (replaced++, '\ufffd'));
  const json = (m: Record<string, unknown>): string => str(JSON.stringify(stable(m)));

  const out = new Map<string, Map<string, unknown[]>>();
  const into = new Map<string, Map<string, unknown[]>>();
  const push = (side: Map<string, Map<string, unknown[]>>, vertex: string, label: string, edge: unknown) => {
    const labels = side.get(vertex) ?? new Map<string, unknown[]>();
    side.set(vertex, labels);
    const list = labels.get(label) ?? [];
    labels.set(label, list);
    list.push(edge);
  };
  for (const r of byId(g.relationships)) {
    const properties: Record<string, Json> = { weight: dbl(r.weight), confidence: dbl(r.confidence) };
    if (r.source_file !== undefined) properties['source_file'] = str(r.source_file);
    if (r.line_number !== undefined) properties['line_number'] = int(r.line_number);
    if (r.evidence !== undefined) properties['evidence'] = str(r.evidence);
    if (Object.keys(r.metadata).length > 0) properties['metadata_json'] = json(r.metadata);
    push(out, r.source_entity_id, r.relationship_type, { id: r.id, inV: r.target_entity_id, properties });
    push(into, r.target_entity_id, r.relationship_type, { id: r.id, outV: r.source_entity_id, properties });
  }
  const edges = (side: Map<string, Map<string, unknown[]>>, id: string): Record<string, unknown[]> | undefined => {
    const labels = side.get(id);
    if (labels === undefined) return undefined;
    return Object.fromEntries([...labels.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));
  };

  let propertyId = 0;
  const lines: string[] = [];
  for (const e of byId(g.entities)) {
    const properties: Record<string, unknown[]> = {};
    const add = (name: string, value: Json | undefined) => {
      if (value !== undefined) properties[name] = [{ id: int(propertyId++), value }];
    };
    const text = (name: string, v: string | undefined) => add(name, v === undefined ? undefined : str(v));
    add('name', str(e.name));
    text('description', e.description);
    text('file_path', e.file_path);
    add('line_start', e.line_start === undefined ? undefined : int(e.line_start));
    add('line_end', e.line_end === undefined ? undefined : int(e.line_end));
    text('language', e.language);
    text('module', e.module);
    text('namespace', e.namespace);
    text('visibility', e.visibility);
    text('source_hash', e.source_hash);
    add('metadata_json', Object.keys(e.metadata).length > 0 ? json(e.metadata) : undefined);
    const vertex: Record<string, unknown> = { id: e.id, label: e.kind };
    const outE = edges(out, e.id);
    const inE = edges(into, e.id);
    if (outE) vertex['outE'] = outE;
    if (inE) vertex['inE'] = inE;
    vertex['properties'] = properties;
    lines.push(JSON.stringify(vertex));
  }
  return { body: lines.length === 0 ? '' : `${lines.join('\n')}\n`, replaced };
}

export const graphsonAdapter: ExportAdapter = {
  async export(graph, out, options) {
    const problems = structuralProblems(graph);
    const failed = problems.some((p) => p.severity === 'error');
    const { body, replaced } = failed ? { body: '', replaced: 0 } : graphson(graph);
    const losses = ['Metadata is stored as one JSON string property (metadata_json) because TinkerPop properties are flat.'];
    if (graph.unresolved.length > 0) losses.push(`${graph.unresolved.length} unresolved references are not exported: they have no target node.`);
    if (replaced > 0) losses.push(`${replaced} unpaired surrogate characters in text were replaced with U+FFFD.`);
    return writeFiles(problems, out, options, [['graph.graphson', body]], losses);
  },
  validate: structuralProblems,
  getSupportedFeatures: () => [...FEATURES] as Feature[],
  getFormatMetadata: () => ({ name: 'graphson', extension: 'graphson', mediaType: 'application/vnd.gremlin-v3.0+json' }),
};
