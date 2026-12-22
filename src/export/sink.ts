import type { MemorySink as MemorySinkShape } from '../contracts.js';
import { checkRel, ExportError } from './names.js';

/**
 * Collects export files in memory, for a browser or WebView that downloads them as a zip. It applies the same
 * path rules as the disk writer, so a name that is unsafe on disk is unsafe here too (an unzip would write it).
 */
export class MemorySink implements MemorySinkShape {
  readonly files = new Map<string, string>();
  private readonly seen = new Set<string>();

  async write(rel: string, content: string): Promise<void> {
    checkRel(rel);
    const key = rel.toLowerCase();
    if (this.seen.has(key)) throw new ExportError('duplicate', `two exports share the path ${rel} (paths are compared ignoring case)`);
    this.seen.add(key);
    this.files.set(rel, content);
  }
}
