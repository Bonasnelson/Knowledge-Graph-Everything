import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/** Lists every file this tool generated in an export folder, with a content hash. Only these files are ever replaced or deleted. */
export const MANIFEST = '.kg-export';

export type ExportErrorCode = 'bad-path' | 'symlink' | 'not-empty' | 'duplicate' | 'bad-manifest' | 'invalid-graph';

export class ExportError extends Error {
  constructor(
    readonly code: ExportErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ExportError';
  }
}

export interface WriteSummary {
  /** Files written or replaced, sorted. */
  written: string[];
  /** Files left alone: `exists` is a file we never generated, `edited` is a generated file changed since. */
  skipped: { path: string; reason: 'exists' | 'edited' }[];
  /** Stale generated files that were deleted. */
  removed: string[];
}

export interface SafeWriter {
  /** `rel` is a `/`-separated path made of safe segments; see {@link makeSlugger}. */
  write(rel: string, content: string | Buffer): Promise<void>;
  /** Delete stale generated files and write the manifest. Call once, after every write. */
  finish(): Promise<WriteSummary>;
}

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const MAX_SEGMENT = 100;
const HEX64 = /^[0-9a-f]{64}$/;

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

/** Throws unless `rel` is relative, `/`-separated and every segment is plain ASCII that no OS treats specially. */
function checkRel(rel: string): string[] {
  const segments = rel.split('/');
  const bad = segments.some((s) => !SEGMENT.test(s) || s.length > MAX_SEGMENT || s.endsWith('.') || RESERVED.test(s));
  if (bad || rel === MANIFEST) throw new ExportError('bad-path', `unsafe export path: ${JSON.stringify(rel.slice(0, 80))}`);
  return segments;
}

/**
 * Names for generated files. Each is a readable slug plus a hash of the original, so any input (path
 * separators, `:`, device names, 500 characters, unicode) gives a name that is safe on every OS, the
 * same on every run, and different for names that differ only by case.
 */
export function makeSlugger(): (name: string, key?: string) => string {
  const given = new Map<string, string>();
  const owner = new Map<string, string>(); // lowercased result -> original name
  // `key` tells apart entities that share a display name; it defaults to the name itself.
  return (name, key = name) => {
    const known = given.get(key);
    if (known !== undefined) return known;
    const digest = sha256(key.normalize('NFC'));
    const words = name
      .normalize('NFKD')
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/[.-]{2,}/g, '-')
      .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')
      .slice(0, 60)
      .replace(/[^A-Za-z0-9]+$/, '');
    // Windows reads `con.txt-1a2b` as the CON device, so a reserved prefix gets a letter in front.
    const stem = words === '' ? 'x' : RESERVED.test(words) ? `f-${words}` : words;
    for (let len = 8; ; len += 4) {
      const slug = `${stem}-${digest.slice(0, len)}`;
      const lower = slug.toLowerCase();
      if (!owner.has(lower) || owner.get(lower) === key) {
        owner.set(lower, key);
        given.set(key, slug);
        return slug;
      }
    }
  };
}

type Manifest = Record<string, string>;

async function readManifest(root: string): Promise<Manifest | undefined> {
  let text: string;
  try {
    text = await readFile(join(root, MANIFEST), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  try {
    const parsed = JSON.parse(text) as { kind?: unknown; version?: unknown; files?: unknown };
    if (parsed.kind !== 'kg-export' || parsed.version !== 1 || typeof parsed.files !== 'object' || parsed.files === null) throw new Error('shape');
    const files: Manifest = {};
    for (const [rel, hash] of Object.entries(parsed.files)) {
      checkRel(rel);
      if (typeof hash !== 'string' || !HEX64.test(hash)) throw new Error('hash');
      files[rel] = hash;
    }
    return files;
  } catch {
    throw new ExportError('bad-manifest', `${MANIFEST} is not a manifest this tool wrote; delete it or choose another folder`);
  }
}

/** Walk from the export root to the file's folder, creating folders but never following a link. */
async function ensureFolder(root: string, segments: string[]): Promise<string> {
  let dir = root;
  for (const seg of segments) {
    dir = join(dir, seg);
    try {
      const st = await lstat(dir);
      if (st.isSymbolicLink()) throw new ExportError('symlink', `refusing to write through a link: ${seg}`);
      if (!st.isDirectory()) throw new ExportError('bad-path', `${seg} exists and is not a folder`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      await mkdir(dir);
    }
  }
  return dir;
}

/** Write `data` to a fresh temp file beside `target`, then rename it into place. */
async function atomicWrite(target: string, data: string | Buffer): Promise<void> {
  const temp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  const fh = await open(temp, 'wx');
  try {
    await fh.writeFile(data);
    await fh.close();
    await rename(temp, target);
  } catch (err) {
    await fh.close().catch(() => undefined);
    await rm(temp, { force: true });
    throw err;
  }
}

/**
 * Open an export folder for writing. A non-empty folder without a manifest is refused unless `force`;
 * even then a file we did not generate is never overwritten or deleted.
 */
export async function openWriter(out: string, opts: { force?: boolean } = {}): Promise<SafeWriter> {
  await mkdir(resolve(out), { recursive: true });
  const root = await realpath(resolve(out));
  const old = await readManifest(root);
  if (old === undefined && !opts.force && (await readdir(root)).length > 0) {
    throw new ExportError('not-empty', 'the export folder is not empty and has no kg manifest; use a new folder or --force');
  }
  const previous: Manifest = old ?? {};
  const next: Manifest = {};
  const written: string[] = [];
  const skipped: WriteSummary['skipped'] = [];
  const seen = new Set<string>();

  return {
    async write(rel, content) {
      const segments = checkRel(rel);
      if (seen.has(rel.toLowerCase())) throw new ExportError('duplicate', `two exports share the path ${rel} (paths are compared ignoring case)`);
      seen.add(rel.toLowerCase());
      const dir = await ensureFolder(root, segments.slice(0, -1));
      const target = join(dir, segments[segments.length - 1]!);
      let current: Buffer | undefined;
      try {
        const st = await lstat(target);
        if (st.isSymbolicLink() || !st.isFile()) throw new ExportError('symlink', `refusing to replace a link or folder: ${rel}`);
        current = await readFile(target);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      const recorded = previous[rel];
      if (current !== undefined) {
        if (recorded === undefined) {
          skipped.push({ path: rel, reason: 'exists' });
          return;
        }
        if (sha256(current) !== recorded) {
          skipped.push({ path: rel, reason: 'edited' });
          next[rel] = recorded; // still ours, still edited
          return;
        }
      }
      await atomicWrite(target, content);
      next[rel] = sha256(content);
      written.push(rel);
    },

    async finish() {
      const removed: string[] = [];
      for (const [rel, hash] of Object.entries(previous)) {
        if (rel in next || seen.has(rel.toLowerCase())) continue;
        const target = join(root, ...rel.split('/'));
        try {
          const st = await lstat(target);
          if (!st.isFile()) continue;
          if (sha256(await readFile(target)) === hash) {
            await rm(target);
            removed.push(rel);
          } else {
            skipped.push({ path: rel, reason: 'edited' });
            next[rel] = hash;
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
      }
      const files = Object.fromEntries(Object.entries(next).sort(([a], [b]) => (a < b ? -1 : 1)));
      await atomicWrite(join(root, MANIFEST), JSON.stringify({ kind: 'kg-export', version: 1, files }, null, 2) + '\n');
      return { written: written.sort(), skipped: skipped.sort((a, b) => (a.path < b.path ? -1 : 1)), removed: removed.sort() };
    },
  };
}
