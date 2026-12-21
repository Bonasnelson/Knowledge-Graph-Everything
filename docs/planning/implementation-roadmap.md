# Roadmap

1. **Phase 1, MVP pipeline:** scan, extract (TS/JS, Markdown, JSON, YAML), validate, store (AgentDB SQLite), incremental update, analysis, exports (JSON, JSONL, Obsidian, Neo4j), CLI, docs, first npm-ready package. Riskiest unknown: exact import resolution and stable ids across moves. Try at the end: build this repo's own graph and a public TS repo.
2. **Phase 2, more exports and views:** GraphML, GEXF, DOT, Mermaid, RDF/Turtle, JSON-LD, GraphSON; module, neighbourhood and cycle diagrams; layer rules. Risk: format validity. Each one is parsed by a real parser in tests.
3. **Phase 3, more languages and agent access:** Python extractor, MCP server, semantic search.

Detailed tasks for each phase live in `docs/plans/`.
