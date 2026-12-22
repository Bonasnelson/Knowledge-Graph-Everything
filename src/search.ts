import type { Graph } from './contracts.js';
import { parseEntityId } from './ids.js';
import type { Entity, EntityKind } from './schema.js';

export interface SearchHit {
  id: string;
  name: string;
  kind: EntityKind;
  file_path?: string;
  line_start?: number;
  score: number;
}

export interface SearchOptions {
  /** 1 to 100; default 10. */
  limit?: number;
  kinds?: readonly EntityKind[];
}

export class SearchError extends Error {}

export const MAX_QUERY_LENGTH = 200;
export const MAX_SEARCH_LIMIT = 100;
const MAX_QUERY_WORDS = 8;

/** Field weights: what the entity is called matters most, then its path inside the file, its location, its description. */
const W_NAME = 5;
const W_QUALIFIED = 3;
const W_PATH = 2;
const W_DESCRIPTION = 1;
const PREFIX_FACTOR = 0.5;
const EXACT_NAME_BONUS = 10;

/** Lower-cased words, split at punctuation, `_` and camelCase humps (`HTTPServer` gives `http server`); digits stay with their word. */
export function tokenize(text: string): string[] {
  return text
    .replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** How well one query word matches the best token of a field: the field's weight if equal, half of it for a prefix. */
function fieldScore(word: string, tokens: string[], weight: number): number {
  let best = 0;
  for (const t of tokens) {
    if (t === word) return weight;
    if (t.startsWith(word)) best = weight * PREFIX_FACTOR;
  }
  return best;
}

/**
 * Lexical search over what the graph already holds. Every query word must match somewhere; the score adds, per word,
 * the best field it matches. No model, no network, same result for the same graph.
 */
export function searchGraph(graph: Graph, query: string, opts: SearchOptions = {}): SearchHit[] {
  const limit = opts.limit ?? 10;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) throw new SearchError(`limit must be a whole number from 1 to ${MAX_SEARCH_LIMIT}`);
  if (query.length > MAX_QUERY_LENGTH) throw new SearchError(`query is too long (more than ${MAX_QUERY_LENGTH} characters)`);
  const words = [...new Set(tokenize(query))].slice(0, MAX_QUERY_WORDS);
  if (words.length === 0) throw new SearchError('query has no searchable words');
  const asked = query.trim().toLowerCase();
  const kinds = opts.kinds ? new Set<string>(opts.kinds) : undefined;

  const hits: SearchHit[] = [];
  for (const e of graph.entities) {
    if (kinds && !kinds.has(e.kind)) continue;
    const score = scoreEntity(e, words, asked);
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
  const nameOf = new Map(graph.entities.map((e) => [e.id, e.name.length]));
  hits.sort((a, b) => b.score - a.score || nameOf.get(a.id)! - nameOf.get(b.id)! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return hits.slice(0, limit);
}

function scoreEntity(e: Entity, words: string[], asked: string): number {
  const name = tokenize(e.name);
  const qualified = tokenize(parseEntityId(e.id).qualified ?? '');
  const path = tokenize(e.file_path ?? '');
  const description = tokenize(e.description ?? '');
  let total = 0;
  for (const w of words) {
    const best = Math.max(fieldScore(w, name, W_NAME), fieldScore(w, qualified, W_QUALIFIED), fieldScore(w, path, W_PATH), fieldScore(w, description, W_DESCRIPTION));
    if (best === 0) return 0;
    total += best;
  }
  return e.name.toLowerCase() === asked ? total + EXACT_NAME_BONUS : total;
}
