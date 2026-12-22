# Knowledge Graph Everything

Builds one accurate knowledge graph of a codebase and exports it to the tools you already use.

It reads source, docs and config, records what it finds with where it found it (file, line, evidence), stores the graph in a local SQLite file, and writes it out as JSON, JSONL, Neo4j (Cypher and CSV), an Obsidian vault, GraphML, GEXF, RDF (Turtle and JSON-LD), GraphSON, or a DOT or Mermaid dependency diagram. One canonical graph, many outputs; each exporter works on its own and none depends on another.

- **Value imports and type-only imports stay separate.** `import { type User, UserService } from './x'` is two relationships with different weights, so a cycle that exists only in types is not reported as a runtime cycle.
- **Nothing is invented.** A reference that cannot be resolved goes to a list with a reason; it never becomes a guessed edge.
- **Incremental.** `kg update` re-reads only files whose content changed and handles moves and deletes. The result equals a full build.
- **Safe to point at a repo you do not trust.** Secret files are never opened, secret-shaped text is redacted, output folders cannot be escaped, and nothing from the scanned repo reaches your terminal unfiltered. See [SECURITY.md](SECURITY.md).

It reads TypeScript, JavaScript, Python, Go, Markdown, JSON and YAML. Python imports under `if TYPE_CHECKING:` are type-only relationships, like `import type` in TypeScript. Go packages are found through `go.mod`: an import links the importing file to the files that declare the names it uses, and calls are linked across files of one package and across imported packages. Go interfaces are satisfied implicitly, so no `implements` edges are drawn. Files that declare the same name under different build tags are treated as alternatives: each gets an edge, at confidence 0.6; a file marked `//go:build ignore` is left out of its package. Other languages are planned, not built.

## Try it

Not published to npm yet. From a clone (Node 20.9 or newer; about 120 MB installed):

```sh
npm ci && npm run build
node dist/cli.js build /path/to/project
node dist/cli.js report --root /path/to/project
node dist/cli.js analyze cycles --root /path/to/project     # exit code 2 if there are cycles
node dist/cli.js analyze layers --root /path/to/project     # exit code 2 if a layer rule is broken
node dist/cli.js analyze impact src/store.ts --root /path/to/project
node dist/cli.js export obsidian --root /path/to/project --out ./vault
```

### Search and agent access

```sh
node dist/cli.js search "parse arguments" --root /path/to/project   # words in names, paths, descriptions; no model
node dist/cli.js mcp /path/to/project                               # read-only MCP server on stdio
node dist/cli.js embed --root /path/to/project                      # optional: vectors for search by meaning
node dist/cli.js search "read user input" --semantic --root /path/to/project
```

`kg mcp` offers eight read-only tools to an AI agent: `search`, `get_entity`, `neighbors`, `impact`, `cycles`, `hubs`, `layers` and `report`. It never builds or writes, and it tells the agent that names and paths in results are data, not instructions. Example client entry: `{ "command": "node", "args": ["/path/to/dist/cli.js", "mcp", "/path/to/project"] }`.

`kg embed` is optional and needs the AgentDB package for its embedding model, which is not installed by default: run `npm install agentdb` first (it adds about 700 MB for the model runtime), and the first run then downloads about 90 MB. If the model cannot load, it stops instead of storing a stand-in. Only entity names, paths and descriptions are embedded, never file contents.

Exit codes: `0` success, `1` error, `2` findings (cycles or layer violations). Every command takes `--json`.

### Documents and text

```sh
node dist/cli.js build /path/to/notes --documents              # also read .txt, .pdf and .docx, and find terms in them and in markdown
cat article.txt | node dist/cli.js build /path/to/notes --text # also read up to 5 MB from standard input as pasted-text.txt
```

Off by default, so a plain `kg build` gives the same graph as before. A document is a `file` entity with its headings as sections. Terms (capitalised names such as "Ada Lovelace", and words repeated three times or more) become `term` entities shared by every document, with `mentions` edges from the file or section and `relates-to` edges between terms that share at least two paragraphs. This is a local heuristic for English text: it needs no model or network, and it will miss and mislabel things. PDF reading needs the optional `pdfjs-dist` package and Node 22.13 or newer. A scanned PDF has no text and is kept as a file with a note (no OCR); a corrupt, encrypted or oversized file is skipped with its reason.

### Model extraction (optional)

```sh
export ANTHROPIC_API_KEY=...   # your own key; there is no option for it on purpose
npm install @anthropic-ai/sdk  # optional package, loaded only for --llm
node dist/cli.js build /path/to/notes --documents --llm          # prints the cost estimate, sends nothing to extract, builds nothing
node dist/cli.js build /path/to/notes --documents --llm --yes    # go ahead
```

A model reads each document in parts of about 60,000 characters and returns typed entities (person, organization, place, concept) and directed relations such as "founded by". An item is kept only if its name occurs in the part and at least one quoted passage is found in the text; line numbers come from where the quote is found, not from the model. Secrets are masked before anything is sent. The estimate is a range, because the model's output length is not known in advance. `kg build` only: `kg update` does not take `--llm`. The default model is `claude-opus-5-5` (`--llm-model <id>` changes it). If a document gets no usable answer, it falls back to the local extractor and the command says so. Documents are untrusted text: the model gets no tools and its answer is checked as data.

## Status

Phases 1 to 3 are built and tested. Python and Go were checked against real repositories (click; cobra and gin), and the MCP server over stdio with the SDK's own client; no other MCP client has been tried. Not yet checked against real Neo4j, Obsidian, Gephi or TinkerPop. Design notes are kept outside the repository.

MIT licence.
