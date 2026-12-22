import { DocumentError } from './errors.js';
import type { PdfJs } from './pdf.js';

// Loads pdf.js in Node. The package is an optional peer dependency (about 37 MB), so it is imported on demand
// and by a computed name: nothing else in the library depends on it, and bundlers do not try to include it.
const DEFAULT_SPECIFIER = 'pdfjs-dist/legacy/build/pdf.mjs';

let cached: Promise<PdfJs> | undefined;

/** Load pdf.js, or throw a DocumentError('unavailable') that says how to get it. Only the default is cached. */
export function loadPdfJs(specifier: string = DEFAULT_SPECIFIER): Promise<PdfJs> {
  if (specifier === DEFAULT_SPECIFIER && cached !== undefined) return cached;
  const loading = (async (): Promise<PdfJs> => {
    try {
      return (await import(specifier)) as PdfJs;
    } catch {
      throw new DocumentError('unavailable', 'Reading PDF files needs the optional package pdfjs-dist (Node 22.13 or newer): npm install pdfjs-dist');
    }
  })();
  if (specifier === DEFAULT_SPECIFIER) {
    cached = loading;
    loading.catch(() => {
      cached = undefined;
    });
  }
  return loading;
}
