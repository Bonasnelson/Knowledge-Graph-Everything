import type { Graph, FileRecord } from './contracts.js';
import { entityId, normalizePath, relationshipId } from './ids.js';
import { safePrint } from './redact.js';
import { REL_WEIGHTS, type Entity, type RelType, type Relationship } from './schema.js';
import { endpointAllowed } from './validate.js';

// SCIP (https://github.com/sourcegraph/scip) is the index a compiler-backed indexer writes: every name use in every file, resolved.
// This module reads that file and turns it into edges with confidence 1.0. It touches no disk: the caller reads the bytes.
// The index is untrusted input. Its paths are only looked up in the graph, never opened, and its symbols are shortened before they are stored.

export class ScipError extends Error {}

export interface ScipOccurrence {
  /** 1-based line of the start of the range. */
  line: number;
  symbol: string;
  roles: number;
}
export interface ScipSymbol {
  symbol: string;
  /** Symbols this one implements or overrides. */
  implements: string[];
}
export interface ScipDocument {
  path: string;
  occurrences: ScipOccurrence[];
  symbols: ScipSymbol[];
}
export interface ScipIndex {
  tool?: string;
  documents: ScipDocument[];
}

const ROLE_DEFINITION = 0x1;
const ROLE_IMPORT = 0x2;

// --- the wire format: only the fields this importer needs; everything else is skipped by its length ---

interface Span {
  buf: Uint8Array;
  start: number;
  end: number;
}

function varint(buf: Uint8Array, pos: number, end: number): [number, number] {
  let value = 0;
  let scale = 1;
  for (let i = 0; i < 10; i++) {
    if (pos >= end) throw new ScipError('The SCIP file ends in the middle of a value; it is truncated or not a SCIP index.');
    const b = buf[pos++]!;
    value += (b & 0x7f) * scale;
    if ((b & 0x80) === 0) return [value, pos];
    scale *= 128;
  }
  throw new ScipError('The SCIP file holds a number that is too long; it is not a SCIP index.');
}

/** Call `visit` for every field of one message. `value` is set for numbers; `span` for length-delimited fields. */
function eachField(m: Span, visit: (field: number, value: number, span: Span | undefined) => void): void {
  let pos = m.start;
  while (pos < m.end) {
    let tag: number;
    [tag, pos] = varint(m.buf, pos, m.end);
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 0) {
      let v: number;
      [v, pos] = varint(m.buf, pos, m.end);
      visit(field, v, undefined);
    } else if (wire === 2) {
      let len: number;
      [len, pos] = varint(m.buf, pos, m.end);
      if (len > m.end - pos) throw new ScipError('The SCIP file ends in the middle of a value; it is truncated or not a SCIP index.');
      visit(field, 0, { buf: m.buf, start: pos, end: pos + len });
      pos += len;
    } else if (wire === 1 || wire === 5) {
      pos += wire === 1 ? 8 : 4;
      if (pos > m.end) throw new ScipError('The SCIP file ends in the middle of a value; it is truncated or not a SCIP index.');
    } else {
      throw new ScipError('The file is not a SCIP index (it has a field type the format does not use).');
    }
  }
}

const utf8 = new TextDecoder('utf-8');
const text = (s: Span): string => utf8.decode(s.buf.subarray(s.start, s.end));

function readOccurrence(m: Span): ScipOccurrence {
  let line: number | undefined;
  let typed: number | undefined;
  let symbol = '';
  let roles = 0;
  eachField(m, (f, v, s) => {
    if (f === 1) {
      // `range`: three or four numbers, packed (length-delimited) or one by one; the first is the start line.
      if (s !== undefined) {
        if (s.end > s.start && line === undefined) line = varint(s.buf, s.start, s.end)[0];
      } else if (line === undefined) line = v;
    } else if ((f === 8 || f === 9) && s !== undefined) {
      // single_line_range.line and multi_line_range.start_line are both field 1.
      eachField(s, (g, w) => {
        if (g === 1 && typed === undefined) typed = w;
      });
    } else if (f === 2 && s !== undefined) symbol = text(s);
    else if (f === 3 && s === undefined) roles = v;
  });
  return { line: (typed ?? line ?? 0) + 1, symbol, roles };
}

