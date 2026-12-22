# Phase 3: Python extractor, MCP server, search

Scope from `docs/planning/implementation-roadmap.md`: more languages and agent access. The user asked for no questions and a push after each big change; the choices below are the recommendations, recorded in `docs/decisions.md` (8).

## Design
- **Python parser:** tree-sitter through WebAssembly (`web-tree-sitter` plus `tree-sitter-python`, which ships `tree-sitter-python.wasm`, 458 KB). Offline, no Python install needed. `Parser.init()` is async, so `build` awaits an `initPython()` once when a Python file is present; the extractor itself stays synchronous.
- **Python model:** entities file, class, function, method, variable; same id scheme. `imports` for `import a.b`, `from a import b`, relative forms. Imports inside `if TYPE_CHECKING:` are `type-depends-on`, never `imports`; a mixed block gives both edges. `extends` from class bases. Star imports and unresolvable names go to `unresolved`. Standard-library names come from a fixed table and become `external-module:<top-level>`.
- **Resolution:** a separate Python resolver in `resolve.ts`, chosen by the importing file's language, so TypeScript behaviour is unchanged. Proven by comparing this repo's graph before and after.
- **MCP server:** `kg mcp [root]`, stdio, read-only tools (`search`, `get_entity`, `neighbors`, `impact`, `cycles`, `hubs`, `layers`, `report`) that call the existing analysis functions. Arguments validated with zod, results capped, no write or build tools.
- **Search:** `kg search` is deterministic lexical ranking (no network). `--semantic` and `kg embed` use agentdb's embedding service and refuse to run when it has fallen back to its mock vectors.

## Tasks
- [ ] 21. Spike: grammar loads and parses under Node (see `docs/discovery/research.md` section 5).
- [ ] 22. `.py` scanning and `src/extract/python.ts` (entities and imports, TYPE_CHECKING split).
- [ ] 23. Python module resolution in `resolve.ts`, standard-library table, mixed repo fixture.
- [ ] 24. Real Python repo check with an independent import count; TS output unchanged.
- [ ] 25. Lexical search: `src/search.ts`, `kg search`.
- [ ] 26. MCP server: `src/mcp.ts`, `kg mcp`.
- [ ] 27. Embeddings table, `kg embed`, `kg search --semantic`.
- [ ] 28. Docs, validation record, vault note.
