import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, readdir, writeFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { openStore, SCHEMA_VERSION, type KgStore } from '../src/store.js';
import type { GraphStore, RawRef } from '../src/contracts.js';
import type { Entity, Relationship } from '../src/schema.js';

let dir: string;
let dbPath: string;
let store: GraphStore | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kg-store-'));
  dbPath = join(dir, 'nested', 'graph.db'); // the store creates missing folders
});
afterEach(async () => {
  await store?.close().catch(() => undefined);
  store = undefined;
  await rm(dir, { recursive: true, force: true });
});

const ent = (id: string, kind: Entity['kind'] = 'file', extra: Partial<Entity> = {}): Entity => ({ id, name: id, kind, metadata: {}, ...extra });
const ref = (sourceId: string, targetText: string, line = 1): RawRef => ({ type: 'imports', sourceId, targetText, line, evidence: 'e', metadata: { specifiers: ['a'] } });
const rel = (id: string, type: Relationship['relationship_type'], s: string, t: string): Relationship => ({
  id,
  source_entity_id: s,
  target_entity_id: t,
  relationship_type: type,
  weight: 0.9,
  confidence: 1,
  source_file: 'a.ts',
  line_number: 1,
  evidence: 'x',
  metadata: { lines: [1] },
});
const open = async (): Promise<KgStore> => (store = await openStore(dbPath));

describe('raw records', () => {
  it('round-trips files, raw entities and refs, and persists across reopen', async () => {
    const s = await open();
    await s.putFile({ path: 'a.ts', hash: 'h1', size: 10, language: 'typescript', mtimeMs: 5 }, [ent('file:a.ts'), ent('class:a.ts#A', 'class')], [ref('file:a.ts', './b'), ref('file:a.ts', './c', 2)]);
    await s.setMeta('k', 'v');
    await s.close();

    const s2 = await open();
    expect(await s2.getMeta('k')).toBe('v');
    expect(await s2.getFile('a.ts')).toEqual({ path: 'a.ts', hash: 'h1', size: 10, language: 'typescript', mtimeMs: 5 });
    expect((await s2.listFiles()).map((f) => f.path)).toEqual(['a.ts']);
    const raw = await s2.rawRecords();
    expect(raw.entities.map((e) => e.id).sort()).toEqual(['class:a.ts#A', 'file:a.ts']);
    expect(raw.refs.map((r) => r.targetText)).toEqual(['./b', './c']);
    expect(raw.refs[0]!.metadata).toEqual({ specifiers: ['a'] });
    expect((await s2.rawEntityIds('a.ts')).sort()).toEqual(['class:a.ts#A', 'file:a.ts']);
  });

  it('replaces a file’s previous raw rows on put and removes them on delete', async () => {
    const s = await open();
    await s.putFile({ path: 'a.ts', hash: 'h1', size: 1 }, [ent('file:a.ts'), ent('class:a.ts#Old', 'class')], [ref('file:a.ts', './old')]);
    await s.putFile({ path: 'a.ts', hash: 'h2', size: 1 }, [ent('file:a.ts')], [ref('file:a.ts', './new')]);
    await s.putFile({ path: 'b.ts', hash: 'h3', size: 1 }, [ent('file:b.ts')], []);
    let raw = await s.rawRecords();
    expect(raw.entities.map((e) => e.id).sort()).toEqual(['file:a.ts', 'file:b.ts']);
    expect(raw.refs.map((r) => r.targetText)).toEqual(['./new']);
    expect((await s.getFile('a.ts'))!.hash).toBe('h2');

    await s.deleteFile('a.ts');
    raw = await s.rawRecords();
    expect(raw.entities.map((e) => e.id)).toEqual(['file:b.ts']);
    expect(raw.refs).toEqual([]);
    expect(await s.getFile('a.ts')).toBeUndefined();
  });

  it('keeps a skipped file as a path and reason only', async () => {
    const s = await open();
    await s.putFile({ path: '.env', hash: '', size: 0, skipped: 'secret-deny-list' }, [], []);
    expect(await s.getFile('.env')).toEqual({ path: '.env', hash: '', size: 0, skipped: 'secret-deny-list' });
    expect((await s.rawRecords()).entities).toEqual([]);
  });
});

