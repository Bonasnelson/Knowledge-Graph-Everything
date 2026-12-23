#!/usr/bin/env node
import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { pathToFileURL } from 'node:url';
import { Command, CommanderError, Option } from 'commander';
import { AnalysisError, cycles, hubs, impact, type CycleScope } from './analysis.js';
import { affectedByChange, diffGraphs, formatDiffMarkdown, shortestPath, unusedCandidates, type GraphDiff, type UnusedCandidate } from './change.js';
import { communities, suggestLayers } from './communities.js';
import { analyzeHistory, snapshotHistory } from './history.js';
import { changedSince, commitHistory, GitError } from './git.js';
import { ignoreGraphFiles, watchProject } from './watch.js';
import { pastedTextFile } from './core/documents/index.js';
import { LlmError, type LlmClient } from './core/llm/client.js';
import { createAnthropicClient, DEFAULT_MODEL } from './llm/anthropic.js';
import { prepareLlmFiles } from './llm/prepare.js';
import { BuildError, buildGraph, updateGraph, type BuildReport } from './build.js';
import { searchGraph, SearchError, MAX_SEARCH_LIMIT } from './search.js';
import { createAgentDbEmbedder, embedderForSearch, embedGraph, EmbedError, semanticSearch, type Embedder } from './embed.js';
import { findEntityId } from './lookup.js';
import { loadConfigFile } from './config-file.js';
import { exportGraph, FORMATS } from './export/index.js';
import { ExportError } from './export/writer.js';
import { checkLayers, parseLayers } from './layers.js';
import { redact, safePrint } from './redact.js';
import { formatBuild, formatScipImport, formatSummary, summarize } from './report.js';
import { clearScip, importScip } from './scip-import.js';
import { staleOf } from './stale.js';
import { ENTITY_KINDS, type EntityKind } from './schema.js';
import { openStore, readGraph, StoreError, type KgStore } from './store.js';
import type { Graph } from './contracts.js';

export interface Io {
  out(text: string): void;
  err(text: string): void;
  cwd: string;
  /** Replaces the real embedding model; tests only. */
  embedder?: () => Promise<Embedder>;
  /** Standard input as chunks. Missing or throwing when nothing is piped in. */
  stdin?: () => AsyncIterable<Uint8Array>;
  /** Environment variables. Default: the process environment. */
  env?: Record<string, string | undefined>;
  /** Replaces the real model client; tests only. */
  llmClient?: (options: { apiKey: string; model?: string }) => Promise<LlmClient>;
  /** Ends a long-running command such as `kg watch`. Default: never. */
  signal?: AbortSignal;
  /** The real program's way to hand Ctrl+C to a command that stops itself (`kg watch`). Tests pass `signal` instead. */
  claimInterrupt?: () => AbortSignal;
  /** Serve MCP over this transport instead of standard input and output. For tests. */
  mcpTransport?: Transport;
}

/** The most piped text `kg build --text` reads. */
const MAX_STDIN_BYTES = 5 * 1024 * 1024;

async function readStdinText(io: Io): Promise<string> {
  if (io.stdin === undefined) throw new CliError('No text on standard input. Pipe some in, for example: cat notes.txt | kg build --text');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const c of io.stdin()) {
    size += c.length;
    if (size > MAX_STDIN_BYTES) throw new CliError('The text on standard input is more than 5 MB. Save it as a file and use --documents instead.');
    chunks.push(c);
  }
  const text = new TextDecoder().decode(Buffer.concat(chunks));
  if (text.trim() === '') throw new CliError('No text on standard input. Pipe some in, for example: cat notes.txt | kg build --text');
  return text;
}

/** A mistake by the person typing the command: reported plainly, exit code 1. */
class CliError extends Error {}

/** `analyze cycles` found cycles, or `analyze layers` found a forbidden dependency. */
const EXIT_FINDINGS = 2;

function version(): string {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}

function positiveInt(name: string): (v: string) => number {
  return (v) => {
    if (!/^[1-9]\d{0,8}$/.test(v)) throw new CliError(`${name} must be a positive whole number, not "${safePrint(v)}".`);
    return Number(v);
  };
}

