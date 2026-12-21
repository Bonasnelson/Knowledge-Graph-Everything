import { describe, it, expect } from 'vitest';
import { extractYaml } from '../src/extract/yaml.js';
import type { ScanFile } from '../src/scan.js';

function y(path: string, content: string): ScanFile {
  return { path, content, hash: 'h', size: content.length, language: 'yaml' };
}

describe('extractYaml', () => {
  it('records top-level key names only, never values', () => {
    const r = extractYaml(y('ci.yml', 'name: build\ntoken: hunter2-value\non:\n  push: {}\n'));
    expect(r.entities).toHaveLength(1);
    expect(r.entities[0]!.metadata.topLevelKeys).toEqual(['name', 'token', 'on']);
    expect(JSON.stringify(r)).not.toContain('hunter2-value');
  });

  it('counts syntax errors without throwing', () => {
    const r = extractYaml(y('bad.yml', 'a: [1, 2\nb: {'));
    expect(r.entities[0]!.metadata.syntaxErrors).toBeGreaterThan(0);
  });

  it('refuses an alias bomb quickly instead of expanding it', () => {
    let doc = 'a0: &a0 [x, x, x, x, x, x, x, x, x]\n';
    for (let i = 1; i < 12; i++) doc += `a${i}: &a${i} [${Array(9).fill('*a' + (i - 1)).join(', ')}]\n`;
    const t0 = Date.now();
    const r = extractYaml(y('bomb.yml', doc));
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r.entities).toHaveLength(1);
  });

  it('skips lockfile content', () => {
    const r = extractYaml(y('pnpm-lock.yaml', 'lockfileVersion: 9\n'));
    expect(r.entities[0]!.metadata.skippedContent).toBe('lockfile');
    expect(r.entities[0]!.metadata.topLevelKeys).toBeUndefined();
  });
});
