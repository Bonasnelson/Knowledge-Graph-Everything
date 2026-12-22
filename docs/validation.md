# Validation record

What was checked, how, and what was not. All numbers below come from runs on 2026-12-21.

## Automated tests

`npm test`: 289 tests in 26 files, all passing. `npm run test:sqljs` runs the store and build tests on the pure-JS SQLite fallback: 28 passing. `npm run typecheck` exits 0. Tests use handmade fixture repositories with hand-written expected values: value, type-only and mixed imports, cycles, moves, deletes, crash recovery, hostile names and text in every export format.

## Run on this repository

`kg build .` at the end of task 13 (before these docs existed): 90 files, 579 entities, 1,093 relationships, 6 unresolved references; with the docs, 95 files, 604 entities, 1,128 relationships, 9 unresolved. `kg analyze cycles`: none both times. Known gap: a Markdown link to a folder (`docs/`) is left unresolved, not resolved to the folder entity.

Independent check: a separate regex script (not using this project's code) over `src/` finds 29 files and 65 relative value-import edges and reports 0 cycles, matching the tool.

The first run on this repository, before any fix, reported a 21-file cycle and two one-file cycles that did not exist. Causes: external modules carried the path of their first importer, and a recursive function counted as a cycle. Both are fixed with regression tests. The fixture tests had not caught them.

## Run on a public TypeScript repository

[sindresorhus/ky](https://github.com/sindresorhus/ky) at commit `1feef4d0774c3704a5bf1e36f3c9f4e10367b72a` (shallow clone; its dependencies were not installed and none of its code was run).

`kg build`: 108 files seen, 8 skipped without reading (including `.npmrc`, by the secret deny-list), 588 entities, 1,127 relationships, 4 unresolved references, no cycles, 1.4 s.

Checked against the source by a separate script:

- **Precision.** All 340 `imports` and `type-depends-on` edges: the recorded evidence text is on the recorded line of the source file, and the module specifier resolves to the recorded target file. 0 problems. All 53 statements of the form `import type` or `export type` became `type-depends-on`, none became a runtime `imports`.
- **Recall.** A regex scan finds 186 relative file-to-file pairs; the graph has 185. The one difference is `// export {NonError} from './errors/NonError.js';` in `source/index.ts`, a commented-out line the script matched and the tool correctly ignored. So all 185 real pairs are in the graph, and nothing extra.
- **Sample.** 20 evenly spaced `imports` edges were printed as `file:line -> target | statement` and read; each target is the file the statement names. This repeats part of the automated check above; it adds no new evidence.

This checks file-level imports and type-only separation. It does not check `calls` edges (confidence 0.6, heuristic) or Markdown references on a real repository.

## CI

GitHub Actions run 50966098197 on commit `8088239`: all five jobs passed. `test` on ubuntu and windows with Node 20 and 22 (typecheck, `npm test`, `npm run test:sqljs`, build, then `kg build .`, `kg analyze cycles` and `kg report` on this repository). `offline` on ubuntu ran `build`, `update`, `export json` and `export obsidian` under `unshare -n` (no network interface) and succeeded, so those commands need no network.

## Phase 2 formats

Each format is parsed back by an independent library in the tests (dev dependencies only), and its test file was checked by breaking the exporter on purpose and seeing the tests fail.

| Format | Parsed by | Real run on this repository |
|---|---|---|
| GraphML, GEXF | `@xmldom/xmldom`, failing on any warning or error | 646 nodes and 1,219 edges in both files, no parser messages |
| DOT | Graphviz through `@viz-js/viz` (laid out, JSON read back) | 122 files, 277 edges |
| Mermaid | `mermaid.parse`, plus a strict line grammar because the public API returns no structure | parsed as a flowchart |
| Turtle, JSON-LD | `n3`, and `jsonld` expanded to N-Quads then read by `n3` | 21,908 triples in each, the sets are equal |
| GraphSON | JSON per line; outgoing and incoming edges checked against each other | 720 vertices, 1,391 edges each way |

Hostile text (markup, quotes, Cypher, line separators, NUL, an unpaired surrogate) is part of every test graph. Characters a format cannot hold are replaced and counted in the export notes.

## Layer rules

`kg analyze layers` was run on this repository with a temporary `kg.config.json` (core, extract, export, analysis and app layers; the file was deleted afterwards). It reported 7 violations: each extractor imports the type `ScanFile` from `src/scan.ts`. A `grep` for `scan.js` in `src/extract/` finds the same 7 files and line numbers. Unit tests cover first-match, dot-folders, lifted symbol edges, type-only edges and every rejected setting.

## Not verified

- Neo4j has not been installed here: the Cypher and CSV exports were never imported into a database. Tests parse the output with their own tokenizer and CSV reader.
- The Obsidian vault was never opened in Obsidian. Tests re-parse frontmatter and check every wikilink points to a note that exists.
- The `kg` command through `npm link` or `npx`; only `node dist/cli.js` was run.
- Behaviour on repositories over about 1,000 files, and on macOS.
- GraphML and GEXF were not opened in Gephi, yEd or another tool; DOT and Mermaid were laid out or parsed but a Mermaid diagram was not rendered; Turtle, JSON-LD and GraphSON were not loaded into a triple store or TinkerPop.
- The native `better-sqlite3` was used on this Windows machine; the sql.js fallback is covered by tests only.
