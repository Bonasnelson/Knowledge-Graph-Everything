# Technical architecture (Phase 1)

Decisions: [decisions.md](../decisions.md). Research: [research.md](../discovery/research.md).

## Stack
TypeScript (ESM, Node >= 20.9), `typescript@~5.9` parse-only (`ts.createSourceFile`), `fast-glob`, `yaml`, `commander`, `agentdb@3.10.1` (SQLite via `createDatabase`), vitest.

## Pipeline
scan -> extract (per file, parse only, no execution of scanned code) -> **raw store** (per-file entities and raw references, keyed by hash) -> resolve (global, in memory, every run) -> validate -> derived graph written in one transaction -> analysis / export.
Only parsing is incremental. Resolution reruns on all raw records each build, so deletes, adds and moves cannot leave stale or dangling edges.

## Entity kinds (Phase 1)
`project`, `directory`, `file`, `class`, `interface`, `function`, `method`, `type`, `enum`, `variable` (exported only; name and kind, never the value), `external-module` (one per imported package, no path), `dependency` (package.json), `config-property` (key names only), `doc` (Markdown file), `section` (Markdown heading). Test files are `file` entities with `metadata.isTest`.
Fields: id, name, kind, description, file_path, line_start, line_end, language, module, namespace, visibility, source_hash, last_modified, metadata.

## Relationship types
| Type | From -> To | Weight | Notes |
|---|---|---:|---|
| imports | file -> file or external-module | 0.9 | value imports, `require`, side-effect imports, re-exports (`export {x} from`, `export *`), dynamic `import('lit')` |
| type-depends-on | file -> file or external-module | 0.1 | `import type`, `export type {} from`, and the type-only specifiers of a mixed import |
| extends | class/interface -> class/interface | 0.9 | |
| implements | class -> interface | 0.7 | |
| depends-on | project -> dependency | 0.8 | package.json dependencies; constructor injection only when a type annotation resolves |
| calls | function/method -> function/method | 0.7 | only same-file or directly imported named targets; the rest go to `unresolved` |
| references | doc/section -> entity | 0.3 | relative links and backtick names with exactly one matching entity, plus wikilinks |
| contains | directory/file -> child | 1.0 | structural; **excluded from every dependency analysis** |
Fields: id, source_entity_id, target_entity_id, relationship_type, weight, confidence, source_file, line_number, evidence, metadata.

**Weight** is a per-type constant. **Confidence** is separate: `1.0` resolved from syntax, `0.6` heuristic name match, no edge at all when unresolved (the reference goes to the `unresolved` table).

## Import edges (interpretation of the brief)
File-level edges, one per (source file, target, kind). `metadata.specifiers` lists the imported names. `import { type User, UserService } from './user'` gives two edges: `type-depends-on` with `["User"]` and `imports` with `["UserService"]`. `import { type A }` alone is type-only. `import type X` and `import type * as ns` are type-only.
Known limit, stated in the README: a value import of an interface that is only used as a type is syntactically a value import, so it counts as `imports` (`metadata.syntactic: true`). A checker pass is a later phase.
Resolution uses `ts.resolveModuleName` with the root's tsconfig when present (`.js` to `.ts` mapping, `paths`), else Node-style relative resolution. Targets outside the root become `external-module` entities with no path. Packages are `external-module` and excluded from cycles.

## Identifiers
`kind:relpath#qualified`. Components are NFC-normalised, use `/` separators, and percent-encode `%`, `#`, `:` and control characters. Duplicates within a file get `~2`, `~3`; overloads merge; anonymous default exports are named `default`; nested locals are not entities. Case-colliding paths get a warning. A move is detected only when exactly one deleted path and one added path share a content hash; the old id maps to the new id in `aliases` (chains collapsed).

