import { DocumentError } from './errors.js';

// A small, safe zip reader. It only reads (never writes), never touches a disk and trusts nothing in the file:
// declared sizes are checked, and decompression stops as soon as the real output passes the limit.

export interface ZipLimits {
  /** Most entries in the central directory. */
  maxEntries: number;
  /** Most bytes one entry may inflate to. */
  maxEntryBytes: number;
  /** Largest allowed declared inflated/compressed size ratio. */
  maxRatio: number;
}

export const DEFAULT_ZIP_LIMITS: ZipLimits = { maxEntries: 10_000, maxEntryBytes: 32 * 1024 * 1024, maxRatio: 1000 };

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  offset: number;
  flags: number;
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX16 = 0xffff;
const MAX32 = 0xffffffff;

const corrupt = (why: string): DocumentError => new DocumentError('corrupt', `not a readable zip file (${why})`);

/** The entries of a zip, from its central directory. */
export function listZip(bytes: Uint8Array, limits: ZipLimits = DEFAULT_ZIP_LIMITS): ZipEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 22) throw corrupt('too short');

  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - MAX16); i--) {
    if (view.getUint32(i, true) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw corrupt('no end-of-directory record');

  const total = view.getUint16(eocd + 10, true);
  const dirSize = view.getUint32(eocd + 12, true);
  const dirOffset = view.getUint32(eocd + 16, true);
  if (total === MAX16 || dirSize === MAX32 || dirOffset === MAX32) throw new DocumentError('unsupported', 'zip64 archives are not supported');
  if (total > limits.maxEntries) throw new DocumentError('too-large', `zip has ${total} entries (limit ${limits.maxEntries})`);
  if (dirOffset + dirSize > bytes.length) throw corrupt('directory is outside the file');

  const entries: ZipEntry[] = [];
  const decoder = new TextDecoder('utf-8');
  let p = dirOffset;
  for (let n = 0; n < total; n++) {
    if (p + 46 > bytes.length || view.getUint32(p, true) !== CENTRAL) throw corrupt('bad directory entry');
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const compressedSize = view.getUint32(p + 20, true);
    const size = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const offset = view.getUint32(p + 42, true);
    if (p + 46 + nameLen > bytes.length) throw corrupt('entry name is outside the file');
    const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    entries.push({ name, method, compressedSize, size, offset, flags });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Inflate raw deflate data, giving up as soon as the output passes `limit` bytes. */
async function inflateRaw(data: Uint8Array, limit: number): Promise<Uint8Array> {
  const stream = new DecompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  // Writing and reading must run together: the stream holds back writes until its output is read.
  const writing = writer
    .write(data as Uint8Array<ArrayBuffer>)
    .then(() => writer.close())
    .catch(() => undefined);

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw new DocumentError('too-large', `an entry inflates to more than ${limit} bytes`);
      }
      chunks.push(value);
    }
  } catch (e) {
    if (e instanceof DocumentError) throw e;
    throw corrupt('damaged compressed data');
  } finally {
    await writing;
  }

  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** The inflated bytes of one entry, or an error saying why it cannot be read. */
export async function readZipEntry(bytes: Uint8Array, entry: ZipEntry, limits: ZipLimits = DEFAULT_ZIP_LIMITS): Promise<Uint8Array> {
  if ((entry.flags & 1) !== 0) throw new DocumentError('encrypted', `${entry.name} is encrypted`);
  if (entry.size > limits.maxEntryBytes) throw new DocumentError('too-large', `${entry.name} is ${entry.size} bytes (limit ${limits.maxEntryBytes})`);
  if (entry.compressedSize > 0 && entry.size / entry.compressedSize > limits.maxRatio) {
    throw new DocumentError('too-large', `${entry.name} compresses suspiciously well (more than ${limits.maxRatio}:1)`);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (entry.offset + 30 > bytes.length || view.getUint32(entry.offset, true) !== LOCAL) throw corrupt('bad local header');
  const start = entry.offset + 30 + view.getUint16(entry.offset + 26, true) + view.getUint16(entry.offset + 28, true);
  const end = start + entry.compressedSize;
  if (end > bytes.length) throw corrupt('entry data is outside the file');
  const raw = bytes.subarray(start, end);

  let out: Uint8Array;
  if (entry.method === 0) out = raw.slice();
  else if (entry.method === 8) out = await inflateRaw(raw, limits.maxEntryBytes);
  else throw new DocumentError('unsupported', `compression method ${entry.method} is not supported`);

  if (out.length !== entry.size) throw corrupt(`${entry.name} has a different size than declared`);
  return out;
}
