import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import type { Plugin } from 'vite';

// The built page may talk only to itself and to the model service, and may not run inline script.
// Added at build time only: the dev server needs inline script and a websocket for hot reload.
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self' https://api.anthropic.com",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');
const csp = (): Plugin => ({
  name: 'csp',
  apply: 'build',
  transformIndexHtml: () => [{ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: CSP }, injectTo: 'head-prepend' }],
});

// The pipeline lives in ../../src/core and is imported straight from source, so the page, the worker and the
// CLI run the same code. Nothing here may reach a Node built-in (test/core-portable.test.ts guards the core).
export default defineConfig({
  base: './',
  plugins: [svelte(), csp()],
  worker: { format: 'es' },
  server: { fs: { allow: ['../..'] } },
  build: { target: 'es2022', chunkSizeWarningLimit: 6000 },
  test: { include: ['test/**/*.test.ts'], testTimeout: 30000, passWithNoTests: true },
});
