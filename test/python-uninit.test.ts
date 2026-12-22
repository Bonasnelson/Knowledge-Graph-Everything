import { describe, expect, it } from 'vitest';
import { extractPython } from '../src/extract/python.js';

describe('before the parser is initialised', () => {
  it('reports an error for the file instead of throwing or returning an empty success', () => {
    const content = 'import os\n';
    const out = extractPython({ path: 'a.py', content, hash: 'h', size: content.length, language: 'python' });
    expect(out.error).toMatch(/not initialised/);
    expect(out.entities.map((e) => e.kind)).toEqual(['file']);
  });
});
