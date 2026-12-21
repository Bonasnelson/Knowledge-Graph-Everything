# PRD: Knowledge Graph Everything

Vision and success measures: [project-vision.md](../discovery/project-vision.md). Decisions: [decisions.md](../decisions.md).

## Users
- **Developer or agent (CLI):** runs `build`, `update`, `analyze`, `export` on a repo.
- **Library user:** imports the same functions from TypeScript.
No accounts, no network, no server. Everything runs locally on the scanned repo.

## Journeys
1. `kg build ./repo` -> graph stored in `./repo/.kg/graph.db` and a report is printed.
2. Edit files, `kg update ./repo` -> only changed files are re-read.
3. `kg analyze cycles|impact <file>|neighbors <id>` -> evidence-based answers.
4. `kg export obsidian|neo4j|json|jsonl --out <dir>` -> files for the destination.

## Features
**MVP (Phase 1):** scanner with default excludes and secret-file skipping; TS/JS extractor (TypeScript compiler API); Markdown, JSON and YAML extractors; relationship types and weights from the brief; validation; AgentDB-backed store; incremental update with moves and deletes; runtime cycle detection and impact analysis (type-only edges excluded); exports JSON, JSONL, Obsidian, Neo4j (Cypher and CSV); CLI; config file; docs.
**V1 (Phase 2):** exports GraphML, GEXF, DOT, Mermaid, RDF/Turtle, JSON-LD, GraphSON; visualisation outputs (module graph, neighbourhood, cycles); layer rules; unsupported-file report.
**V2:** Python and one more language; MCP server for agent queries; semantic search via AgentDB vectors.
**Future:** other languages, RuVector graph backend, more adapters.
**Not built:** hosted service, a UI, editing source files, reading `.env` or key files.

## MVP acceptance criteria
- A fixture with `import type { A }` and `import { type A, B }` yields `type-depends-on` (0.1) for A and `imports` (0.9) for B; a cycle that exists only through type-only imports is **not** reported as a runtime cycle.
- Running `build` twice on unchanged files gives identical entity and relationship counts and ids.
- Changing one file re-reads only that file; deleting a file removes its entities and the relationships whose evidence was in it; moving a file keeps a mapping from old to new ids.
- Every entity and relationship carries file, line and evidence; unresolved references are listed, never turned into confirmed edges.
- `.env*`, key files and `node_modules` are never read; a fixture secret value never appears in the DB or any export.
- Each export is re-read by a real parser in tests (JSON/JSONL parse, Cypher statement and CSV structure check, Obsidian frontmatter and wikilinks resolve to existing notes); Neo4j itself is not available here, so no "imports into Neo4j" claim is made.
- Existing user-written Obsidian notes are not overwritten.

## Testing
Unit tests per extractor and analysis; integration tests on fixture repos (build, update, export); regression test for the type-only cycle; one run on a mid-size public TS repo, counts reported. No UI, so no accessibility tests.

## Non-functional
Node >= 20; 1,000 TS files build in a time to be measured on first run (no target invented); memory and speed trade-offs documented; errors in one file never abort the run.