## Storage (agentdb SQLite)
Tables: `meta(schema_version, extractor_version, config_hash)`, `files(path, hash, size, language, status, error)`, `raw_entities`, `raw_refs`, `entities`, `relationships`, `unresolved`, `aliases`, `runs(id, started, kind, counts)`. Skip key = `sha256(content + extractorVersion + configHash)`. Each run is one transaction; with sql.js the file is written to `graph.db.tmp` then renamed; a lock file `.kg/lock` stops concurrent runs; `.kg/` carries its own `.gitignore` and is excluded from scanning. No timestamps or run ids appear in entity ids, counts or exports; export output is sorted.
`GraphStore` interface: `open, transaction, putFile, getFile, replaceDerived, entities, relationships, neighbors, close`.

## Security rules (from the pre-build review)
- **Secret deny-list** (case-insensitive, not overridable by config): `.env*` (except `.env.example`), `*.pem *.key *.p12 *.pfx *.jks`, `id_rsa* id_ed25519*`, `.npmrc .pypirc .netrc .git-credentials`, `credentials*`, `*.tfstate *.tfvars`, `kubeconfig`, `.aws/ .ssh/ .git/ .kg/`. Honour `.gitignore` by default.
- **Never follow symlinks or junctions**; realpath must stay inside the root; open, `fstat`, enforce size on bytes read. Limits with defaults and "skipped: reason" reports: file size 1 MB, total files 20,000, line length 10,000, binary sniff, AST depth by iterative walk or try/catch. Refuse a drive root or home directory without `--yes`.
- **Redaction:** one `redact()` applied at the store boundary. Evidence is at most 200 characters, never a variable initializer; known token patterns (AKIA, `ghp_`, `github_pat_`, `sk-`, `xox`, `-----BEGIN`, JWT, URL userinfo) are replaced. JSON/YAML extractors keep key names and package.json dependency name and version (URL credentials stripped), never other values.
- Config in the scanned repo cannot weaken the deny-list or point outputs elsewhere; output paths come from CLI flags or the user's own config. YAML parsed with an alias limit and a size limit. Use `Map` or `Object.create(null)` for keys from parsed data.
- **Export safety:** filenames from a slug function plus a short hash (unique case-insensitively, reserved Windows names handled); every target resolved and checked inside the real `--out`; no symlinked parents; exclusive create, write to temp then rename; refuse a non-empty `--out` without a `.kg-export` manifest unless `--force`. The manifest records a content hash per generated file: a file whose hash changed is treated as user-edited and skipped with a report; only manifest files are ever deleted.
  - Obsidian: frontmatter via the `yaml` package only; untrusted text inside a fence longer than any backtick run in it; `[[ ]] ![[ | # ^ <` and `<% {{` escaped.
  - Cypher: one `cypherString()` escape; labels and relationship types from a fixed allowlist; `MERGE` on `:KGEntity` with a unique constraint; never DELETE or DROP; batches in transactions.
  - CSV: RFC 4180 quoting; `--safe-csv` guards formula prefixes. JSONL one object per line, newlines escaped.
- Printed untrusted strings have control characters stripped. Stored paths are relative; the root is stored as a basename.
- Free-text fields (evidence, headings) are marked untrusted in exports and docs, for agents that read them.

