# Security

Knowledge Graph Everything reads source trees it did not write. It treats every scanned file, every name inside it and every config file in the scanned repository as untrusted input.

## What it does about that

- **Secrets are never opened.** Files matching a deny-list (`.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`, `id_ed25519*`, `secrets/**`, `.npmrc`, `.netrc`, `credentials*`) are listed as skipped with the reason `secret-deny-list`, and their content is never read. A project config file can add excludes. It cannot remove the deny-list.
- **Secret-shaped text is redacted** (AWS, GitHub, Slack and JWT token shapes, private-key headers, URL credentials, `password = ...` style assignments) before anything is stored, printed or exported. This is pattern matching, not a guarantee: a secret in an unusual shape can pass through, so do not publish an export of a repository that holds secrets in source files.
- **Limits.** Files over 1 MB, lines over 10,000 characters, and scans over 20,000 files are cut off. The project config file can lower these limits, never raise them.
- **No network.** The code makes no network calls. This was checked by searching the source and the storage module for network APIs. It was not checked by running with the network disabled; CI has a job for that (`offline` in `.github/workflows/ci.yml`).
- **Exports cannot escape their folder.** Output paths are built from a fixed alphabet, links and Windows reserved names are refused, writes go through a temp file, and only files recorded in the folder's `.kg-export` manifest are ever replaced or deleted, and only if you have not edited them since.
- **Exported text is escaped for its target.** Cypher strings, CSV cells (formula-style cells can be prefixed with `--safe-csv`), Markdown and YAML frontmatter in Obsidian notes. Each export file carries a note that names come from scanned files and are untrusted.
- **Terminal output** strips control characters from anything that came from the scanned repository.
- **One writer at a time.** A lock file in `.kg/` stops two builds from writing the same database.

## What it does not do

- It does not run the code it scans, install its dependencies, or execute its scripts.
- It does not sandbox the TypeScript parser. A parser bug triggered by a hostile file is possible; run it on untrusted repositories in a container if that matters to you.
- Exports have been checked by parsers in the tests, not by Neo4j or Obsidian themselves. See [docs/validation.md](docs/validation.md).

## Reporting a vulnerability

Please report it privately through GitHub's "Report a vulnerability" option on the repository's Security tab, and do not open a public issue.
