import { maskSecrets } from '../../redact.js';
import { chunkText, type Chunk } from './chunk.js';
import { LlmError, type LlmClient } from './client.js';
import { SYSTEM_PROMPT, userMessage } from './prompt.js';
import { MAX_QUOTE_CHARS, parseReply, type Reply } from './schema.js';
import type { LlmEntityResult, LlmEntityType, LlmExtraction, LlmMention, LlmRelationResult } from './types.js';

// Plan a run (what would be sent), then run it: chunk, ask, check every quote against the text, merge.
// Nothing here touches a disk or the network by itself; the client does the network.

export const DEFAULT_CHUNK_CHARS = 60_000; // about 15-20k tokens
export const DEFAULT_CONCURRENCY = 3;
export const MAX_OUTPUT_TOKENS = 16_000;
const MAX_MERGED_ENTITIES = 500;
const MAX_MERGED_RELATIONS = 1000;
const MAX_MENTIONS = 50;
const MAX_ALIASES = 10;

export interface PlanOptions {
  maxChunkChars?: number;
}
export interface PlannedDocument {
  path: string;
  chunks: Chunk[];
}
export interface LlmPlan {
  documents: PlannedDocument[];
  chunkCount: number;
  /** Characters that would be sent. */
  chars: number;
}

/** Decide what would be sent. Secrets are masked first (line breaks are kept), empty documents drop out. */
export function planRun(files: readonly { path: string; content: string }[], options: PlanOptions = {}): LlmPlan {
  const max = options.maxChunkChars ?? DEFAULT_CHUNK_CHARS;
  const documents: PlannedDocument[] = [];
  let chunkCount = 0;
  let chars = 0;
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    const chunks = chunkText(maskSecrets(f.content), max);
    if (chunks.length === 0) continue;
    documents.push({ path: f.path, chunks });
    chunkCount += chunks.length;
    for (const c of chunks) chars += c.text.length;
  }
  return { documents, chunkCount, chars };
}

export interface RunOptions {
  concurrency?: number;
  signal?: AbortSignal;
  onProgress?: (p: { done: number; total: number; path: string }) => void;
}
export interface LlmRunResult {
  results: Map<string, LlmExtraction>;
  /** Documents where every part failed: the caller falls back to local extraction. */
  failed: { path: string; reason: string }[];
  aborted: boolean;
}

// ---- checking a reply against the text ------------------------------------------------------

interface Normalized {
  text: string;
  /** For each character of `text`, where it came from in the original. */
  from: number[];
}
/** Lower-case, runs of whitespace as one space, with a map back to the original positions. */
function normalize(original: string): Normalized {
  const chars: string[] = [];
  const from: number[] = [];
  let space = true; // drops leading whitespace
  for (let i = 0; i < original.length; i++) {
    const c = original[i]!;
    if (/\s/.test(c)) {
      if (!space) {
        chars.push(' ');
        from.push(i);
        space = true;
      }
    } else {
      for (const l of c.toLowerCase()) {
        chars.push(l);
        from.push(i);
      }
      space = false;
    }
  }
  while (chars.length > 0 && chars[chars.length - 1] === ' ') {
    chars.pop();
    from.pop();
  }
  return { text: chars.join(''), from };
}
const norm = (s: string): string => normalize(s).text;

class ChunkIndex {
  private readonly n: Normalized;
  private readonly lineStarts: number[] = [];
  constructor(
    private readonly chunk: Chunk,
  ) {
    this.n = normalize(chunk.text);
    for (let i = 0; i < chunk.text.length; i++) if (chunk.text[i] === '\n') this.lineStarts.push(i);
  }
  /** The document line where the quote starts, or undefined when the quote is not in this chunk. */
  find(quote: string): number | undefined {
    const q = norm(quote.slice(0, MAX_QUOTE_CHARS));
    if (q === '') return undefined;
    const at = this.n.text.indexOf(q);
    if (at < 0) return undefined;
    const original = this.n.from[at]!;
    let breaks = 0;
    for (const s of this.lineStarts) {
      if (s < original) breaks++;
      else break;
    }
    return this.chunk.startLine + breaks;
  }
  has(name: string): boolean {
    const q = norm(name);
    return q !== '' && this.n.text.includes(q);
  }
}

