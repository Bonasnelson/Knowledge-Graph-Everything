import { Service } from './backend/service.js';
import { serve } from './backend/rpc.js';

// PDF reading loads pdf.js on first use, so a folder without PDFs never downloads it.
const service = new Service({
  pdfjs: async () => {
    const pdfjs = await import('pdfjs-dist/build/pdf.mjs');
    const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
    return pdfjs as unknown as import('../../../src/core/index.js').PdfJs;
  },
});
serve(service, self as unknown as Parameters<typeof serve>[1]);
