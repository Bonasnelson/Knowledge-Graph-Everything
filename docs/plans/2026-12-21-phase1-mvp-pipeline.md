# Plan: Phase 1 MVP pipeline
Spec: docs/specs/2026-12-21-phase1-mvp-pipeline.md
Architecture: docs/architecture/technical-architecture.md

Rules for every task: tests build secrets and hostile names at run time in a temp dir (never committed); run tests by explicit file path; commit and push after each task.

- [x] 1. Scaffold: package.json, tsconfig, vitest (passWithNoTests), `.gitignore` additions (`.kg/`, `*.db`), CI later.
  Files: package.json, tsconfig.json, vitest.config.ts, .gitignore
  Test: none: config
  Verify: `npm test` -> exits 0
  Done: `npm test` exit 0 (no tests), `npm run typecheck` exit 0, 2026-12-21
- [x] 2. Types and contracts: entity kinds, relationship table with weights, confidence, id builder (encode, NFC, `~n`), config schema with limits, `GraphStore` and `ExportAdapter` interfaces, `redact()`, safe-print.
  Files: src/schema.ts, src/ids.ts, src/config.ts, src/redact.ts, src/contracts.ts, test/config.test.ts, test/schema.test.ts, test/ids.test.ts, test/redact.test.ts
  Test: weights equal the architecture table; ids deterministic, encode/decode round trip, distinct inputs distinct ids; redact removes AKIA/ghp_/sk-/JWT/URL userinfo built at run time
  Verify: `npx vitest run test/schema.test.ts test/ids.test.ts test/redact.test.ts` -> passed
  Done: 24 tests pass in 4 files (schema, ids, redact, config); typecheck exit 0, 2026-12-21
- [x] 3. Scanner: deny-list, `.gitignore`, no symlinks/junctions, realpath containment, limits, binary sniff, hash, language, skipped/unsupported report, `.kg` excluded.
  Files: src/scan.ts, test/scan.test.ts
  Test: secret files never opened; symlink to outside not followed; oversize and binary skipped with reason; repo config cannot remove the deny-list
  Verify: `npx vitest run test/scan.test.ts` -> passed
  Done: 11 scan tests pass (35 total in 5 files), typecheck exit 0, 2026-12-21. Added deps: picomatch, ignore.
- [x] 4. TS/JS extractor (a): file/class/interface/function/method/type/enum/exported variable entities, ranges, `contains`, extends, implements; syntax error tolerated; iterative walk.
  Files: src/extract/ts-entities.ts, test/ts-entities.test.ts
  Test: each kind with line range; overloads merge; duplicates `~2`; broken file recorded, run continues; deeply nested expression does not crash
  Verify: `npx vitest run test/ts-entities.test.ts` -> passed
  Done: 16 tests pass (51 total expected), typecheck exit 0, 2026-12-21. `contains` edges are not emitted here: each entity carries `metadata.parentId` and task 7 (resolve) materialises them. extends/implements leave as raw refs for resolve.
- [x] 5. TS/JS extractor (b): imports and exports of every form into raw refs, plus calls (resolvable only), with specifiers and evidence.
  Files: src/extract/ts-imports.ts, test/ts-imports.test.ts
  Test: value 0.9; `import type` 0.1; mixed gives two edges with correct specifiers; `import { type A }` alone is type-only; `export type {} from`; side-effect; require; dynamic
  Verify: `npx vitest run test/ts-imports.test.ts` -> passed
  Done: 12 tests pass (63 total), typecheck exit 0, 2026-12-21. Entry point is `extractTypeScript` (src/extract/typescript.ts): one parse, then entities, heritage, imports and calls. Type-only vs value split is syntactic.
- [x] 6. Markdown, JSON, YAML extractors.
  Files: src/extract/{markdown,json,yaml}.ts, tests
  Test: sections and duplicate heading slugs; relative-link and unique-name references; package.json deps; `__proto__` keys safe; values never stored; YAML alias bomb refused
  Verify: `npx vitest run test/markdown.test.ts test/json.test.ts test/yaml.test.ts` -> passed
  Done: 20 tests pass (83 total), typecheck exit 0, 2026-12-21. `extractFile` routes by language. YAML aliases are never expanded (no toJS), so the bomb test checks speed and a single file entity. `depends-on` refs are sourced from the package.json file entity; task 7 rewrites the root one to the project. Setext headings are not read.
