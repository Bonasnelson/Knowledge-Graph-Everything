import { describe, expect, it } from 'vitest';
import { DocumentError } from '../src/core/documents/errors.js';
import { DEFAULT_PDF_LIMITS, pdfToText, type PdfJs, type PdfTextItem } from '../src/core/documents/pdf.js';
import { loadPdfJs } from '../src/core/documents/pdf-node.js';
import { makePdf } from './support/pdf.js';

// pdfjs-dist 6 needs Node 22.13 or newer; the CI matrix also runs Node 20, where only the fake-runtime tests apply.
const [major, minor] = process.versions.node.split('.').map(Number) as [number, number];
const realPdfJs = major > 22 || (major === 22 && minor >= 13);

const item = (str: string, x: number, y: number, size: number, width = str.length * size * 0.5): PdfTextItem => ({ str, width, height: size, transform: [size, 0, 0, size, x, y] });

/** A stand-in for pdf.js that serves the given pages of items. */
function fake(pages: PdfTextItem[][], fail?: { name: string }): PdfJs {
  return {
    getDocument: () => ({
      promise: fail
        ? Promise.reject(Object.assign(new Error('boom'), fail))
        : Promise.resolve({ numPages: pages.length, getPage: async (n: number) => ({ getTextContent: async () => ({ items: pages[n - 1]! }) }) }),
      destroy: async () => undefined,
    }),
  };
}
const read = async (pages: PdfTextItem[][], limits = DEFAULT_PDF_LIMITS) => (await pdfToText(new Uint8Array(1), fake(pages), limits)).text;
const failure = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
    return 'no error';
  } catch (e) {
    return e instanceof DocumentError ? e.code : `other: ${String(e)}`;
  }
};

describe('pdfToText layout (stand-in runtime)', () => {
  it('turns larger text into headings, by how much larger it is than body text', async () => {
    const text = await read([
      [
        item('Title Here', 72, 700, 24),
        item('A section heading', 72, 650, 18),
        item('A small heading', 72, 620, 14.4),
        item('Body text goes here for a while, long enough to be the most common size.', 72, 590, 12),
      ],
    ]);
    expect(text).toBe('# Title Here\n\n## A section heading\n\n### A small heading\n\nBody text goes here for a while, long enough to be the most common size.\n');
  });

  it('joins a heading wrapped over two lines, and body lines of one paragraph', async () => {
    const text = await read([
      [item('A very long title that', 72, 700, 24), item('wraps onto a second line', 72, 672, 24), item('First line of body text that keeps going and going', 72, 640, 12), item('and the second line of it, also quite long.', 72, 626, 12)],
    ]);
    expect(text).toBe('# A very long title that wraps onto a second line\n\nFirst line of body text that keeps going and going and the second line of it, also quite long.\n');
  });

  it('starts a new paragraph at a big vertical gap, and continues a paragraph across pages', async () => {
    const text = await read([[item('One paragraph.', 72, 700, 12), item('Another paragraph.', 72, 660, 12)], [item('Continues here.', 72, 700, 12)]]);
    expect(text).toBe('One paragraph.\n\nAnother paragraph. Continues here.\n');
  });

  it('mends a word hyphenated at the end of a line, but keeps a real hyphen before a capital', async () => {
    const text = await read([[item('an inter-', 72, 700, 12), item('national word and a Scotch-', 72, 686, 12), item('Irish mix', 72, 672, 12)]]);
    expect(text).toBe('an international word and a Scotch-Irish mix\n');
  });

  it('puts a space between separate words on one line, and none inside a split word', async () => {
    const text = await read([[item('Hello', 72, 700, 12, 30), item('world', 110, 700, 12, 30), item('Hel', 72, 660, 12, 18), item('lo', 90, 660, 12, 12)]]);
    expect(text).toBe('Hello world\n\nHello\n');
  });

  it('ignores empty items and keeps markup-looking text as plain text', async () => {
    const text = await read([[item('', 72, 700, 12), item('# not a heading', 72, 686, 12)]]);
    expect(text).toBe('\\# not a heading\n');
  });

  it('returns an empty string and the page count for a page without text', async () => {
    const result = await pdfToText(new Uint8Array(1), fake([[], []]));
    expect(result).toEqual({ text: '', pages: 2, truncated: false });
  });

  it('stops at the page limit, the character limit and the time limit, and says so', async () => {
    const pages = [1, 2, 3].map((n) => [item(`Page ${n} text.`, 72, 700, 12)]);
    expect(await pdfToText(new Uint8Array(1), fake(pages), { ...DEFAULT_PDF_LIMITS, maxPages: 2 })).toEqual({ text: 'Page 1 text. Page 2 text.\n', pages: 3, truncated: true });
    const chars = await pdfToText(new Uint8Array(1), fake(pages), { ...DEFAULT_PDF_LIMITS, maxChars: 15 });
    expect(chars).toMatchObject({ pages: 3, truncated: true });
    expect(chars.text.length).toBeLessThanOrEqual(30);
    expect(await pdfToText(new Uint8Array(1), fake(pages), { ...DEFAULT_PDF_LIMITS, maxMillis: -1 })).toEqual({ text: '', pages: 3, truncated: true });
  });

  it('maps pdf.js errors to document errors', async () => {
    expect(await failure(() => pdfToText(new Uint8Array(1), fake([], { name: 'PasswordException' })))).toBe('encrypted');
    expect(await failure(() => pdfToText(new Uint8Array(1), fake([], { name: 'InvalidPDFException' })))).toBe('corrupt');
    expect(await failure(() => pdfToText(new Uint8Array(1), fake([], { name: 'Whatever' })))).toBe('corrupt');
  });
});