function readSymbol(m: Span): ScipSymbol {
  let symbol = '';
  const impl: string[] = [];
  eachField(m, (f, _v, s) => {
    if (s === undefined) return;
    if (f === 1) symbol = text(s);
    else if (f === 4) {
      let target = '';
      let isImpl = false;
      eachField(s, (g, w, t) => {
        if (g === 1 && t !== undefined) target = text(t);
        else if (g === 3 && t === undefined) isImpl = w !== 0;
      });
      if (isImpl && target !== '') impl.push(target);
    }
  });
  return { symbol, implements: impl };
}

export function decodeScip(buf: Uint8Array): ScipIndex {
  const out: ScipIndex = { documents: [] };
  eachField({ buf, start: 0, end: buf.length }, (f, _v, s) => {
    if (s === undefined) return;
    if (f === 1) {
      // Metadata.tool_info (2).name (1)
      eachField(s, (g, _w, t) => {
        if (g !== 2 || t === undefined) return;
        eachField(t, (h, _x, u) => {
          if (h === 1 && u !== undefined) out.tool = safePrint(text(u)).slice(0, 80);
        });
      });
    } else if (f === 2) {
      const doc: ScipDocument = { path: '', occurrences: [], symbols: [] };
      eachField(s, (g, _w, t) => {
        if (t === undefined) return;
        if (g === 1) doc.path = text(t);
        else if (g === 2) doc.occurrences.push(readOccurrence(t));
        else if (g === 3) doc.symbols.push(readSymbol(t));
      });
      out.documents.push(doc);
    }
  });
  return out;
}

// --- from an index to edges between the entities the graph already has ---

export type ScipEdgeType = 'calls' | 'references' | 'extends' | 'implements';

export interface ScipEdge {
  type: ScipEdgeType;
  source: string;
  target: string;
  /** First line of the use, or of the declaration for extends and implements. */
  line: number;
  /** How many uses (calls and references) the index shows. */
  count: number;
  /** The symbol, shortened. */
  symbol: string;
}

export interface ScipOverlay {
  version: 1;
  tool?: string;
  importedAt: string;
  /** Content hash of every file the edges rest on, as it was at import. An edge whose file has changed is dropped. */
  hashes: Record<string, string>;
  edges: ScipEdge[];
  /** Pairs of files the index shows one using the other. They confirm an existing file edge; they never make one. */
  confirms: [string, string][];
}

export interface ScipSummary {
  documents: number;
  /** Documents whose path is a file in the graph. */
  matched: number;
  edges: Record<ScipEdgeType, number>;
  confirmedPairs: number;
  /** Uses whose declaration is not in an indexed file of this graph (a library, a generated file). */
  external: number;
  /** Uses or relations that the graph's edge rules do not allow, or that fall between entities. */
  dropped: number;
}

const CODE_KINDS = new Set(['class', 'interface', 'function', 'method', 'type', 'enum', 'variable']);
const CALLABLE_KINDS = new Set(['function', 'method']);
const SYMBOL_CAP = 160;

const isLocal = (symbol: string): boolean => symbol.startsWith('local ');

/** The smallest entity of the file whose lines hold `line`; ties go to the lower id so the result does not depend on order. */
function innermost(list: readonly Entity[] | undefined, line: number): Entity | undefined {
  let best: Entity | undefined;
  let bestSpan = Infinity;
  for (const e of list ?? []) {
    const start = e.line_start!;
    const end = e.line_end ?? start;
    if (line < start || line > end) continue;
    const span = end - start;
    if (span < bestSpan || (span === bestSpan && best !== undefined && e.id < best.id)) {
      best = e;
      bestSpan = span;
    }
  }
  return best;
}