- [x] 7. Resolve and validate: module resolution, external modules, unresolved table, duplicate and dangling checks, orphans, invalid types.
  Files: src/resolve.ts, src/validate.ts, tests
  Test: relative and tsconfig-paths resolution; out-of-root target becomes external; unresolved never an edge; delete B and add C scenarios
  Verify: `npx vitest run test/resolve.test.ts test/validate.test.ts` -> passed
  Done: 29 tests pass (20 resolve, 9 validate; 115 total), typecheck exit 0, 2026-12-21. `deriveResolverConfig` distils tsconfig and package.json into small JSON (store it in meta in task 8); `resolveGraph` is pure. Delete/add scenarios belong to task 8 (update vs rebuild). Limits: `import {a} from x; export {a}` is not followed as a re-export; inherited `this.m()` calls are dropped; code-name references with no match are dropped and counted, ambiguous ones go to unresolved.
- [x] 8. Store and build/update: agentdb SQLite store, raw store, one transaction, temp-and-rename, lock, schema version, move aliases, full rebuild, run history.
  Files: src/store.ts, src/build.ts, tests
  Test: two builds identical; update equals full rebuild; move, delete, edit; empty repo; crash injection keeps old DB; second run blocked; raw DB bytes contain no planted secret
  Verify: `npx vitest run test/store.test.ts test/build.test.ts` -> passed
  Done: 12 store + 15 build tests pass on native better-sqlite3, and the same 27 pass on sql.js (`npm run test:sqljs`); 142 total, typecheck exit 0, 2026-12-21. Deviation: one SQLite transaction replaces temp-and-rename (a crash or validation error rolls back, so the old graph survives; the crash test proves it). `buildGraph` re-extracts everything, `updateGraph` only changed files; both rerun resolution on all raw records. Moves are detected within one run by equal content hash; aliases follow chained moves. Files past `maxFiles` are neither added nor deleted and the report says `truncated`.
- [x] 9. Analysis: runtime and type graphs, cycles (SCC, self-loops), impact, neighbours, hubs.
  Files: src/analysis.ts, test/analysis.test.ts
  Test: regression: type-only cycle gives zero runtime cycles, real cycle found, contains ignored, impact excludes type-only
  Verify: `npx vitest run test/analysis.test.ts` -> passed
  Done: 17 tests pass (159 total), typecheck exit 0, 2026-12-21. `cycles` (iterative Tarjan, file level, symbol edges lifted onto files, scopes runtime/type/all, dynamic imports off by default), `impact` (reverse walk over runtime edges, type edges opt-in, aliases, min confidence), `hubs` (distinct neighbours). Neighbours stay in the store (`neighbors`, alias-aware), so analysis does not duplicate it.
- [x] 10. Exports (a): shared safe-writer (slug, containment, manifest, atomic write) and JSON and JSONL adapters.
  Files: src/export/{writer,json}.ts, tests
  Test: hostile names; path escape refused; non-manifest file untouched; sorted output identical across runs; parsed back equals graph
  Verify: `npx vitest run test/export-json.test.ts test/writer.test.ts` -> passed
  Done: 33 tests pass (25 writer, 8 json/jsonl; 192 total), typecheck exit 0, 2026-12-21. The writer allows only `[A-Za-z0-9._-]` path segments, refuses links and reserved Windows names, writes via temp file and rename, records sha256 per file in `.kg-export`, never overwrites or deletes a file it did not generate or that was edited since, and `--force` only permits a non-empty folder. The slugger found a real bug while testing: `con.txt-<hash>` is still the CON device on Windows, so reserved prefixes get an `f-` prefix. JSON files carry `schemaVersion` and an untrusted-text notice; JSONL escapes U+2028/2029.
