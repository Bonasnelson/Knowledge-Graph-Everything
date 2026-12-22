import type { Graph, Problem, RawRef } from '../contracts.js';
import { extractFile } from '../extract/index.js';
import { safePrint } from '../redact.js';
import { deriveResolverConfig, resolveGraph } from '../resolve.js';
import type { Entity } from '../schema.js';
import type { ScanFile } from '../scan.js';
import { validateGraph } from '../validate.js';

// The pipeline between "files in memory" and "graph in memory". It touches no disk, no database and no
// Node built-in, so the CLI, a browser worker and the desktop app all run this same code.

/** The package name when the root package.json has one, else the fallback (a folder name), else "project". */
export function projectNameOf(rootPackageJson: string | undefined, fallback: string): string {
  if (rootPackageJson !== undefined) {
    try {
      const name = (JSON.parse(rootPackageJson) as { name?: unknown }).name;
      if (typeof name === 'string' && name.trim() !== '') return safePrint(name.trim());
    } catch {
      // not valid JSON: use the fallback
    }
  }
  return safePrint(fallback) || 'project';
}

export interface ResolveAndValidateInput {
  projectName: string;
  /** Every scanned file, for the resolver's package and workspace settings. */
  files: readonly { path: string; content: string }[];
  /** Raw entities and references as extracted. */
  entities: Entity[];
  refs: RawRef[];
}

/** Resolve references across files into one graph, then validate it. Callers decide what to do with errors. */
export function resolveAndValidate(input: ResolveAndValidateInput): { graph: Graph; problems: Problem[] } {
  const { graph } = resolveGraph({
    projectName: input.projectName,
    entities: input.entities,
    refs: input.refs,
    config: deriveResolverConfig(input.files),
  });
  return { graph, problems: validateGraph(graph) };
}

export interface BuildFromFilesOptions {
  /** Used when the root package.json gives no name. */
  projectName: string;
  /** Read documents: terms and mentions from text, PDF and Word files, and from markdown. Default: off. */
  documents?: boolean;
}

export interface BuildFromFilesResult {
  graph: Graph;
  /** Validator findings (errors and warnings). */
  problems: Problem[];
  /** Files an extractor could not parse. The rest of the graph is still built. */
  errors: Problem[];
}

/** Extract every file, resolve across them and validate: files in, graph out. */
export function buildFromFiles(files: readonly ScanFile[], options: BuildFromFilesOptions): BuildFromFilesResult {
  const entities: Entity[] = [];
  const refs: RawRef[] = [];
  const errors: Problem[] = [];
  for (const file of files) {
    const extraction = extractFile(file, { documents: options.documents === true });
    entities.push(...extraction.entities);
    refs.push(...extraction.refs);
    if (extraction.error !== undefined) {
      errors.push({ severity: 'warning', code: 'extract-failed', message: safePrint(extraction.error), path: file.path });
    }
  }
  const projectName = projectNameOf(files.find((f) => f.path === 'package.json')?.content, options.projectName);
  const { graph, problems } = resolveAndValidate({ projectName, files, entities, refs });
  return { graph, problems, errors };
}