export function buildOverlay(index: ScipIndex, entities: readonly Entity[], files: readonly FileRecord[], importedAt: string): { overlay: ScipOverlay; summary: ScipSummary } {
  const hashOf = new Map(files.filter((f) => f.skipped === undefined).map((f) => [f.path, f.hash]));
  const byFile = new Map<string, Entity[]>();
  for (const e of entities) {
    if (e.file_path === undefined || e.line_start === undefined || !CODE_KINDS.has(e.kind)) continue;
    const list = byFile.get(e.file_path) ?? [];
    list.push(e);
    byFile.set(e.file_path, list);
  }

  const summary: ScipSummary = { documents: index.documents.length, matched: 0, edges: { calls: 0, references: 0, extends: 0, implements: 0 }, confirmedPairs: 0, external: 0, dropped: 0 };
  const docs: { path: string; doc: ScipDocument }[] = [];
  for (const doc of index.documents) {
    const path = normalizePath(doc.path);
    if (!hashOf.has(path)) continue;
    docs.push({ path, doc });
  }
  summary.matched = docs.length;

  // Where each global symbol is declared. The first declaration wins; a symbol local to one file never links files.
  const declared = new Map<string, { path: string; line: number }>();
  for (const { path, doc } of docs) {
    for (const o of doc.occurrences) {
      if ((o.roles & ROLE_DEFINITION) !== 0 && o.symbol !== '' && !isLocal(o.symbol) && !declared.has(o.symbol)) declared.set(o.symbol, { path, line: o.line });
    }
  }

  const edges = new Map<string, ScipEdge>();
  const used = new Set<string>();
  const confirms = new Map<string, [string, string]>();
  const add = (type: ScipEdgeType, source: Entity, target: Entity, line: number, symbol: string): void => {
    if (source.id === target.id || !endpointAllowed(type, source.kind, target.kind)) {
      summary.dropped++;
      return;
    }
    const key = `${type}|${source.id}|${target.id}`;
    const have = edges.get(key);
    if (have !== undefined) {
      have.count++;
      return;
    }
    edges.set(key, { type, source: source.id, target: target.id, line, count: 1, symbol: safePrint(symbol).slice(0, SYMBOL_CAP) });
    used.add(source.file_path!);
    used.add(target.file_path!);
  };

  for (const { path, doc } of docs) {
    for (const o of doc.occurrences) {
      if ((o.roles & ROLE_DEFINITION) !== 0 || o.symbol === '' || isLocal(o.symbol)) continue;
      const where = declared.get(o.symbol);
      if (where === undefined) {
        summary.external++;
        continue;
      }
      if (where.path !== path) {
        const k = `${path}\u0000${where.path}`;
        if (!confirms.has(k)) confirms.set(k, [path, where.path]);
      }
      // An import line only confirms the file edge; the places that use the name make the entity edges.
      if ((o.roles & ROLE_IMPORT) !== 0) continue;
      const target = innermost(byFile.get(where.path), where.line);
      if (target === undefined) {
        summary.dropped++;
        continue;
      }
      const source = innermost(byFile.get(path), o.line);
      if (CALLABLE_KINDS.has(target.kind) && source !== undefined && CALLABLE_KINDS.has(source.kind)) add('calls', source, target, o.line, o.symbol);
      else if (where.path !== path) {
        // The graph keeps "a file uses this thing" as references from the file; a use inside a class body or at the top level is that.
        const file = fileEntity(path);
        add('references', file, target, o.line, o.symbol);
      }
    }
    for (const s of doc.symbols) {
      const from = declared.get(s.symbol);
      if (from === undefined || from.path !== path) continue;
      const source = innermost(byFile.get(from.path), from.line);
      if (source === undefined) continue;
      for (const parent of s.implements) {
        const where = declared.get(parent);
        const target = where === undefined ? undefined : innermost(byFile.get(where.path), where.line);
        if (target === undefined) continue;
        add(target.kind === 'interface' && source.kind === 'class' ? 'implements' : 'extends', source, target, from.line, parent);
      }
    }
  }

  const list = [...edges.values()].sort((a, b) => (a.type + a.source + a.target < b.type + b.source + b.target ? -1 : 1));
  for (const e of list) summary.edges[e.type]++;
  summary.confirmedPairs = confirms.size;
  for (const [a, b] of confirms.values()) {
    used.add(a);
    used.add(b);
  }
  const hashes: Record<string, string> = {};
  for (const p of [...used].sort()) hashes[p] = hashOf.get(p)!;
  const overlay: ScipOverlay = { version: 1, importedAt, hashes, edges: list, confirms: [...confirms.values()].sort() };
  if (index.tool !== undefined) overlay.tool = index.tool;
  return { overlay, summary };
}

