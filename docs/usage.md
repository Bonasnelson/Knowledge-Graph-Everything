# Usage

`kg` reads a project folder and keeps one graph of it in `<root>/.kg/graph.db`. Everything else (analysis, exports) reads that stored graph.

Until the package is published, run it from a clone: `npm ci && npm run build`, then `node dist/cli.js <command>`. The installed `kg` command is the same program.

## Commands

| Command | What it does |
|---|---|
| `kg build [root]` | Scan `root` (default `.`) and rebuild the graph from scratch. |
| `kg update [root]` | Re-read only files whose content changed. The result equals a full build. Handles moved and deleted files. |
| `kg analyze cycles` | Import cycles between files. Exit code 2 if any are found. `--scope runtime\|type\|all` (default `runtime`), `--include-dynamic`. |
| `kg analyze impact <entity>` | Everything that depends on a file or symbol, with depth, edge type and confidence. `--include-types`, `--max-depth <n>`. |
| `kg analyze neighbors <entity>` | Directly connected entities. `--direction in\|out\|both`, `--depth <n>`. |
| `kg analyze hubs` | Most connected entities. `--top <n>` (default 10), `--kind <kind>`. |
| `kg export <format> --out <dir>` | Write the graph in another format. `--force`, `--safe-csv`. |
| `kg report` | Counts by kind and relationship type, and a sample of references that could not be resolved. |

Every command except `build` and `update` takes `--root <dir>` (default `.`) or `--db <file>`, and every command takes `--json` for machine-readable output. Read commands never create a database; without one they tell you to run `kg build`.

An `<entity>` is an id such as `file:src/a.ts` or `function:src/a.ts#run`, an id from before a move, or a path relative to the project root.

Exit codes: `0` success, `1` error (bad input, no graph, invalid graph, unsafe output folder), `2` `analyze cycles` found cycles.

## Export formats

| Format | Files | Notes |
|---|---|---|
| `json` | `graph.json` | Entities, relationships and unresolved references. Has `schemaVersion`. |
| `jsonl` | `entities.jsonl`, `relationships.jsonl`, `unresolved.jsonl`, `meta.json` | One record per line, for streaming. |
| `neo4j-cypher` | `graph.cypher` | One statement per line, `MERGE` only, so it can be re-run. Adds and updates; it never deletes stale nodes. |
| `neo4j-csv` | `nodes.csv`, `relationships.csv` | `neo4j-admin import` layout. `--safe-csv` guards against spreadsheet formulas. |
| `obsidian` | `index.md` and notes for the project, folders, files and external modules | Symbols are listed inside their file's note. Links are wikilinks. |

Each run prints what the format could not represent ("Not represented: ..."). Exporting into a folder is safe to repeat: files carry a manifest in `.kg-export`, and a file you edited, or a file the tool did not write, is left alone and reported. `--force` only lets the tool write into a non-empty folder that has no manifest.

## What is extracted

- **TypeScript and JavaScript** (`.ts .tsx .mts .cts .js .jsx .mjs .cjs`): files, classes, interfaces, functions, methods, types, enums and variables, plus imports, `extends`, `implements` and calls.
- **Markdown**: sections, and references from them to files and other sections.
- **JSON and YAML**: files and config properties, and `package.json` dependencies.

Relationship types and weights: `imports` 0.9, `extends` 0.9, `depends-on` 0.8, `implements` 0.7, `calls` 0.7, `references` 0.3, `type-depends-on` 0.1, and `contains` 1.0 (structure, left out of dependency analysis). A value import and a type-only import are different relationships: `import { type User, UserService } from './x'` gives one `type-depends-on` and one `imports`. Weight depends only on the type. Confidence is separate: 1.0 for resolved references, 0.6 for heuristic ones such as `calls`.

Anything that cannot be resolved is listed as an unresolved reference with a reason, not guessed into an edge.

## Config file

Optional `kg.config.json` in the project root:

```json
{ "exclude": ["**/generated/**"], "limits": { "maxFileBytes": 200000, "maxFiles": 5000 } }
```

It is read as untrusted input: 64 KiB at most, a regular file, a JSON object. Limits can be lowered, not raised. The secret deny-list always applies.

## Library

```ts
import { buildGraph, openStore, readGraph, analyze, exportGraph } from 'knowledge-graph-everything';

await buildGraph({ root: '.' });
const store = await openStore('.kg/graph.db');
const graph = await readGraph(store);
analyze.cycles(graph);                      // [{ nodes, path, selfLoop }]
analyze.impact(graph, 'file:src/a.ts');
await exportGraph(graph, 'json', './out');
await store.close();
```

`BuildOptions` also takes `dbPath` and `user` (the config object above). A build throws `BuildError` with `code: 'locked'` if another build is running, or `'invalid-graph'` with the validator's problems.