describe('transactions', () => {
  it('commits on success and rolls everything back when the callback throws', async () => {
    const s = await open();
    await s.putFile({ path: 'keep.ts', hash: 'k', size: 1 }, [ent('file:keep.ts')], []);
    await expect(
      s.transaction(async () => {
        await s.putFile({ path: 'lost.ts', hash: 'l', size: 1 }, [ent('file:lost.ts')], []);
        await s.deleteFile('keep.ts');
        await s.setMeta('x', 'y');
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect((await s.listFiles()).map((f) => f.path)).toEqual(['keep.ts']);
    expect(await s.getMeta('x')).toBeUndefined();

    await s.transaction(async () => {
      await s.putFile({ path: 'ok.ts', hash: 'o', size: 1 }, [ent('file:ok.ts')], []);
      await s.transaction(async () => s.setMeta('inner', '1')); // nested joins the outer one
    });
    expect((await s.listFiles()).map((f) => f.path).sort()).toEqual(['keep.ts', 'ok.ts']);
    expect(await s.getMeta('inner')).toBe('1');
  });

  it('a rolled-back run leaves the file on disk readable with the old state', async () => {
    const s = await open();
    await s.putFile({ path: 'a.ts', hash: 'h', size: 1 }, [ent('file:a.ts')], []);
    await s.close();
    const s2 = await open();
    await expect(
      s2.transaction(async () => {
        await s2.deleteFile('a.ts');
        throw new Error('crash');
      }),
    ).rejects.toThrow('crash');
    await s2.close();
    const s3 = await open();
    expect((await s3.listFiles()).map((f) => f.path)).toEqual(['a.ts']);
  });
});

describe('derived graph', () => {
  const graph = () => ({
    entities: [ent('file:a.ts', 'file', { file_path: 'a.ts' }), ent('file:b.ts', 'file', { file_path: 'b.ts' }), ent('class:a.ts#A', 'class', { file_path: 'a.ts' }), ent('file:c.ts', 'file', { file_path: 'c.ts' })],
    relationships: [
      rel('r1', 'imports', 'file:a.ts', 'file:b.ts'),
      rel('r2', 'imports', 'file:b.ts', 'file:c.ts'),
      rel('r3', 'contains', 'file:a.ts', 'class:a.ts#A'),
      rel('r4', 'type-depends-on', 'file:c.ts', 'file:a.ts'),
    ],
    unresolved: [{ id: 'u1', source_entity_id: 'file:a.ts', relationship_type: 'imports' as const, target_text: './x', reason: 'module-not-found', source_file: 'a.ts', line_number: 3, evidence: 'import x' }],
  });

  it('stores, filters and fully replaces the derived graph', async () => {
    const s = await open();
    await s.replaceDerived(graph());
    expect((await s.entities()).map((e) => e.id).sort()).toEqual(['class:a.ts#A', 'file:a.ts', 'file:b.ts', 'file:c.ts']);
    expect((await s.entities({ kind: 'class' })).map((e) => e.id)).toEqual(['class:a.ts#A']);
    expect((await s.entities({ file: 'a.ts' })).map((e) => e.id).sort()).toEqual(['class:a.ts#A', 'file:a.ts']);
    expect((await s.relationships({ type: 'imports' })).map((r) => r.id).sort()).toEqual(['r1', 'r2']);
    expect((await s.relationships({ source: 'file:b.ts' })).map((r) => r.id)).toEqual(['r2']);
    expect((await s.relationships({ target: 'file:a.ts' })).map((r) => r.id)).toEqual(['r4']);
    expect((await s.relationships({ type: 'imports' }))[0]!.metadata).toEqual({ lines: [1] });
    expect(await s.unresolved()).toEqual(graph().unresolved);

    await s.replaceDerived({ entities: [ent('file:z.ts')], relationships: [], unresolved: [] });
    expect((await s.entities()).map((e) => e.id)).toEqual(['file:z.ts']);
    expect(await s.relationships()).toEqual([]);
    expect(await s.unresolved()).toEqual([]);
  });

  it('walks neighbours by direction, type and depth, ignoring contains by default', async () => {
    const s = await open();
    await s.replaceDerived(graph());
    const ids = async (id: string, o: Parameters<GraphStore['neighbors']>[1]) => (await s.neighbors(id, o)).map((e) => e.id).sort();
    expect(await ids('file:a.ts', { direction: 'out' })).toEqual(['file:b.ts']);
    expect(await ids('file:a.ts', { direction: 'in' })).toEqual(['file:c.ts']);
    expect(await ids('file:a.ts', { direction: 'both' })).toEqual(['file:b.ts', 'file:c.ts']);
    expect(await ids('file:a.ts', { direction: 'out', depth: 2 })).toEqual(['file:b.ts', 'file:c.ts']);
    expect(await ids('file:a.ts', { direction: 'out', types: ['contains'] })).toEqual(['class:a.ts#A']);
    expect(await ids('file:a.ts', { direction: 'in', types: ['imports'] })).toEqual([]);
  });

  it('keeps aliases for moved entities and drops an alias once the old id is live again', async () => {
    const s = await open();
    await s.replaceDerived({ ...graph(), aliases: { 'file:old.ts': 'file:a.ts', 'file:b.ts': 'file:b2.ts' } });
    expect(await s.aliases()).toEqual({ 'file:old.ts': 'file:a.ts' }); // file:b.ts exists, so its alias is dropped
    expect((await s.neighbors('file:old.ts', { direction: 'out' })).map((e) => e.id)).toEqual(['file:b.ts']);
    await s.replaceDerived({ ...graph() });
    expect(await s.aliases()).toEqual({ 'file:old.ts': 'file:a.ts' }); // earlier aliases persist
    await s.replaceDerived({ ...graph(), entities: graph().entities.filter((e) => e.id !== 'file:a.ts'), relationships: [] });
    expect(await s.aliases()).toEqual({}); // the target was deleted, so the alias goes too
  });
});

describe('runs, schema and secrets', () => {
  it('records runs and returns the latest', async () => {
    const s = await open();
    expect(await s.lastRun()).toBeUndefined();
    const run = { startedAt: 't0', finishedAt: 't1', filesScanned: 2, filesChanged: 1, entities: 3, relationships: 4, unresolved: 0 };
    await s.recordRun({ ...run, filesChanged: 9 });
    await s.recordRun(run);
    expect(await s.lastRun()).toEqual(run);
  });

  it('refuses a database written by a different schema version', async () => {
    const s = await open();
    await s.setMeta('schema_version', String(SCHEMA_VERSION + 1));
    await s.close();
    await expect(openStore(dbPath)).rejects.toThrow(/schema version/i);
  });

  it('redacts secret-shaped text before it reaches the database file', async () => {
    // Built at run time so no secret-shaped literal exists in the repository.
    const secret = ['ghp', '_', 'A1b2C3d4'.repeat(5)].join('');
    const s = await open();
    await s.putFile({ path: 'a.ts', hash: 'h', size: 1 }, [ent('file:a.ts', 'file', { metadata: { evidence: `const t = "${secret}"` } })], [{ ...ref('file:a.ts', './x'), evidence: `token=${secret}` }]);
    await s.replaceDerived({ entities: [ent('file:a.ts', 'file', { description: secret })], relationships: [{ ...rel('r', 'imports', 'file:a.ts', 'file:a.ts'), evidence: secret }], unresolved: [] });
    await s.close();
    const files = await readdir(join(dir, 'nested'));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const bytes = await readFile(join(dir, 'nested', f));
      expect(bytes.includes(Buffer.from(secret))).toBe(false);
    }
  });

  it('reports which engine is in use', async () => {
    const s = await open();
    expect(['better-sqlite3', 'sql.js']).toContain(s.engine);
    if (process.env.KG_FORCE_SQLJS) expect(s.engine).toBe('sql.js');
  });
});

// A database written by the build that used AgentDB's wrapper (better-sqlite3 engine), gzipped, made from raw store calls.
// The file format is plain SQLite with these tables, so a store switch must not orphan existing `.kg/graph.db` files.
const LEGACY_DB_GZ = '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';

describe('databases from the previous build', () => {
  it('opens, reads and still accepts writes (bug: a changed opener could reject or ignore an existing graph)', async () => {
    await mkdir(dirname(dbPath), { recursive: true });
    await writeFile(dbPath, gunzipSync(Buffer.from(LEGACY_DB_GZ, 'base64')));
    const s = await open();
    expect((await s.entities()).map((e) => e.id).sort()).toEqual(['file:a.ts', 'file:b.ts', 'function:a.ts#run', 'project:legacy']);
    const rels = await s.relationships();
    expect(rels.map((r) => [r.id, r.relationship_type, r.source_entity_id, r.target_entity_id])).toEqual([['r1', 'imports', 'file:a.ts', 'file:b.ts']]);
    expect(await s.getMeta('last_commit')).toBe('abc');
    expect(await s.getFile('b.ts')).toEqual({ path: 'b.ts', hash: 'h-b', size: 10, language: 'typescript', mtimeMs: 6 });
    expect((await s.embeddings('m')).map((e) => [e.entityId, e.textHash, Array.from(e.vector)])).toEqual([['file:a.ts', 'th', [0.5, -1, 2]]]);
    expect((await s.lastRun())?.entities).toBe(4);

    await s.setMeta('later', 'yes');
    await s.close();
    const again = await open();
    expect(await again.getMeta('later')).toBe('yes');
    expect(await again.getMeta('last_commit')).toBe('abc');
  });
});
