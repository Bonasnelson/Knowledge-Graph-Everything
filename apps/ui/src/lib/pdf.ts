import type { PdfJs } from '../../../../src/core/index.js';

/** PDF reading loads pdf.js on first use, so a folder without PDFs never downloads it. Shared by both workers. */
export async function loadPdfJs(): Promise<PdfJs> {
  const pdfjs = await import('pdfjs-dist/build/pdf.mjs');
  const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  return pdfjs as unknown as PdfJs;
}
