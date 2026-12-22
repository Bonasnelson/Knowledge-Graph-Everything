import { docxToText } from './docx.js';
import { DocumentError } from './errors.js';
import { DEFAULT_PDF_LIMITS, pdfToText, type PdfJs, type PdfLimits } from './pdf.js';
import { plainTextToDocument } from './text.js';
import { DEFAULT_ZIP_LIMITS, type ZipLimits } from './zip.js';

// One entry point for the document readers, so the build and the apps do not each pick a reader.
// Browser-safe: the PDF engine is passed in (or loaded by a function the caller gives), never imported here.

export type DocumentKind = 'text' | 'pdf' | 'docx';

/** File extensions read as documents, without the dot. Markdown is not here: it is already text the build reads. */
export const DOCUMENT_EXTENSIONS = ['txt', 'text', 'pdf', 'docx'] as const;

const KINDS: Record<string, DocumentKind> = { txt: 'text', text: 'text', pdf: 'pdf', docx: 'docx' };

export function documentKindOf(path: string): DocumentKind | undefined {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? undefined : KINDS[name.slice(dot + 1).toLowerCase()];
}

export interface ReadDocumentOptions {
  /** The pdf.js runtime, or a function that loads it. A function is only called for a PDF. */
  pdfjs?: PdfJs | (() => Promise<PdfJs>);
  pdfLimits?: PdfLimits;
  zipLimits?: ZipLimits;
}

export interface DocumentText {
  /** Markdown-style text: headings as `#` lines. */
  text: string;
  /** Things worth telling the user, such as "no text found". Empty when all is well. */
  notes: string[];
}

/** Read a document into text. Throws a DocumentError (corrupt, encrypted, too-large, unavailable) when it cannot. */
export async function readDocument(kind: DocumentKind, bytes: Uint8Array, options: ReadDocumentOptions = {}): Promise<DocumentText> {
  const notes: string[] = [];
  let text: string;
  if (kind === 'text') {
    text = plainTextToDocument(bytes);
  } else if (kind === 'docx') {
    text = await docxToText(bytes, options.zipLimits ?? DEFAULT_ZIP_LIMITS);
  } else {
    const source = options.pdfjs;
    if (source === undefined) throw new DocumentError('unavailable', 'no PDF reader was given');
    const pdfjs = typeof source === 'function' ? await source() : source;
    const r = await pdfToText(bytes, pdfjs, options.pdfLimits ?? DEFAULT_PDF_LIMITS);
    text = r.text;
    if (r.truncated) notes.push(`only part of the PDF was read (${r.pages} pages, limit reached)`);
    if (text.trim() === '') notes.push('no text found: a scanned PDF needs OCR, which is not supported');
    return { text, notes };
  }
  if (text.trim() === '') notes.push('no text found');
  return { text, notes };
}
