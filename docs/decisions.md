# Decisions

## 1. Storage is AgentDB's SQLite layer behind a GraphStore interface (2026-12-21)
**Context:** AgentDB 3.10.1 has no built-in property graph; its graph backend needs the optional `@ruvector/graph-node`.
**Decision:** use `createDatabase` from `agentdb` with our own tables; code against a `GraphStore` interface.
**Consequence:** semantic and similarity search are out of the MVP. A RuVector graph adapter can be added later without touching extraction.
**Status:** accepted. Evidence: `docs/discovery/research.md` section 1.

## 2. Parser is the TypeScript 5.9 compiler API (2026-12-21)
**Context:** `typescript@7` has no importable JS API.
**Decision:** depend on `typescript@~5.9`.
**Consequence:** upgrade to 7 only when a JS API exists.
**Status:** accepted.

## 3. Language and packaging (2026-12-21)
TypeScript on Node >= 20, ESM, published to npm as CLI plus library, MIT. Tests with vitest.

## 4. Approvals taken as recommended (2026-12-21)
The user asked not to be asked questions and to work to the end. Gates 2 to 5 were therefore settled by the recommendation, recorded here so they can be reversed: MVP scope as in the PRD, Neo4j and RDF validated by structure only (no Neo4j here), MCP server left to V1.
