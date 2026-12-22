import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, type KgStore } from '../src/store.js';
import { embedGraph, semanticSearch, entityText, textHash, createAgentDbEmbedder, EmbedError, type Embedder } from '../src/embed.js';
import { SearchError } from '../src/search.js';
import type { Graph } from '../src/contracts.js';
import type { Entity } from '../src/schema.js';

const ent = (id: string, name: string, kind: Entity['kind'], extra: Partial<Entity> = {}): Entity => ({ id, name, kind, metadata: {}, ...extra });
const A = ent('class:src/auth.ts#AuthService', 'AuthService', 'class', { file_path: 'src/auth.ts', description: 'auth login' });
const B = ent('function:src/db.ts#connect', 'connect', 'function', { file_path: 'src/db.ts', description: 'open database pool' });
const C = ent('function:src/ui.ts#draw', 'draw', 'function', { file_path: 'src/ui.ts', description: 'render the page' });
const D = ent('function:src/session.ts#openSession', 'openSession', 'function', { file_path: 'src/session.ts', description: 'auth database' });
const graphOf = (...entities: Entity[]): Graph => ({ entities, relationships: [], unresolved: [] }) as unknown as Graph;

/** Three dimensions: how often "auth", "database" and "render" occur in the text. Every vector is easy to work out by hand. */
function fake(model = 'fake-3', active: Embedder['active'] = 'transformers'): Embedder {
  const vec = (t: string) => new Float32Array(['auth', 'database', 'render'].map((w) => t.toLowerCase().split(w).length - 1));
  return { model, dimension: 3, active, embedPassages: async (ts) => ts.map(vec), embedQuery: async (t) => vec(t) };
}

let dir: string;
let store: KgStore;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kg-embed-'));
  store = await openStore(join(dir, 'g.db'));
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

async function keep(g: Graph): Promise<void> {
  await store.replaceDerived({ ...g, aliases: {} });
}

describe('store embeddings', () => {
  it('round-trips vectors exactly, per model', async () => {
    await keep(graphOf(A, B));
    await store.putEmbeddings([
      { entityId: A.id, textHash: 'h1', model: 'm1', vector: new Float32Array([0.5, -1.25, 3]) },
      { entityId: B.id, textHash: 'h2', model: 'm2', vector: new Float32Array([1, 2]) },
    ]);
    expect(await store.embeddings('m1')).toEqual([{ entityId: A.id, textHash: 'h1', model: 'm1', vector: new Float32Array([0.5, -1.25, 3]) }]);
    expect((await store.embeddings('m2'))[0]!.vector).toEqual(new Float32Array([1, 2]));
    expect(await store.embeddings('none')).toEqual([]);
  });

  it('replaces a row for the same entity and refuses empty or non-finite vectors', async () => {
    await keep(graphOf(A));
    await store.putEmbeddings([{ entityId: A.id, textHash: 'old', model: 'm', vector: new Float32Array([1]) }]);
    await store.putEmbeddings([{ entityId: A.id, textHash: 'new', model: 'm', vector: new Float32Array([2]) }]);
    expect((await store.embeddings('m')).map((r) => [r.textHash, r.vector[0]])).toEqual([['new', 2]]);
    await expect(store.putEmbeddings([{ entityId: A.id, textHash: 'x', model: 'm', vector: new Float32Array([NaN]) }])).rejects.toThrow(/non-finite/);
    await expect(store.putEmbeddings([{ entityId: A.id, textHash: 'x', model: 'm', vector: new Float32Array(0) }])).rejects.toThrow(/empty/);
  });

  it('prunes vectors of other models and of entities that are gone', async () => {
    await keep(graphOf(A, B));
    const v = new Float32Array([1]);
    await store.putEmbeddings([
      { entityId: A.id, textHash: 'a', model: 'm', vector: v },
      { entityId: B.id, textHash: 'b', model: 'old-model', vector: v },
      { entityId: C.id, textHash: 'c', model: 'm', vector: v }, // C is not in the graph
    ]);
    expect(await store.pruneEmbeddings('m')).toBe(2);
    expect((await store.embeddings('m')).map((r) => r.entityId)).toEqual([A.id]);
    expect(await store.embeddings('old-model')).toEqual([]);
    expect(await store.pruneEmbeddings('m')).toBe(0);
  });
});

describe('entityText', () => {
  it('uses kind, name, qualified name, path and description, never file contents', () => {
    expect(entityText(A)).toBe('class AuthService\nsrc/auth.ts\nauth login');
    const nested = ent('method:src/a.ts#Box.open', 'open', 'method', { file_path: 'src/a.ts' });
    expect(entityText(nested)).toBe('method open\nBox.open\nsrc/a.ts');
    expect(entityText(ent('x', 'y', 'file'))).toBe('file y');
  });

  it('is capped, and its hash depends on the model', () => {
    expect(entityText(ent('file:a', 'a', 'file', { description: 'x'.repeat(5000) })).length).toBe(1000);
    expect(textHash('m1', 't')).not.toBe(textHash('m2', 't'));
    expect(textHash('m1', 't')).toBe(textHash('m1', 't'));
  });
});