export async function runCli(argv: string[], io: Io): Promise<number> {
  let code = 0;
  const line = (text: string) => io.out(text + '\n');
  const emit = (data: unknown, text: () => string, json: boolean) => line(json ? JSON.stringify(data, null, 2) : text());

  const dbFor = (o: { root: string; db?: string }) => (o.db ? resolve(io.cwd, o.db) : join(resolve(io.cwd, o.root), '.kg', 'graph.db'));

  async function withGraph<T>(o: { root: string; db?: string }, fn: (graph: Graph, store: KgStore) => Promise<T>): Promise<T> {
    return withGraphAt(dbFor(o), fn);
  }

  async function withGraphAt<T>(path: string, fn: (graph: Graph, store: KgStore) => Promise<T>): Promise<T> {
    // openStore creates missing folders and files, so look first: a read command must not create a database.
    const exists = await stat(path).then((s) => s.isFile(), () => false);
    if (!exists) throw new CliError(`No graph found at ${safePrint(path)}. Run "kg build" first.`);
    const store = await openStore(path);
    try {
      return await fn(await readGraph(store), store);
    } finally {
      await store.close();
    }
  }

  function resolveId(graph: Graph, aliases: Record<string, string>, arg: string): string {
    const id = findEntityId(graph, aliases, arg);
    if (id === undefined) throw new CliError(`No entity matches "${safePrint(arg)}". Use an id such as file:src/a.ts, or a path relative to the project root.`);
    return id;
  }

  const program = new Command('kg')
    .description('Build one knowledge graph of a codebase and export it to other tools.')
    .version(version())
    .showHelpAfterError()
    .exitOverride()
    .configureOutput({ writeOut: (s) => io.out(s), writeErr: (s) => io.err(s) });

  const rootOption = () => new Option('--root <dir>', 'project folder').default('.');
  const dbOption = () => new Option('--db <file>', 'graph database (default: <root>/.kg/graph.db)');
  const jsonOption = () => new Option('--json', 'machine-readable output');

  for (const mode of ['build', 'update'] as const) {
    program
      .command(`${mode} [root]`)
      .description(mode === 'build' ? 'Scan the project and rebuild the graph from scratch.' : 'Scan the project and re-read only files that changed.')
      .addOption(dbOption())
      .addOption(jsonOption())
      .option('--allow-broad-root', 'allow a drive root or home folder as the project root')
      .option('--documents', 'also read .txt, .pdf and .docx files, and find terms in them and in markdown')
      .option('--text', 'also read text from standard input (up to 5 MB) as pasted-text.txt')
      .option('--llm', 'ask a model to find the entities and relations in documents (build only; needs ANTHROPIC_API_KEY; shows the cost first)')
      .option('--llm-model <id>', `model for --llm (default ${DEFAULT_MODEL})`)
      .option('--yes', 'with --llm: go ahead after the cost estimate')
      .option('--history', 'also store how often each file changed in git (counts only, no names), for the MCP hotspots tool')
      .addOption(new Option('--commits <n>', 'with --history: how many recent commits to read').argParser(positiveInt('--commits')).default(1000))
      .action(async (rootArg: string | undefined, o: { db?: string; json?: boolean; allowBroadRoot?: boolean; documents?: boolean; text?: boolean; llm?: boolean; llmModel?: string; yes?: boolean; history?: boolean; commits: number }, cmd: Command) => {
        const root = resolve(io.cwd, rootArg ?? '.');
        if (!o.history && cmd.getOptionValueSource('commits') === 'cli') throw new CliError('--commits works with --history only.');
        if (o.llm) {
          if (mode !== 'build') throw new CliError('--llm works with "kg build" only: "kg update" would keep the old answers for unchanged files.');
          if (!o.documents && !o.text) throw new CliError('--llm needs --documents or --text: it reads documents, not code.');
        }
        const user = await loadConfigFile(root);
        const run = mode === 'build' ? buildGraph : updateGraph;
        let extraFiles = o.text ? [await pastedTextFile(await readStdinText(io))] : undefined;
        if (o.llm) {
          // The key comes from the environment only: an option would end up in shell history and process lists.
          const apiKey = (io.env ?? process.env).ANTHROPIC_API_KEY?.trim();
          if (apiKey === undefined || apiKey === '') throw new CliError('--llm needs your key in the ANTHROPIC_API_KEY environment variable.');
          try {
            const client = await (io.llmClient ?? createAnthropicClient)({ apiKey, model: o.llmModel });
            const prepared = await prepareLlmFiles({ root, user, allowBroadRoot: o.allowBroadRoot, extraFiles, client, confirmed: !!o.yes, out: io.out, err: io.err });
            if (prepared.files === undefined) return;
            extraFiles = prepared.files;
          } catch (e) {
            if (e instanceof LlmError) throw new CliError(safePrint(e.message));
            throw e;
          }
        }
        const report: BuildReport = await run({ root, dbPath: o.db ? resolve(io.cwd, o.db) : undefined, user, allowBroadRoot: o.allowBroadRoot, documents: o.documents, extraFiles });
        emit(report, () => formatBuild(mode, report), !!o.json);
        if (o.history) {
          const at = o.db ? resolve(io.cwd, o.db) : join(root, '.kg', 'graph.db');
          try {
            const commits = await commitHistory(root, { max: o.commits });
            const snapshot = await withGraphAt(at, async (g, store) => {
              const made = snapshotHistory(g, commits);
              await store.setMeta('history', JSON.stringify(made));
              return made;
            });
            if (!o.json) line(`Stored the change counts of ${snapshot.commits} commit${snapshot.commits === 1 ? '' : 's'} (${snapshot.skipped} left out as too large).`);
          } catch (e) {
            if (e instanceof GitError) throw new CliError(`The graph was built, but its history was not stored: ${safePrint(e.message)}`);
            throw e;
          }
        }
      });
  }

  program
    .command('path <from> <to>')
    .description('Why one file or symbol depends on another: the shortest chain of dependencies, with the line that creates each.')
    .addOption(rootOption()).addOption(dbOption()).addOption(jsonOption())
    .option('--include-types', 'also follow type-only dependencies')
    .action(async (from: string, to: string, o: { root: string; db?: string; json?: boolean; includeTypes?: boolean }) => {
      const found = await withGraph(o, async (g, store) => {
        const aliases = await store.aliases();
        return shortestPath(g, resolveId(g, aliases, from), resolveId(g, aliases, to), { includeTypes: o.includeTypes, aliases });
      });
      const text = () => {
        if (found === null) return `No dependency path from ${safePrint(from)} to ${safePrint(to)}.`;
        const rows = found.steps.map((s) => {
          const where = s.sourceFile === undefined ? '' : `, ${s.sourceFile}${s.line === undefined ? '' : `:${s.line}`}`;
          const quoted = s.evidence === undefined ? '' : `  ${s.evidence}`;
          return safePrint(`${s.from} -> ${s.to}  (${s.type}${where}, confidence ${s.confidence})${quoted}`);
        });
        return [...rows, `${found.steps.length} step${found.steps.length === 1 ? '' : 's'}, lowest confidence ${found.confidence}`].join('\n');
      };
      emit(found, text, !!o.json);
    });

  program
    .command('changed [files...]')
    .description('What a change reaches: the files that depend on the changed files, and the tests among them. Give files, or --since <git-ref>.')
    .addOption(rootOption()).addOption(dbOption()).addOption(jsonOption())
    .option('--since <ref>', 'use the files that differ from this git ref, such as origin/main (includes uncommitted and new files)')
    .option('--runtime-only', 'ignore type-only dependencies')
    .action(async (files: string[], o: { root: string; db?: string; json?: boolean; since?: string; runtimeOnly?: boolean }) => {
      if (files.length === 0 && o.since === undefined) throw new CliError('Say what changed: list files, or use --since <git-ref>.');
      const paths = [...files, ...(o.since === undefined ? [] : await changedSince(resolve(io.cwd, o.root), o.since))];
      const report = await withGraph(o, async (g) => affectedByChange(g, paths, { includeTypes: !o.runtimeOnly }));
      const text = () => {
        const list = (title: string, rows: string[]) => (rows.length === 0 ? [] : [`${title} (${rows.length})`, ...rows.map((r) => `  ${safePrint(r)}`)]);
        const out = [
          `${report.changed.length} changed file${report.changed.length === 1 ? '' : 's'} in the graph.`,
          ...list('Depend on them', report.affected.map((a) => `${a.depth}  ${a.id}${a.confidence < 1 ? `  (confidence ${a.confidence})` : ''}`)),
          ...list('Tests to run', report.tests.map((t) => `${t.id}  (${t.reason})`)),
          ...list('Not in the graph', report.unknown),
        ];
        return out.join('\n');
      };
      emit(report, text, !!o.json);
    });

  program
    .command('diff <base> [head]')
    .description('Compare two graphs of one project: new and removed dependencies, new cycles and layer violations. <base> and [head] are graph database files; head defaults to this project\'s graph.')
    .addOption(rootOption()).addOption(dbOption()).addOption(jsonOption())
    .option('--markdown', 'a pull-request comment')
    .option('--limit <n>', 'most items listed per section', positiveInt('--limit'), 30)
    .option('--fail-on <what>', 'exit 2 when the change adds any of: cycles, layers (comma-separated)')
    .action(async (baseArg: string, headArg: string | undefined, o: { root: string; db?: string; json?: boolean; markdown?: boolean; limit: number; failOn?: string }) => {
      const failOn = new Set((o.failOn ?? '').split(',').map((w) => w.trim()).filter((w) => w !== ''));
      for (const w of failOn) if (w !== 'cycles' && w !== 'layers') throw new CliError(`--fail-on takes cycles and/or layers, not "${safePrint(w)}".`);
      const rules = parseLayers((await loadConfigFile(resolve(io.cwd, o.root))).layers);
      if (failOn.has('layers') && rules.length === 0) throw new CliError('--fail-on layers needs "layers" in kg.config.json.');
      const read = (path: string) => withGraphAt(path, async (g) => g);
      const base = await read(resolve(io.cwd, baseArg));
      const head = await read(headArg === undefined ? dbFor(o) : resolve(io.cwd, headArg));
      const diff = diffGraphs(base, head, rules.length > 0 ? { layers: rules } : {});
      if (o.markdown) line(formatDiffMarkdown(diff, { limit: o.limit }));
      else emit(diff, () => formatDiffText(diff, o.limit), !!o.json);
      if ((failOn.has('cycles') && diff.cycles.added.length > 0) || (failOn.has('layers') && (diff.layerViolations?.added.length ?? 0) > 0)) code = EXIT_FINDINGS;
    });

  const scipCmd = program.command('scip').description('Edges resolved by a compiler-backed indexer (SCIP), added to the graph at confidence 1.0.');
  scipCmd
    .command('import <index>')
    .description('Read a SCIP index (for example index.scip from scip-typescript, scip-java or rust-analyzer) and add its calls, references, extends and implements edges. Run "kg build" first. The edges are applied again on every update; those whose files changed are dropped until you import again.')
    .addOption(rootOption()).addOption(dbOption()).addOption(jsonOption())
    .action(async (index: string, o: { root: string; db?: string; json?: boolean }) => {
      const root = resolve(io.cwd, o.root);
      const user = await loadConfigFile(root);
      const r = await importScip(resolve(io.cwd, index), { root, dbPath: o.db ? resolve(io.cwd, o.db) : undefined, user });
      emit(r, () => formatScipImport(r), !!o.json);
    });
  scipCmd
    .command('clear')
    .description('Forget the imported SCIP index and take its edges out of the graph.')
    .addOption(rootOption()).addOption(dbOption()).addOption(jsonOption())
    .action(async (o: { root: string; db?: string; json?: boolean }) => {
      const root = resolve(io.cwd, o.root);
      const user = await loadConfigFile(root);
      const report = await clearScip({ root, dbPath: o.db ? resolve(io.cwd, o.db) : undefined, user });
      emit(report, () => formatBuild('update', report), !!o.json);
    });

  const analyze = program.command('analyze').description('Questions about the stored graph.');

  analyze
    .command('cycles')
    .description('Find import cycles between files. Exits 2 when any are found.')
    .addOption(rootOption()).addOption(dbOption()).addOption(jsonOption())
    .addOption(new Option('--scope <scope>', 'which edges count').choices(['runtime', 'type', 'all']).default('runtime'))
    .option('--include-dynamic', 'count dynamic import() edges')
    .action(async (o: { root: string; db?: string; json?: boolean; scope: CycleScope; includeDynamic?: boolean }) => {
      const found = await withGraph(o, async (g) => cycles(g, { scope: o.scope, includeDynamic: o.includeDynamic }));
      emit(found, () => (found.length === 0 ? 'No cycles found.' : found.map((c) => `Cycle of ${c.nodes.length}: ${c.path.map(safePrint).join(' -> ')}`).join('\n')), !!o.json);
      if (found.length > 0) code = EXIT_FINDINGS;
    });

  analyze
    .command('layers')
    .description('Check the layer rules in kg.config.json: each layer may depend only on the layers it allows. Exits 2 on violations.')
    .addOption(rootOption()).addOption(dbOption()).addOption(jsonOption())
    .action(async (o: { root: string; db?: string; json?: boolean }) => {
      const rules = parseLayers((await loadConfigFile(resolve(io.cwd, o.root))).layers);
      if (rules.length === 0) throw new CliError('No layers are configured. Add "layers" to kg.config.json; see docs/usage.md.');
      const found = await withGraph(o, async (g) => checkLayers(g, rules));
      const line = (v: (typeof found)[number]) => {
        const where = v.sourceFile === undefined ? v.type : `${v.type}, ${v.sourceFile}${v.line === undefined ? '' : `:${v.line}`}`;
        return `${safePrint(v.fromLayer)} -> ${safePrint(v.toLayer)}: ${safePrint(v.from)} -> ${safePrint(v.to)} (${safePrint(where)})`;
      };
      emit(found, () => (found.length === 0 ? 'No layer violations.' : found.map(line).join('\n')), !!o.json);
      if (found.length > 0) code = EXIT_FINDINGS;
    });

  analyze
    .command('impact <entity>')
    .description('Everything that depends on a file or symbol, directly or indirectly.')
    .addOption(rootOption()).addOption(dbOption()).addOption(jsonOption())
    .option('--include-types', 'also follow type-only dependencies')
    .addOption(new Option('--max-depth <n>', 'stop after n steps').argParser(positiveInt('--max-depth')))
    .action(async (arg: string, o: { root: string; db?: string; json?: boolean; includeTypes?: boolean; maxDepth?: number }) => {
      const hits = await withGraph(o, async (g, store) => {
        const aliases = await store.aliases();
        return impact(g, resolveId(g, aliases, arg), { includeTypes: o.includeTypes, maxDepth: o.maxDepth, aliases });
      });
      emit(
        hits,
        () => (hits.length === 0 ? 'Nothing depends on it.' : hits.map((h) => `${h.depth}  ${safePrint(h.id)}  (${h.via}, confidence ${h.confidence})`).join('\n')),
        !!o.json,
      );
    });

  analyze
    .command('unused')
    .description('Code that looks unused: exported symbols and source files nothing depends on. Places to look, not code to delete.')
    .addOption(rootOption()).addOption(dbOption()).addOption(jsonOption())
    .option('--include-types', 'also list exported interfaces and type aliases (many false alarms)')
    .addOption(new Option('--limit <n>', 'most items listed per section').argParser(positiveInt('--limit')).default(50))
    .action(async (o: { root: string; db?: string; json?: boolean; limit: number; includeTypes?: boolean }) => {
      const report = await withGraph(o, async (g) => unusedCandidates(g, { includeTypes: o.includeTypes }));
      const row = (c: UnusedCandidate) =>
        safePrint(`${c.id}  ${c.file}${c.line === undefined ? '' : `:${c.line}`}${c.reason === 'tests-only' ? '  [only tests use it]' : ''}${c.documented ? '  [mentioned in docs]' : ''}`);
      const text = () => {
        const part = (title: string, rows: UnusedCandidate[]) =>
          rows.length === 0 ? [] : [`${title} (${rows.length})`, ...rows.slice(0, o.limit).map((c) => `  ${row(c)}`), ...(rows.length > o.limit ? [`  ...and ${rows.length - o.limit} more`] : []), ''];
        const out = [...part('Exported symbols nothing depends on', report.symbols), ...part('Files nothing imports', report.files)];
        if (out.length === 0) return 'Nothing looks unused.';
        return [...out, 'These have no dependency edge in the graph. A dynamic import, a public API, a framework that finds files by name or a script run by hand leaves no edge, so check before deleting.'].join('\n');
      };
      emit(report, text, !!o.json);
    });

  analyze
    .command('communities')
    .description('Groups of files that depend on each other more than on the rest, named by folder. Compare them with the folders, or print a layers block with --suggest-layers.')
    .addOption(rootOption()).addOption(dbOption()).addOption(jsonOption())
    .option('--runtime-only', 'ignore type-only dependencies')
    .option('--include-tests', 'count test files too')
    .option('--suggest-layers', 'print a "layers" block for kg.config.json that matches the groups')
    .addOption(new Option('--limit <n>', 'most files listed per group').argParser(positiveInt('--limit')).default(10))
    .action(async (o: { root: string; db?: string; json?: boolean; runtimeOnly?: boolean; includeTests?: boolean; suggestLayers?: boolean; limit: number }) => {
      const found = await withGraph(o, async (g) => {
        const report = communities(g, { includeTypes: !o.runtimeOnly, includeTests: o.includeTests });
        return { report, layers: o.suggestLayers ? suggestLayers(g, report) : undefined };
      });
      if (found.layers !== undefined) return line(JSON.stringify({ layers: found.layers }, null, 2));
      const { report } = found;
      const plural = (k: number, word: string) => `${k} ${word}${k === 1 ? '' : 's'}`;
      const name = (id: string) => safePrint(id.replace(/^file:/, ''));
      const text = () => {
        const files = report.communities.reduce((total, c) => total + c.size, 0);
        const head = `${plural(report.communities.length, 'group')}, ${plural(files, 'file')} (modularity ${Number(report.modularity.toFixed(2))}); ${plural(report.unassigned.length, 'file')} in no group.`;
        const groups = report.communities.flatMap((c) => [
          '',
          safePrint(`${c.name}  ${plural(c.size, 'file')}, cohesion ${c.cohesion}`),
          ...c.files.slice(0, o.limit).map((id) => `  ${name(id)}`),
          ...(c.files.length > o.limit ? [`  ...and ${c.files.length - o.limit} more`] : []),
        ]);
        const rest = report.unassigned.length - o.limit;
        const none = report.unassigned.length === 0 ? [] : ['', `No group: ${report.unassigned.slice(0, o.limit).map(name).join(', ')}${rest > 0 ? `, ...and ${rest} more` : ''}`];
        return [...[head], ...groups, ...none].join('\n');
      };
      emit(report, text, !!o.json);
    });

  const historyReport = async (o: { root: string; db?: string; commits: number; maxFiles: number; minTogether?: number }) => {
    const commits = await commitHistory(resolve(io.cwd, o.root), { max: o.commits });
    return withGraph(o, async (g) => analyzeHistory(g, commits, { maxFilesPerCommit: o.maxFiles, minTogether: o.minTogether }));
  };
  const historyOptions = (cmd: Command) =>
    cmd
      .addOption(new Option('--commits <n>', 'how many recent commits to read').argParser(positiveInt('--commits')).default(1000))
      .addOption(new Option('--max-files <n>', 'leave out a commit that touches more files than this').argParser(positiveInt('--max-files')).default(50));
  const readLine = (r: { commits: number; skipped: number }) => `Read ${r.commits} commit${r.commits === 1 ? '' : 's'} (${r.skipped} left out as too large).`;
  const bare = (id: string) => safePrint(id.replace(/^file:/, ''));

  historyOptions(analyze.command('hotspots'))
    .description('Files that change often and that other files depend on, from the git history. Authors are counted, never named.')
    .addOption(rootOption()).addOption(dbOption()).addOption(jsonOption())
    .addOption(new Option('--top <n>', 'how many to list').argParser(positiveInt('--top')).default(15))
    .action(async (o: { root: string; db?: string; json?: boolean; commits: number; maxFiles: number; top: number }) => {
      const report = await historyReport(o);
      const text = () =>
        [
          `${readLine(report)} Files that change often and that others depend on come first.`,
          ...report.hotspots.slice(0, o.top).map((h) => `${h.score}  ${bare(h.id)}  commits ${h.commits}, authors ${h.authors}, dependants ${h.dependants}`),
        ].join('\n');
      emit(report, text, !!o.json);
    });

  historyOptions(analyze.command('cochange'))
    .description('Files that change in the same commits, from the git history, and whether the code links them. A pair with no dependency is coupling the graph does not show.')
    .addOption(rootOption()).addOption(dbOption()).addOption(jsonOption())
    .addOption(new Option('--min-together <n>', 'fewest shared commits for a pair').argParser(positiveInt('--min-together')).default(3))
    .option('--hidden', 'only pairs with no dependency between them')
    .addOption(new Option('--top <n>', 'how many pairs to list').argParser(positiveInt('--top')).default(20))
    .action(async (o: { root: string; db?: string; json?: boolean; commits: number; maxFiles: number; minTogether: number; hidden?: boolean; top: number }) => {
      const full = await historyReport(o);
      const report = { ...full, coChanges: o.hidden ? full.coChanges.filter((c) => !c.linked) : full.coChanges };
      const text = () => {
        const rows = report.coChanges.slice(0, o.top).map((c) => `${c.similarity}  ${c.together} together  ${bare(c.a)}  ${bare(c.b)}  (${c.linked ? 'linked' : 'no dependency'})`);
        return [`${readLine(report)} Pairs changed together in at least ${o.minTogether} commits, most alike first.`, ...(rows.length === 0 ? ['No pair of files changed together often enough.'] : rows)].join('\n');
      };
      emit(report, text, !!o.json);
    });

  analyze
    .command('neighbors <entity>')
    .description('Entities directly connected to a file or symbol.')
    .addOption(rootOption()).addOption(dbOption()).addOption(jsonOption())
    .addOption(new Option('--direction <d>', 'edge direction').choices(['in', 'out', 'both']).default('both'))
    .addOption(new Option('--depth <n>', 'steps to follow').argParser(positiveInt('--depth')).default(1))
    .action(async (arg: string, o: { root: string; db?: string; json?: boolean; direction: 'in' | 'out' | 'both'; depth: number }) => {
      const found = await withGraph(o, async (g, store) => store.neighbors(resolveId(g, await store.aliases(), arg), { direction: o.direction, depth: o.depth }));
      emit(found, () => (found.length === 0 ? 'No neighbours.' : found.map((e) => `${safePrint(e.id)}  (${e.kind})`).join('\n')), !!o.json);
    });

  analyze
    .command('hubs')
    .description('The most connected entities.')
    .addOption(rootOption()).addOption(dbOption()).addOption(jsonOption())
    .addOption(new Option('--top <n>', 'how many to list').argParser(positiveInt('--top')).default(10))
    .addOption(new Option('--kind <kind>', 'only this kind of entity').choices([...ENTITY_KINDS]))
    .action(async (o: { root: string; db?: string; json?: boolean; top: number; kind?: EntityKind }) => {
      const found = await withGraph(o, async (g) => hubs(g, { top: o.top, kind: o.kind }));
      emit(found, () => found.map((h) => `${h.total}  ${safePrint(h.id)}  (in ${h.fanIn}, out ${h.fanOut})`).join('\n') || 'No dependencies found.', !!o.json);
    });

  program
    .command('export <format>')
    .description(`Write the graph in another format (${FORMATS.join(', ')}) into a folder.`)
    .addOption(rootOption()).addOption(dbOption()).addOption(jsonOption())
    .requiredOption('--out <dir>', 'folder to write into')
    .option('--force', 'write into a non-empty folder that has no export manifest; files that are not ours are still left alone')
    .option('--safe-csv', 'prefix CSV text cells that spreadsheets would read as formulas')
    .option('--history', 'html only: read the git history and size the files that change most where much depends on them')
    .addOption(new Option('--commits <n>', 'with --history: how many recent commits to read').argParser(positiveInt('--commits')).default(1000))
    .action(async (format: string, o: { root: string; db?: string; json?: boolean; out: string; force?: boolean; safeCsv?: boolean; history?: boolean; commits: number }) => {
      if (o.history && format !== 'html') throw new CliError('--history works with the html format only.');
      const history = o.history ? await commitHistory(resolve(io.cwd, o.root), { max: o.commits }) : undefined;
      const result = await withGraph(o, (g) => exportGraph(g, format, resolve(io.cwd, o.out), { force: o.force, safeCsv: o.safeCsv, ...(history ? { history } : {}) }));
      emit(
        result,
        () => {
          const lines = [`Wrote ${result.files.length} files to ${safePrint(o.out)}.`];
          for (const s of result.skipped ?? []) lines.push(`Left alone (${s.reason}): ${safePrint(s.path)}`);
          for (const r of result.removed ?? []) lines.push(`Removed stale file: ${safePrint(r)}`);
          for (const l of result.losses) lines.push(`Not represented: ${safePrint(l)}`);
          return lines.join('\n');
        },
        !!o.json,
      );
    });

  program
    .command('search <query>')
    .description('Find entities by words in their name, path or description. No model or network needed.')
    .addOption(rootOption()).addOption(dbOption()).addOption(jsonOption())
    .addOption(new Option('--limit <n>', `how many to list (at most ${MAX_SEARCH_LIMIT})`).argParser(positiveInt('--limit')).default(10))
    .addOption(new Option('--kind <kind>', 'only this kind of entity').choices([...ENTITY_KINDS]))
    .option('--semantic', 'rank by meaning instead of words; needs "kg embed" first')
    .action(async (query: string, o: { root: string; db?: string; json?: boolean; limit: number; kind?: EntityKind; semantic?: boolean }) => {
      const opts = { limit: o.limit, ...(o.kind ? { kinds: [o.kind] } : {}) };
      const found = await withGraph(o, async (g, store) =>
        o.semantic ? semanticSearch(g, store, await embedderForSearch(store, io.embedder), query, opts) : searchGraph(g, query, opts),
      );
      emit(
        found,
        () =>
          found.length === 0
            ? 'No matches.'
            : found.map((h) => `${h.score}  ${safePrint(h.id)}  (${h.kind}${h.file_path ? `, ${safePrint(h.file_path)}${h.line_start ? `:${h.line_start}` : ''}` : ''})`).join('\n'),
        !!o.json,
      );
    });

  program
    .command('embed')
    .description('Make a vector per entity for "kg search --semantic". Loads an embedding model: the first run downloads about 90 MB.')
    .addOption(rootOption()).addOption(dbOption()).addOption(jsonOption())
    .action(async (o: { root: string; db?: string; json?: boolean }) => {
      const result = await withGraph(o, async (g, store) => {
        io.err('Loading the embedding model (the first run downloads about 90 MB)...\n');
        return embedGraph(g, store, await (io.embedder ?? createAgentDbEmbedder)());
      });
      emit(result, () => `Embedded ${result.embedded}, kept ${result.kept}, removed ${result.removed}.`, !!o.json);
    });

  program
    .command('report')
    .description('Counts of what the stored graph holds, and what could not be resolved.')
    .addOption(rootOption()).addOption(dbOption()).addOption(jsonOption())
    .action(async (o: { root: string; db?: string; json?: boolean }) => {
      const s = await withGraph(o, async (g, store) => summarize(g, await store.lastRun(), await staleOf(resolve(io.cwd, o.root), store)));
      emit(s, () => formatSummary(s), !!o.json);
    });

  program
    .command('watch [root]')
    .description('Update the graph now and whenever files change, until you press Ctrl+C. Keeps "kg mcp" and the analyses current.')
    .addOption(dbOption())
    .option('--debounce <ms>', 'wait this long after the last change before updating', '300')
    .option('--allow-broad-root', 'allow a drive root or home folder as the project root')
    .option('--documents', 'also read .txt, .pdf and .docx files, and find terms in them and in markdown')
    .action(async (rootArg: string | undefined, o: { db?: string; debounce: string; allowBroadRoot?: boolean; documents?: boolean }) => {
      const root = resolve(io.cwd, rootArg ?? '.');
      const debounceMs = parseDebounce(o.debounce);
      if (!(await stat(root).then((s) => s.isDirectory(), () => false))) throw new CliError(`The project folder does not exist or is not a folder: ${safePrint(root)}`);
      const dbPath = o.db ? resolve(io.cwd, o.db) : undefined;
      const user = await loadConfigFile(root);
      let first = true;
      const update = async () => {
        const report = await updateGraph({ root, dbPath, user, allowBroadRoot: o.allowBroadRoot, documents: o.documents });
        // A save that changes nothing in the graph (an ignored file, the same content) stays quiet.
        if (first) io.out(`${formatBuild('update', report)}\n`);
        else if (report.filesChanged + report.filesDeleted + report.filesMoved > 0) {
          // The skipped-file list and the warnings repeat the first report, so later updates say only what moved.
          io.out(`Updated: ${report.filesChanged} changed, ${report.filesDeleted} deleted, ${report.filesMoved} moved. ${report.entities} entities, ${report.relationships} relationships, ${report.unresolved} unresolved.\n`);
        }
        first = false;
      };
      io.out(`Watching ${safePrint(root)}. Press Ctrl+C to stop.\n`);
      await watchProject({
        root,
        update,
        onError: (e) => io.err(`Update failed: ${describe(e)}\n`),
        debounceMs,
        ignore: ignoreGraphFiles(root, dbPath ?? join(root, '.kg', 'graph.db')),
        signal: io.claimInterrupt ? io.claimInterrupt() : io.signal,
      });
    });

  program
    .command('mcp [root]')
    .description('Serve the stored graph to an AI agent over MCP on stdin and stdout. Read-only; run "kg build" first. With --watch it also keeps the graph current.')
    .addOption(dbOption())
    .option('--watch', 'update the graph whenever files change, so answers follow your edits (progress and errors go to stderr)')
    .option('--debounce <ms>', 'with --watch: wait this long after the last change before updating', '300')
    .option('--allow-broad-root', 'with --watch: allow a drive root or home folder as the project root')
    .option('--documents', 'with --watch: also read .txt, .pdf and .docx files, as "kg build --documents" does')
    .action(async (rootArg: string | undefined, o: { db?: string; watch?: boolean; debounce: string; allowBroadRoot?: boolean; documents?: boolean }) => {
      const root = resolve(io.cwd, rootArg ?? '.');
      const debounceMs = o.watch ? parseDebounce(o.debounce) : 300;
      const db = dbFor({ root: rootArg ?? '.', db: o.db });
      if (!(await stat(db).then((s) => s.isFile(), () => false))) throw new CliError(`No graph found at ${safePrint(db)}. Run "kg build" first.`);
      const { serveMcp } = await import('./mcp.js');
      const session = await serveMcp({ root, db, ...(o.watch ? { watching: true } : {}), ...(io.embedder ? { embedder: io.embedder } : {}) }, io.mcpTransport);
      if (!o.watch) return;
      // Standard output belongs to the protocol, so everything the watcher has to say goes to the error stream.
      const stop = new AbortController();
      void session.closed.then(() => stop.abort());
      const interrupt = io.claimInterrupt ? io.claimInterrupt() : io.signal;
      interrupt?.addEventListener('abort', () => {
        stop.abort();
        void session.close();
      });
      const user = await loadConfigFile(root);
      await watchProject({
        root,
        update: async () => void (await updateGraph({ root, dbPath: o.db ? resolve(io.cwd, o.db) : undefined, user, allowBroadRoot: o.allowBroadRoot, documents: o.documents })),
        onError: (e) => io.err(`Update failed: ${describe(e)}\n`),
        debounceMs,
        ignore: ignoreGraphFiles(root, db),
        signal: stop.signal,
      });
    });

  try {
    await program.parseAsync(argv, { from: 'user' });
    return code;
  } catch (err) {
    if (err instanceof CommanderError) return err.exitCode === 0 ? 0 : 1;
    io.err(`error: ${describe(err)}\n`);
    return 1;
  }
}

