# Plan: Phase 1 MVP pipeline
Spec: docs/specs/2026-12-21-phase1-mvp-pipeline.md

- [ ] 1. Scaffold: package.json (ESM, bin `kg`), tsconfig, vitest, MIT LICENSE kept, README stub.
  Files: package.json, tsconfig.json, vitest.config.ts, src/index.ts
  Test: none: config
  Verify: `npm test` -> runs, 0 tests ok
- [ ] 2. Schema, weights, stable ids.
  Files: src/schema.ts, test/schema.test.ts
  Test: weights table equals the brief; id builder is deterministic and path-normalised
  Verify: `npx vitest run schema` -> passed
- [ ] 3. Scanner: globs, default excludes, secret-file skip, sha256, language by extension, unsupported list.
  Files: src/scan/scan.ts, test/scan.test.ts, test/fixtures/scan/
  Test: `.env`, `*.pem`, node_modules never listed or opened; unsupported file reported
  Verify: `npx vitest run scan` -> passed
- [ ] 4. TS/JS extractor: file, class, interface, function, method, enum, type, variable entities; imports (value, type-only, mixed, require, re-export); extends, implements, calls (resolved only); line and evidence.
  Files: src/extract/ts.ts, test/ts.test.ts, test/fixtures/ts-imports/
  Test: value -> imports 0.9; `import type` -> type-depends-on 0.1; mixed gives two edges with the right source names
  Verify: `npx vitest run ts` -> passed
- [ ] 5. Markdown, JSON (package.json deps), YAML extractors with `references`.
  Files: src/extract/{markdown,json,yaml}.ts, tests
  Test: heading entities; wikilink and backtick reference to a known entity resolves, unknown stays unresolved; secret-looking config values not stored
  Verify: `npx vitest run markdown json yaml` -> passed
- [ ] 6. Resolve and validate: module resolution, duplicates, dangling edges, invalid types, orphans, unresolved list.
  Files: src/graph/resolve.ts, src/graph/validate.ts, tests
  Test: duplicate id rejected; edge to missing entity reported; unresolved never becomes a confirmed edge
  Verify: `npx vitest run graph` -> passed
- [ ] 7. Store on AgentDB SQLite and incremental update (hash skip, changed, deleted, moved alias, history, full rebuild).
  Files: src/store/*.ts, src/build.ts, tests
  Test: two builds identical; edit, delete, move cases; persistence after reopen
  Verify: `npx vitest run store build` -> passed
- [ ] 8. Analysis: runtime graph (imports only), type graph, cycles, impact, neighbours, hubs.
  Files: src/analysis/*.ts, tests
  Test: regression, type-only cycle gives zero runtime cycles; real cycle found; impact excludes type-only
  Verify: `npx vitest run analysis` -> passed
- [ ] 9. Exports: JSON, JSONL, Neo4j (Cypher, CSV), Obsidian, adapter interface.
  Files: src/export/*.ts, tests
  Test: re-parse every output; wikilinks resolve; user note kept; loss notes present
  Verify: `npx vitest run export` -> passed
- [ ] 10. CLI, config, report, docs; run on this repo.
  Files: src/cli.ts, kg.config.yaml, README.md, docs/usage.md
  Test: CLI end to end on a fixture in a temp dir
  Verify: `npm run build && npm test && node dist/cli.js build .` -> counts printed

## Review focus
- Empty repo or no TS files -> clean report, no crash; tested in task 7.
- File with a syntax error -> recorded, other files still processed; task 4.
- Same name in two files -> two distinct ids; task 2.
- Symlink loop or huge file -> skipped with a note; task 3.
- Windows paths -> ids use forward slashes; task 2.
