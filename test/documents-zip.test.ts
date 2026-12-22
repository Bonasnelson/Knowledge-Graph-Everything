import { describe, expect, it } from 'vitest';
import { DocumentError } from '../src/core/documents/errors.js';
import { listZip, readZipEntry, DEFAULT_ZIP_LIMITS } from '../src/core/documents/zip.js';
import { makeZip } from './support/zip.js';

const text = (b: Uint8Array) => new TextDecoder().decode(b);
const code = async (p: Promise<unknown> | (() => unknown)): Promise<string | undefined> => {
  try {
    await (typeof p === 'function' ? p() : p);
    return undefined;
  } catch (e) {
    return e instanceof DocumentError ? e.code : `other: ${String(e)}`;
  }
};

describe('zip reader', () => {
  it('lists entries and reads stored and deflated data', async () => {
    const zip = makeZip([
      { name: 'a.txt', data: 'hello hello hello hello' },
      { name: 'dir/b.txt', data: 'stored one', stored: true },
    ]);
    const entries = listZip(zip);
    expect(entries.map((e) => e.name)).toEqual(['a.txt', 'dir/b.txt']);
    expect(text(await readZipEntry(zip, entries[0]!))).toBe('hello hello hello hello');
    expect(text(await readZipEntry(zip, entries[1]!))).toBe('stored one');
  });

  it('refuses an entry that compresses far beyond a normal ratio', async () => {
    const zip = makeZip([{ name: 'bomb.xml', data: new Uint8Array(20 * 1024 * 1024) }]);
    expect(await code(readZipEntry(zip, listZip(zip)[0]!))).toBe('too-large');
  });

  it('stops inflating at the limit when the declared size lies', async () => {
    const zip = makeZip([{ name: 'liar.xml', data: new Uint8Array(2 * 1024 * 1024), declaredSize: 100 }]);
    const limits = { ...DEFAULT_ZIP_LIMITS, maxEntryBytes: 1024 * 1024, maxRatio: 1e9 };
    expect(await code(readZipEntry(zip, listZip(zip)[0]!, limits))).toBe('too-large');
  });

  it('reports a size that differs from the declared one as corrupt', async () => {
    const zip = makeZip([{ name: 'x.txt', data: 'twenty bytes of text', declaredSize: 5 }]);
    expect(await code(readZipEntry(zip, listZip(zip)[0]!))).toBe('corrupt');
  });

  it('refuses too many entries before reading them', () => {
    const zip = makeZip([1, 2, 3].map((n) => ({ name: `f${n}`, data: 'x' })));
    expect(() => listZip(zip, { ...DEFAULT_ZIP_LIMITS, maxEntries: 2 })).toThrow(/3 entries/);
  });

  it('reports an encrypted entry', async () => {
    const zip = makeZip([{ name: 'secret.xml', data: 'x', encrypted: true }]);
    expect(await code(readZipEntry(zip, listZip(zip)[0]!))).toBe('encrypted');
  });

  it('reports garbage, a truncated file and damaged data as corrupt', async () => {
    expect(await code(() => listZip(new TextEncoder().encode('this is not a zip file at all, just text')))).toBe('corrupt');
    const zip = makeZip([{ name: 'a.txt', data: 'hello hello hello hello' }]);
    expect(await code(() => listZip(zip.subarray(0, zip.length - 10)))).toBe('corrupt');
    const bad = zip.slice();
    // Overwrite the start of the compressed data (after the 30-byte header and the 5-byte name).
    bad.fill(0xff, 35, 40);
    expect(await code(readZipEntry(bad, listZip(bad)[0]!))).toBe('corrupt');
    expect(await code(() => listZip(new Uint8Array(0)))).toBe('corrupt');
  });
});
