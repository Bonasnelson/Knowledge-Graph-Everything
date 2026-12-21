import { defineConfig } from 'vitest/config';

// Same store and build tests, but with AgentDB forced onto its sql.js fallback (what runs when better-sqlite3 is missing).
export default defineConfig({
  test: {
    include: ['test/store.test.ts', 'test/build.test.ts'],
    testTimeout: 60000,
    passWithNoTests: true,
    env: { AGENTDB_FORCE_SQLJS: '1' },
  },
});
