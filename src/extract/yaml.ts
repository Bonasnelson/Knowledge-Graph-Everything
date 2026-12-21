import { parseDocument, isMap, isScalar } from 'yaml';
import type { Extraction } from '../contracts.js';
import type { ScanFile } from '../scan.js';
import { makeFileEntity } from './common.js';
import { isLockfile } from './json.js';

const MAX_TOP_KEYS = 50;

/**
 * Top-level key names only, never values. We never call toJS or follow aliases, so an alias bomb cannot expand.
 */
export function extractYaml(file: ScanFile): Extraction {
  const fileEntity = makeFileEntity(file, { syntaxErrors: 0 });
  if (isLockfile(file.path)) {
    fileEntity.metadata.skippedContent = 'lockfile';
    return { entities: [fileEntity], refs: [] };
  }
  try {
    const doc = parseDocument(file.content, { uniqueKeys: false, prettyErrors: false });
    fileEntity.metadata.syntaxErrors = doc.errors.length;
    const keys: string[] = [];
    if (isMap(doc.contents)) {
      for (const pair of doc.contents.items) {
        if (keys.length >= MAX_TOP_KEYS) break;
        if (isScalar(pair.key) && typeof pair.key.value === 'string') keys.push(pair.key.value.slice(0, 200));
      }
    }
    if (keys.length > 0) fileEntity.metadata.topLevelKeys = keys;
    return { entities: [fileEntity], refs: [] };
  } catch {
    // Deeply nested input can overflow the parser's stack: record it and carry on.
    return { entities: [fileEntity], refs: [], error: 'yaml parse failed' };
  }
}
