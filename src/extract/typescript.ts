import { entityId } from '../ids.js';
import type { ScanFile } from '../scan.js';
import { analyzeTs, type TsExtraction } from './ts-entities.js';
import { extractTsCalls, extractTsImports } from './ts-imports.js';

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** One parse per file: entities, heritage, imports/exports and calls. */
export function extractTypeScript(file: ScanFile): TsExtraction {
  const a = analyzeTs(file);
  if (!a.sf) return { entities: a.entities, refs: a.refs, ...(a.error ? { error: a.error } : {}) };
  const refs = [...a.refs, ...extractTsImports(a.sf, entityId('file', file.path)), ...extractTsCalls(a.sf, a.scopes)];
  refs.sort(
    (x, y) => (x.line ?? 0) - (y.line ?? 0) || cmp(x.type, y.type) || cmp(x.sourceId, y.sourceId) || cmp(x.targetText, y.targetText),
  );
  return { entities: a.entities, refs };
}