interface ChunkResult {
  entities: LlmEntityResult[];
  relations: { source: string; target: string; predicate: string; line: number; evidence: string }[];
}

function checkChunk(reply: Reply, chunk: Chunk): ChunkResult {
  const index = new ChunkIndex(chunk);
  const entities: LlmEntityResult[] = [];
  for (const e of reply.entities) {
    // The name (or an alias) must be in the text, and at least one quote must be too.
    if (!index.has(e.name) && !e.aliases.some((a) => index.has(a))) continue;
    const mentions: LlmMention[] = [];
    for (const q of e.quotes) {
      const line = index.find(q);
      if (line !== undefined) mentions.push({ line, evidence: q });
    }
    if (mentions.length === 0) continue;
    entities.push({ name: e.name, type: e.type, aliases: e.aliases, description: e.description, mentions });
  }
  const relations: ChunkResult['relations'] = [];
  for (const r of reply.relations) {
    const line = index.find(r.quote);
    if (line !== undefined) relations.push({ source: r.source, target: r.target, predicate: r.predicate, line, evidence: r.quote });
  }
  return { entities, relations };
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Merge the checked parts of one document: one entity per normalised name, the most used type, all aliases and mentions. */
function mergeChunks(parts: ChunkResult[], model: string, notes: string[]): LlmExtraction {
  interface Acc {
    names: Map<string, number>;
    types: Map<LlmEntityType, number>;
    aliases: Set<string>;
    description: string;
    mentions: Map<string, LlmMention>;
  }
  const byKey = new Map<string, Acc>();
  for (const part of parts) {
    for (const e of part.entities) {
      const key = norm(e.name);
      let a = byKey.get(key);
      if (!a) byKey.set(key, (a = { names: new Map(), types: new Map(), aliases: new Set(), description: '', mentions: new Map() }));
      a.names.set(e.name, (a.names.get(e.name) ?? 0) + e.mentions.length);
      a.types.set(e.type, (a.types.get(e.type) ?? 0) + e.mentions.length);
      for (const al of e.aliases) a.aliases.add(al);
      if (a.description === '') a.description = e.description;
      for (const m of e.mentions) {
        const id = `${m.line}\u0000${norm(m.evidence)}`;
        if (!a.mentions.has(id)) a.mentions.set(id, m);
      }
    }
  }
  const entities: LlmEntityResult[] = [];
  for (const [key, a] of [...byKey.entries()].sort((x, y) => cmp(x[0], y[0])).slice(0, MAX_MERGED_ENTITIES)) {
    const name = [...a.names.entries()].sort((x, y) => y[1] - x[1] || cmp(x[0], y[0]))[0]![0];
    const type = [...a.types.entries()].sort((x, y) => y[1] - x[1] || cmp(x[0], y[0]))[0]![0];
    const aliases = [...a.aliases].filter((al) => norm(al) !== key).sort(cmp).slice(0, MAX_ALIASES);
    const mentions = [...a.mentions.values()].sort((x, y) => x.line - y.line || cmp(x.evidence, y.evidence)).slice(0, MAX_MENTIONS);
    entities.push({ name, type, aliases, description: a.description, mentions });
  }
  // A relation counts only if both ends are entities of this document (by name or alias).
  const spelling = new Set<string>();
  for (const e of entities) {
    spelling.add(norm(e.name));
    for (const al of e.aliases) spelling.add(norm(al));
  }
  const seen = new Set<string>();
  const relations: LlmRelationResult[] = [];
  const all = parts.flatMap((p) => p.relations).sort((x, y) => x.line - y.line || cmp(x.source, y.source) || cmp(x.target, y.target) || cmp(x.predicate, y.predicate));
  for (const r of all) {
    if (!spelling.has(norm(r.source)) || !spelling.has(norm(r.target))) continue;
    const id = `${norm(r.source)}\u0000${norm(r.target)}\u0000${norm(r.predicate)}`;
    if (seen.has(id)) continue;
    seen.add(id);
    relations.push({ source: r.source, target: r.target, predicate: r.predicate, line: r.line, evidence: r.evidence });
    if (relations.length >= MAX_MERGED_RELATIONS) break;
  }
  return { model, entities, relations, notes };
}

// ---- running ------------------------------------------------------------------------------

const RETRYABLE = new Set(['network', 'invalid']);

export async function runPlan(plan: LlmPlan, client: LlmClient, options: RunOptions = {}): Promise<LlmRunResult> {
  interface Task {
    doc: number;
    chunk: Chunk;
  }
  const tasks: Task[] = plan.documents.flatMap((d, doc) => d.chunks.map((chunk) => ({ doc, chunk })));
  const outcomes: ({ ok: ChunkResult } | { failed: string } | undefined)[] = new Array(tasks.length).fill(undefined);
  let next = 0;
  let done = 0;
  let fatal: LlmError | undefined;
  let aborted = false;

  async function one(t: Task): Promise<ChunkResult> {
    const doc = plan.documents[t.doc]!;
    const req = { system: SYSTEM_PROMPT, user: userMessage(doc.path, t.chunk.startLine, t.chunk.text), maxTokens: MAX_OUTPUT_TOKENS, signal: options.signal };
    for (let attempt = 0; ; attempt++) {
      try {
        return checkChunk(parseReply(await client.complete(req)), t.chunk);
      } catch (error) {
        if (error instanceof LlmError && RETRYABLE.has(error.code) && attempt === 0 && options.signal?.aborted !== true) continue;
        throw error;
      }
    }
  }

  async function worker(): Promise<void> {
    for (;;) {
      if (options.signal?.aborted === true) {
        aborted = true;
        return;
      }
      if (fatal !== undefined) return;
      const i = next++;
      if (i >= tasks.length) return;
      const t = tasks[i]!;
      try {
        outcomes[i] = { ok: await one(t) };
      } catch (error) {
        if (error instanceof LlmError && error.code === 'aborted') {
          aborted = true;
          return;
        }
        if (error instanceof LlmError && (error.code === 'auth' || error.code === 'unavailable')) {
          fatal = error; // the same problem would hit every chunk: stop and tell the caller
          return;
        }
        outcomes[i] = { failed: error instanceof Error ? error.message : String(error) };
      }
      done++;
      options.onProgress?.({ done, total: tasks.length, path: plan.documents[t.doc]!.path });
    }
  }

  const width = Math.max(1, Math.min(options.concurrency ?? DEFAULT_CONCURRENCY, 8));
  await Promise.all(Array.from({ length: width }, () => worker()));
  if (fatal !== undefined) throw fatal;
  if (options.signal?.aborted === true) aborted = true;

  const results = new Map<string, LlmExtraction>();
  const failed: LlmRunResult['failed'] = [];
  plan.documents.forEach((d, docIndex) => {
    const mine = tasks.map((t, i) => ({ t, o: outcomes[i] })).filter((x) => x.t.doc === docIndex);
    const oks = mine.flatMap((x) => (x.o !== undefined && 'ok' in x.o ? [x.o.ok] : []));
    const fails = mine.flatMap((x) => (x.o !== undefined && 'failed' in x.o ? [x.o.failed] : []));
    const notRun = mine.filter((x) => x.o === undefined).length;
    if (oks.length === 0) {
      if (fails.length > 0) failed.push({ path: d.path, reason: fails[0]! });
      return;
    }
    const notes: string[] = [];
    if (notRun > 0) notes.push(`stopped early: ${oks.length} of ${mine.length} parts done`);
    else if (fails.length > 0) notes.push(`${fails.length} of ${mine.length} parts failed`);
    results.set(d.path, mergeChunks(oks, client.model, notes));
  });
  return { results, failed, aborted };
}
