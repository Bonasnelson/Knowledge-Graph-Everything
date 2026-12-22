import { describe, it, expect } from 'vitest';
import { searchGraph, tokenize } from '../src/search.js';
import type { Graph } from '../src/contracts.js';
import type { Entity } from '../src/schema.js';

const ent = (id: string, name: string, kind: Entity['kind'], extra: Partial<Entity> = {}): Entity => ({ id, name, kind, metadata: {}, ...extra });
const graph = (entities: Entity[]): Graph => ({ entities, relationships: [], unresolved: [] }) as unknown as Graph;

const G = graph([
  ent('class:src/user.ts#UserService', 'UserService', 'class', { file_path: 'src/user.ts', line_start: 3 }),
  ent('function:src/user.ts#createUser', 'createUser', 'function', { file_path: 'src/user.ts' }),
  ent('file:src/user.ts', 'user.ts', 'file', { file_path: 'src/user.ts' }),
  ent('section:docs/guide.md#users', 'Users', 'section', { file_path: 'docs/guide.md', description: 'How accounts are stored' }),
  ent('file:src/billing/invoice.py', 'invoice.py', 'file', { file_path: 'src/billing/invoice.py' }),
]);

describe('tokenize', () => {
  it('splits camel, snake, digits and punctuation, lowercased', () => {
    expect(tokenize('UserService')).toEqual(['user', 'service']);
    expect(tokenize('HTTPServer_v2.parse-url')).toEqual(['http', 'server', 'v2', 'parse', 'url']);
    expect(tokenize('  ')).toEqual([]);
    expect(tokenize('Größe')).toEqual(['größe']);
  });
});

describe('searchGraph', () => {
  it('requires every word, scoring name hits above qualified-name and path hits', () => {
    const hits = searchGraph(G, 'user service');
    expect(hits.map((h) => [h.id, h.score])).toEqual([['class:src/user.ts#UserService', 10]]);
  });

  it('ranks by score, then shorter name, then id', () => {
    // 'user': three exact name tokens score 5 each; the section matches 'users' only by prefix, on its name
    // (5 / 2) or its qualified name (3 / 2 = 1.5), and the best field counts.
    const hits = searchGraph(G, 'user');
    expect(hits.map((h) => [h.id, h.score])).toEqual([
      ['file:src/user.ts', 5],
      ['function:src/user.ts#createUser', 5],
      ['class:src/user.ts#UserService', 5],
      ['section:docs/guide.md#users', 2.5],
    ]);
  });

  it('adds a bonus for the whole name written as asked, ignoring case', () => {
    const hits = searchGraph(G, 'userservice');
    // The one word 'userservice' is not a token or a token prefix of anything (names are split), so there is no hit.
    expect(hits).toEqual([]);
    const exact = searchGraph(G, 'invoice.py');
    expect(exact[0]).toMatchObject({ id: 'file:src/billing/invoice.py', score: 5 + 5 + 10 });
  });

  it('matches a prefix at half weight and a description at weight 1', () => {
    expect(searchGraph(G, 'acc').map((h) => [h.id, h.score])).toEqual([['section:docs/guide.md#users', 0.5]]);
    expect(searchGraph(G, 'accounts')[0]).toMatchObject({ id: 'section:docs/guide.md#users', score: 1 });
  });

  it('filters by kind and limits results', () => {
    expect(searchGraph(G, 'user', { kinds: ['class'] }).map((h) => h.id)).toEqual(['class:src/user.ts#UserService']);
    expect(searchGraph(G, 'user', { limit: 2 })).toHaveLength(2);
  });

  it('returns location fields and no entity metadata', () => {
    expect(searchGraph(G, 'userservice user')[0]).toBeUndefined();
    const [h] = searchGraph(G, 'service');
    expect(h).toEqual({ id: 'class:src/user.ts#UserService', name: 'UserService', kind: 'class', file_path: 'src/user.ts', line_start: 3, score: 5 });
  });

  it('rejects a query with no words, an over-long one, and a bad limit', () => {
    expect(() => searchGraph(G, '  ')).toThrow(/no searchable words/);
    expect(() => searchGraph(G, 'a'.repeat(201))).toThrow(/too long/);
    expect(() => searchGraph(G, 'user', { limit: 0 })).toThrow(/limit/);
    expect(() => searchGraph(G, 'user', { limit: 101 })).toThrow(/limit/);
  });

  it('is deterministic whatever the entity order', () => {
    const rev = graph([...G.entities].reverse());
    expect(searchGraph(rev, 'user')).toEqual(searchGraph(G, 'user'));
  });
});
