import { DocumentError } from './errors.js';
import { cleanText, escapeMarkup } from './text.js';
import { DEFAULT_ZIP_LIMITS, listZip, readZipEntry, type ZipLimits } from './zip.js';

// Reads the text of a .docx without a library: it is a zip with the body in word/document.xml.
// Output is Markdown-style text: Heading styles become # headings, table rows become one line, lists get "- ".
// Headers, footers, footnotes, text boxes and tracked deletions are not read.

// Old binary Word files, and password-protected .docx files, are OLE compound files rather than zips.
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

// Tables and paragraphs in document order. A paragraph is matched whole, so each is parsed on its own.
const BLOCK = /<w:(tbl|tr|tc)\b[^>]*>|<\/w:(tbl|tr|tc)>|<w:p\b[^>]*\/>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g;
const PIECE = /<w:t\b[^>]*>([^<]*)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>|<w:noBreakHyphen\b[^>]*\/>/g;
const STYLE = /<w:pStyle\s+w:val="([^"]*)"/;
const OUTLINE = /<w:outlineLvl\s+w:val="(\d+)"/;
const ENTITY = /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g;

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeEntities(s: string): string {
  return s.replace(ENTITY, (_m, e: string) => {
    if (e[0] !== '#') return NAMED[e]!;
    const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '';
  });
}

function headingLevel(paragraph: string): number {
  const style = STYLE.exec(paragraph)?.[1];
  const named = style === undefined ? null : /^heading\s*([1-6])$/i.exec(style);
  if (named) return Number(named[1]);
  if (style !== undefined && /^title$/i.test(style)) return 1;
  const outline = OUTLINE.exec(paragraph)?.[1];
  return outline !== undefined && Number(outline) <= 5 ? Number(outline) + 1 : 0;
}

function paragraphText(paragraph: string): string {
  let out = '';
  for (const m of paragraph.matchAll(PIECE)) {
    if (m[1] !== undefined) out += decodeEntities(m[1]);
    else out += m[0].startsWith('<w:tab') ? '\t' : m[0].startsWith('<w:br') ? ' ' : '-';
  }
  return cleanText(out).trim();
}

/** The text of word/document.xml as Markdown-style blocks, one blank line apart. */
export function documentXmlToText(xml: string): string {
  const blocks: string[] = [];
  let tableDepth = 0;
  let cell: string[] = [];
  let cells: string[] = [];

  for (const m of xml.matchAll(BLOCK)) {
    const tag = m[0];
    if (m[1] !== undefined) {
      if (m[1] === 'tbl') tableDepth++;
      else if (m[1] === 'tr' && tableDepth === 1) cells = [];
      else if (m[1] === 'tc' && tableDepth === 1) cell = [];
    } else if (m[2] !== undefined) {
      if (m[2] === 'tbl') tableDepth = Math.max(0, tableDepth - 1);
      else if (m[2] === 'tc' && tableDepth === 1) cells.push(cell.join(' '));
      else if (m[2] === 'tr' && tableDepth === 1) {
        const row = cells.filter((c) => c !== '').join(' | ');
        if (row !== '') blocks.push(escapeMarkup(row));
      }
    } else if (!tag.endsWith('/>')) {
      const text = paragraphText(tag);
      if (text === '') continue;
      if (tableDepth > 0) {
        cell.push(text);
        continue;
      }
      const level = headingLevel(tag);
      if (level > 0) blocks.push(`${'#'.repeat(level)} ${text}`);
      else if (tag.includes('<w:numPr>')) blocks.push(`- ${text}`);
      else blocks.push(escapeMarkup(text));
    }
  }
  return blocks.length === 0 ? '' : blocks.join('\n\n') + '\n';
}

/** Read a .docx file. Throws a DocumentError (corrupt, encrypted, too-large) rather than returning bad text. */
export async function docxToText(bytes: Uint8Array, limits: ZipLimits = DEFAULT_ZIP_LIMITS): Promise<string> {
  if (bytes.length >= OLE.length && OLE.every((b, i) => bytes[i] === b)) {
    throw new DocumentError('encrypted', 'this is an old-format or password-protected Word file, not a readable .docx');
  }
  const part = listZip(bytes, limits).find((e) => e.name === 'word/document.xml');
  if (part === undefined) throw new DocumentError('corrupt', 'not a Word document: word/document.xml is missing');
  const xml = new TextDecoder('utf-8').decode(await readZipEntry(bytes, part, limits));
  return documentXmlToText(xml);
}