describe('embedGraph', () => {
  it('embeds everything once, then only what changed, and removes what is gone', async () => {
    const g = graphOf(A, B, C);
    await keep(g);
    expect(await embedGraph(g, store, fake())).toEqual({ embedded: 3, kept: 0, removed: 0 });
    expect(await embedGraph(g, store, fake())).toEqual({ embedded: 0, kept: 3, removed: 0 });

    const g2 = graphOf(A, { ...B, description: 'open database pool and render' }, D); // C gone, D new, B changed
    await keep(g2);
    expect(await embedGraph(g2, store, fake())).toEqual({ embedded: 2, kept: 1, removed: 1 });
    const rows = await store.embeddings('fake-3');
    expect(rows.map((r) => r.entityId).sort()).toEqual([A.id, B.id, D.id].sort());
    expect(Array.from(rows.find((r) => r.entityId === B.id)!.vector)).toEqual([0, 1, 1]);
  });

  it('re-embeds everything when the model changes; the new vectors replace the old ones', async () => {
    const g = graphOf(A, B);
    await keep(g);
    await embedGraph(g, store, fake('m1'));
    expect(await embedGraph(g, store, fake('m2'))).toEqual({ embedded: 2, kept: 0, removed: 0 });
    expect(await store.embeddings('m1')).toEqual([]);
    expect((await store.embeddings('m2')).length).toBe(2);
  });

  it('refuses a mock model and stores nothing', async () => {
    const g = graphOf(A);
    await keep(g);
    await expect(embedGraph(g, store, fake('fake-3', 'mock'))).rejects.toThrow(EmbedError);
    expect(await store.embeddings('fake-3')).toEqual([]);
  });

  it('refuses vectors of the wrong size and stores nothing from that batch', async () => {
    const g = graphOf(A);
    await keep(g);
    const bad: Embedder = { ...fake(), embedPassages: async (ts) => ts.map(() => new Float32Array([1, 2])) };
    await expect(embedGraph(g, store, bad)).rejects.toThrow(/wrong shape/);
    expect(await store.embeddings('fake-3')).toEqual([]);
  });
});

describe('semanticSearch', () => {
  async function ready(...es: Entity[]): Promise<Graph> {
    const g = graphOf(...es);
    await keep(g);
    await embedGraph(g, store, fake());
    return g;
  }

  it('ranks by cosine similarity and leaves out unrelated entities', async () => {
    const g = await ready(A, B, C, D);
    // query [1,0,0]: A is parallel (1); D = [1,1,0] gives 1/sqrt 2; B and C are orthogonal.
    expect((await semanticSearch(g, store, fake(), 'auth')).map((h) => [h.id, h.score])).toEqual([
      [A.id, 1],
      [D.id, 0.7071],
    ]);
    // query [1,1,0]: D = 1; A = [3,0,0] and B = [0,1,0] both 1/sqrt 2, ordered by id.
    expect((await semanticSearch(g, store, fake(), 'auth database')).map((h) => [h.id, h.score])).toEqual([
      [D.id, 1],
      [A.id, 0.7071],
      [B.id, 0.7071],
    ]);
  });

  it('honours limit and kinds, and returns the same fields as lexical search', async () => {
    const g = await ready(A, B, D);
    const hits = await semanticSearch(g, store, fake(), 'auth database', { limit: 1 });
    expect(hits).toEqual([{ id: D.id, name: 'openSession', kind: 'function', file_path: 'src/session.ts', score: 1 }]);
    expect((await semanticSearch(g, store, fake(), 'auth database', { kinds: ['class'] })).map((h) => h.id)).toEqual([A.id]);
  });

  it('ignores a vector made from text that has since changed', async () => {
    await ready(A, D);
    const changed = graphOf(A, { ...D, description: 'something else' });
    await keep(changed);
    expect((await semanticSearch(changed, store, fake(), 'auth')).map((h) => h.id)).toEqual([A.id]); // D's old vector would score 0.7071
  });

  it('says what to do when nothing is embedded, and rejects bad arguments and a mock model', async () => {
    const g = graphOf(A);
    await keep(g);
    await expect(semanticSearch(g, store, fake(), 'auth')).rejects.toThrow(/kg embed/);
    await embedGraph(g, store, fake());
    await expect(semanticSearch(g, store, fake(), '  ')).rejects.toThrow(SearchError);
    await expect(semanticSearch(g, store, fake(), 'x'.repeat(201))).rejects.toThrow(/too long/);
    await expect(semanticSearch(g, store, fake(), 'auth', { limit: 0 })).rejects.toThrow(/limit/);
    await expect(semanticSearch(g, store, fake('fake-3', 'mock'), 'auth')).rejects.toThrow(EmbedError);
  });

  it('refuses a query vector of the wrong size', async () => {
    const g = await ready(A);
    const bad: Embedder = { ...fake(), embedQuery: async () => new Float32Array([1]) };
    await expect(semanticSearch(g, store, bad, 'auth')).rejects.toThrow(/wrong shape/);
  });
});

describe('the optional agentdb package', () => {
  const notFound = (name: string): Error => Object.assign(new Error(`Cannot find package '${name}' imported from /x/embed.js`), { code: 'ERR_MODULE_NOT_FOUND' });

  it('says how to install it when it is missing (bug: a raw module-not-found trace reaches the user)', async () => {
    const err = await createAgentDbEmbedder(async () => {
      throw notFound('agentdb');
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EmbedError);
    expect((err as Error).message).toMatch(/optional package agentdb/);
    expect((err as Error).message).toMatch(/npm install agentdb/);
  });

  it('does not blame agentdb for a different missing package or another failure', async () => {
    const other = await createAgentDbEmbedder(async () => {
      throw notFound('onnxruntime-node');
    }).catch((e: unknown) => e);
    expect(other).toBeInstanceOf(EmbedError);
    expect((other as Error).message).not.toMatch(/npm install agentdb/);
    expect((other as Error).message).toMatch(/onnxruntime-node/);

    const broken = await createAgentDbEmbedder(async () => {
      throw new Error('boom');
    }).catch((e: unknown) => e);
    expect(broken).toBeInstanceOf(EmbedError);
    expect((broken as Error).message).toMatch(/boom/);
    expect((broken as Error).message).not.toMatch(/npm install agentdb/);
  });
});
