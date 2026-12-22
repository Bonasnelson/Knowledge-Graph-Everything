import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { documentKindOf, readDocument, readDocumentFile, DOCUMENT_EXTENSIONS, MAX_DOCUMENT_CHARS } from '../src/core/documents/index.js';
import { DocumentError } from '../src/core/documents/errors.js';
import type { PdfJs } from '../src/core/documents/pdf.js';
import { makeDocx } from './support/zip.js';

const utf8 = (s: string) => new TextEncoder().encode(s);
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'none';
  } catch (e) {
    return e instanceof DocumentError ? e.code : `other:${String(e)}`;
  }
};

/** A pdf.js stand-in with the given pages of text items. */
function fakePdf(pages: Array<Array<{ str: string; y: number }>>): PdfJs {
  return {
    getDocument: () => ({
      promise: Promise.resolve({
        numPages: pages.length,
        getPage: async (n: number) => ({
          getTextContent: async () => ({ items: pages[n - 1]!.map((i) => ({ str: i.str, width: 50, height: 12, transform: [12, 0, 0, 12, 72, i.y] })) }),
        }),
      }),
      destroy: () => undefined,
    }),
  };
}

describe('documentKindOf', () => {
  it('maps extensions, ignoring case, and returns nothing for other files', () => {
    expect(documentKindOf('a/b/Report.PDF')).toBe('pdf');
    expect(documentKindOf('notes.docx')).toBe('docx');
    expect(documentKindOf('readme.txt')).toBe('text');
    expect(documentKindOf('readme.text')).toBe('text');
    expect(documentKindOf('code.ts')).toBeUndefined();
    expect(documentKindOf('docx')).toBeUndefined();
    expect(documentKindOf('.pdf')).toBeUndefined();
    expect(DOCUMENT_EXTENSIONS).toEqual(['txt', 'text', 'pdf', 'docx']);
  });
});

describe('readDocument', () => {
  it('reads a text file and keeps markup-looking lines as plain text', async () => {
    const r = await readDocument('text', utf8('# not a heading\r\nSecond line'));
    expect(r).toEqual({ text: '\\# not a heading\nSecond line', notes: [] });
  });

  it('reads a docx through its heading styles', async () => {
    const xml = '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Intro</w:t></w:r></w:p><w:p><w:r><w:t>Body text.</w:t></w:r></w:p>';
    const r = await readDocument('docx', makeDocx(xml));
    expect(r.text).toBe('# Intro\n\nBody text.\n');
    expect(r.notes).toEqual([]);
  });

  it('notes that empty text may be a scan, for a PDF', async () => {
    const r = await readDocument('pdf', new Uint8Array(1), { pdfjs: fakePdf([[]]) });
    expect(r.text).toBe('');
    expect(r.notes).toEqual(['no text found: a scanned PDF needs OCR, which is not supported']);
  });

  it('notes an empty text file and an empty docx', async () => {
    expect((await readDocument('text', utf8('  \n '))).notes).toEqual(['no text found']);
    expect((await readDocument('docx', makeDocx(''))).notes).toEqual(['no text found']);
  });

  it('says so when a PDF was cut short by a limit', async () => {
    const pages = [[{ str: 'One', y: 700 }], [{ str: 'Two', y: 700 }], [{ str: 'Three', y: 700 }]];
    const r = await readDocument('pdf', new Uint8Array(1), { pdfjs: fakePdf(pages), pdfLimits: { maxPages: 2, maxChars: 1e6, maxMillis: 1e6 } });
    expect(r.text).toBe('One Two\n');
    expect(r.notes).toEqual(['only part of the PDF was read (3 pages, limit reached)']);
  });

  it('loads the PDF engine only for a PDF, and only once it is needed', async () => {
    let loads = 0;
    const pdfjs = async () => {
      loads++;
      return fakePdf([[{ str: 'Hello', y: 700 }]]);
    };
    await readDocument('text', utf8('x'), { pdfjs });
    await readDocument('docx', makeDocx(''), { pdfjs });
    expect(loads).toBe(0);
    expect((await readDocument('pdf', new Uint8Array(1), { pdfjs })).text).toBe('Hello\n');
    expect(loads).toBe(1);
  });

  it('refuses a PDF with no engine, as unavailable', async () => {
    expect(await code(readDocument('pdf', new Uint8Array(1)))).toBe('unavailable');
  });

  it('reports a failing engine loader as unavailable, not a crash', async () => {
    const pdfjs = async (): Promise<PdfJs> => {
      throw new DocumentError('unavailable', 'no pdfjs');
    };
    expect(await code(readDocument('pdf', new Uint8Array(1), { pdfjs }))).toBe('unavailable');
  });

  it('turns a damaged docx into a corrupt error', async () => {
    expect(await code(readDocument('docx', utf8('not a zip at all')))).toBe('corrupt');
  });
});

describe('readDocumentFile', () => {
  it('makes a file whose hash and size are those of the original bytes', async () => {
    const bytes = utf8('Hello there.\n');
    const f = await readDocumentFile('docs/a.txt', bytes);
    expect(f).toEqual({
      path: 'docs/a.txt',
      language: 'text',
      content: 'Hello there.\n',
      size: 13,
      hash: createHash('sha256').update(bytes).digest('hex'),
    });
  });

  it('names the language after the kind, and carries notes only when there are some', async () => {
    const docx = makeDocx('<w:p><w:r><w:t>Hi</w:t></w:r></w:p>');
    const f = await readDocumentFile('x.docx', docx);
    expect([f.language, f.content, f.hash]).toEqual(['docx', 'Hi\n', createHash('sha256').update(docx).digest('hex')]);
    expect(f.notes).toBeUndefined();
    expect((await readDocumentFile('y.docx', makeDocx(''))).notes).toEqual(['no text found']);
  });

  it('cuts text at a line end under the character cap and says so', async () => {
    const line = 'word '.repeat(19) + 'word\n'; // 100 characters
    const bytes = utf8(line.repeat(MAX_DOCUMENT_CHARS / 100 + 50));
    const f = await readDocumentFile('big.txt', bytes);
    expect(f.content.length).toBe(MAX_DOCUMENT_CHARS);
    expect(f.content.endsWith('\n')).toBe(true);
    expect(f.notes).toEqual([`text cut at ${MAX_DOCUMENT_CHARS.toLocaleString('en-US')} characters`]);
    expect(f.size).toBe(bytes.length);
  });

  it('refuses a file that is not a document', async () => {
    expect(await code(readDocumentFile('a.ts', utf8('x')))).toBe('unsupported');
  });
});