- [x] 11. Exports (b): Neo4j Cypher and CSV.
  Files: src/export/neo4j.ts, test/export-neo4j.test.ts
  Test: hostile values round-trip through a statement tokenizer and a CSV parser; only allowlisted labels/types; no DELETE/DROP; loss notes present
  Verify: `npx vitest run test/export-neo4j.test.ts` -> passed
  Done: 10 tests pass (202 total), typecheck exit 0, 2026-12-21. Two adapters, `neo4j-cypher` (`graph.cypher`, one statement per line, `CREATE CONSTRAINT IF NOT EXISTS` and `MERGE` only) and `neo4j-csv` (`nodes.csv`, `relationships.csv` in neo4j-admin import layout, RFC 4180 with CRLF, `--safe-csv` guard). Labels and types come from fixed tables. A mutation check (stop escaping `'`) made two tests fail. NOT verified: no Neo4j is installed here, so neither output has been imported into a database; tests use a small tokenizer and CSV reader. Shared helpers moved to `src/export/common.ts`.
- [x] 12. Exports (c): Obsidian vault.
  Done: 9 tests pass (211 total), typecheck exit 0, 2026-12-21. Notes only for project, directories, files and external modules; symbols are listed inside their file note. Frontmatter is built with the `yaml` package; names are escaped, descriptions fenced with a longer fence, wikilinks point only to notes that exist. A mutation check (narrow the escape set) made a test fail. `makeSlugger` now takes `(name, key)`. NOT verified: output was never opened in real Obsidian; tests use their own frontmatter and link parsers.
  Files: src/export/obsidian.ts, test/export-obsidian.test.ts
  Test: frontmatter re-parses to input; wikilinks resolve to existing notes; hostile fence/`]]`/Templater text inert; user-edited note skipped and reported; stale cleanup only for manifest files
  Verify: `npx vitest run test/export-obsidian.test.ts` -> passed
- [x] 13. CLI, library index, report, config file loading.
  Done: 16 CLI tests pass (230 total; 28 on sql.js), typecheck exit 0, 2026-12-21. Commands: build, update, analyze cycles|impact|neighbors|hubs, export <format>, report; `--json` on all; `kg.config.json` in the project root is read as untrusted (64 KiB, regular file, limits can only be lowered); analyze cycles exits 2 when it finds cycles; read commands never create a database. Running the built CLI on this repo found 3 real bugs that the fixture tests had missed (external modules carrying the first importer's path, recursion reported as a cycle, build on a missing folder), fixed with regression tests in the previous commit. Independent check: a regex script over src/ finds 29 files, 65 relative value imports and 0 cycles, which matches the tool. Not verified: the `kg` bin through `npm link` or `npx`.
  Files: src/cli.ts, src/index.ts, src/report.ts, test/cli.test.ts
  Test: end-to-end on a temp fixture: build, update, analyze cycles (exit 2), export; `--json` output parses; terminal control characters stripped
  Verify: `npm run build && npx vitest run test/cli.test.ts` -> passed
- [x] 14. Docs, CI and real-repo run: README, docs/usage.md, SECURITY.md, CI (Windows and Linux), run on this repo and one pinned public TS repo, record counts and the independent check.
  Files: README.md, docs/usage.md, docs/validation.md, .github/workflows/ci.yml
  Test: none: docs; the run is recorded in docs/validation.md
  Verify: `npm run build && npm test && node dist/cli.js build .` -> counts printed
  Done: 2026-12-21. README, docs/usage.md, SECURITY.md, docs/validation.md and .github/workflows/ci.yml written (Windows and Linux, Node 20 and 22, plus a Linux job with the network namespace removed). Real-repo run: sindresorhus/ky at 1feef4d, 588 entities and 1,127 relationships, all 340 import edges checked against the source with 0 problems, recall 185 of 185 real file pairs. CI run 50966098197 passed all 5 jobs, including the no-network job. NOT verified: Neo4j and Obsidian imports; `npm link`/`npx`.

## Review focus
- Empty repo, no TS files -> clean report; task 8.
- Syntax error in one file -> recorded, others processed; task 4.
- Same name in two files, overloads, duplicate heading slugs -> distinct stable ids; tasks 2, 4, 6.
- Symlink loop, huge file, binary named `.ts` -> skipped with reason; task 3.
- Windows paths and case-colliding names -> forward-slash ids, collision warning; tasks 2, 10.
