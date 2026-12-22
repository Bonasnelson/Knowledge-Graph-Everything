import { Service } from './backend/service.js';
import { serve } from './backend/rpc.js';
import { loadPdfJs } from './lib/pdf.js';

serve(new Service({ pdfjs: loadPdfJs }), self as unknown as Parameters<typeof serve>[1]);
