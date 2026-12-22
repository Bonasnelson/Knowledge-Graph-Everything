import type { Graph, Problem } from '../contracts.js';
import type { RelType } from '../schema.js';
import { byId, stable, structuralProblems } from './common.js';

/** One triple model feeds both RDF formats, so Turtle and JSON-LD cannot disagree about what the graph says. */
export const VOCAB = 'https://github.com/Bonasnelson/Knowledge-Graph-Everything/vocab#';
export const XSD = 'http://www.w3.org/2001/XMLSchema#';
export const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';

export type Datatype = 'string' | 'integer' | 'double';
export type Term = { iri: string } | { value: string; type: Datatype };
export interface Triple {
  s: string;
  /** Local name in the vocabulary, or `rdf:type`. */
  p: string;
  o: Term;
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** The predicate that links two entities directly, one per relationship type. */
const DIRECT: Record<RelType, string> = {
  imports: 'imports',
  'type-depends-on': 'typeDependsOn',
  extends: 'extends',
  implements: 'implements',
  'depends-on': 'dependsOn',
  calls: 'calls',
  references: 'references',
  contains: 'contains',
  mentions: 'mentions',
  'relates-to': 'relatesTo',
};

export const entityIri = (id: string): string => `urn:kg:entity:${encodeURIComponent(id)}`;
const relIri = (id: string): string => `urn:kg:rel:${encodeURIComponent(id)}`;

/** The base checks plus: ids become IRIs, and an unpaired surrogate cannot be percent-encoded. */
export function rdfProblems(graph: Graph): Problem[] {
  const problems = structuralProblems(graph);
  const bad = (id: string, what: string) => problems.push({ severity: 'error', code: 'bad-id', message: `${what} id has an unpaired surrogate and cannot be an IRI`, path: id.replace(LONE_SURROGATE, '\ufffd') });
  for (const e of graph.entities) if (new RegExp(LONE_SURROGATE.source).test(e.id)) bad(e.id, 'entity');
  for (const r of graph.relationships) if (new RegExp(LONE_SURROGATE.source).test(r.id)) bad(r.id, 'relationship');
  return problems;
}

export interface Triples {
  triples: Triple[];
  /** Unpaired surrogates replaced with U+FFFD in text values. */
  replaced: number;
}

export function toTriples(graph: Graph): Triples {
  const out: Triple[] = [];
  let replaced = 0;
  const str = (s: string, text = true): Term => {
    if (!text) return { value: s, type: 'string' };
    return { value: s.replace(LONE_SURROGATE, () => (replaced++, '\ufffd')), type: 'string' };
  };
  const meta = (m: Record<string, unknown>): Term | undefined => (Object.keys(m).length === 0 ? undefined : str(JSON.stringify(stable(m))));

  for (const e of byId(graph.entities)) {
    const s = entityIri(e.id);
    const add = (p: string, o: Term | undefined) => o !== undefined && out.push({ s, p, o });
    const text = (p: string, v: string | undefined) => add(p, v === undefined ? undefined : str(v));
    const int = (p: string, v: number | undefined) => add(p, v === undefined ? undefined : { value: String(v), type: 'integer' });
    add('rdf:type', { iri: `${VOCAB}Entity` });
    text('id', e.id);
    text('name', e.name);
    text('kind', e.kind);
    text('description', e.description);
    text('filePath', e.file_path);
    int('lineStart', e.line_start);
    int('lineEnd', e.line_end);
    text('language', e.language);
    text('module', e.module);
    text('namespace', e.namespace);
    text('visibility', e.visibility);
    text('sourceHash', e.source_hash);
    add('metadata', meta(e.metadata));
  }
  for (const r of byId(graph.relationships)) {
    const s = relIri(r.id);
    const add = (p: string, o: Term | undefined) => o !== undefined && out.push({ s, p, o });
    const text = (p: string, v: string | undefined) => add(p, v === undefined ? undefined : str(v));
    add('rdf:type', { iri: `${VOCAB}Relationship` });
    text('id', r.id);
    text('type', r.relationship_type);
    add('weight', { value: String(r.weight), type: 'double' });
    add('confidence', { value: String(r.confidence), type: 'double' });
    add('source', { iri: entityIri(r.source_entity_id) });
    add('target', { iri: entityIri(r.target_entity_id) });
    text('sourceFile', r.source_file);
    add('lineNumber', r.line_number === undefined ? undefined : { value: String(r.line_number), type: 'integer' });
    text('evidence', r.evidence);
    add('metadata', meta(r.metadata));
    out.push({ s: entityIri(r.source_entity_id), p: DIRECT[r.relationship_type], o: { iri: entityIri(r.target_entity_id) } });
  }

  // RDF graphs are sets: two relationships of one type between the same entities give one direct triple.
  const seen = new Set<string>();
  const unique = out.filter((t) => {
    const key = JSON.stringify([t.s, t.p, t.o]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { triples: unique, replaced };
}

export function rdfLosses(graph: Graph, replaced: number): string[] {
  const out = ['Metadata is stored as one JSON string literal; relationships are resources and also appear as one direct predicate per type, so a repeated relationship between two entities is one direct triple.'];
  if (graph.unresolved.length > 0) out.push(`${graph.unresolved.length} unresolved references are not exported: they have no target node.`);
  if (replaced > 0) out.push(`${replaced} unpaired surrogate characters in text were replaced with U+FFFD.`);
  return out;
}

/** Subjects in first-seen order (the triples are already sorted by entity id, then relationship id), each with its triples. */
export function bySubject(triples: Triple[]): Map<string, Triple[]> {
  const map = new Map<string, Triple[]>();
  for (const t of triples) {
    const list = map.get(t.s);
    if (list === undefined) map.set(t.s, [t]);
    else list.push(t);
  }
  return map;
}
