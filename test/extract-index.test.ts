import { describe, it, expect } from 'vitest';
import { extractFile } from '../src/extract/index.js';

const f = (path: string, language: string, content: string) => ({ path, language, content, hash: 'h', size: content.length });

describe('extractFile', () => {
  it('routes each language to its extractor', () => {
    expect(extractFile(f('a.ts', 'typescript', 'export class A {}')).entities.map((e) => e.kind)).toEqual(['file', 'class']);
    expect(extractFile(f('a.js', 'javascript', 'function g() {}')).entities.map((e) => e.kind)).toEqual(['file', 'function']);
    expect(extractFile(f('a.md', 'markdown', '# T')).entities.map((e) => e.kind)).toEqual(['file', 'section']);
    expect(extractFile(f('package.json', 'json', '{"name":"n"}')).entities[0]!.metadata.packageName).toBe('n');
    expect(extractFile(f('a.yml', 'yaml', 'k: 1')).entities[0]!.metadata.topLevelKeys).toEqual(['k']);
  });

  it('reports an unknown language instead of guessing', () => {
    expect(extractFile(f('a.zig', 'zig', '')).error).toMatch(/no extractor/);
  });
});
