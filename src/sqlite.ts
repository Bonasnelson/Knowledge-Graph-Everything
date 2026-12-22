import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** The small part of a SQLite handle the store needs. Both engines are reached through it. */
export interface Stmt {
  run(...p: unknown[]): unknown;
  get(...p: unknown[]): Record<string, unknown> | undefined;
  all(...p: unknown[]): Record<string, unknown>[];
}
export interface SqlDb {
  readonly engine: 'better-sqlite3' | 'sql.js';
  prepare(sql: string): Stmt;
  exec(sql: string): unknown;
  /** Write pending changes to the file. A no-op on the native engine, which writes as it goes. */
  save?: () => void;
  close(): void;
}

export type DatabaseFileErrorCode = 'changed' | 'locked' | 'unsafe' | 'invalid';

/** A refusal to read or replace the database file. The message names the path, never file contents. */
export class DatabaseFileError extends Error {
  constructor(
    readonly code: DatabaseFileErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DatabaseFileError';
  }
}

export interface OpenOptions {
  /** Skip the native driver. The `KG_FORCE_SQLJS` environment variable does the same. */
  forceSqlJs?: boolean;
}

const HEADER = 'SQLite format 3\u0000';

// Optional packages are loaded by a name held in a variable: the compiler needs no types for them,
// and a missing one is an ordinary runtime condition, not a build error.
const load = (name: string): Promise<{ default?: unknown } & Record<string, unknown>> => import(name);

/**
 * Open the database file with better-sqlite3 when it loads (fast, writes as it goes), otherwise with sql.js
 * (WebAssembly, no build tools; the whole file is rewritten, safely, on save). Both read and write plain SQLite.
 */
export async function openDatabase(file: string, options: OpenOptions = {}): Promise<SqlDb> {
  if (!options.forceSqlJs && !process.env.KG_FORCE_SQLJS) {
    const native = await openNative(file);
    if (native) return native;
  }
  return openSqlJs(file);
}

// ---- better-sqlite3 -------------------------------------------------------------------------------------------

interface NativeDb {
  prepare(sql: string): Stmt;
  exec(sql: string): unknown;
  close(): void;
}

async function openNative(file: string): Promise<SqlDb | undefined> {
  let Ctor: new (p: string) => NativeDb;
  try {
    const mod = await load('better-sqlite3');
    Ctor = (mod.default ?? mod) as new (p: string) => NativeDb;
    // Importing can succeed while the compiled binding is missing or built for another Node: probe a real connection.
    new Ctor(':memory:').close();
  } catch {
    return undefined; // not installed, or installed but unusable: sql.js serves the same file
  }
  const db = new Ctor(file);
  return { engine: 'better-sqlite3', prepare: (sql) => db.prepare(sql), exec: (sql) => db.exec(sql), close: () => db.close() };
}

// ---- sql.js ---------------------------------------------------------------------------------------------------

interface SqlJsStatement {
  bind(params: unknown[]): boolean;
  step(): boolean;
  getAsObject(): Record<string, unknown>;
  free(): void;
}
interface SqlJsDatabase {
  prepare(sql: string): SqlJsStatement;
  exec(sql: string): unknown;
  export(): Uint8Array;
  getRowsModified(): number;
  close(): void;
}
interface SqlJsModule {
  Database: new (data?: Uint8Array) => SqlJsDatabase;
}

let sqlJs: Promise<SqlJsModule> | undefined;
function sqlJsModule(): Promise<SqlJsModule> {
  sqlJs ??= load('sql.js').then((m) => (m.default as () => Promise<SqlJsModule>)());
  return sqlJs;
}

type Fingerprint = { exists: false } | { exists: true; dev: number; ino: number; size: number; mtimeMs: number; sha256: string };
interface FileState {
  database: Fingerprint;
  wal: Fingerprint;
  shm: Fingerprint;
  journal: Fingerprint;
}

function changed(file: string): DatabaseFileError {
  return new DatabaseFileError('changed', `Refusing to overwrite "${file}" because it changed after it was opened. Another process may have written to it; run the command again.`);
}

