import type { ExportAdapter, Feature, Graph } from '../contracts.js';
import { byId, FEATURES, NOTICE, opaqueIds, stable, structuralProblems, writeFiles } from './common.js';
import { replacedNote, XmlText } from './xml.js';

type Kind = 'string' | 'int' | 'double';
type Field<T> = [name: string, type: Kind, get: (item: T) => string | number | undefined];

const json = (v: unknown): string => JSON.stringify(stable(v));

const NODE_FIELDS: Field<Graph['entities'][number]>[] = [
  ['kg_id', 'string', (e) => e.id],
  ['name', 'string', (e) => e.name],
  ['kind', 'string', (e) => e.kind],
  ['description', 'string', (e) => e.description],
  ['file_path', 'string', (e) => e.file_path],
  ['line_start', 'int', (e) => e.line_start],
  ['line_end', 'int', (e) => e.line_end],
  ['language', 'string', (e) => e.language],
  ['module', 'string', (e) => e.module],
  ['namespace', 'string', (e) => e.namespace],
  ['visibility', 'string', (e) => e.visibility],
  ['source_hash', 'string', (e) => e.source_hash],
  ['metadata_json', 'string', (e) => json(e.metadata)],
];

const EDGE_FIELDS: Field<Graph['relationships'][number]>[] = [
  ['kg_id', 'string', (r) => r.id],
  ['type', 'string', (r) => r.relationship_type],
  ['weight', 'double', (r) => r.weight],
  ['confidence', 'double', (r) => r.confidence],
  ['source_file', 'string', (r) => r.source_file],
  ['line_number', 'int', (r) => r.line_number],
  ['evidence', 'string', (r) => r.evidence],
  ['metadata_json', 'string', (r) => json(r.metadata)],
];

export function losses(graph: Graph, replaced: number): string[] {
  const out = ['metadata is stored as one JSON string (metadata_json) because the format has no nested values.'];
  if (graph.unresolved.length > 0) out.push(`${graph.unresolved.length} unresolved references are not exported: they have no target node.`);
  return [...out, ...replacedNote(replaced)];
}

function graphml(g: Graph, x: XmlText): string {
  const nodeIds = opaqueIds('n_', g.entities.map((e) => e.id));
  const edgeIds = opaqueIds('e_', g.relationships.map((r) => r.id));
  const out: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<!-- Knowledge graph export. ${NOTICE} -->`,
    '<graphml xmlns="http://graphml.graphdrawing.org/xmlns" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://graphml.graphdrawing.org/xmlns http://graphml.graphdrawing.org/xmlns/1.0/graphml.xsd">',
  ];
  for (const [name, type] of NODE_FIELDS) out.push(`  <key id="n_${name}" for="node" attr.name="${name}" attr.type="${type}"/>`);
  for (const [name, type] of EDGE_FIELDS) out.push(`  <key id="e_${name}" for="edge" attr.name="${name}" attr.type="${type}"/>`);
  out.push('  <graph id="G" edgedefault="directed">');
  for (const e of byId(g.entities)) {
    out.push(`    <node id="${nodeIds.get(e.id)}">`);
    for (const [name, , get] of NODE_FIELDS) {
      const v = get(e);
      if (v !== undefined) out.push(`      <data key="n_${name}">${x.text(String(v))}</data>`);
    }
    out.push('    </node>');
  }
  for (const r of byId(g.relationships)) {
    out.push(`    <edge id="${edgeIds.get(r.id)}" source="${nodeIds.get(r.source_entity_id)}" target="${nodeIds.get(r.target_entity_id)}">`);
    for (const [name, , get] of EDGE_FIELDS) {
      const v = get(r);
      if (v !== undefined) out.push(`      <data key="e_${name}">${x.text(String(v))}</data>`);
    }
    out.push('    </edge>');
  }
  out.push('  </graph>', '</graphml>', '');
  return out.join('\n');
}

export const graphmlAdapter: ExportAdapter = {
  async export(graph, out, options) {
    const problems = structuralProblems(graph);
    const x = new XmlText();
    const body = problems.some((p) => p.severity === 'error') ? '' : graphml(graph, x);
    return writeFiles(problems, out, options, [['graph.graphml', body]], losses(graph, x.replaced));
  },
  validate: structuralProblems,
  getSupportedFeatures: () => [...FEATURES] as Feature[],
  getFormatMetadata: () => ({ name: 'graphml', extension: 'graphml', mediaType: 'application/graphml+xml' }),
};
