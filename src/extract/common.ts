import { entityId } from '../ids.js';
import type { Entity } from '../schema.js';
import type { ScanFile } from '../scan.js';

export function isTestPath(path: string): boolean {
  return (
    /\.(test|spec)\.[^/]+$/.test(path) ||
    /(^|\/)(__tests__|tests?)\//.test(path) ||
    /(^|\/)(test_[^/]*|[^/]*_test|conftest)\.pyi?$/.test(path) ||
    /_test\.go$/.test(path) ||
    /(^|\/)src\/test\//.test(path) ||
    /(Test|Tests|IT)\.java$/.test(path) ||
    /(Test|Tests)\.(cs|php)$/.test(path) ||
    /(^|\/)[^/]*\.Tests?\//.test(path)
  );
}

export function lineCount(content: string): number {
  return content.replace(/\n$/, '').split('\n').length;
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

export function makeFileEntity(file: ScanFile, metadata: Record<string, unknown> = {}): Entity {
  return {
    id: entityId('file', file.path),
    name: baseName(file.path),
    kind: 'file',
    file_path: file.path,
    line_start: 1,
    line_end: lineCount(file.content),
    language: file.language,
    source_hash: file.hash,
    metadata: { isTest: isTestPath(file.path), ...metadata },
  };
}

export const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
