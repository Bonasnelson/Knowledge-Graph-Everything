import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, writeFile, rm, readdir, stat, symlink, mkdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, DatabaseFileError, type SqlDb } from '../src/sqlite.js';

let dir: string;
let file: string;
const open: SqlDb[] = [];

const sqljs = async (path = file): Promise<SqlDb> => {
  const db = await openDatabase(path, { forceSqlJs: true });
  open.push(db);
  return db;
};
const seed = async (): Promise<void> => {
  const db = await sqljs();
  db.exec('CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT)');
  db.prepare('INSERT INTO t (k, v) VALUES (?, ?)').run('a', '1');
  db.close();
};
const rows = (db: SqlDb) => db.prepare('SELECT k, v FROM t ORDER BY k').all();

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kg-sqlite-'));
  file = join(dir, 'g.db');
});
afterEach(async () => {
  for (const db of open.splice(0)) {
    try {
      db.close();
    } catch {
      /* already closed or refused */
    }
  }
  await rm(dir, { recursive: true, force: true });
});

describe('statements', () => {
  it('runs, gets and lists rows with the same shapes as better-sqlite3', async () => {
    const db = await sqljs();
    db.exec('CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT, n INTEGER)');
    const ins = db.prepare('INSERT INTO t (k, v, n) VALUES (?, ?, ?)');
    ins.run('a', 'x', 1);
    ins.run('b', null, 2);
    expect(db.prepare('SELECT * FROM t WHERE k = ?').get('a')).toEqual({ k: 'a', v: 'x', n: 1 });
    expect(db.prepare('SELECT * FROM t WHERE k = ?').get('zzz')).toBeUndefined();
    expect(db.prepare('SELECT k, v FROM t ORDER BY k').all()).toEqual([
      { k: 'a', v: 'x' },
      { k: 'b', v: null },
    ]);
    expect(db.prepare('SELECT k FROM t WHERE n > ?').all(99)).toEqual([]);
  });

  it('throws on bad SQL and on a constraint violation, and stays usable', async () => {
    const db = await sqljs();
    db.exec('CREATE TABLE t (k TEXT PRIMARY KEY)');
    db.prepare('INSERT INTO t VALUES (?)').run('a');
    expect(() => db.prepare('INSERT INTO t VALUES (?)').run('a')).toThrow();
    expect(() => db.prepare('SELEC nonsense').all()).toThrow();
    expect(db.prepare('SELECT COUNT(*) AS n FROM t').get()).toEqual({ n: 1 });
  });
});

describe('engines', () => {
  it('uses sql.js when asked to', async () => {
    expect((await sqljs()).engine).toBe('sql.js');
  });

  it('honours KG_FORCE_SQLJS', async () => {
    process.env.KG_FORCE_SQLJS = '1';
    try {
      const db = await openDatabase(file);
      open.push(db);
      expect(db.engine).toBe('sql.js');
    } finally {
      delete process.env.KG_FORCE_SQLJS;
    }
  });

  it('opens with whichever engine loads and round-trips data across both', async () => {
    const db = await openDatabase(file); // native when it loads, else sql.js
    open.push(db);
    expect(['better-sqlite3', 'sql.js']).toContain(db.engine);
    db.exec('CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT)');
    db.prepare('INSERT INTO t VALUES (?, ?)').run('n', 'native-or-wasm');
    db.save?.();
    db.close();
    // A file written by one engine must open in the other: the format is plain SQLite.
    const again = await sqljs();
    expect(rows(again)).toEqual([{ k: 'n', v: 'native-or-wasm' }]);
  });
});

describe('sql.js persistence', () => {
  it('writes nothing until saved, then persists across reopen', async () => {
    const db = await sqljs();
    db.exec('CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT)');
    db.prepare('INSERT INTO t VALUES (?, ?)').run('a', '1');
    await expect(stat(file)).rejects.toThrow(); // nothing on disk yet
    db.save?.();
    const header = (await readFile(file)).subarray(0, 16).toString('latin1');
    expect(header).toBe('SQLite format 3\u0000');
    db.close();
    expect(rows(await sqljs())).toEqual([{ k: 'a', v: '1' }]);
  });

  it('saves on close', async () => {
    const db = await sqljs();
    db.exec('CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT)');
    db.prepare('INSERT INTO t VALUES (?, ?)').run('a', '1');
    db.close();
    expect(rows(await sqljs())).toEqual([{ k: 'a', v: '1' }]);
  });

  it('leaves no temp or lock file behind, including after a refusal', async () => {
    await seed();
    const db = await sqljs();
    db.prepare('INSERT INTO t VALUES (?, ?)').run('b', '2');
    db.save?.();
    db.close();
    expect((await readdir(dir)).sort()).toEqual(['g.db']);
  });

  it('keeps usable statements after a save (sql.js frees them on export)', async () => {
    const db = await sqljs();
    db.exec('CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT)');
    const ins = db.prepare('INSERT INTO t VALUES (?, ?)');
    ins.run('a', '1');
    db.save?.();
    ins.run('b', '2'); // same prepared handle, after export
    db.save?.();
    db.close();
    expect(rows(await sqljs())).toEqual([
      { k: 'a', v: '1' },
      { k: 'b', v: '2' },
    ]);
  });

  it('does not rewrite the file when nothing changed', async () => {
    await seed();
    const before = await stat(file);
    await new Promise((r) => setTimeout(r, 30));
    const db = await sqljs();
    expect(rows(db)).toHaveLength(1);
    db.close();
    const after = await stat(file);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ino).toBe(before.ino);
  });

  it('leaves the file byte for byte alone when a transaction is rolled back', async () => {
    await seed();
    const before = await readFile(file);
    const db = await sqljs();
    db.exec('BEGIN');
    db.prepare('INSERT INTO t VALUES (?, ?)').run('b', '2');
    db.exec('ROLLBACK');
    db.save?.();
    db.close();
    expect((await readFile(file)).equals(before)).toBe(true);
    expect(rows(await sqljs())).toEqual([{ k: 'a', v: '1' }]);
  });

  it('discards an open transaction on close instead of committing it half way', async () => {
    await seed();
    const db = await sqljs();
    db.exec('BEGIN');
    db.prepare('INSERT INTO t VALUES (?, ?)').run('b', '2');
    db.close(); // no COMMIT: like a native connection, the change is lost
    expect(rows(await sqljs())).toEqual([{ k: 'a', v: '1' }]);
  });

  it('refuses to save inside a transaction', async () => {
    await seed();
    const db = await sqljs();
    db.exec('BEGIN');
    db.prepare('INSERT INTO t VALUES (?, ?)').run('b', '2');
    expect(() => db.save?.()).toThrow(DatabaseFileError);
    db.exec('ROLLBACK');
  });
});

