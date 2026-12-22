/// <reference types="vite/client" />

declare module 'pdfjs-dist/build/pdf.mjs' {
  export const GlobalWorkerOptions: { workerSrc: string };
  export function getDocument(source: Record<string, unknown>): unknown;
}
declare module 'pdfjs-dist/build/pdf.worker.min.mjs?url' {
  const url: string;
  export default url;
}

/** True only in the desktop build (`vite build --mode desktop`); the web bundle never includes the desktop code. */
declare const __DESKTOP__: boolean;
