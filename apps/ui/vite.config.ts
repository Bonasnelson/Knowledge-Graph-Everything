import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

// The pipeline lives in ../../src/core and is imported straight from source, so the page, the worker and the
// CLI run the same code. Nothing here may reach a Node built-in (test/core-portable.test.ts guards the core).
export default defineConfig({
  base: './',
  plugins: [svelte()],
  worker: { format: 'es' },
  server: { fs: { allow: ['../..'] } },
  build: { target: 'es2022', chunkSizeWarningLimit: 6000 },
  test: { include: ['test/**/*.test.ts'], testTimeout: 30000, passWithNoTests: true },
});
