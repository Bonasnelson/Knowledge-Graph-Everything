# Decisions

## 1. Storage is AgentDB's SQLite layer behind a GraphStore interface (2026-12-21)
**Context:** AgentDB 3.10.1's core is a SQLite layer; its property-graph backend comes from the optional `@ruvector/graph-node`, which installed here but whose API and persistence are unverified.
**Decision:** use `createDatabase` from `agentdb` with our own tables; code against a `GraphStore` interface.
**Consequence:** semantic and similarity search are out of the MVP. A RuVector graph adapter can be added later without touching extraction.
**Status:** accepted. Evidence: `docs/discovery/research.md` section 1.

## 2. Parser is the TypeScript 5.9 compiler API (2026-12-21)
**Context:** `typescript@7` has no importable JS API.
**Decision:** depend on `typescript@~5.9`.
**Consequence:** upgrade to 7 only when a JS API exists.
**Status:** accepted.

## 5. agentdb stays a regular dependency despite its size (2026-12-21)
**Context:** installing `agentdb@3.10.1` adds 494 packages and about 742 MB to `node_modules`; `onnxruntime-node` and `onnxruntime-web` (about 425 MB) come from its embedding features, which this project does not use in Phase 1.
**Decision:** keep it as the storage the user asked for, exact-pinned, and code against `GraphStore` so a lightweight SQLite store can replace or accompany it.
**Consequence:** `npx` installs are heavy. Revisit before the first npm release: either a thin store as the default with agentdb optional, or a lighter agentdb entry point if one exists. Network use by its dependencies is not verified; a CI step must run build, update and export with the network blocked.
**Status:** accepted, to be revisited before publishing.

## 6. Raw store plus global resolve (2026-12-21)
Only parsing is incremental. Each file's raw entities and references are stored by hash; resolution and validation rerun over all raw records every build. Rejected: incremental edge re-resolution (stale or dangling edges after deletes and adds). Also settled after the pre-build reviews: weight is a per-type constant and confidence is separate; imports are file-level edges with specifiers in metadata; `calls` have confidence 0.6; dynamic `import()` is flagged and excluded from cycles by default.

## 3. Language and packaging (2026-12-21)
TypeScript on Node >= 20.9 (CI also runs 22), ESM, published to npm as CLI plus library, MIT. Tests with vitest.

## 4. Approvals taken as recommended (2026-12-21)
The user asked not to be asked questions and to work to the end. Gates 2 to 5 were therefore settled by the recommendation, recorded here so they can be reversed: MVP scope as in the PRD, Neo4j and RDF validated by structure only (no Neo4j here), MCP server left to V1.

## 7. Phase 2 goes ahead on the recommendations (2026-12-21)
The user asked for no questions and pushes after each big change. Choices: diagram formats are file-level views, not full graphs; XML ids are hashed; unrepresentable characters are replaced and counted; test parsers are dev-only dependencies; no Mermaid claim beyond what a parser in the tests accepts. Plan: `docs/plans/2026-12-21-phase2-formats.md`.

## 8. Phase 3 goes ahead on the recommendations (2026-12-21)
The user asked for no questions and pushes after each big change. Choices: Python is parsed with tree-sitter compiled to WebAssembly (no Python install, works offline); `TYPE_CHECKING` imports are `type-depends-on`, like TypeScript type-only imports; Python gets its own resolver chosen by the importing file's language; the MCP server is stdio and read-only; search is lexical by default, and embeddings are opt-in and refused when agentdb has fallen back to mock vectors. New dependencies: `web-tree-sitter`, `tree-sitter-python`, `@modelcontextprotocol/sdk`, `zod`. Plan: `docs/plans/2026-12-21-phase3-python-mcp-search.md`.
