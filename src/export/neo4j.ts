import type { ExportAdapter, Feature, Graph, Problem } from '../contracts.js';
import { ENTITY_KINDS, REL_TYPES, type Entity, type Relationship } from '../schema.js';
import { byId, duplicateIds, FEATURES, NOTICE, stable, writeFiles } from './common.js';

/** Labels and relationship types come from these fixed tables, never from scanned text. */
const LABELS: Record<string, string> = Object.fromEntries(
  ENTITY_KINDS.map((k) => [k, k.split('-').map((w) => w[0]!.toUpperCase() + w.slice(1)).join('')]),
);
const TYPES: Record<string, string> = Object.fromEntries(REL_TYPES.map((t) => [t, t.toUpperCase().replace(/-/g, '_')]));

const NODE_TEXT = ['name', 'kind', 'description', 'file_path'] as const;
const NODE_TAIL = ['language', 'module', 'namespace', 'visibility', 'source_hash'] as const;

const json = (v: unknown): string => JSON.stringify(stable(v));
const num = (n: number): string => String(n);

function validate(graph: Graph): Problem[] {
  const problems = duplicateIds(graph);
  const ids = new Set(graph.entities.map((e) => e.id));
  const bad = (code: string, message: string, path: string) => problems.push({ severity: 'error', code, message, path });
  for (const e of graph.entities) {
    if (!Object.hasOwn(LABELS, e.kind)) bad('bad-kind', 'entity kind has no Neo4j label', e.id);
    for (const n of [e.line_start, e.line_end]) if (n !== undefined && !Number.isInteger(n)) bad('bad-number', 'line is not an integer', e.id);
  }
  for (const r of graph.relationships) {
    if (!Object.hasOwn(TYPES, r.relationship_type)) bad('bad-type', 'relationship type has no Neo4j type', r.id);
    if (!ids.has(r.source_entity_id) || !ids.has(r.target_entity_id)) bad('dangling-edge', 'relationship endpoint is not an entity', r.id);
    if (!Number.isFinite(r.weight) || !Number.isFinite(r.confidence)) bad('bad-number', 'weight or confidence is not finite', r.id);
    if (r.line_number !== undefined && !Number.isInteger(r.line_number)) bad('bad-number', 'line is not an integer', r.id);
  }
  return problems;
}

function losses(graph: Graph, extra: string[] = []): string[] {
  const out = [
    'Additive only: exporting again into a used database leaves stale nodes and relationships for anything that was removed from the project.',
    'metadata is stored as one JSON string property (metadata_json) because Neo4j properties cannot hold nested values.',
  ];
  if (graph.unresolved.length > 0) out.push(`${graph.unresolved.length} unresolved references are not exported: they have no target node.`);
  return [...out, ...extra];
}

// ---- Cypher ----------------------------------------------------------------------------------

/** A single-quoted Cypher string. Every control character is escaped, so a value never spans lines or ends its literal early. */
function str(value: string): string {
  let out = "'";
  for (const ch of value) {
    const c = ch.codePointAt(0)!;
    if (ch === '\\') out += '\\\\';
    else if (ch === "'") out += "\\'";
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (c < 0x20 || c === 0x7f || c === 0x2028 || c === 0x2029) out += `\\u${c.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return out + "'";
}

function nodeProps(e: Entity): Record<string, string | number> {
  const props: Record<string, string | number> = {};
  const put = (k: string, v: string | number | undefined) => {
    if (v !== undefined) props[k] = v;
  };
  for (const k of NODE_TEXT) put(k, e[k]);
  put('line_start', e.line_start);
  put('line_end', e.line_end);
  for (const k of NODE_TAIL) put(k, e[k]);
  props.metadata_json = json(e.metadata);
  return props;
}

function relProps(r: Relationship): Record<string, string | number> {
  const props: Record<string, string | number> = { weight: r.weight, confidence: r.confidence };
  if (r.source_file !== undefined) props.source_file = r.source_file;
  if (r.line_number !== undefined) props.line_number = r.line_number;
  if (r.evidence !== undefined) props.evidence = r.evidence;
  props.metadata_json = json(r.metadata);
  return props;
}

const literalMap = (props: Record<string, string | number>): string =>
  `{${Object.entries(props).map(([k, v]) => `${k}: ${typeof v === 'number' ? num(v) : str(v)}`).join(', ')}}`;

function cypher(g: Graph): string {
  const lines = [
    `// Knowledge graph export. ${NOTICE}`,
    '// Only MERGE and CREATE CONSTRAINT IF NOT EXISTS: nothing here deletes or overwrites other data.',
    'CREATE CONSTRAINT kg_entity_id IF NOT EXISTS FOR (n:Entity) REQUIRE n.id IS UNIQUE;',
  ];
  for (const e of byId(g.entities)) lines.push(`MERGE (n:Entity {id: ${str(e.id)}}) SET n:${LABELS[e.kind]} SET n += ${literalMap(nodeProps(e))};`);
  for (const r of byId(g.relationships)) {
    lines.push(
      `MATCH (a:Entity {id: ${str(r.source_entity_id)}}), (b:Entity {id: ${str(r.target_entity_id)}}) ` +
        `MERGE (a)-[r:${TYPES[r.relationship_type]} {id: ${str(r.id)}}]->(b) SET r += ${literalMap(relProps(r))};`,
    );
  }
  return lines.join('\n') + '\n';
}