function formatDiffText(d: GraphDiff, limit: number): string {
  const out = [
    `Entities: +${d.entities.added.length} -${d.entities.removed.length}`,
    `Dependencies: +${d.relationships.added.length} -${d.relationships.removed.length}`,
    `Cycles: +${d.cycles.added.length} -${d.cycles.removed.length}`,
  ];
  if (d.layerViolations) out.push(`Layer violations: +${d.layerViolations.added.length} -${d.layerViolations.removed.length}`);
  const list = (title: string, rows: string[]) => {
    if (rows.length === 0) return;
    out.push('', `${title} (${rows.length})`, ...rows.slice(0, limit).map((r) => `  ${safePrint(r)}`));
    if (rows.length > limit) out.push(`  ...and ${rows.length - limit} more`);
  };
  const edge = (r: GraphDiff['relationships']['added'][number]) => `${r.from} -> ${r.to}  (${r.type}${r.sourceFile === undefined ? '' : `, ${r.sourceFile}${r.line === undefined ? '' : `:${r.line}`}`})`;
  list('New cycles', d.cycles.added.map((c) => c.path.join(' -> ')));
  list('New layer violations', (d.layerViolations?.added ?? []).map((v) => `${v.fromLayer} -> ${v.toLayer}: ${v.from} -> ${v.to}  (${v.type})`));
  list('Added dependencies', d.relationships.added.map(edge));
  list('Removed dependencies', d.relationships.removed.map(edge));
  return out.join('\n');
}