/** A file entity as the graph keeps it; only its id and kind matter to `add`. */
function fileEntity(path: string): Entity {
  return { id: entityId('file', path), name: path, kind: 'file', file_path: path, metadata: {} };
}

// --- merging the overlay into a freshly resolved graph ---

export interface ScipApplied {
  graph: Graph;
  /** Edges the graph did not have. */
  added: number;
  /** Edges or file links the graph already had at a lower confidence, now 1.0. */
  confirmed: number;
  /** Overlay edges left out because a file changed since the import or an entity is gone. */
  stale: number;
}

export function parseOverlay(json: string | undefined): ScipOverlay | undefined {
  if (json === undefined) return undefined;
  try {
    const o = JSON.parse(json) as ScipOverlay;
    return o.version === 1 && Array.isArray(o.edges) && Array.isArray(o.confirms) && typeof o.hashes === 'object' && o.hashes !== null ? o : undefined;
  } catch {
    return undefined;
  }
}

export function applyOverlay(graph: Graph, overlay: ScipOverlay, currentHashes: ReadonlyMap<string, string>): ScipApplied {
  const kinds = new Map(graph.entities.map((e) => [e.id, e]));
  const fresh = (path: string | undefined): boolean => path !== undefined && overlay.hashes[path] !== undefined && currentHashes.get(path) === overlay.hashes[path];
  const relationships: Relationship[] = graph.relationships.map((r) => r);
  const byId = new Map(relationships.map((r, i) => [r.id, i]));
  let added = 0;
  let confirmed = 0;
  let stale = 0;

  const raise = (i: number): void => {
    const r = relationships[i]!;
    if (r.confidence >= 1) return;
    relationships[i] = { ...r, confidence: 1, metadata: { ...r.metadata, confirmedBy: 'scip' } };
    confirmed++;
  };

  for (const e of overlay.edges) {
    const s = kinds.get(e.source);
    const t = kinds.get(e.target);
    if (s === undefined || t === undefined || !fresh(s.file_path) || !fresh(t.file_path) || !endpointAllowed(e.type, s.kind, t.kind)) {
      stale++;
      continue;
    }
    const file = s.file_path!;
    const id = relationshipId(e.type, e.source, e.target, file);
    const at = byId.get(id);
    if (at !== undefined) {
      raise(at);
      continue;
    }
    const rel: Relationship = {
      id,
      source_entity_id: e.source,
      target_entity_id: e.target,
      relationship_type: e.type as RelType,
      weight: REL_WEIGHTS[e.type],
      confidence: 1,
      source_file: file,
      line_number: e.line,
      evidence: `scip: ${e.symbol}`,
      metadata: { via: 'scip', count: e.count },
    };
    byId.set(id, relationships.length);
    relationships.push(rel);
    added++;
  }

  // A file link the index confirms was a guess from the import text; a link it does not mention is left as it was.
  const fileLinks = new Map<string, number[]>();
  relationships.forEach((r, i) => {
    if (r.relationship_type !== 'imports' && r.relationship_type !== 'type-depends-on') return;
    const key = `${r.source_entity_id}|${r.target_entity_id}`;
    fileLinks.set(key, [...(fileLinks.get(key) ?? []), i]);
  });
  for (const [a, b] of overlay.confirms) {
    if (!fresh(a) || !fresh(b)) continue;
    for (const i of fileLinks.get(`${entityId('file', a)}|${entityId('file', b)}`) ?? []) raise(i);
  }

  return { graph: { ...graph, relationships }, added, confirmed, stale };
}