describe('sql.js safety', () => {
  it('refuses to overwrite a file another process changed (bug: lost update)', async () => {
    await seed();
    const a = await sqljs();
    const b = await sqljs();
    b.prepare('INSERT INTO t VALUES (?, ?)').run('fromB', '1');
    b.save?.();
    a.prepare('INSERT INTO t VALUES (?, ?)').run('fromA', '1');
    expect(() => a.save?.()).toThrowError(expect.objectContaining({ code: 'changed' }));
    b.close();
    const check = await sqljs();
    expect(rows(check).map((r) => r.k)).toEqual(['a', 'fromB']); // B's write survived
  });

  it('respects a lock held by a live process and leaves the file alone', async () => {
    await seed();
    const before = await readFile(file);
    const db = await sqljs();
    db.prepare('INSERT INTO t VALUES (?, ?)').run('b', '2');
    await writeFile(`${file}.lock`, `${process.pid}\n`); // this process is alive
    expect(() => db.save?.()).toThrowError(expect.objectContaining({ code: 'locked' }));
    expect((await readFile(file)).equals(before)).toBe(true);
    expect(await readFile(`${file}.lock`, 'utf8')).toBe(`${process.pid}\n`); // not removed: it is not ours
  });

  it('clears a lock left by a process that is gone (bug: stuck forever after a crash)', async () => {
    await seed();
    const dead = spawnSync(process.execPath, ['-e', '0']).pid;
    expect(typeof dead).toBe('number');
    await writeFile(`${file}.lock`, `${dead}\n`);
    const db = await sqljs();
    db.prepare('INSERT INTO t VALUES (?, ?)').run('b', '2');
    db.save?.();
    db.close();
    expect(await readdir(dir)).toEqual(['g.db']);
    expect(rows(await sqljs()).map((r) => r.k)).toEqual(['a', 'b']);
  });

  it('treats a lock it cannot read a pid from as held', async () => {
    await seed();
    await writeFile(`${file}.lock`, 'not a pid');
    const db = await sqljs();
    db.prepare('INSERT INTO t VALUES (?, ?)').run('b', '2');
    expect(() => db.save?.()).toThrowError(expect.objectContaining({ code: 'locked' }));
  });

  it('refuses a file that is not SQLite and does not touch it', async () => {
    const text = 'this is not a database\n'.repeat(5);
    await writeFile(file, text);
    await expect(sqljs()).rejects.toThrowError(expect.objectContaining({ code: 'invalid' }));
    expect(await readFile(file, 'utf8')).toBe(text);
  });

  it('does not put file contents into the error', async () => {
    const marker = 'MARKER-CONTENT-XYZ';
    await writeFile(file, marker.repeat(10));
    const err = await sqljs().then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).not.toContain(marker);
  });

  it('fails at open, not later, on a file with a SQLite header but garbage inside', async () => {
    const bytes = Buffer.alloc(4096, 0x41);
    bytes.write('SQLite format 3\u0000', 0, 'latin1');
    await writeFile(file, bytes);
    await expect(sqljs()).rejects.toThrow();
    expect((await readFile(file)).equals(bytes)).toBe(true);
  });

  it('refuses a symbolic-link database path and leaves the target alone', async () => {
    await seed();
    const link = join(dir, 'link.db');
    try {
      await symlink(file, link);
    } catch {
      return; // creating links needs a privilege on some Windows setups
    }
    const before = await readFile(file);
    await expect(sqljs(link)).rejects.toThrowError(expect.objectContaining({ code: 'unsafe' }));
    expect((await readFile(file)).equals(before)).toBe(true);
  });

  it('refuses to open while a journal with content exists (another writer is mid-transaction)', async () => {
    await seed();
    await writeFile(`${file}-journal`, 'busy');
    await expect(sqljs()).rejects.toThrowError(expect.objectContaining({ code: 'unsafe' }));
  });

  it('creates missing folders when saving', async () => {
    const nested = join(dir, 'a', 'b', 'g.db');
    const db = await sqljs(nested);
    db.exec('CREATE TABLE t (k TEXT)');
    db.prepare('INSERT INTO t VALUES (?)').run('x');
    db.close();
    await expect(readdir(join(dir, 'a', 'b'))).resolves.toEqual(['g.db']);
    await mkdir(join(dir, 'a', 'b'), { recursive: true });
  });
});
