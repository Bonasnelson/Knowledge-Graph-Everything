# Phase 1: MVP pipeline
Goal: developers and agents get an accurate, evidence-backed code graph of a TS/JS + docs repo, stored locally and exportable to Obsidian, Neo4j and JSON.
Non-goals: other languages, other export formats, MCP, semantic search, UI, a type checker pass.
Approach: per-file parse-only extraction into a raw store; global resolve and validate on every run (only parsing is incremental); derived graph in AgentDB's SQLite behind `GraphStore`. Alternative, incremental re-resolution of edges, rejected: it leaves dangling or stale edges after deletes and adds.
Files and interfaces, schema, relationship table, ids, tables, security rules, CLI and export contracts: [technical-architecture.md](../architecture/technical-architecture.md). Weights are those table values; confidence is separate.
Risks: false runtime edges (type-only) kept apart in every query; secrets in the graph (deny-list, redaction); hostile text in exports (escaping, containment); crash mid-update (one transaction, temp-and-rename); heavy install (decision 5).
Assumptions (my call, in decisions): file-level import edges with specifiers in metadata; `calls` only for same-file or directly imported targets; Markdown references by relative link, wikilink or a backtick name with exactly one match; a value import of an interface is syntactically `imports`.
Acceptance criteria:
- [ ] Value, `import type`, mixed, `export type {} from`, side-effect, `require` and dynamic imports give the right edge type, weight, direction and line.
- [ ] A cycle through type-only imports is not a runtime cycle; a real value-import cycle is; contains edges never count.
- [ ] Two builds on unchanged files give identical ids, counts and sorted exports; `update` re-parses only changed files and gives the same graph as a full rebuild.
- [ ] Delete B (imported by unchanged A): A's edge becomes unresolved, not dangling. Add C that an unresolved import now matches: resolved without touching A. One unique hash match moves a file with an alias; identical empty files are not treated as moves.
- [ ] Every entity and edge has file, line and bounded redacted evidence; unresolved references are listed, never confirmed edges.
- [ ] Secrets created at test time (a `.env`, a key file, a token in a `.ts` string, `.md`, `.yaml`, `package.json`, a file name) never appear in the raw DB bytes or any export; symlinks are not followed; the deny-list cannot be overridden by a repo config.
- [ ] JSON, JSONL, Cypher (statement tokenizer), CSV (parser) and Obsidian (frontmatter and wikilinks) outputs re-parse in tests and survive hostile names; paths stay inside `--out`; user-edited generated notes and non-manifest files are untouched.
- [ ] Unsupported and skipped files are reported with a reason; a syntax error in one file does not stop the run.
- [ ] A crash between delete and insert leaves the previous DB intact; a second concurrent run fails fast.
- [ ] A pinned mid-size public TS repo builds; counts are reported and 20 sampled runtime edges plus its cycle result are checked against an independent tool or by hand.
