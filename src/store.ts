import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createDatabase } from 'agentdb/db-fallback';
import type { EmbeddingRow, EntityFilter, FileRecord, Graph, GraphStore, RawRef, RelationshipFilter, RunRecord } from './contracts.js';
import { redact } from './redact.js';
import type { Entity, RelType, Relationship, Unresolved } from './schema.js';

/** Bump when a table or JSON shape changes incompatibly. A database with another version is refused, not migrated. */
export const SCHEMA_VERSION = 1;

export class StoreError extends Error {}

export type KgStore = GraphStore & { readonly engine: 'better-sqlite3' | 'sql.js' };

// The two engines (native better-sqlite3 or the sql.js fallback) are reached through AgentDB's own wrapper.
interface Stmt {
  run(...p: unknown[]): unknown;
  get(...p: unknown[]): Record<string, unknown> | undefined;
  all(...p: unknown[]): Record<string, unknown>[];
}
interface Db {
  prepare(sql: string): Stmt;
  exec(sql: string): unknown;
  close(): void;
  save?: () => void;
  constructor: { name: string };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, hash TEXT NOT NULL, size INTEGER NOT NULL, language TEXT, mtime_ms REAL, skipped TEXT, error TEXT);
CREATE TABLE IF NOT EXISTS raw_entities (file_path TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (file_path, seq));
CREATE TABLE IF NOT EXISTS raw_refs (file_path TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (file_path, seq));
CREATE TABLE IF NOT EXISTS entities (id TEXT PRIMARY KEY, kind TEXT NOT NULL, file_path TEXT, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS relationships (id TEXT PRIMARY KEY, type TEXT NOT NULL, source TEXT NOT NULL, target TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS unresolved (id TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS aliases (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS runs (seq INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS embeddings (entity_id TEXT PRIMARY KEY, text_hash TEXT NOT NULL, model TEXT NOT NULL, dim INTEGER NOT NULL, vector TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_entities_kind ON entities(kind);
CREATE INDEX IF NOT EXISTS idx_entities_file ON entities(file_path);
CREATE INDEX IF NOT EXISTS idx_rel_type ON relationships(type);
CREATE INDEX IF NOT EXISTS idx_rel_source ON relationships(source);
CREATE INDEX IF NOT EXISTS idx_rel_target ON relationships(target);
`;

const MAX_DEPTH = 24;
const CHUNK = 400;

/** Redact every string in a value. The one place secrets are scrubbed before anything is written. */
function scrub<T>(value: T, depth = 0): T {
  if (typeof value === 'string') return redact(value) as T;
  if (value === null || typeof value !== 'object') return value;
  if (depth > MAX_DEPTH) return '[truncated]' as T;
  if (Array.isArray(value)) return value.map((v) => scrub(v, depth + 1)) as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = scrub(v, depth + 1);
  return out as T;
}

const json = (v: unknown): string => JSON.stringify(scrub(v));
const parse = <T>(row: Record<string, unknown> | undefined): T => JSON.parse(String(row?.data)) as T;

/** AgentDB prints which engine it picked to stderr. That is noise for a CLI whose stdout may be JSON. */
async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const original = console.error;
  console.error = () => undefined;
  try {
    return await fn();
  } finally {
    console.error = original;
  }
}

function placeholders(n: number): string {
  return Array.from({ length: n }, () => '?').join(',');
}

export async function openStore(path: string): Promise<KgStore> {
  await mkdir(dirname(path), { recursive: true });
  let db: Db | undefined;
  try {
    db = (await quietly(() => createDatabase(path))) as Db;
    db.exec(SCHEMA);
  } catch (err) {
    // A file that opens but is not our database must not stay locked (Windows cannot delete an open file).
    try {
      db?.close();
    } catch {
      /* already unusable */
    }
    throw new StoreError(`Cannot open the graph database at ${path}: ${redact(err instanceof Error ? err.message : String(err))}`);
  }
  const engine = db.constructor.name === 'SqlJsDatabase' ? 'sql.js' : 'better-sqlite3';

  const q = (sql: string): Stmt => db.prepare(sql);
  const meta = {
    get: (key: string): string | undefined => {
      const row = q('SELECT value FROM meta WHERE key = ?').get(key);
      return row ? String(row.value) : undefined;
    },
    set: (key: string, value: string): void => {
      q('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value);
    },
  };

  const version = meta.get('schema_version');
  if (version === undefined) meta.set('schema_version', String(SCHEMA_VERSION));
  else if (version !== String(SCHEMA_VERSION)) {
    db.close();
    throw new StoreError(`${path} has schema version ${version}; this build needs ${SCHEMA_VERSION}. Rebuild with a new database file.`);
  }

  let depth = 0;
  let closed = false;

  async function aliasMap(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const r of q('SELECT old_id, new_id FROM aliases ORDER BY old_id').all()) out[String(r.old_id)] = String(r.new_id);
    return out;
  }

  const store: KgStore = {
    engine,

    async open(): Promise<void> {
      // Already open: openStore() is the constructor. Kept so the object satisfies the GraphStore contract.
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      db.close();
    },

    async transaction<T>(fn: () => Promise<T>): Promise<T> {
      if (depth > 0) return fn(); // nested calls join the outer transaction
      db.exec('BEGIN');
      depth = 1;
      try {
        const result = await fn();
        db.exec('COMMIT');
        depth = 0;
        db.save?.(); // sql.js only writes its file when asked; native SQLite already has
        return result;
      } catch (err) {
        depth = 0;
        try {
          db.exec('ROLLBACK');
        } catch {
          // the original error is the one worth reporting
        }
        throw err;
      }
    },

    async getMeta(key) {
      return meta.get(key);
    },
    async setMeta(key, value) {
      meta.set(key, value);
    },

    async listFiles() {
      return q('SELECT * FROM files ORDER BY path').all().map(toFileRecord);
    },
    async getFile(path) {
      const row = q('SELECT * FROM files WHERE path = ?').get(path);
      return row ? toFileRecord(row) : undefined;
    },

    async putFile(rec: FileRecord, rawEntities: Entity[], rawRefs: RawRef[]) {
      q('DELETE FROM raw_entities WHERE file_path = ?').run(rec.path);
      q('DELETE FROM raw_refs WHERE file_path = ?').run(rec.path);
      q('INSERT OR REPLACE INTO files (path, hash, size, language, mtime_ms, skipped, error) VALUES (?,?,?,?,?,?,?)').run(
        rec.path,
        rec.hash,
        rec.size,
        rec.language ?? null,
        rec.mtimeMs ?? null,
        rec.skipped ?? null,
        rec.error === undefined ? null : redact(rec.error).slice(0, 500),
      );
      const insE = q('INSERT INTO raw_entities (file_path, seq, id, data) VALUES (?,?,?,?)');
      rawEntities.forEach((e, i) => insE.run(rec.path, i, e.id, json(e)));
      const insR = q('INSERT INTO raw_refs (file_path, seq, data) VALUES (?,?,?)');
      rawRefs.forEach((r, i) => insR.run(rec.path, i, json(r)));
    },

    async deleteFile(path) {
      q('DELETE FROM raw_entities WHERE file_path = ?').run(path);
      q('DELETE FROM raw_refs WHERE file_path = ?').run(path);
      q('DELETE FROM files WHERE path = ?').run(path);
    },

    async rawRecords() {
      return {
        entities: q('SELECT data FROM raw_entities ORDER BY file_path, seq').all().map((r) => parse<Entity>(r)),
        refs: q('SELECT data FROM raw_refs ORDER BY file_path, seq').all().map((r) => parse<RawRef>(r)),
      };
    },

    async rawEntityIds(path) {
      return q('SELECT id FROM raw_entities WHERE file_path = ? ORDER BY seq').all(path).map((r) => String(r.id));
    },

    async replaceDerived(g: Graph & { aliases?: Record<string, string> }) {
      q('DELETE FROM entities').run();
      q('DELETE FROM relationships').run();
      q('DELETE FROM unresolved').run();
      const insE = q('INSERT INTO entities (id, kind, file_path, data) VALUES (?,?,?,?)');
      for (const e of g.entities) insE.run(e.id, e.kind, e.file_path ?? null, json(e));
      const insR = q('INSERT INTO relationships (id, type, source, target, data) VALUES (?,?,?,?,?)');
      for (const r of g.relationships) insR.run(r.id, r.relationship_type, r.source_entity_id, r.target_entity_id, json(r));
      const insU = q('INSERT INTO unresolved (id, data) VALUES (?,?)');
      for (const u of g.unresolved) insU.run(u.id, json(u));
      const insA = q('INSERT OR REPLACE INTO aliases (old_id, new_id) VALUES (?,?)');
      for (const [oldId, newId] of Object.entries(g.aliases ?? {})) insA.run(oldId, newId);
      // An old id that is a live entity again no longer needs an alias.
      q('DELETE FROM aliases WHERE old_id IN (SELECT id FROM entities)').run();
      // ...and an alias whose target has since been deleted points at nothing.
      q('DELETE FROM aliases WHERE new_id NOT IN (SELECT id FROM entities)').run();
    },

    async entities(filter: EntityFilter = {}) {
      const where: string[] = [];
      const args: unknown[] = [];
      if (filter.kind !== undefined) (where.push('kind = ?'), args.push(filter.kind));
      if (filter.file !== undefined) (where.push('file_path = ?'), args.push(filter.file));
      const sql = `SELECT data FROM entities${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY id`;
      return q(sql).all(...args).map((r) => parse<Entity>(r));
    },

    async relationships(filter: RelationshipFilter = {}) {
      const where: string[] = [];
      const args: unknown[] = [];
      if (filter.type !== undefined) (where.push('type = ?'), args.push(filter.type));
      if (filter.source !== undefined) (where.push('source = ?'), args.push(filter.source));
      if (filter.target !== undefined) (where.push('target = ?'), args.push(filter.target));
      const sql = `SELECT data FROM relationships${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY type, source, target, id`;
      return q(sql).all(...args).map((r) => parse<Relationship>(r));
    },

    async unresolved() {
      return q('SELECT data FROM unresolved ORDER BY id').all().map((r) => parse<Unresolved>(r));
    },

    aliases: aliasMap,

    async neighbors(id, opts) {
      const aliases = await aliasMap();
      const start = aliases[id] ?? id;
      const types: RelType[] | undefined = opts.types;
      const depth = Math.max(1, Math.min(opts.depth ?? 1, 50));
      const typeSql = types ? `type IN (${placeholders(types.length)})` : "type <> 'contains'";
      const typeArgs = types ?? [];
      const seen = new Set<string>([start]);
      let frontier = [start];
      for (let d = 0; d < depth && frontier.length > 0; d++) {
        const next = new Set<string>();
        for (let i = 0; i < frontier.length; i += CHUNK) {
          const chunk = frontier.slice(i, i + CHUNK);
          const ph = placeholders(chunk.length);
          if (opts.direction !== 'in') {
            for (const r of q(`SELECT target AS other FROM relationships WHERE source IN (${ph}) AND ${typeSql}`).all(...chunk, ...typeArgs)) next.add(String(r.other));
          }
          if (opts.direction !== 'out') {
            for (const r of q(`SELECT source AS other FROM relationships WHERE target IN (${ph}) AND ${typeSql}`).all(...chunk, ...typeArgs)) next.add(String(r.other));
          }
        }
        frontier = [...next].filter((n) => !seen.has(n)).sort();
        for (const n of frontier) seen.add(n);
      }
      seen.delete(start);
      const ids = [...seen].sort();
      const out: Entity[] = [];
      for (let i = 0; i < ids.length; i += CHUNK) {
        const chunk = ids.slice(i, i + CHUNK);
        for (const r of q(`SELECT data FROM entities WHERE id IN (${placeholders(chunk.length)}) ORDER BY id`).all(...chunk)) out.push(parse<Entity>(r));
      }
      return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    },

    async recordRun(run: RunRecord) {
      q('INSERT INTO runs (data) VALUES (?)').run(JSON.stringify(run));
    },
    async embeddings(model) {
      const out: EmbeddingRow[] = [];
      for (const r of q('SELECT entity_id, text_hash, model, dim, vector FROM embeddings WHERE model = ? ORDER BY entity_id').all(model)) {
        // A damaged row decodes to the wrong size; callers compare it with the model's dimension and embed that entity again.
        out.push({ entityId: String(r.entity_id), textHash: String(r.text_hash), model: String(r.model), vector: decodeVector(String(r.vector)) });
      }
      return out;
    },
    async putEmbeddings(rows) {
      for (const r of rows) {
        if (r.vector.length === 0 || !r.vector.every(Number.isFinite)) throw new StoreError(`Refusing to store an empty or non-finite vector for ${r.entityId}.`);
        q('INSERT OR REPLACE INTO embeddings (entity_id, text_hash, model, dim, vector) VALUES (?, ?, ?, ?, ?)').run(r.entityId, r.textHash, r.model, r.vector.length, encodeVector(r.vector));
      }
      db.save?.();
    },
    async pruneEmbeddings(model) {
      const where = 'model <> ? OR entity_id NOT IN (SELECT id FROM entities)';
      const n = Number(q(`SELECT COUNT(*) AS n FROM embeddings WHERE ${where}`).get(model)?.n ?? 0);
      if (n > 0) q(`DELETE FROM embeddings WHERE ${where}`).run(model);
      db.save?.();
      return n;
    },
    async lastRun() {
      const row = q('SELECT data FROM runs ORDER BY seq DESC LIMIT 1').get();
      return row ? parse<RunRecord>(row) : undefined;
    },
  };
  return store;
}

/** Float32 bytes as base64: text, so both engines store it the same way. */
function encodeVector(v: Float32Array): string {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64');
}
function decodeVector(text: string): Float32Array {
  const b = Buffer.from(text, 'base64');
  if (b.length % 4 !== 0) return new Float32Array(0);
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
}

function toFileRecord(r: Record<string, unknown>): FileRecord {
  const rec: FileRecord = { path: String(r.path), hash: String(r.hash), size: Number(r.size) };
  if (r.language !== null && r.language !== undefined) rec.language = String(r.language);
  if (r.mtime_ms !== null && r.mtime_ms !== undefined) rec.mtimeMs = Number(r.mtime_ms);
  if (r.skipped !== null && r.skipped !== undefined) rec.skipped = String(r.skipped);
  if (r.error !== null && r.error !== undefined) rec.error = String(r.error);
  return rec;
}

/** The whole derived graph, as the analysis and export modules take it. */
export async function readGraph(store: GraphStore): Promise<Graph> {
  return { entities: await store.entities(), relationships: await store.relationships(), unresolved: await store.unresolved() };
}