/** Size, identity, time and hash of one file, read from one stable descriptor. */
function fingerprint(file: string): { fp: Fingerprint; data?: Buffer } {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const before = fs.fstatSync(fd);
    const data = fs.readFileSync(fd);
    const after = fs.fstatSync(fd);
    if (before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw changed(file);
    return { fp: { exists: true, dev: after.dev, ino: after.ino, size: after.size, mtimeMs: after.mtimeMs, sha256: createHash('sha256').update(data).digest('hex') }, data };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { fp: { exists: false } };
    throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function captureState(file: string): { state: FileState; data?: Buffer } {
  const main = fingerprint(file);
  return {
    state: { database: main.fp, wal: fingerprint(`${file}-wal`).fp, shm: fingerprint(`${file}-shm`).fp, journal: fingerprint(`${file}-journal`).fp },
    data: main.data,
  };
}

const sameState = (a: FileState, b: FileState): boolean => JSON.stringify(a) === JSON.stringify(b);

function refuseSymlink(file: string): void {
  if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) {
    throw new DatabaseFileError('unsafe', `Refusing to use "${file}": it is a symbolic link, and saving replaces the file.`);
  }
}

function readState(file: string): { data: Uint8Array | null; state: FileState } {
  const { state, data } = captureState(file);
  for (const side of [state.wal, state.journal]) {
    if (side.exists && side.size > 0) {
      throw new DatabaseFileError('unsafe', `Refusing to open "${file}" while a SQLite write-ahead log or journal exists. Close the other program that is writing to it first.`);
    }
  }
  if (!data) return { data: null, state };
  if (data.length < 16 || data.subarray(0, 16).toString('latin1') !== HEADER) {
    throw new DatabaseFileError('invalid', `"${file}" is not a SQLite database file.`);
  }
  return { data: new Uint8Array(data), state };
}

function fsyncDirectory(directory: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(directory, 'r');
    fs.fsyncSync(fd);
  } catch (err) {
    // Some platforms and filesystems do not allow opening a folder to sync it.
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EINVAL' && code !== 'EPERM' && code !== 'EISDIR' && code !== 'EACCES') throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** A lock whose owner is gone (killed or crashed) is stale. A pid we cannot read is treated as held. */
function lockIsStale(lockPath: string): boolean {
  let pid: number;
  try {
    pid = Number.parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function takeLock(lockPath: string, file: string): number {
  for (let attempt = 0; ; attempt++) {
    let fd: number | undefined;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, `${process.pid}\n`);
      fs.fsyncSync(fd);
      return fd;
    } catch (err) {
      if (fd !== undefined) {
        fs.closeSync(fd);
        fs.rmSync(lockPath, { force: true });
      }
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (attempt > 0 || !lockIsStale(lockPath)) {
        throw new DatabaseFileError('locked', `"${file}" is being written by another process (lock file ${lockPath}). If none is running, delete the lock file.`);
      }
      fs.rmSync(lockPath, { force: true }); // stale: take it over, then try once more
    }
  }
}

/**
 * Replace the file with `data`, or do nothing and throw. Under a lock, the file and its sidecars must still match what
 * was read at open; the bytes go to a temporary file in the same folder, are synced, and are renamed over the original.
 */
function persist(file: string, data: Uint8Array, expected: FileState): FileState {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true });
  refuseSymlink(file);
  const lockPath = `${file}.lock`;
  const lockFd = takeLock(lockPath, file);
  let tempPath: string | undefined;
  try {
    if (!sameState(captureState(file).state, expected)) throw changed(file);
    tempPath = path.join(directory, `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`);
    const fd = fs.openSync(tempPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // A writer that ignores our lock could have raced with the temporary write.
    if (!sameState(captureState(file).state, expected)) throw changed(file);
    fs.renameSync(tempPath, file);
    tempPath = undefined;
    fsyncDirectory(directory);
    return captureState(file).state;
  } finally {
    if (tempPath) fs.rmSync(tempPath, { force: true });
    fs.closeSync(lockFd);
    fs.rmSync(lockPath, { force: true });
  }
}

const BEGIN = /^\s*BEGIN\b/i;
const END = /^\s*(COMMIT|END|ROLLBACK)\b/i;

async function openSqlJs(file: string): Promise<SqlDb> {
  refuseSymlink(file);
  const SQL = await sqlJsModule();
  const loaded = readState(file);
  let state = loaded.state;
  const db = loaded.data ? new SQL.Database(loaded.data) : new SQL.Database();
  try {
    // A header can be right with the pages behind it wrong; sql.js only notices on first use.
    db.exec('SELECT COUNT(*) FROM sqlite_master');
  } catch {
    db.close();
    throw new DatabaseFileError('invalid', `"${file}" is not a usable SQLite database.`);
  }

  let inTransaction = false;
  let closed = false;

  const withStatement = <T>(sql: string, params: unknown[], fn: (s: SqlJsStatement) => T): T => {
    // One statement per call: sql.js frees every open statement when it exports, so none is kept between calls.
    const s = db.prepare(sql);
    try {
      s.bind(params);
      return fn(s);
    } finally {
      s.free();
    }
  };

  const save = (): void => {
    if (inTransaction) throw new DatabaseFileError('unsafe', 'Cannot save while a transaction is open: sql.js would drop it.');
    const bytes = db.export();
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (state.database.exists && state.database.sha256 === digest) return; // nothing changed: leave the file alone
    state = persist(file, bytes, state);
  };

  return {
    engine: 'sql.js',
    prepare: (sql) => ({
      run: (...p) => {
        withStatement(sql, p, (s) => s.step());
        return { changes: db.getRowsModified() };
      },
      get: (...p) => withStatement(sql, p, (s) => (s.step() ? s.getAsObject() : undefined)),
      all: (...p) =>
        withStatement(sql, p, (s) => {
          const out: Record<string, unknown>[] = [];
          while (s.step()) out.push(s.getAsObject());
          return out;
        }),
    }),
    exec: (sql) => {
      const result = db.exec(sql);
      if (BEGIN.test(sql)) inTransaction = true;
      else if (END.test(sql)) inTransaction = false;
      return result;
    },
    save,
    close: () => {
      if (closed) return;
      closed = true;
      let failure: unknown;
      // An open transaction is dropped, as a native connection would drop it.
      if (!inTransaction) {
        try {
          save();
        } catch (err) {
          failure = err;
        }
      }
      db.close();
      if (failure) throw failure;
    },
  };
}