## Amendments from the pre-build reviews
- **Relationship id** = `sha256(type|sourceId|targetId|sourceFile)` truncated to 16 hex. Import edges merge per (file, target, kind): `line_number` is the lowest line, all lines are in `metadata.lines`. Other types use one edge per (type, source, target) with the first line.
- **Provenance:** every record derived from file content has file, line and bounded redacted evidence. `project`, `directory` carry none. `external-module` carries its first importing file and line. JSON uses `ts.parseJsonText` for line numbers, YAML a line counter. `last_modified` is stored on `files` only, never in entities, counts or exports (idempotence).
- **Ids for non-file entities:** `project:<name>`, `dir:<relpath>`, `external-module:<package or node:builtin>`. A Markdown file is one `file` entity (language markdown) containing `section` entities; there is no separate `doc` kind.
- **Resolution rules:** bare specifiers become `external-module`, unless the root tsconfig `paths` or a `package.json` `workspaces` name maps them to a directory in the root. Relative or aliased specifiers that fail to resolve go to `unresolved`, never to `external-module`. Module resolution uses a restricted host (deny-list, no symlink follow, no realpath outside the root).
- **Dynamic `import()`** is an `imports` edge with `metadata.dynamic: true` and is excluded from cycles by default (`--include-dynamic` to include). `import("x").T` and `typeof import("x")` in type positions, and `export type *`, are `type-depends-on`.
- **`calls`** has confidence 0.6 (parse-only, no scope analysis); resolved only against same-file declarations or directly imported names, skipping names shadowed by a parameter or local of the same name. Impact output shows confidence.
- **`depends-on`:** project -> dependency from package.json only. Constructor injection is deferred.
- **`config-property`:** only `package.json` and `tsconfig*.json`, depth <= 3, <= 200 keys per file; lockfiles skipped.
- **References:** a backtick name needs length >= 4 and exactly one match (confidence 0.6), or a path form. A name with several matches is `unresolved: ambiguous`; one with no match is prose and is only counted. A missing path, link or wikilink is `unresolved: not-found`.
- **Resolver input:** `deriveResolverConfig` reduces tsconfig and package.json to a small JSON (`options`, `packageJsons`, `workspaces`); `resolveGraph` is pure over raw entities, raw refs and that config. Declarations record `metadata.exportNames` (declared, `default`, or alias) so imports follow barrels and `export { a as b }`.
- **Deny-list hits** are recorded in `files` as `skipped: secret-name` (path only, content never read). `files.error` is redacted.
- **Test files:** `metadata.isTest` when the name matches `*.test.*`, `*.spec.*` or the path has a `__tests__` or `test`/`tests` directory.
- **`build` vs `update`:** `update` reuses raw records whose skip key matches; `build --force` ignores them. The skip key hashes only extraction-relevant config.
- **Moves:** detected within one `update` run only; a move across runs or combined with an edit appears as delete plus add (documented limit). Aliases resolve old ids for `analyze neighbors` and exports.
- **Locking:** `.kg/lock` holds pid and time; a lock whose pid is not alive is stale and replaced.
- **JSON export** carries `schemaVersion`. Cypher export is additive only; re-importing into a used database leaves stale nodes (listed under `losses`). `type-depends-on` maps to `TYPE_DEPENDS_ON`.
- **`GraphStore`** (all methods async): `open(path)`, `close()`, `transaction(fn)`, `getMeta/setMeta`, `listFiles()`, `getFile(path)`, `putFile(rec, rawEntities, rawRefs)`, `deleteFile(path)`, `rawRecords()`, `replaceDerived({entities, relationships, unresolved, aliases})`, `entities(filter?)`, `relationships(filter?)`, `unresolved()`, `aliases()`, `neighbors(id, {direction, types, depth})`, `recordRun(run)`.
- **Export types:** `Graph = {entities, relationships, unresolved, meta}`; `Feature = string`; `Problem = {severity, code, message, path?}`. `export` returns `ExportReport {files, losses}`; tests re-parse the written files, and `kg export --verify` runs the same checks on disk.

## Export interface
`ExportAdapter { export(graph, out, options): ExportReport; validate(graph, options): Problem[]; getSupportedFeatures(): Feature[]; getFormatMetadata(): FormatMeta }`, where `ExportReport` lists files written and `losses: string[]`. Phase 1 adapters: json, jsonl, neo4j (cypher, csv), obsidian.

## CLI contract
`kg build|update <root>`, `kg analyze cycles|impact <file>|neighbors <id>|hubs`, `kg export <format> --out <dir>`, `kg report`. `--json` on analysis and report; exit code 0 ok, 1 error, 2 `analyze cycles` found runtime cycles. Impact = reverse transitive `imports` closure (type-only excluded), plus test files and docs that reference the affected files. Cycle = strongly connected components of size > 1 and self-loops, over `imports` only.
Library exports: `buildGraph, updateGraph, openStore, analyze, exportGraph`.