describe('pdfToText with pdf.js and a hand-written PDF', () => {
  const run = it.skipIf(!realPdfJs);

  run('reads a heading, a paragraph and an empty page', async () => {
    const bytes = makePdf([[{ text: 'Annual Report', size: 24, y: 700 }, { text: 'Acme grew in Paris', size: 12, y: 660 }, { text: 'and hired Maria (CEO).', size: 12, y: 646 }], []]);
    const result = await pdfToText(bytes, await loadPdfJs());
    expect(result).toEqual({ text: '# Annual Report\n\nAcme grew in Paris and hired Maria (CEO).\n', pages: 2, truncated: false });
  });

  run('reads a Node Buffer, which is what a file read gives (pdf.js refuses a Buffer as it is)', async () => {
    const bytes = Buffer.from(makePdf([[{ text: 'Annual Report', size: 24, y: 700 }, { text: 'Acme grew in Paris.', size: 12, y: 660 }]]));
    const result = await pdfToText(bytes, await loadPdfJs());
    expect(result.text).toBe('# Annual Report\n\nAcme grew in Paris.\n');
  });

  run('gives no text for a page that only draws shapes (a scanned PDF)', async () => {
    expect(await pdfToText(makePdf([[]]), await loadPdfJs())).toEqual({ text: '', pages: 1, truncated: false });
  });

  run('does not change the bytes it was given', async () => {
    const bytes = makePdf([[{ text: 'Hello', size: 12, y: 700 }]]);
    const before = bytes.slice();
    await pdfToText(bytes, await loadPdfJs());
    expect(bytes).toEqual(before);
  });

  run('reports a file that is not a PDF as corrupt', async () => {
    const pdfjs = await loadPdfJs();
    expect(await failure(() => pdfToText(new TextEncoder().encode('this is not a pdf'), pdfjs))).toBe('corrupt');
  });
});

describe('loadPdfJs', () => {
  it('names the missing package when it is not installed', async () => {
    const e = await loadPdfJs('pdfjs-dist-is-not-installed/nothing.mjs').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DocumentError);
    expect((e as DocumentError).code).toBe('unavailable');
    expect((e as DocumentError).message).toContain('npm install pdfjs-dist');
  });
});