function describe(err: unknown): string {
  if (err instanceof BuildError && err.problems.length > 0) {
    const shown = err.problems.slice(0, 10).map((p) => `\n  ${safePrint(p.code)}: ${safePrint(p.message)}`);
    return safePrint(err.message) + shown.join('');
  }
  if (err instanceof CliError || err instanceof BuildError || err instanceof ExportError || err instanceof AnalysisError || err instanceof GitError || err instanceof SearchError || err instanceof EmbedError || err instanceof StoreError) {
    return safePrint(err.message);
  }
  // Anything else is unexpected; keep the message (paths may hold secrets, so redact) but never a stack trace.
  return safePrint(redact(err instanceof Error ? err.message : String(err)));
}

function parseDebounce(text: string): number {
  if (!/^\d+$/.test(text) || Number(text) < 10 || Number(text) > 60000) throw new CliError('--debounce must be a whole number of milliseconds from 10 to 60000.');
  return Number(text);
}

/**
 * Ctrl+C and termination. A command that can stop itself cleanly (kg watch) claims the interrupt and gets a signal;
 * for every other command the first interrupt ends the process, as it would without any handler.
 * A second interrupt reaches the default behaviour, so a command that is slow to stop can still be killed.
 */
export function interruptHandling(proc: { once(signal: string, listener: () => void): unknown }, exit: (code: number) => void): { claim(): AbortSignal } {
  const stop = new AbortController();
  let claimed = false;
  for (const sig of ['SIGINT', 'SIGTERM']) proc.once(sig, () => (claimed ? stop.abort() : exit(130)));
  return {
    claim: () => {
      claimed = true;
      return stop.signal;
    },
  };
}

// Run only when started as the program, not when imported by tests or the library.
const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  const interrupt = interruptHandling(process, (code) => process.exit(code));
  runCli(process.argv.slice(2), { claimInterrupt: interrupt.claim, out: (s) => void process.stdout.write(s), err: (s) => void process.stderr.write(s), cwd: process.cwd(), stdin: () => {
      if (process.stdin.isTTY) throw new CliError('No text on standard input. Pipe some in, for example: cat notes.txt | kg build --text');
      return process.stdin;
    },
  }).then(
    (c) => {
      process.exitCode = c;
    },
  );
}
