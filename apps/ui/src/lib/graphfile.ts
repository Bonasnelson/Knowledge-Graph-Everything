import { strFromU8, unzipSync } from 'fflate';
import { validateGraph, type Entity, type Graph, type Relationship, type Unresolved } from '../../../../src/core/index.js';

// A saved graph (`kg export json`, or the zip Studio offers for it) read back into the engine's graph. The file
// is untrusted: the size is capped before anything is parsed, every field is checked, only known fields are kept,
// and the graph rules the CLI applies are applied again.

export const MAX_GRAPH_FILE_BYTES = 50 * 1024 * 1024;

export class GraphFileError extends Error {}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string';
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function plain(v: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isObj(v)) return out;
  // `__proto__` is dropped so a hostile file cannot reach the prototype of anything built from it.
  for (const [k, val] of Object.entries(v)) if (k !== '__proto__') out[k] = val;
  return out;
}

function bytesOf(data: Uint8Array): string {
  // A zip starts with "PK". Only the entry called graph.json is inflated, and only if its size is within the cap.
  if (data[0] === 0x50 && data[1] === 0x4b) {
    let entries: Record<string, Uint8Array>;
    try {
      entries = unzipSync(data, { filter: (f) => /(^|\/)graph\.json$/.test(f.name) && f.originalSize <= MAX_GRAPH_FILE_BYTES });
    } catch {
      throw new GraphFileError('That zip could not be read.');
    }
    const found = Object.values(entries)[0];
    if (found === undefined) throw new GraphFileError('There is no graph.json in that zip. Open a graph.json made by "kg export json" or by Export in this app.');
    return strFromU8(found);
  }
  return strFromU8(data);
}

function entityOf(v: unknown, i: number): Entity {
  if (!isObj(v) || !str(v.id) || !str(v.name) || !str(v.kind)) throw new GraphFileError(`Entity ${i + 1} is missing its id, name or kind.`);
  const e: Entity = { id: v.id, name: v.name, kind: v.kind as Entity['kind'], metadata: plain(v.metadata) };
  if (str(v.description)) e.description = v.description;
  if (str(v.file_path)) e.file_path = v.file_path;
  if (num(v.line_start)) e.line_start = v.line_start;
  if (num(v.line_end)) e.line_end = v.line_end;
  if (str(v.language)) e.language = v.language;
  if (str(v.module)) e.module = v.module;
  if (str(v.namespace)) e.namespace = v.namespace;
  if (str(v.source_hash)) e.source_hash = v.source_hash;
  if (v.visibility === 'public' || v.visibility === 'private' || v.visibility === 'protected' || v.visibility === 'internal') e.visibility = v.visibility;
  return e;
}

function relationshipOf(v: unknown, i: number): Relationship {
  if (!isObj(v) || !str(v.id) || !str(v.source_entity_id) || !str(v.target_entity_id) || !str(v.relationship_type) || !num(v.weight) || !num(v.confidence)) {
    throw new GraphFileError(`Relationship ${i + 1} is missing a field it needs.`);
  }
  const r: Relationship = {
    id: v.id, source_entity_id: v.source_entity_id, target_entity_id: v.target_entity_id,
    relationship_type: v.relationship_type as Relationship['relationship_type'], weight: v.weight, confidence: v.confidence, metadata: plain(v.metadata),
  };
  if (str(v.source_file)) r.source_file = v.source_file;
  if (num(v.line_number)) r.line_number = v.line_number;
  if (str(v.evidence)) r.evidence = v.evidence;
  return r;
}

function unresolvedOf(v: unknown, i: number): Unresolved {
  if (!isObj(v) || !str(v.id) || !str(v.source_entity_id) || !str(v.relationship_type) || !str(v.target_text) || !str(v.reason)) {
    throw new GraphFileError(`Unresolved entry ${i + 1} is missing a field it needs.`);
  }
  const u: Unresolved = { id: v.id, source_entity_id: v.source_entity_id, relationship_type: v.relationship_type as Unresolved['relationship_type'], target_text: v.target_text, reason: v.reason };
  if (str(v.source_file)) u.source_file = v.source_file;
  if (num(v.line_number)) u.line_number = v.line_number;
  if (str(v.evidence)) u.evidence = v.evidence;
  return u;
}

/** The content decides what the file is, not its name. */
export function parseGraphFile(data: Uint8Array): Graph {
  if (data.byteLength > MAX_GRAPH_FILE_BYTES) throw new GraphFileError(`That file is too large to open (the limit is ${MAX_GRAPH_FILE_BYTES / 1024 / 1024} MB).`);
  let raw: unknown;
  try {
    raw = JSON.parse(bytesOf(data));
  } catch (e) {
    if (e instanceof GraphFileError) throw e;
    throw new GraphFileError('That file is not valid JSON.');
  }
  if (!isObj(raw)) throw new GraphFileError('That file is not a graph file.');
  if (raw.format !== 'kg-json') throw new GraphFileError('That is not a graph made by "kg export json" (its format is not kg-json).');
  if (raw.schemaVersion !== 1) throw new GraphFileError(`This app reads schema version 1; the file has schema version ${String(raw.schemaVersion)}.`);
  for (const key of ['entities', 'relationships', 'unresolved'] as const) {
    if (!Array.isArray(raw[key])) throw new GraphFileError(`The file has no list of ${key}.`);
  }
  const graph: Graph = {
    entities: (raw.entities as unknown[]).map(entityOf),
    relationships: (raw.relationships as unknown[]).map(relationshipOf),
    unresolved: (raw.unresolved as unknown[]).map(unresolvedOf),
  };
  const problem = validateGraph(graph).find((p) => p.severity === 'error');
  if (problem !== undefined) throw new GraphFileError(`The graph in that file is not valid: ${problem.message}.`);
  return graph;
}
