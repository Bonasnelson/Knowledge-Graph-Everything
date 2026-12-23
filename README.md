# Knowledge Graph Everything

[![CI](https://github.com/Bonasnelson/Knowledge-Graph-Everything/actions/workflows/ci.yml/badge.svg)](https://github.com/Bonasnelson/Knowledge-Graph-Everything/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node](https://img.shields.io/badge/node-%3E%3D20.9-brightgreen)

One canonical knowledge graph of a codebase, with evidence for every edge, exported to the tools you already use.

`kg` scans source, documentation and configuration, extracts entities and the relationships between them, records where each one came from (file, line, evidence, confidence), checks the result, and keeps it in a local SQLite file. From that single graph it writes JSON, Neo4j, Obsidian, GraphML, GEXF, RDF, GraphSON and diagram formats, answers dependency questions, and serves the graph to AI agents over MCP. A web app and a Windows desktop app, [Graph Studio](#graph-studio), let you do the same by dropping a folder onto a page.

![Graph Studio showing the knowledge graph of this project's own src folder: 631 items and 1,434 links, coloured by kind, with the most connected files labelled.](assets/screenshots/web-graph.png)

*The graph of this repository's own `src` folder in Graph Studio: 631 items and 1,434 links, coloured by kind.*

## Contents

- [Why this exists](#why-this-exists)
- [Design principles](#design-principles)
- [Quick start](#quick-start)
- [Language support](#language-support)
- [The graph model](#the-graph-model)
- [Commands](#commands)
- [Questions about a change](#questions-about-a-change)
- [Compiler-grade edges (SCIP)](#compiler-grade-edges-scip)
- [Export formats](#export-formats)
- [Architecture rules](#architecture-rules)
- [Agent access (MCP)](#agent-access-mcp)
- [Search](#search)
- [Documents and text](#documents-and-text)
- [Model extraction](#model-extraction-optional)
- [Graph Studio](#graph-studio)
  - [Web app](#web-app)
  - [Desktop app](#desktop-app)
- [Use as a library](#use-as-a-library)
- [Security](#security)
- [How it works](#how-it-works)
- [Project status](#project-status)

## Why this exists

A dependency graph answers "what imports what". Real questions are harder: *what breaks if I change this file, are these two layers allowed to talk, which cycle only exists in types, can an agent look this up without reading the whole repository?* Most tools answer one of these for one language and one viewer.

`kg` builds one graph once and treats every output as an adapter over it. The graph is explicit about how sure it is, so a guess is never presented as a fact.

## Design principles

| Principle | What it means in practice |
| --- | --- |
| **Type-only imports stay separate from runtime imports.** | `import { type User, UserService } from './x'` becomes two relationships with different weights. Python imports under `if TYPE_CHECKING:` are handled the same way. A cycle that exists only in types is not reported as a runtime cycle. |
| **Nothing is invented.** | A reference that cannot be resolved goes to a separate list with a reason (`kg report` shows it). It never becomes a guessed edge. |
| **Evidence and confidence on every edge.** | Each relationship carries its source file, line and a confidence: `1.0` when resolved, `0.6` when inferred. Analyses can filter on it, and the lowest confidence on a path is reported. |
| **Incremental and reproducible.** | `kg update` re-reads only files whose content hash changed and handles moves and deletes. The result equals a full build. |
| **Independent exporters.** | Each format is its own adapter over the stored graph. None reads another's output, and each reports what its format could not represent. |
| **Safe on repositories you do not trust.** | Secret files are never opened, secret-shaped text is redacted, output folders cannot be escaped, and nothing from the scanned repository reaches your terminal unfiltered. See [Security](#security). |

## Quick start

Requires Node 20.9 or newer. The package is not on npm yet. Each [release](https://github.com/Bonasnelson/Knowledge-Graph-Everything/releases) carries a ready-built tarball: download `knowledge-graph-everything-<version>.tgz` and install it with `npm install -g ./knowledge-graph-everything-<version>.tgz`, then run `kg`. It is also published to GitHub Packages as `@bonasnelson/knowledge-graph-everything`. To work on the code, install from a clone instead (about 120 MB installed):

```sh
git clone https://github.com/Bonasnelson/Knowledge-Graph-Everything.git
cd Knowledge-Graph-Everything
npm ci && npm run build
```

Then point it at a project. The graph is written to `<project>/.kg/graph.db`.

```sh
node dist/cli.js build /path/to/project                          # scan, extract, resolve, validate, store
node dist/cli.js report --root /path/to/project                  # counts, and what could not be resolved
node dist/cli.js analyze cycles --root /path/to/project          # exit code 2 if there are import cycles
node dist/cli.js analyze impact src/store.ts --root /path/to/project
node dist/cli.js export obsidian --root /path/to/project --out ./vault
```

After the first build, `kg update` re-reads only what changed. Every command accepts `--json` for scripting.

## Language support

| Source | Entities | Relationships |
| --- | --- | --- |
| **TypeScript, JavaScript** | files, classes, interfaces, functions, methods, types, enums, variables | `imports`, `type-depends-on`, `extends`, `implements`, `calls`, `contains` |
| **Python** | files, classes, functions, methods, variables | `imports` (with `TYPE_CHECKING` kept apart), `extends`, `calls`, `contains` |
| **Go** | files, structs as classes, interfaces, types, functions, methods, exported variables | `imports`, `extends` (struct embedding), `calls`, `contains` |
| **Java** | files, classes (records and enums too), interfaces, methods | `imports`, `extends`, `implements`, `contains` |
| **C#** | files, classes (structs, records and enums too), interfaces, methods | `imports` (`using`), `extends`, `implements`, `contains` |
| **PHP** | files, classes (traits and enums too), interfaces, functions, methods | `imports` (`use`), `extends` (traits too), `implements`, `contains` |
| **Rust** | files, structs and enums (as classes), traits (as interfaces), type aliases, functions, methods | `imports` (`use`, flattened), `references` (`mod x;` and `pub use`), `extends` (supertraits), `implements`, `contains` |
| **Markdown** | files and sections | `references` from links, wikilinks and inline code that names a path or identifier (identifier matches are heuristic), `contains` |
| **JSON, YAML** | files, configuration properties, and the dependencies listed in `package.json` | `depends-on` for `package.json` dependency groups, `contains` |

Details worth knowing:

- **Python** calls are heuristic (confidence 0.6), with local shadowing filtered out.
- **Go** packages are found through `go.mod`. An import links the importing file to the files that declare the names it uses, and calls are linked across files of one package and across imported packages. Interfaces are satisfied implicitly in Go, so no `implements` edges are drawn rather than guessing them.
- **Java** types are found through the `package` line, not the folder, so an import links to the file that declares the type wherever it lives. `import a.b.*` links to the files of that package whose types the importer names, at confidence 0.6. An import of a type that is missing from a package the repo declares is reported as unresolved. A base class that is not in the repo is left alone rather than reported as missing, because a name written without an import can come from the standard library. Calls, constructors and fields are not extracted yet.
- **C#** works like Java, with a namespace in place of a package. `using A.B;` links to the files of that namespace whose types the importer names, so a file that only calls extension methods from it gets no edge. A type that is missing from a namespace is never reported as unresolved, because a namespace can span packages. The first base in a base list is taken as the class unless its name looks like an interface (`IFoo`). One namespace is kept per file: the one of its first type. Calls, properties and fields are not extracted yet.
- **PHP** reads `namespace` and `use`, including group use, aliases and `use function`, and finds a class by its namespace, not its folder. A name written with a leading backslash is absolute; any other qualified name is taken relative to the file's namespace. A trait mixed in with `use` inside a class is an `extends` edge. As in C#, a class missing from a namespace is not reported as unresolved. A class used from its own namespace without a `use` makes no edge unless it is a base class. Calls, `new`, constants and properties are not extracted yet.
- **Rust** reads `Cargo.toml` for crate names (`[lib] name` wins; hyphens become underscores) and places each file in its crate's module tree, so `crate::`, `self::`, `super::`, 2018-style relative paths and workspace crate names resolve to the module file. A `mod x;` line links the file Rust itself would load (`x.rs` or `x/mod.rs`) and a missing one is reported. `mod x;` and `pub use` are `references`, not `imports`, so a parent and its children are not a cycle by themselves. A `main.rs` or `lib.rs` outside `src/` is taken as a crate root. Standard-library and other external crates become external modules. An item the target file does not declare (a re-export, macro or inline module) gives a 0.6 edge to the module. Not handled: calls, fields, `#[path]` modules, items inside `#[cfg(test)]` modules, following `pub use` chains, and a trait impl on a type declared in another file (no edge, no methods).
- **Go build tags.** A name declared in several files of one package is treated as a set of build-tag alternatives: each gets an edge, at confidence 0.6, because the compiler picks one and the constraint is not evaluated. A file marked `//go:build ignore` is left out of its package.
- Other languages are planned, not built.

## The graph model

**Entities** are identified as `kind:relative/path#qualified.name`, so ids are stable across machines. Kinds: `project`, `directory`, `file`, `class`, `interface`, `function`, `method`, `type`, `enum`, `variable`, `external-module`, `dependency`, `config-property`, `section`, and, for [documents](#documents-and-text), `term`, `concept`, `person`, `organization` and `place`.

**Relationships** have a type and a fixed weight. Weight describes how strong a kind of dependency is; confidence (above) describes how sure the extractor is. The two are kept apart on purpose.

| Type | Weight | Meaning |
| --- | ---: | --- |
| `contains` | 1.0 | Structural: project, directory, file, symbol |
| `imports` | 0.9 | Runtime import |
| `extends` | 0.9 | Inheritance or embedding |
| `depends-on` | 0.8 | Declared dependency (manifests and configuration) |
| `implements` | 0.7 | Interface implementation |
| `calls` | 0.7 | Function or method call |
| `mentions` | 0.5 | A document mentions a term |
| `references` | 0.3 | A document or comment refers to a file or symbol |
| `relates-to` | 0.3 | Two terms share paragraphs |
| `type-depends-on` | 0.1 | Type-only dependency, with no run-time effect |

Runtime analyses follow `imports`, `extends`, `implements`, `depends-on` and `calls`. Type-only and structural edges are included only when you ask.

A validation step runs before storage and rejects structurally impossible edges (for example, a `calls` edge between two files, or `contains` leaving a function), so a bug in an extractor fails loudly instead of corrupting the graph.

## Commands

| Command | Purpose |
| --- | --- |
| `kg build [root]` | Scan the project and rebuild the graph from scratch. `--history` also stores how often each file changed in git (counts only; `--commits` sets how many commits to read). |
| `kg update [root]` | Re-read only files that changed. Same result as a full build. Takes `--history` too. |
| `kg watch [root]` | Update the graph now and again after every burst of file changes, until you press Ctrl+C. Changes under `.git`, `.kg` and `node_modules` are ignored, and a save that changes nothing in the graph prints nothing. `--debounce ms` (default 300), `--db`, `--documents`. |
| `kg report` | Counts of what the graph holds, the unresolved references with reasons, and a `Stale:` line when files changed, were deleted or were added since the build. |
| `kg analyze cycles` | Find import cycles between files. Exit code `2` when any exist. `--include-dynamic` also counts `import()` edges. |
| `kg analyze layers` | Check architecture rules from `kg.config.json`. Exit code `2` on violations. |
| `kg analyze impact <entity>` | Everything that depends on a file or symbol, directly or indirectly, with depth and lowest confidence. `--include-types` also follows type-only edges. |
| `kg analyze neighbors <entity>` | Entities directly connected to a file or symbol. |
| `kg analyze hubs` | The most connected entities. |
| `kg analyze unused` | Exported symbols and files that nothing depends on: candidates for removal, not proof. `--include-types` adds interfaces and types. |
| `kg analyze communities` | Groups of files that depend on each other more than on the rest, named by their main folder, with a cohesion score. `--suggest-layers` prints a `layers` block for `kg.config.json` that passes on the current graph. `--include-tests`, `--runtime-only`, `--limit n`. |
| `kg analyze hotspots` | Files that change often and that many files depend on, from `git log` (`--commits n`, `--max-files n`, `--top n`). Authors are counted, never named. |
| `kg analyze cochange` | Pairs of files that changed together in at least `--min-together` commits, and whether one depends on the other. `--hidden` lists only pairs with no dependency. |
| `kg path <from> <to>` | The shortest dependency chain from one file or symbol to another, with the line behind each step. |
| `kg changed [files...]` | What depends on changed files, and which test files reach them. `--since <git-ref>` takes the files from `git diff`. |
| `kg diff <base> [head]` | Compare two graphs: added and removed dependencies, new cycles, new layer violations. `--markdown` for a pull-request comment, `--fail-on cycles,layers` for a CI gate. |
| `kg export <format>` | Write the graph in another format into a folder. |
| `kg search <query>` | Find entities by words in their name, path or description. |
| `kg embed` | Optional: make a vector per entity for `kg search --semantic`. |
| `kg mcp [root]` | Serve the graph read-only to an AI agent over MCP. `--watch` also updates the graph whenever files change (messages go to stderr; `--debounce`, `--documents`, `--allow-broad-root`). |

Common options: `--root <dir>` (project folder, default `.`), `--db <file>` (database, default `<root>/.kg/graph.db`), `--json`. `kg build` and `kg update` also take `--allow-broad-root`, `--documents`, `--text`, and (build only) `--llm`.

Exit codes: `0` success, `1` error, `2` findings (cycles or layer violations, or a change that adds one with `kg diff --fail-on`). That makes the analyses usable as CI gates:

```sh
kg build . && kg analyze cycles && kg analyze layers
```

## Questions about a change

**Why does A depend on B?** `kg path src/cli.ts src/sqlite.ts` prints the chain, one line per step, each with the import line it comes from and its confidence.

**What do I need to re-test?** `kg changed --since origin/main` lists the files that git reports as changed (committed, staged, unstaged and untracked), everything that depends on them, and the test files among those. Name files instead of a ref with `kg changed src/store.ts`. `--runtime-only` ignores type-only dependants.

**What did this branch change in the structure?** Build the graph on the base branch, keep its database, build again on your branch, then compare:

```sh
kg build . && cp .kg/graph.db base.db      # on the base branch
git switch my-branch && kg build .
kg diff base.db --markdown --fail-on cycles,layers
```

`kg diff` compares dependencies by what they connect, not by id, so a rebuild does not look like a change. It exits `2` when the change adds a cycle (`--fail-on cycles`) or crosses a layer rule (`--fail-on layers`, which needs `layers` in `kg.config.json`). `--markdown` prints a table and short lists that you can post as a pull-request comment.

**Can a pull request be checked automatically?** Copy [`examples/github-actions/kg-diff.yml`](examples/github-actions/kg-diff.yml) to `.github/workflows/`. For each pull request it builds the graph of the base commit and of the branch, writes the `kg diff` table to the job summary, keeps one comment on the pull request up to date (skipped for pull requests from forks, which get a read-only token), and fails the job when the change adds a cycle. Add `layers` to its `--fail-on` when `kg.config.json` has layer rules. Until the package is on npm the workflow builds the tool from this repository; pin that clone to a commit you have read.

**Where is the risk?** `kg analyze hotspots` ranks files by how often they change times how many files depend on them, and `kg analyze cochange` shows files that change together, including pairs with no import between them (a hidden coupling). Both read `git log` on demand and are not stored in the graph. Commits that touch more than 50 graph files (bulk renames, formatting) are left out. The MCP server never runs git, so its `hotspots` tool reads counts stored by `kg build --history` instead (no author names, only how many people), and says how old they are.

**How is the code grouped?** `kg analyze communities` clusters the file graph (Louvain, deterministic) and `--suggest-layers` turns the groups into rules you can paste into `kg.config.json`.

**What looks unused?** `kg analyze unused` lists exported functions, classes, enums and variables that no other file imports by name, and files nothing imports. Entry points, tests, declaration files and config files are not listed as unused files. Treat the list as candidates: dynamic imports, public APIs and files that a framework finds by name leave no edge.

## Compiler-grade edges (SCIP)

The extractors read each file on its own, so some `calls` and `references` edges are 0.6 guesses. A language indexer that runs the real compiler can settle them. `kg scip import <index.scip>` reads a [SCIP](https://github.com/sourcegraph/scip) index (for TypeScript, `npx @sourcegraph/scip-typescript index`, run from the same root as the graph) and layers it over the graph:

- an edge the graph already has is raised to confidence 1.0 and marked `confirmedBy: scip`;
- a use the extractor missed becomes a new edge at 1.0: `calls` between functions and methods, `references` from the using file to what it uses, and `extends` or `implements` where the index says a type implements another;
- an import the index confirms raises the file link to 1.0. SCIP never deletes or lowers an edge.

The index is stored in the graph file and applied again after every `kg build` and `kg update`, so it survives rebuilds. An edge is dropped (and counted in the build report) when either of its files has changed since the import; run the import again to refresh. `kg scip clear` removes it. Edges still follow the validator's rules, so a use inside a class body or at top level becomes a file-level `references`, and method-level override relations are left out.

Limits: paths are matched literally, so index from the same root; uses of names declared outside the indexed files (libraries) are not imported; the index must be under 512 MiB. Tried with scip-typescript on a small project; other indexers are untested.

## Export formats

`kg export <format> --root <project> --out <folder>`

| Format | Output | Typical use |
| --- | --- | --- |
| `json`, `jsonl` | Canonical graph | Scripts, pipelines, other tools |
| `neo4j-cypher`, `neo4j-csv` | Cypher script, or CSV for `neo4j-admin import` | Neo4j |
| `obsidian` | A vault of linked Markdown notes | Browsing and graph view in Obsidian |
| `graphml`, `gexf` | XML graph files | yEd, Gephi, NetworkX |
| `turtle`, `jsonld` | RDF | Semantic-web tooling |
| `graphson` | TinkerPop JSON | Gremlin-compatible databases |
| `dot`, `mermaid` | Dependency diagrams | Graphviz, Markdown documentation |
| `html` | One page with the graph inside: search, pan, zoom, click for what a file depends on. Files are coloured and shaped by dependency group, and a red ring marks a cycle. No network, no install; capped at 2,500 nodes | Sharing a graph with someone who has nothing installed |

`kg export html --history` also reads the last 1,000 commits (`--commits <n>`) and draws the files that change most where much depends on them larger, with a "Riskiest files" list; it needs a git repository, and shows counts only, never author names. Exports are written through a temporary file into a folder with a `.kg-export` manifest. Only files recorded there are ever replaced or deleted, and only if you have not edited them. `--safe-csv` prefixes CSV cells that a spreadsheet would read as formulas. Each adapter reports what its format could not represent.

## Architecture rules

Define layers in `kg.config.json` at the project root, and `kg analyze layers` reports every dependency that crosses a boundary you did not allow.

```json
{
  "layers": [
    { "name": "ui",     "paths": ["src/ui/**"],     "allow": ["domain"] },
    { "name": "domain", "paths": ["src/domain/**"], "allow": ["data"] },
    { "name": "data",   "paths": ["src/data/**"],   "allow": [] }
  ]
}
```

A file belongs to the first layer whose globs match it, and a layer may always depend on itself. A violation names both files, the edge type and the source line. The same file can add `exclude` globs and lower the file-size and file-count limits; it can never remove the secret deny-list or raise a limit.

## Agent access (MCP)

```sh
node dist/cli.js mcp /path/to/project
```

An MCP client entry looks like this:

```json
{ "command": "node", "args": ["/path/to/dist/cli.js", "mcp", "/path/to/project"] }
```

The server is read-only: it never builds or writes. It offers thirteen tools: `search`, `get_entity`, `neighbors`, `impact`, `cycles`, `hubs`, `layers`, `communities`, `hotspots`, `report`, `path` (why one thing depends on another), `changed` (what editing some files reaches, and which tests) and `unused` (candidates to look at, not to delete). Names and paths in results are marked as data, not instructions, so a hostile file name cannot steer the agent. Run `kg build` first, and start the server with `kg mcp --watch` (or leave `kg watch` running in another terminal) so the answers follow your edits. Without `--watch`, the `report` tool adds a `stale` field when the project has moved on since the build.

Two resources, `kg://report` and `kg://layers`, hold the same report and layer check as JSON for clients that attach resources to a chat. Two prompts start a task: `review-change` (give it the changed files, one per line) tells the agent to run `changed`, `impact`, `cycles` and `layers`, and `where-should-this-live` (give it a sentence) points it at `communities`, `search` and `layers`. What you type into a prompt is passed on as quoted data, never as an instruction, and is limited to 200 files or 500 characters.

## Search

`kg search "parse arguments" --root <project>` matches words in names, paths and descriptions. It needs no model and no network.

For search by meaning, run `kg embed` once and then `kg search "read user input" --semantic`. This is optional and needs the AgentDB package for its embedding model, which is not installed by default: run `npm install agentdb` first (it adds about 700 MB for the model runtime), and the first run downloads about 90 MB. If the model cannot load, the command stops rather than storing a stand-in. Only entity names, paths and descriptions are embedded, never file contents.

## Documents and text

```sh
kg build /path/to/notes --documents                 # also read .txt, .pdf and .docx, and find terms
cat article.txt | kg build /path/to/notes --text    # also read up to 5 MB from standard input as pasted-text.txt
```

Off by default, so a plain `kg build` gives the same graph as before. A document is a `file` entity with its headings as sections. Terms (capitalised names such as "Ada Lovelace", and words repeated three or more times) become `term` entities shared by every document, with `mentions` edges from the file or section and `relates-to` edges between terms that share at least two paragraphs.

This is a local heuristic for English text. It needs no model or network, and it will miss and mislabel things. PDF reading needs the optional `pdfjs-dist` package and Node 22.13 or newer. A scanned PDF has no text and is kept as a file with a note (no OCR). A corrupt, encrypted or oversized file is skipped with its reason.

## Model extraction (optional)

```sh
export ANTHROPIC_API_KEY=...   # your own key; there is deliberately no command-line option for it
npm install @anthropic-ai/sdk  # optional package, loaded only for --llm
kg build /path/to/notes --documents --llm          # prints the cost estimate; sends nothing, builds nothing
kg build /path/to/notes --documents --llm --yes    # go ahead
```

A model reads each document in parts of about 60,000 characters and returns typed entities (person, organization, place, concept) and directed relations such as "founded by".

- An item is kept only if its name occurs in the part and at least one quoted passage is found in the text. Line numbers come from where the quote is found, not from the model.
- Secrets are masked before anything is sent. Documents are untrusted: the model gets no tools and its answer is checked as data.
- The estimate is a range, because the model's output length is not known in advance.
- If a document gets no usable answer, it falls back to the local extractor and the command says so.
- `kg build` only: `kg update` does not take `--llm`. The default model is `claude-opus-5-5`; `--llm-model <id>` changes it.

## Graph Studio

Graph Studio is the same pipeline with a screen on it. Drop files or a folder, or paste a long text, and you get a graph you can search, explore, analyse and export in any of the thirteen formats. Code is read with the same extractors as the CLI; text, Markdown, Word and PDF documents go through the local term extractor, with an optional model step. It comes as a static web page and as a Windows desktop app. Both run the same TypeScript, and in both the files are read on your own computer and are not uploaded.

The screenshots below show this repository's own `src` folder.

### Web app

Run it from a clone:

```sh
cd apps/ui && npm install
npm run dev       # local page
npm run build     # static site in apps/ui/dist
```

Everything runs in the browser, in a worker: the files do not leave the page. Search, open an item to see its links with evidence quotes, view hubs, cycles and impact, and export any format as a zip. "Improve with a model" is optional: the page counts tokens on the device, shows the cost range, and only calls the model after you confirm. The key stays in memory and is cleared after the run. The built page allows connections only to itself and `https://api.anthropic.com`.

At most 2,500 items are drawn (the best connected); search, analysis and export use all of them, and the page says how many are hidden. PDF reading uses pdf.js.

Limits, checked before anything is read: 2,000 files, 200 MB in total, 1 MB per code file and 25 MB per document. A bigger pick is refused with a message that says so ("There are 2,100 files to read; the limit is 2,000. Pick a smaller folder."). On one Windows PC (generated data, not a benchmark), 100 five-page PDFs took 2.8 s, and a 700-file TypeScript folder with 15,428 items and 31,527 links took 3.6 s.

<table>
  <tr>
    <td width="50%"><img src="assets/screenshots/web-details.png" alt="Details for contracts.ts: its kind and location, a What depends on this button with the affected items listed and highlighted in the graph, and every link with the quoted line of source that produced it."></td>
    <td width="50%"><img src="assets/screenshots/web-analysis.png" alt="The Analysis tab listing the most connected items, such as contracts.ts with 39 incoming links, with a bar for each."></td>
  </tr>
  <tr>
    <td><sub><b>Details.</b> Select an item to see every link with the line of source behind it, and ask what depends on it.</sub></td>
    <td><sub><b>Analysis.</b> The most connected items, import cycles and impact, over the whole graph.</sub></td>
  </tr>
</table>

### Desktop app

A Windows program (Tauri 2, Rust) that shows the same screens as the web app, with native help where a browser is limited. It needs Rust (MSVC toolchain) and WebView2.

```sh
cd apps/desktop && npm install
npx tauri build      # NSIS installer under src-tauri/target/release/bundle
cargo test           # in apps/desktop/src-tauri: the native rules
```

- **Folders**: "Choose a folder" opens the system dialog. Rust walks the folder (honouring `.gitignore`, skipping dependency and build folders, at most 5,000 files) and the page can read only files from that list. The page's own limit of 2,000 files still applies, so a folder of 2,001 to 5,000 files is listed and then refused with a message. Timings on one PC: 100 PDFs 1.6 s, 700 code files 3.0 s.
- **Model key**: kept in the Windows credential store. The page and its worker never see it: model requests go to Rust, which allows only the two message paths of the API, adds the key and sends them.
- **Export**: "Save to folder" unpacks the export into a new folder you choose (never over an existing one; paths that leave the folder are refused), or "Save as zip".
- Text extraction and graph building are the same TypeScript as the web app. The installer is not signed, so Windows SmartScreen will warn.

<table>
  <tr>
    <td width="50%"><img src="assets/screenshots/desktop-graph.png" alt="The desktop app window showing the same graph after a folder was chosen with the system folder dialog."></td>
    <td width="50%"><img src="assets/screenshots/desktop-export.png" alt="The export dialog in the desktop app: twelve formats to pick from, and the buttons Cancel, Save as zip and Save to folder."></td>
  </tr>
  <tr>
    <td><sub><b>Graph.</b> A folder chosen with the system dialog, listed by Rust and read by the page.</sub></td>
    <td><sub><b>Export.</b> The desktop app adds Save to folder next to Save as zip.</sub></td>
  </tr>
</table>

## Use as a library

The package exports the same pipeline the CLI uses.

```ts
import { buildGraph, openStore, readGraph, analyze, exportGraph } from 'knowledge-graph-everything';

await buildGraph({ root: '/path/to/project' });

const store = await openStore('/path/to/project/.kg/graph.db');
const graph = await readGraph(store);
await store.close();

const cycles = analyze.cycles(graph);
const affected = analyze.impact(graph, 'file:src/store.ts');
await exportGraph(graph, 'graphml', './out');
```

Also exported: `updateGraph`, `searchGraph`, `checkLayers`, `summarize`, `embedGraph`, the `ADAPTERS` map, the entity and relationship types, and `buildFromFiles` for browser-safe, in-memory builds that touch no filesystem. The package is not published yet, so import from a local build until it is.

## Security

Knowledge Graph Everything reads source trees it did not write, and treats every scanned file, name and config file as untrusted input.

- Secret files (`.env`, keys, certificates, credentials) are never opened, and a project config cannot remove that deny-list.
- Secret-shaped text is redacted before anything is stored, printed or exported. This is pattern matching, not a guarantee.
- Files, lines and scan sizes are capped, and a project config can only lower the caps.
- The tool makes no network calls of its own. CI checks that build, update and two exports work with no network interface. The only exceptions are the features you turn on yourself: `--llm` and the first run of `kg embed`.
- It never runs the code it scans, installs its dependencies, or executes its scripts.

The full policy, what it does not protect against, and how to report a vulnerability are in [SECURITY.md](SECURITY.md).

## How it works

```
scan  →  extract  →  resolve  →  validate  →  store  →  export / analyze / serve
```

1. **Scan** walks the project, honours ignore files, skips the secret deny-list, and hashes content.
2. **Extract** reads each changed file with a per-language extractor (the TypeScript compiler API; tree-sitter for Python, Go, Java, C#, PHP and Rust) and produces entities and unresolved references with evidence.
3. **Resolve** runs globally on every build, so a move or delete in one file corrects links in others. Imports, calls and inheritance are matched to entities; the rest is listed as unresolved with a reason.
4. **Validate** checks structural rules before anything is written. An imported SCIP index is applied just before this step.
5. **Store** keeps the graph in a SQLite file. `better-sqlite3` is used when it loads; otherwise the pure-JavaScript `sql.js` fallback runs with the same file format, atomic writes and a lock against concurrent writers.
6. **Export, analyze and serve** work on the stored graph, never on the sources.

## Project status

The scan, extract, resolve, validate and store pipeline is built for TypeScript, JavaScript, Python, Go, Java, C#, PHP, Rust, Markdown, JSON and YAML, along with incremental update, thirteen export formats, cycle, impact, neighbour, hub and layer analysis, search, the MCP server, and the optional document and model extraction. All of it is covered by automated tests that run on Linux and Windows with Node 20 and 22. Graph Studio, in the browser and as a Windows desktop app, builds and exports the same graph: both were run for the screenshots above and produced identical counts for the same folder.

Verified against real repositories: Python on [click](https://github.com/pallets/click), Java on [gson](https://github.com/google/gson), C# on [serilog](https://github.com/serilog/serilog), PHP on [monolog](https://github.com/Seldaek/monolog), Rust on [ripgrep](https://github.com/BurntSushi/ripgrep), Go on [cobra](https://github.com/spf13/cobra) and [gin](https://github.com/gin-gonic/gin), and the MCP server over stdio with the MCP SDK's own client.

Not yet verified against the real applications: Neo4j, Obsidian, Gephi and TinkerPop import, and MCP clients other than the SDK's. The exports are checked by independent parsers in the tests, not by those applications. The desktop app is Windows only and its installer is not signed. Go support does not yet follow calls on values (`x.Method()`), `replace` directives or vendor directories.

## Contributing and licence

```sh
npm ci
npm run typecheck && npm test        # all tests
npm run test:sqljs                   # store and build on the sql.js fallback
```

Issues and pull requests are welcome. Please keep changes small, add a test for any behaviour you change, and do not commit anything that looks like a secret; the tests build such strings at run time on purpose.

Released under the [MIT licence](LICENSE).
