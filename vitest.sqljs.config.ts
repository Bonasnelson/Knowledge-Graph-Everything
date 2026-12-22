import { defineConfig } from 'vitest/config';

// Same store and build tests, but with the opener forced onto its sql.js fallback (what runs when better-sqlite3 is missing).
export default defineConfig({
  test: {
    include: ['test/store.test.ts', 'test/build.test.ts'],
    testTimeout: 60000,
    passWithNoTests: true,
    env: { KG_FORCE_SQLJS: '1' },
  },
});
