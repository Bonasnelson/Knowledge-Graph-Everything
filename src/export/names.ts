import { sha256Hex } from '../core/sha256.js';

// Everything about export file names that needs no file system, so it also runs in a browser.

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

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const MAX_SEGMENT = 100;

/** Throws unless `rel` is relative, `/`-separated and every segment is plain ASCII that no OS treats specially. */
export function checkRel(rel: string): string[] {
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
    const digest = sha256Hex(key.normalize('NFC'));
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