export const neo4jCypherAdapter: ExportAdapter = {
  export: (graph, out, options) => writeFiles(validate(graph), out, options, [['graph.cypher', cypher(graph)]], losses(graph)),
  validate,
  getSupportedFeatures: () => [...FEATURES] as Feature[],
  getFormatMetadata: () => ({ name: 'neo4j-cypher', extension: 'cypher', mediaType: 'text/plain' }),
};

// ---- CSV (neo4j-admin import layout) ---------------------------------------------------------

const NODE_HEADER = ['id:ID', 'name', 'kind', 'description', 'file_path', 'line_start:int', 'line_end:int', 'language', 'module', 'namespace', 'visibility', 'source_hash', 'metadata_json', ':LABEL'];
const REL_HEADER = [':START_ID', ':END_ID', ':TYPE', 'id', 'weight:float', 'confidence:float', 'source_file', 'line_number:int', 'evidence', 'metadata_json'];

/** RFC 4180 field. With `guard`, text a spreadsheet would run as a formula gets a leading apostrophe. */
function field(value: string | number | undefined, guard: { on: boolean; hits: number }, isText = true): string {
  if (value === undefined) return '';
  let s = typeof value === 'number' ? num(value) : value;
  if (isText && guard.on && /^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
    guard.hits++;
  }
  return /[",\r\n]|^ | $/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const row = (cells: string[]): string => cells.join(',') + '\r\n';

function csv(g: Graph, safe: boolean): { nodes: string; rels: string; hits: number } {
  const guard = { on: safe, hits: 0 };
  let nodes = row(NODE_HEADER);
  for (const e of byId(g.entities)) {
    nodes += row([
      field(e.id, guard), field(e.name, guard), field(e.kind, guard), field(e.description, guard), field(e.file_path, guard),
      field(e.line_start, guard, false), field(e.line_end, guard, false),
      field(e.language, guard), field(e.module, guard), field(e.namespace, guard), field(e.visibility, guard), field(e.source_hash, guard),
      field(json(e.metadata), guard), field(`Entity;${LABELS[e.kind]}`, guard, false),
    ]);
  }
  let rels = row(REL_HEADER);
  for (const r of byId(g.relationships)) {
    rels += row([
      field(r.source_entity_id, guard), field(r.target_entity_id, guard), field(TYPES[r.relationship_type], guard, false), field(r.id, guard),
      field(r.weight, guard, false), field(r.confidence, guard, false),
      field(r.source_file, guard), field(r.line_number, guard, false), field(r.evidence, guard), field(json(r.metadata), guard),
    ]);
  }
  return { nodes, rels, hits: guard.hits };
}

export const neo4jCsvAdapter: ExportAdapter = {
  async export(graph, out, options) {
    const problems = validate(graph);
    const { nodes, rels, hits } = problems.some((p) => p.severity === 'error') ? { nodes: '', rels: '', hits: 0 } : csv(graph, options?.safeCsv === true);
    const extra = options?.safeCsv
      ? [`--safe-csv changed ${hits} text fields that start with = + - @ or a control character by adding a leading apostrophe; import them back with that in mind.`]
      : [];
    return writeFiles(problems, out, options, [['nodes.csv', nodes], ['relationships.csv', rels]], losses(graph, extra));
  },
  validate,
  getSupportedFeatures: () => [...FEATURES] as Feature[],
  getFormatMetadata: () => ({ name: 'neo4j-csv', extension: 'csv', mediaType: 'text/csv' }),
};
