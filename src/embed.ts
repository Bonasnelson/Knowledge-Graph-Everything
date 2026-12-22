import { createHash } from 'node:crypto';
import type { Graph, GraphStore } from './contracts.js';
import { parseEntityId } from './ids.js';
import { MAX_QUERY_LENGTH, MAX_SEARCH_LIMIT, SearchError, type SearchHit, type SearchOptions } from './search.js';
import type { Entity } from './schema.js';

/** Raised when embeddings cannot be made honestly: no real model, or a model that returns the wrong shape. */
export class EmbedError extends Error {}

export interface Embedder {
  model: string;
  dimension: number;
  /** `mock` means the model did not load and the vectors are only a hash of the text. Nothing is stored or ranked from those. */
  active: 'transformers' | 'openai' | 'mock';
  embedPassages(texts: string[]): Promise<Float32Array[]>;
  embedQuery(text: string): Promise<Float32Array>;
}

export const DEFAULT_MODEL = 'Xenova/all-MiniLM-L6-v2';
export const DEFAULT_DIMENSION = 384;
export const NO_EMBEDDINGS = 'No embeddings are stored for this graph. Run "kg embed" first.';
const BATCH = 64;
const MAX_TEXT = 1000;

/**
 * What an entity is embedded from: its kind, name, qualified name, path and description. Never the file's contents,
 * so nothing from the source leaves the machine and the text is the same for the same graph.
 */
export function entityText(e: Entity): string {
  const qualified = parseEntityId(e.id).qualified;
  const lines = [`${e.kind} ${e.name}`];
  if (qualified && qualified !== e.name) lines.push(qualified);
  if (e.file_path) lines.push(e.file_path);
  if (e.description) lines.push(e.description);
  return lines.join('\n').slice(0, MAX_TEXT);
}

/** The model is part of the hash: a vector from another model must never pass as current. */
export function textHash(model: string, text: string): string {
  return createHash('sha256').update(model).update('\0').update(text).digest('hex').slice(0, 32);
}

function refuseMock(embedder: Embedder): void {
  if (embedder.active === 'mock') {
    throw new EmbedError('The embedding model did not load, so only a hash of the text would be stored. That is not semantic; check the network and try again.');
  }
}

function checkVector(v: Float32Array, dimension: number): void {
  if (v.length !== dimension || !v.every(Number.isFinite)) throw new EmbedError(`The model returned a vector of the wrong shape (expected ${dimension} numbers).`);
}

export interface EmbedResult {
  embedded: number;
  kept: number;
  removed: number;
}

/** Embed the entities whose text changed since the last run, drop vectors of entities that are gone. Safe to repeat. */
export async function embedGraph(graph: Graph, store: GraphStore, embedder: Embedder): Promise<EmbedResult> {
  refuseMock(embedder);
  const have = new Map((await store.embeddings(embedder.model)).map((r) => [r.entityId, r.textHash]));
  const todo: { id: string; text: string; hash: string }[] = [];
  let kept = 0;
  for (const e of graph.entities) {
    const text = entityText(e);
    const hash = textHash(embedder.model, text);
    if (have.get(e.id) === hash) kept++;
    else todo.push({ id: e.id, text, hash });
  }
  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH);
    const vectors = await embedder.embedPassages(batch.map((b) => b.text));
    if (vectors.length !== batch.length) throw new EmbedError('The model returned a different number of vectors than texts.');
    vectors.forEach((v) => checkVector(v, embedder.dimension));
    await store.putEmbeddings(batch.map((b, j) => ({ entityId: b.id, textHash: b.hash, model: embedder.model, vector: vectors[j]! })));
  }
  const removed = await store.pruneEmbeddings(embedder.model);
  return { embedded: todo.length, kept, removed };
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

/**
 * Rank entities by cosine similarity between the query and their stored vector. Only vectors made from the entity's
 * current text count, so a stale vector never ranks anything. Scores are rounded to 4 decimals.
 */
