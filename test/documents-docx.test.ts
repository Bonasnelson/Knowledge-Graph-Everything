import { describe, expect, it } from 'vitest';
import { docxToText, documentXmlToText } from '../src/core/documents/docx.js';
import { DocumentError } from '../src/core/documents/errors.js';
import { plainTextToDocument } from '../src/core/documents/text.js';
import { makeDocx, makeZip } from './support/zip.js';

const p = (text: string, style?: string, extraPr = ''): string =>
  `<w:p>${style || extraPr ? `<w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ''}${extraPr}</w:pPr>` : ''}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
const failure = async (bytes: Uint8Array): Promise<string> => {
  try {
    await docxToText(bytes);
    return 'no error';
  } catch (e) {
    return e instanceof DocumentError ? e.code : `other: ${String(e)}`;
  }
};

describe('docxToText', () => {
  it('turns heading styles into # headings and keeps paragraphs apart', async () => {
    const body = p('Annual Report', 'Title') + p('Overview', 'Heading1') + p('Acme grew.') + p('Details', 'Heading2') + p('More text.');
    expect(await docxToText(makeDocx(body))).toBe('# Annual Report\n\n# Overview\n\nAcme grew.\n\n## Details\n\nMore text.\n');
  });

  it('joins the runs of one paragraph, and turns tabs and breaks into text', async () => {
    const body = '<w:p><w:r><w:t>Hello </w:t></w:r><w:r><w:t>world</w:t></w:r><w:r><w:tab/><w:t>x</w:t></w:r><w:r><w:br/><w:t>y</w:t></w:r></w:p>';
    expect(await docxToText(makeDocx(body))).toBe('Hello world\tx y\n');
  });

  it('decodes XML entities and drops control characters', async () => {
    const body = p('R&amp;D &lt;draft&gt; &#65;&#x42; &quot;q&quot;\u0001');
    expect(await docxToText(makeDocx(body))).toBe('R&D <draft> AB "q"\n');
  });

  it('writes a table row on one line with cells divided by a bar', async () => {
    const cell = (t: string) => `<w:tc>${p(t)}</w:tc>`;
    const body = `<w:tbl><w:tr>${cell('Name')}${cell('Role')}</w:tr><w:tr>${cell('Maria')}${cell('CEO')}</w:tr></w:tbl>` + p('After.');
    expect(await docxToText(makeDocx(body))).toBe('Name | Role\n\nMaria | CEO\n\nAfter.\n');
  });

  it('marks list items and uses the outline level as a heading level', async () => {
    const body = p('first', undefined, '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>') + p('Chapter', undefined, '<w:outlineLvl w:val="1"/>');
    expect(await docxToText(makeDocx(body))).toBe('- first\n\n## Chapter\n');
  });

  it('skips empty paragraphs and empty headings', async () => {
    const body = '<w:p/>' + p('', 'Heading1') + p('   ') + p('Only this.');
    expect(await docxToText(makeDocx(body))).toBe('Only this.\n');
  });

  it('keeps text that looks like markup as plain text', async () => {
    const body = p('# not a heading') + p('```') + p('~~~ tilde') + p('fine # here');
    expect(await docxToText(makeDocx(body))).toBe('\\# not a heading\n\n\\```\n\n\\~~~ tilde\n\nfine # here\n');
  });

  it('returns an empty string for a document with no text', async () => {
    expect(await docxToText(makeDocx(''))).toBe('');
  });

  it('reports a zip without word/document.xml, garbage, and an old encrypted file', async () => {
    expect(await failure(makeZip([{ name: 'readme.txt', data: 'hi' }]))).toBe('corrupt');
    expect(await failure(new TextEncoder().encode('plain text, not a document'))).toBe('corrupt');
    const ole = new Uint8Array(600);
    ole.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    expect(await failure(ole)).toBe('encrypted');
  });

  it('refuses a document part that inflates past the limit', async () => {
    const huge = makeZip([{ name: 'word/document.xml', data: new Uint8Array(40 * 1024 * 1024) }]);
    expect(await failure(huge)).toBe('too-large');
  });

  it('handles a large document quickly', async () => {
    const body = p('Maria met Acme in Paris. '.repeat(20)).repeat(5000);
    const start = Date.now();
    const text = await docxToText(makeDocx(body));
    expect(text.split('\n\n')).toHaveLength(5000);
    expect(Date.now() - start).toBeLessThan(5000);
  });
});

describe('plainTextToDocument', () => {
  const enc = new TextEncoder();
  it('decodes UTF-8, with or without a byte order mark', () => {
    expect(plainTextToDocument(enc.encode('caf\u00e9'))).toBe('caf\u00e9');
    expect(plainTextToDocument(new Uint8Array([0xef, 0xbb, 0xbf, ...enc.encode('caf\u00e9')]))).toBe('caf\u00e9');
  });

  it('decodes UTF-16 in both byte orders', () => {
    const le = new Uint8Array([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00]);
    const be = new Uint8Array([0xfe, 0xff, 0x00, 0x68, 0x00, 0x69]);
    expect(plainTextToDocument(le)).toBe('hi');
    expect(plainTextToDocument(be)).toBe('hi');
  });

  it('normalises line endings and drops control characters but keeps tabs', () => {
    expect(plainTextToDocument(enc.encode('a\r\nb\rc\u0000d\u0007\te'))).toBe('a\nb\ncd\te');
  });

  it('keeps markup-looking lines as plain text', () => {
    expect(plainTextToDocument(enc.encode('# one\n  ## two\n```js\nok'))).toBe('\\# one\n  \\## two\n\\```js\nok');
  });

  it('gives an empty string for an empty file', () => {
    expect(plainTextToDocument(new Uint8Array(0))).toBe('');
  });

  it('reads broken markup in linear time (unclosed paragraphs and tags)', () => {
    const t = Date.now();
    expect(documentXmlToText('<w:p>'.repeat(100_000))).toBe('');
    expect(documentXmlToText('<w:p '.repeat(100_000))).toBe('');
    expect(documentXmlToText('<w:p><w:r><w:t>kept</w:t></w:r></w:p>' + '<w:p>'.repeat(50_000))).toBe('kept\n');
    expect(Date.now() - t).toBeLessThan(1500);
  });
});
