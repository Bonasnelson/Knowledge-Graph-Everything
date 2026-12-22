import { describe, expect, it } from 'vitest';
import { projectNameFrom } from '../src/lib/pick.js';

const f = (path: string) => ({ path, size: 1, blob: new Blob(['x']) });

describe('projectNameFrom', () => {
  it('uses the picked folder', () => {
    expect(projectNameFrom([f('papers/a.txt'), f('papers/sub/b.md')], 'fallback')).toBe('papers');
  });
  it('uses the file name for a single file, without its extension', () => {
    expect(projectNameFrom([f('Annual Report.docx')], 'fallback')).toBe('Annual Report');
  });
  it('falls back for loose files and for pasted text', () => {
    expect(projectNameFrom([f('a.txt'), f('b.txt')], 'documents')).toBe('documents');
    expect(projectNameFrom([], 'pasted text')).toBe('pasted text');
  });
  it('does not take two different top folders as one', () => {
    expect(projectNameFrom([f('a/x.txt'), f('b/y.txt')], 'documents')).toBe('documents');
  });
});
