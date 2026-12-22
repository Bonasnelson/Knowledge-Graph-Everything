import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { scan } from '../src/scan.js';
import { resolveConfig } from '../src/config.js';
import { DocumentError } from '../src/core/documents/errors.js';
import type { PdfJs } from '../src/core/documents/pdf.js';
import { makeDocx, makeZip } from './support/zip.js';
import { makePdf } from './support/pdf.js';

let root: string;

async function put(rel: string, content: string | Uint8Array): Promise<void> {
  const p = join(root, rel);
  await mkdir(join(p, '..'), { recursive: true });
  await writeFile(p, content);
}

beforeEach(async () => {
  root = join(await mkdtemp(join(tmpdir(), 'kg-scandoc-')), 'repo');
  await mkdir(root);
});
afterEach(async () => {
  await rm(join(root, '..'), { recursive: true, force: true });
});

const run = (opts = {}) => scan(resolveConfig(root), opts);
const para = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;

function fakePdf(text: string): PdfJs {
  return {
    getDocument: () => ({
      promise: Promise.resolve({
        numPages: 1,
        getPage: async () => ({ getTextContent: async () => ({ items: [{ str: text, width: 50, height: 12, transform: [12, 0, 0, 12, 72, 700] }] }) }),
      }),
      destroy: () => undefined,
    }),
  };
}

describe('scan with documents off (the default)', () => {
  it('leaves text, PDF and Word files alone, as unsupported', async () => {
    await put('a.txt', 'hello');
    await put('b.pdf', '%PDF-1.4');
    await put('c.docx', makeDocx(para('x')));
    await put('d.md', '# D');
    const r = await run();
    expect(r.files.map((f) => f.path)).toEqual(['d.md']);
    expect(r.skipped.map((s) => [s.path, s.reason])).toEqual([['a.txt', 'unsupported'], ['b.pdf', 'unsupported'], ['c.docx', 'unsupported']]);
  });
});

describe('scan with documents on', () => {
  it('reads .txt and .docx as text, hashed and sized by their original bytes', async () => {
    const docx = makeDocx(para('Hello') );
    await put('notes/a.txt', 'Plain words.\n');
    await put('notes/b.docx', docx);
    await put('code.ts', 'export const x = 1;\n');
    const r = await run({ documents: true });
    expect(r.files.map((f) => [f.path, f.language])).toEqual([['code.ts', 'typescript'], ['notes/a.txt', 'text'], ['notes/b.docx', 'docx']]);
    const b = r.files.find((f) => f.path === 'notes/b.docx')!;
    expect(b).toMatchObject({ content: 'Hello\n', size: docx.length, hash: createHash('sha256').update(docx).digest('hex') });
    expect(r.skipped).toEqual([]);
  });

  it('keeps a text file with very long lines, which code files would not', async () => {
    await put('long.txt', 'word '.repeat(60_000));
    const r = await run({ documents: true });
    expect(r.files.map((f) => f.path)).toEqual(['long.txt']);
  });

  it('reads a PDF through the engine it is given, loaded only because a PDF is there', async () => {
    let loads = 0;
    await put('p.pdf', '%PDF-1.4 fake');
    await put('a.txt', 'x');
    const r = await run({ documents: true, pdfjs: async () => { loads++; return fakePdf('Hello PDF'); } });
    expect(r.files.find((f) => f.path === 'p.pdf')).toMatchObject({ language: 'pdf', content: 'Hello PDF\n' });
    expect(loads).toBe(1);
    await rm(join(root, 'p.pdf'));
    await run({ documents: true, pdfjs: async () => { loads++; return fakePdf('x'); } });
    expect(loads).toBe(1);
  });

  it('skips a PDF whose engine is missing, with a reason, and goes on', async () => {
    await put('p.pdf', '%PDF-1.4 fake');
    await put('a.txt', 'kept');
    const r = await run({ documents: true, pdfjs: async () => { throw new DocumentError('unavailable', 'no pdfjs'); } });
    expect(r.files.map((f) => f.path)).toEqual(['a.txt']);
    expect(r.skipped).toEqual([{ path: 'p.pdf', reason: 'reader-missing' }]);
  });

  it('skips a corrupt PDF, an encrypted Word file and a corrupt Word file, each with its own reason', async () => {
    await put('bad.pdf', 'garbage');
    await put('old.docx', Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]));
    await put('broken.docx', 'not a zip');
    await put('ok.txt', 'fine');
    const failing: PdfJs = {
      getDocument: () => ({ promise: Promise.reject(new Error('Invalid PDF structure')), destroy: () => undefined }),
    };
    const r = await run({ documents: true, pdfjs: failing });
    expect(r.files.map((f) => f.path)).toEqual(['ok.txt']);
    expect(r.skipped.map((s) => [s.path, s.reason])).toEqual([['bad.pdf', 'corrupt'], ['broken.docx', 'corrupt'], ['old.docx', 'encrypted']]);
  });

  it('skips a zip bomb inside a Word file as too large, without reading it all', async () => {
    const bomb = makeZip([{ name: '[Content_Types].xml', data: '<Types/>' }, { name: 'word/document.xml', data: new Uint8Array(40 * 1024 * 1024) }]);
    await put('bomb.docx', bomb);
    const r = await run({ documents: true });
    expect(r.files).toEqual([]);
    expect(r.skipped).toEqual([{ path: 'bomb.docx', reason: 'too-large' }]);
  });

  it('skips a document over the size limit', async () => {
    await put('big.txt', 'x'.repeat(5000));
    await put('small.txt', 'x');
    const r = await run({ documents: true, maxDocumentBytes: 1000 });
    expect(r.files.map((f) => f.path)).toEqual(['small.txt']);
    expect(r.skipped).toEqual([{ path: 'big.txt', reason: 'too-large' }]);
  });

  it('keeps an empty document as a file with a note instead of skipping it', async () => {
    await put('empty.txt', '   \n');
    const r = await run({ documents: true });
    expect(r.files).toHaveLength(1);
    expect(r.files[0]).toMatchObject({ path: 'empty.txt', notes: ['no text found'] });
  });

  it('still refuses secret-looking files, and symlinks and exclusions apply as before', async () => {
    await put('.env.txt', 'KEY=value');
    await put('node_modules/pkg/readme.txt', 'x');
    const r = await run({ documents: true });
    expect(r.files).toEqual([]);
    expect(r.skipped.map((s) => s.path)).toEqual(['.env.txt']);
  });

  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  it.skipIf(!(major > 22 || (major === 22 && minor >= 13)))('reads a real PDF from disk with the default pdf.js', async () => {
    await put('paper.pdf', makePdf([[{ text: 'Annual Report', size: 24, y: 700 }, { text: 'Acme grew in Paris.', size: 12, y: 660 }]]));
    const r = await run({ documents: true });
    expect(r.skipped).toEqual([]);
    expect(r.files.map((f) => [f.path, f.language, f.content])).toEqual([['paper.pdf', 'pdf', '# Annual Report\n\nAcme grew in Paris.\n']]);
  });
});
