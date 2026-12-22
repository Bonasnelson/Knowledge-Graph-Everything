# Knowledge Graph Everything

Builds one accurate knowledge graph of a codebase and exports it to the tools you already use.

It reads source, docs and config, records what it finds with where it found it (file, line, evidence), stores the graph in AgentDB (SQLite), and writes it out as JSON, JSONL, Neo4j (Cypher and CSV), an Obsidian vault, GraphML, GEXF, RDF (Turtle and JSON-LD), GraphSON, or a DOT or Mermaid dependency diagram. One canonical graph, many outputs; each exporter works on its own and none depends on another.

- **Value imports and type-only imports stay separate.** `import { type User, UserService } from './x'` is two relationships with different weights, so a cycle that exists only in types is not reported as a runtime cycle.
- **Nothing is invented.** A reference that cannot be resolved goes to a list with a reason; it never becomes a guessed edge.
- **Incremental.** `kg update` re-reads only files whose content changed and handles moves and deletes. The result equals a full build.
- **Safe to point at a repo you do not trust.** Secret files are never opened, secret-shaped text is redacted, output folders cannot be escaped, and nothing from the scanned repo reaches your terminal unfiltered. See [SECURITY.md](SECURITY.md).

Phase 1 reads TypeScript, JavaScript, Markdown, JSON and YAML. Other languages are planned, not built.

## Try it

Not published to npm yet. From a clone (Node 20.9 or newer; the install is large because AgentDB brings its own dependencies):

```sh
npm ci && npm run build
node dist/cli.js build /path/to/project
node dist/cli.js report --root /path/to/project
node dist/cli.js analyze cycles --root /path/to/project     # exit code 2 if there are cycles
node dist/cli.js analyze layers --root /path/to/project     # exit code 2 if a layer rule is broken
node dist/cli.js analyze impact src/store.ts --root /path/to/project
node dist/cli.js export obsidian --root /path/to/project --out ./vault
```

Commands, formats, config and the library API: [docs/usage.md](docs/usage.md). What has and has not been verified: [docs/validation.md](docs/validation.md).

## Status

Phases 1 and 2 are built and tested (289 tests). Not yet checked against real Neo4j, Obsidian, Gephi or TinkerPop; see the validation record. Design documents are in [docs/](docs/).

MIT licence.
