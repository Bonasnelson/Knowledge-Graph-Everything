import type { ExportAdapter, Feature, Graph } from '../contracts.js';
import { byId, FEATURES, NOTICE, opaqueIds, stable, structuralProblems, writeFiles } from './common.js';
import { losses } from './graphml.js';
import { XmlText } from './xml.js';

type Kind = 'string' | 'integer' | 'double';
type Field<T> = [name: string, type: Kind, get: (item: T) => string | number | undefined];

const json = (v: unknown): string => JSON.stringify(stable(v));

// `name` is the node label and `type` and `weight` are native edge fields, so they are not repeated as attributes.
const NODE_FIELDS: Field<Graph['entities'][number]>[] = [
  ['kg_id', 'string', (e) => e.id],
  ['kind', 'string', (e) => e.kind],
  ['description', 'string', (e) => e.description],
  ['file_path', 'string', (e) => e.file_path],
  ['line_start', 'integer', (e) => e.line_start],
  ['line_end', 'integer', (e) => e.line_end],
  ['language', 'string', (e) => e.language],
  ['module', 'string', (e) => e.module],
  ['namespace', 'string', (e) => e.namespace],
  ['visibility', 'string', (e) => e.visibility],
  ['source_hash', 'string', (e) => e.source_hash],
  ['metadata_json', 'string', (e) => json(e.metadata)],
];

const EDGE_FIELDS: Field<Graph['relationships'][number]>[] = [
  ['kg_id', 'string', (r) => r.id],
  ['confidence', 'double', (r) => r.confidence],
  ['source_file', 'string', (r) => r.source_file],
  ['line_number', 'integer', (r) => r.line_number],
  ['evidence', 'string', (r) => r.evidence],
  ['metadata_json', 'string', (r) => json(r.metadata)],
];

function gexf(g: Graph, x: XmlText): string {
  const nodeIds = opaqueIds('n_', g.entities.map((e) => e.id));
  const edgeIds = opaqueIds('e_', g.relationships.map((r) => r.id));
  const out: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gexf xmlns="http://gexf.net/1.3" version="1.3">',
    `  <meta><creator>knowledge-graph-everything</creator><description>${x.text(NOTICE)}</description></meta>`,
    '  <graph defaultedgetype="directed" mode="static">',
    '    <attributes class="node">',
  ];
  for (const [name, type] of NODE_FIELDS) out.push(`      <attribute id="${name}" title="${name}" type="${type}"/>`);
  out.push('    </attributes>', '    <attributes class="edge">');
  for (const [name, type] of EDGE_FIELDS) out.push(`      <attribute id="${name}" title="${name}" type="${type}"/>`);
  out.push('    </attributes>', '    <nodes>');
  for (const e of byId(g.entities)) {
    out.push(`      <node id="${nodeIds.get(e.id)}" label="${x.attr(e.name)}">`, '        <attvalues>');
    for (const [name, , get] of NODE_FIELDS) {
      const v = get(e);
      if (v !== undefined) out.push(`          <attvalue for="${name}" value="${x.attr(String(v))}"/>`);
    }
    out.push('        </attvalues>', '      </node>');
  }
  out.push('    </nodes>', '    <edges>');
  for (const r of byId(g.relationships)) {
    out.push(
      `      <edge id="${edgeIds.get(r.id)}" source="${nodeIds.get(r.source_entity_id)}" target="${nodeIds.get(r.target_entity_id)}" label="${r.relationship_type}" weight="${r.weight}">`,
      '        <attvalues>',
    );
    for (const [name, , get] of EDGE_FIELDS) {
      const v = get(r);
      if (v !== undefined) out.push(`          <attvalue for="${name}" value="${x.attr(String(v))}"/>`);
    }
    out.push('        </attvalues>', '      </edge>');
  }
  out.push('    </edges>', '  </graph>', '</gexf>', '');
  return out.join('\n');
}

export const gexfAdapter: ExportAdapter = {
  async export(graph, out, options) {
    const problems = structuralProblems(graph);
    const x = new XmlText();
    const body = problems.some((p) => p.severity === 'error') ? '' : gexf(graph, x);
    return writeFiles(problems, out, options, [['graph.gexf', body]], losses(graph, x.replaced));
  },
  validate: structuralProblems,
  getSupportedFeatures: () => [...FEATURES] as Feature[],
  getFormatMetadata: () => ({ name: 'gexf', extension: 'gexf', mediaType: 'application/gexf+xml' }),
};
