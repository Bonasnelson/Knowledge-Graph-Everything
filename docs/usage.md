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
| `kg analyze layers` | Dependencies that break the `layers` rules in `kg.config.json`. Exit code 2 if any are found. |
| `kg analyze hubs` | Most connected entities. `--top <n>` (default 10), `--kind <kind>`. |
| `kg export <format> --out <dir>` | Write the graph in another format. `--force`, `--safe-csv`. |
| `kg report` | Counts by kind and relationship type, and a sample of references that could not be resolved. |

Every command except `build` and `update` takes `--root <dir>` (default `.`) or `--db <file>`, and every command takes `--json` for machine-readable output. Read commands never create a database; without one they tell you to run `kg build`.

An `<entity>` is an id such as `file:src/a.ts` or `function:src/a.ts#run`, an id from before a move, or a path relative to the project root.

Exit codes: `0` success, `1` error (bad input, no graph, invalid graph, unsafe output folder, no layers configured), `2` `analyze cycles` found cycles or `analyze layers` found a forbidden dependency.

## Export formats

| Format | Files | Notes |
|---|---|---|
| `json` | `graph.json` | Entities, relationships and unresolved references. Has `schemaVersion`. |
| `jsonl` | `entities.jsonl`, `relationships.jsonl`, `unresolved.jsonl`, `meta.json` | One record per line, for streaming. |
| `neo4j-cypher` | `graph.cypher` | One statement per line, `MERGE` only, so it can be re-run. Adds and updates; it never deletes stale nodes. |
| `neo4j-csv` | `nodes.csv`, `relationships.csv` | `neo4j-admin import` layout. `--safe-csv` guards against spreadsheet formulas. |
| `obsidian` | `index.md` and notes for the project, folders, files and external modules | Symbols are listed inside their file's note. Links are wikilinks. |
| `graphml` | `graph.graphml` | Every entity and relationship, directed, with weight, confidence and provenance as typed data. Node and edge ids are hashed; the original id is the `kg_id` field. |
| `gexf` | `graph.gexf` | GEXF 1.3 for Gephi. Edges carry native `weight` and a `label` with the relationship type. |
| `turtle` | `graph.ttl` | RDF. Entities are `urn:kg:entity:<id>`, relationships are resources and also appear as one direct predicate per type. Vocabulary: `https://github.com/Bonasnelson/Knowledge-Graph-Everything/vocab#`. |
| `jsonld` | `graph.jsonld` | The same triples as `turtle`, as JSON-LD with a `kg` and `xsd` context. |
| `graphson` | `graph.graphson` | TinkerPop GraphSON 3.0 adjacency list, one vertex per line with `outE` and `inE`. |
| `dot` | `graph.dot` | A file-level dependency view for Graphviz: symbol edges are lifted onto their files, type-only edges are dashed, files in a runtime cycle are red. Not the full graph. |
| `mermaid` | `graph.mmd` | The same file-level view as a Mermaid flowchart. Mermaid draws at most 500 edges by default; the export says when a diagram has more. |

Unresolved references have no target, so the graph formats (`graphml`, `gexf`, `turtle`, `jsonld`, `graphson`) leave them out and report the count; `json` and `jsonl` keep them. `dot` and `mermaid` are views, not the graph, and say so in their notes.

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

### Layer rules

```json
{
  "layers": [
    { "name": "ui", "paths": ["src/ui/**"], "allow": ["core"] },
    { "name": "core", "paths": ["src/core/**"] }
  ]
}
```

`kg analyze layers` lists every dependency from a file in one layer to a file in another layer that the first does not `allow` (a layer may always use itself). It prints each one as `ui -> core: from -> to (type, file:line)` and exits 2 if there are any. A file belongs to the first layer whose globs match it; files in no layer, external modules and structure edges are ignored. Symbol-level edges are checked on the files that hold the symbols. Type-only imports count, because layers describe structure, not run time. With no `layers` set the command exits 1. A bad `layers` setting stops `analyze layers` with a message but does not stop a build.

The config file is read as untrusted input: 64 KiB at most, a regular file, a JSON object. Limits can be lowered, not raised. The secret deny-list always applies.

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
