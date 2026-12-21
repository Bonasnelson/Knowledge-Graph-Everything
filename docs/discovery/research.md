# Research (2026-12-21)

Everything here was checked on 2026-12-21 with `npm view`, by inspecting the installed package, or by running code. Claims not checked are marked.

## 1. AgentDB (`agentdb` on npm)
- Version 3.10.1, MIT, Node >= 20.9, repo `ruvnet/agentdb`. It describes itself as "agent memory and vector database": HNSW vector search, episodic memory, a *causal* memory graph, reinforcement learning, MCP tools.
- Its core has **no built-in general property-graph API**. `GraphBackend` (nodes, relationships, Cypher, traversal) is declared as *optional*, "available when `@ruvector/graph-node` is installed". Correction (checked after a real `npm install`, found by the Fit review): `@ruvector/graph-node ^2.1.4`, `better-sqlite3 ^12.8.0` and `hnswlib-node` are agentdb's `optionalDependencies`, and on this Windows machine graph-node and its win32 native binary did install, and better-sqlite3 12.11.1 loaded natively. Not verified: graph-node's real API, persistence and behaviour; a later spike decides whether a graph-backend adapter is worth it.
- The real install is large: 494 packages, about 742 MB, mostly `onnxruntime-node` and `onnxruntime-web` from embedding features (decision 5).
- Its default storage is SQLite, exposed by `createDatabase(file)`, which prefers `better-sqlite3` and falls back to `sql.js` (WASM). Tested: create, write, close, reopen, and the row persisted (sql.js fallback, Windows, Node 22).
- Consequence: "AgentDB as primary storage" is realised as AgentDB's SQLite layer holding our own graph tables (entities, relationships, files, runs), behind a `GraphStore` interface. The optional RuVector graph backend is a later adapter, only if it proves reliable. The README must say this plainly.

## 2. Parser
- `typescript@7.1.2` (npm `latest`) has no `main` entry, only a `tsc` binary, so it cannot be imported as a compiler API. `typescript@5.9.3` is the newest 5.x release and has the JS API. Decision: pin `typescript@~5.9`.
- The TS compiler API exposes `importClause.isTypeOnly` and `ImportSpecifier.isTypeOnly`, which are exactly the needed distinction (value, `import type`, mixed `{ type A, B }`). Not yet run on fixtures; the first spike does that.
- tree-sitter: broader languages but needs per-language grammars and native or WASM builds. Deferred to the multi-language phase.

## 3. Libraries (versions checked)
fast-glob 3.3.3, yaml 2.9.1, vitest 5.1.2, commander 15.1.0, n3 2.13.12 (Turtle/RDF parse for validation), jsonld 9.0.0 (JSON-LD validation), fast-xml-parser 5.12.1 (well-formedness check for GraphML/GEXF), better-sqlite3 13.2.0, sql.js 1.17.0, tsx 4.23.16.

## 4. Existing tools (not yet researched)
Graphify and similar code-graph tools exist; their gaps (type-only handling, provenance, multi-format export) are an unchecked assumption. Neo4j itself is not installed here, so a real Neo4j import test is not possible until it is available; until then Cypher and CSV are checked only for syntax and structure, and that is reported as such.

## What this changed
- Storage: SQLite-on-AgentDB behind an interface (not a native graph DB).
- Parser: TypeScript 5.9 compiler API.
- Neo4j and RDF validation claims must be worded "syntax/structure checked", not "imports into Neo4j", unless an import is actually run.
