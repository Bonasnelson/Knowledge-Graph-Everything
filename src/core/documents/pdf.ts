import { DocumentError } from './errors.js';
import { cleanText, escapeMarkup } from './text.js';

// Turns the text layer of a PDF into Markdown-style text. The PDF engine (pdf.js) is injected, so the browser
// and the desktop app bring their own build and Node loads the optional package (see pdf-node.ts).
// Headings are a guess from font size. A PDF with no text layer (a scan) gives an empty string: there is no OCR.

/** The part of a pdf.js text item this reader uses. */
export interface PdfTextItem {
  str: string;
  width: number;
  height: number;
  /** [a, b, c, d, x, y]; d is the font size for upright text. */
  transform: number[];
}

/** The part of the pdf.js API this reader uses. */
export interface PdfJs {
  getDocument(source: Record<string, unknown>): {
    promise: Promise<{ numPages: number; getPage(n: number): Promise<{ getTextContent(): Promise<{ items: unknown[] }> }> }>;
    destroy(): Promise<void> | void;
  };
}

export interface PdfLimits {
  maxPages: number;
  maxChars: number;
  /** Stop reading further pages after this long. */
  maxMillis: number;
}

export const DEFAULT_PDF_LIMITS: PdfLimits = { maxPages: 500, maxChars: 5_000_000, maxMillis: 60_000 };

export interface PdfResult {
  text: string;
  /** Pages in the file, including any that were not read. */
  pages: number;
  /** True if a limit stopped the reading early. */
  truncated: boolean;
}

interface Line {
  text: string;
  size: number;
  y: number;
  page: number;
  endX: number;
}

// Text this much bigger than the body text is a heading; the ratio picks the level.
const HEADING_MIN = 1.15;
const HEADING_MAX_CHARS = 150;
// A vertical gap this many font sizes wide starts a new paragraph.
const PARAGRAPH_GAP = 1.7;

const isItem = (x: unknown): x is PdfTextItem => {
  const i = x as Partial<PdfTextItem> | null;
  return typeof i === 'object' && i !== null && typeof i.str === 'string' && Array.isArray(i.transform) && i.transform.length >= 6;
};

/** Group the items of one page into lines. Order follows the file, which is reading order for most PDFs. */
function pageLines(items: unknown[], page: number): Line[] {
  const lines: Line[] = [];
  let current: (Line & { bySize: Map<number, number> }) | undefined;
  const close = (): void => {
    if (current === undefined) return;
    let best = current.size;
    let most = -1;
    for (const [size, chars] of current.bySize) {
      if (chars > most || (chars === most && size > best)) [best, most] = [size, chars];
    }
    const text = cleanText(current.text).replace(/[ \t]+/g, ' ').trim();
    if (text !== '') lines.push({ text, size: best, y: current.y, page, endX: current.endX });
    current = undefined;
  };

  for (const raw of items) {
    if (!isItem(raw) || raw.str === '') continue;
    const x = raw.transform[4]!;
    const y = raw.transform[5]!;
    const size = Math.abs(raw.transform[3]!) || raw.height || 1;
    if (current !== undefined && Math.abs(y - current.y) > 0.5 * Math.max(size, current.size)) close();
    if (current === undefined) {
      current = { text: '', size, y, page, endX: x, bySize: new Map() };
    } else if (x - current.endX > 0.15 * size && !current.text.endsWith(' ') && !raw.str.startsWith(' ')) {
      current.text += ' ';
    }
    current.text += raw.str;
    current.endX = x + (raw.width || 0);
    current.bySize.set(size, (current.bySize.get(size) ?? 0) + raw.str.length);
  }
  close();
  return lines;
}

/** The most common font size, by number of characters. */
function bodySize(lines: Line[]): number {
  const chars = new Map<number, number>();
  for (const l of lines) {
    const key = Math.round(l.size * 2) / 2;
    chars.set(key, (chars.get(key) ?? 0) + l.text.length);
  }
  let best = 0;
  let most = -1;
  for (const [size, n] of chars) if (n > most || (n === most && size < best)) [best, most] = [size, n];
  return best;
}

function join(previous: string, next: string): string {
  if (!previous.endsWith('-')) return `${previous} ${next}`;
  // "inter-" + "national" is one word; "Scotch-" + "Irish" keeps its hyphen.
  return /^\p{Ll}/u.test(next) ? previous.slice(0, -1) + next : previous + next;
}

function linesToText(lines: Line[]): string {
  const body = bodySize(lines);
  const blocks: string[] = [];
  let paragraph: string | undefined;
  let heading: { level: number; text: string; size: number } | undefined;
  let prev: Line | undefined;

  const flush = (): void => {
    if (heading !== undefined) blocks.push(`${'#'.repeat(heading.level)} ${heading.text}`);
    else if (paragraph !== undefined) blocks.push(escapeMarkup(paragraph));
    heading = undefined;
    paragraph = undefined;
  };

  for (const line of lines) {
    const ratio = body > 0 ? line.size / body : 1;
    const isHeading = ratio >= HEADING_MIN && line.text.length <= HEADING_MAX_CHARS;
    if (isHeading) {
      if (heading !== undefined && heading.size === line.size) {
        heading.text = join(heading.text, line.text);
      } else {
        flush();
        heading = { level: ratio >= 1.6 ? 1 : ratio >= 1.35 ? 2 : 3, text: line.text, size: line.size };
      }
    } else {
      const gap = prev !== undefined && prev.page === line.page ? prev.y - line.y : 0;
      if (heading !== undefined || paragraph === undefined || gap > PARAGRAPH_GAP * line.size) {
        flush();
        paragraph = line.text;
      } else {
        paragraph = join(paragraph, line.text);
      }
    }
    prev = line;
  }
  flush();
  return blocks.length === 0 ? '' : blocks.join('\n\n') + '\n';
}

function toDocumentError(e: unknown): DocumentError {
  if (e instanceof DocumentError) return e;
  const name = (e as { name?: string } | null)?.name;
  if (name === 'PasswordException') return new DocumentError('encrypted', 'the PDF is password-protected');
  return new DocumentError('corrupt', 'the file is not a readable PDF');
}

/** Read the text of a PDF. Throws a DocumentError (corrupt, encrypted) rather than returning bad text. */
export async function pdfToText(bytes: Uint8Array, pdfjs: PdfJs, limits: PdfLimits = DEFAULT_PDF_LIMITS): Promise<PdfResult> {
  const started = Date.now();
  // pdf.js takes ownership of the buffer it is given, so it gets a copy. A plain Uint8Array: pdf.js refuses a Node Buffer, which a file read gives.
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, disableFontFace: true, useSystemFonts: false, verbosity: 0 });
  try {
    const doc = await task.promise;
    const lines: Line[] = [];
    let chars = 0;
    let truncated = false;
    const last = Math.min(doc.numPages, limits.maxPages);
    for (let n = 1; n <= last; n++) {
      if (Date.now() - started > limits.maxMillis || chars >= limits.maxChars) {
        truncated = true;
        break;
      }
      const page = await doc.getPage(n);
      const pl = pageLines((await page.getTextContent()).items, n);
      for (const l of pl) chars += l.text.length;
      lines.push(...pl);
    }
    if (last < doc.numPages) truncated = true;
    return { text: linesToText(lines), pages: doc.numPages, truncated };
  } catch (e) {
    throw toDocumentError(e);
  } finally {
    await Promise.resolve(task.destroy()).catch(() => undefined);
  }
}
