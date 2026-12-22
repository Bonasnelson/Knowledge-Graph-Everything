Status: Phase 1 built and tested (plan tasks 1-14 done, 2026-12-21). See docs/validation.md for what was and was not verified. Next: Neo4j and Obsidian checks, npm release decisions, Phase 2 formats.

# Knowledge Graph Everything: project vision

## Description
An open-source tool that scans a codebase (source code, documentation, configuration) and builds one accurate, canonical knowledge graph of its entities and relationships, with source provenance. The graph is stored in AgentDB and exported through independent adapters to Neo4j, Obsidian and standard graph interchange formats.

## Problem
Understanding a codebase's structure, dependencies and change impact means many manual searches. Both people and AI agents run into this. Existing code-graph tools often merge TypeScript type-only imports into runtime dependencies, which produces false cycles and false impact. Each tool also tends to lock its graph into a single destination.

## Objectives
- Extract entities and relationships with evidence (file, line, confidence) and never invent them.
- Keep runtime (`imports`) and compile-time (`type-depends-on`) dependencies separate in every stage.
- Update incrementally and idempotently.
- Build one graph and export it to many destinations, with documented losses per format.

## Why build rather than buy
To be confirmed by research before Gate 3. Overlapping tools exist (Graphify and others). This project only justifies itself if it adds exact type-only handling, full provenance and validated multi-format export.

## Audience
- **AI coding agents:** query callers, impact and cycles instead of reading many files.
- **The maintainer and developers:** understand an unfamiliar repo, browse it in Obsidian, analyse it in Neo4j.
- **Graph-tool users:** need a codebase graph in their own platform (Neo4j, Gephi, RDF stores).

## Distribution
An npm package: a CLI (`npx <name> build ./repo`) plus a TypeScript library. Licence: MIT.

## Success measures
| Measure | How measured | Target |
|---|---|---|
| Correctness on fixtures | Automated tests on handmade fixture repos (value, type-only and mixed imports, cycles, moves, deletes) | All pass, and no type-only edge appears in runtime cycles |
| Real-world run | One mid-size public TS repository | Counts reported; Neo4j import and Obsidian vault checked by hand; time recorded (target unknown until first measurement) |
| Idempotence | Running twice on an unchanged repo | Zero new or changed records |
| Export validity | Each MVP export checked with its destination's parser or import tool | All pass |

## MVP direction (to be confirmed at Gate 2)
TS/JS (TypeScript compiler API) + Markdown/JSON/YAML → validation → AgentDB → JSON, Obsidian and Neo4j exports, plus incremental updates. Python, the other languages and the other formats come in later phases.

## Assumptions
| Assumption | If wrong | How to check |
|---|---|---|
| ruvnet's `agentdb` (npm) can store and query a property graph well enough | Storage design changes; fall back to graph tables in its SQLite, or plain SQLite behind a storage interface | Research its current version and APIs before Gate 3 |
| The TypeScript compiler API resolves imports and type-only forms exactly | Relationship accuracy drops | Spike on fixtures |
| There is demand beyond the maintainer | Lower priority for packaging and docs | Check similar projects' adoption |

## Risks
| Risk | Effect | Mitigation |
|---|---|---|
| AgentDB is vector/memory-focused, not a graph store | Weak traversal queries | Storage interface; verify before Gate 3 |
| Scope (more than 10 languages, about 12 formats) | Never finishes | Strict MVP; one adapter interface |
| Reading arbitrary repos exposes secrets | Leak into the graph or its exports | Never read `.env`, keys or secrets; security goldfish review |

## Open questions
- Is an MCP server for agent queries worth adding in V1? (suggestion, not in scope)
- Package name on npm.

## Ideas rejected
- Python package: agentdb and the TS compiler API are in the npm ecosystem.
- Multi-language tree-sitter in the MVP: broader coverage, but less exact on type-only imports.
