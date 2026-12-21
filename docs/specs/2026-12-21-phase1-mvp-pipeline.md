# Phase 1: MVP pipeline
Goal: developers and agents get an accurate, evidence-backed code graph of a TS/JS + docs repo, stored locally and exportable to Obsidian, Neo4j and JSON.
Non-goals: other languages, other export formats, MCP, semantic search, UI.
Approach: TypeScript ESM package; modules scanner, extract, graph (schema, ids, validate), store, analysis, export, cli. Storage is `createDatabase` from `agentdb` behind a `GraphStore` interface (decision 1). Alternative, a native graph DB, rejected: not a dependency of agentdb, unverified here.
Files and interfaces: `src/schema.ts` (Entity, Relationship, weights, ids `kind:path#qualified`); `src/scan/`; `src/extract/{ts,markdown,json,yaml}.ts`; `src/graph/{resolve,validate}.ts`; `src/store/` (tables entities, relationships, files, runs, aliases); `src/analysis/`; `src/export/{json,jsonl,obsidian,neo4j}.ts` each implementing `ExportAdapter {export, validate, getSupportedFeatures, getFormatMetadata}`; `src/cli.ts`; `kg.config.yaml`.
Risks: false runtime edges (type-only) -> two edge types kept apart in every query; secrets in the graph -> secret files skipped by name and never opened, config values never stored; overwriting user notes -> Obsidian export writes only files carrying a generated marker; one bad file -> recorded, run continues.
Assumptions (my call): ids are `kind:relpath#qualified`, moves tracked by an alias table; `calls` only for statically resolvable targets, others recorded as unresolved with lower confidence; Markdown references match entity names in backticks and wikilinks only.
Acceptance criteria:
- [ ] Value, `import type` and mixed imports give `imports` 0.9 and `type-depends-on` 0.1 edges with correct direction and line.
- [ ] A cycle through type-only imports is not a runtime cycle; a real value-import cycle is.
- [ ] Two builds on unchanged files give identical ids and counts; edit, delete and move are applied by `update` without duplicates.
- [ ] A `.env` file and its value never reach the DB or exports.
- [ ] JSON, JSONL, Cypher, CSV and Obsidian outputs re-parse in tests; existing user notes are untouched.
- [ ] Unsupported files are reported, not guessed.