export async function semanticSearch(graph: Graph, store: GraphStore, embedder: Embedder, query: string, opts: SearchOptions = {}): Promise<SearchHit[]> {
  const limit = opts.limit ?? 10;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) throw new SearchError(`limit must be a whole number from 1 to ${MAX_SEARCH_LIMIT}`);
  if (query.trim() === '') throw new SearchError('query has no searchable words');
  if (query.length > MAX_QUERY_LENGTH) throw new SearchError(`query is too long (more than ${MAX_QUERY_LENGTH} characters)`);
  refuseMock(embedder);

  const rows = new Map((await store.embeddings(embedder.model)).map((r) => [r.entityId, r]));
  const kinds = opts.kinds ? new Set<string>(opts.kinds) : undefined;
  const current: { e: Entity; vector: Float32Array }[] = [];
  for (const e of graph.entities) {
    const row = rows.get(e.id);
    if (row && row.textHash === textHash(embedder.model, entityText(e)) && row.vector.length === embedder.dimension) current.push({ e, vector: row.vector });
  }
  if (current.length === 0) throw new SearchError(NO_EMBEDDINGS);

  const q = await embedder.embedQuery(query);
  checkVector(q, embedder.dimension);
  const hits: SearchHit[] = [];
  for (const { e, vector } of current) {
    if (kinds && !kinds.has(e.kind)) continue;
    const score = Math.round(cosine(q, vector) * 10000) / 10000;
    if (score <= 0) continue;
    hits.push({
      id: e.id,
      name: e.name,
      kind: e.kind,
      ...(e.file_path !== undefined ? { file_path: e.file_path } : {}),
      ...(e.line_start !== undefined ? { line_start: e.line_start } : {}),
      score,
    });
  }
  hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return hits.slice(0, limit);
}

/**
 * The embedder a search needs. With the real model it first checks that vectors exist, so a search never starts a
 * model download for a graph that was not embedded. `make` replaces the real model (tests).
 */
export async function embedderForSearch(store: GraphStore, make?: () => Promise<Embedder>): Promise<Embedder> {
  if (make) return make();
  if ((await store.embeddings(DEFAULT_MODEL)).length === 0) throw new SearchError(NO_EMBEDDINGS);
  return createAgentDbEmbedder();
}

/** The part of AgentDB's EmbeddingService used here. Declared locally so our own types never need the optional package. */
interface EmbeddingServiceClass {
  new (config: { model: string; dimension: number; provider: 'transformers' }): {
    initialize(): Promise<void>;
    getRuntimeInfo(): { model: string; dimension: number; active: Embedder['active'] };
    embedPassageBatch(texts: string[]): Promise<Float32Array[]>;
    embedQuery(text: string): Promise<Float32Array>;
  };
}

/**
 * The real model, through AgentDB. It is loaded only on request: the first run downloads about 90 MB. AgentDB logs to
 * the console while loading, which would corrupt the MCP stdio stream, so those calls go to stderr meanwhile.
 */
export async function createAgentDbEmbedder(loadModule: () => Promise<{ EmbeddingService: EmbeddingServiceClass }> = () => import('agentdb/controllers/EmbeddingService')): Promise<Embedder> {
  let EmbeddingService: EmbeddingServiceClass;
  try {
    ({ EmbeddingService } = await loadModule());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const missing = (err as NodeJS.ErrnoException | undefined)?.code === 'ERR_MODULE_NOT_FOUND' || (err as NodeJS.ErrnoException | undefined)?.code === 'MODULE_NOT_FOUND';
    // Only the package itself being absent means "install it"; a missing piece inside it is a broken install.
    if (missing && /['"]agentdb(\/[^'"]*)?['"]/.test(message)) {
      throw new EmbedError('Embeddings need the optional package agentdb: run npm install agentdb (it brings the model runtime, about 600 MB).');
    }
    throw new EmbedError(`The embedding model could not start: ${message}`);
  }
  const service = new EmbeddingService({ model: DEFAULT_MODEL, dimension: DEFAULT_DIMENSION, provider: 'transformers' });
  const saved = { log: console.log, info: console.info, warn: console.warn };
  console.log = console.info = console.warn = (...a: unknown[]) => console.error(...a);
  try {
    await service.initialize();
  } catch (err) {
    throw new EmbedError(`The embedding model could not start: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    Object.assign(console, saved);
  }
  const info = service.getRuntimeInfo();
  return {
    model: info.model,
    dimension: info.dimension,
    active: info.active,
    embedPassages: (texts) => service.embedPassageBatch(texts),
    embedQuery: (text) => service.embedQuery(text),
  };
}
