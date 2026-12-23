import { sha256Hex } from './core/sha256.js';
import { NODE_BUILTINS } from './core/builtins.js';
import picomatch from 'picomatch';
import ts from 'typescript';
import type { Graph, RawRef } from './contracts.js';
import { dirId, entityId, externalId, normalizePath, parseEntityId, projectId, relationshipId, termId } from './ids.js';
import { safePrint } from './redact.js';
import { createGoIndex, isGoPath, isGoTestPath, parseGoMod } from './resolve-go.js';
import { createNamespaceIndex, isBuiltinNamespace, isNamespacedPath } from './resolve-namespaced.js';
import { createRustIndex, isBuiltinCrate, isRustPath, parseCargoName, type RustCrate } from './resolve-rust.js';
import { createPythonIndex, PYTHON_BUILTIN_CLASSES, type PyTarget } from './resolve-python.js';
import { CONFIDENCE, GLOBAL_KINDS, REL_WEIGHTS, type Entity, type EntityKind, type RelType, type Relationship, type Unresolved } from './schema.js';

/** Resolution never touches the disk: files live under this virtual root. */
const ROOT = '/kg-root';
const MAX_LINES_KEPT = 20;
/** Go's predeclared types: embedding one is not a link to anything in the repo. */
const GO_PREDECLARED = new Set(['error', 'any', 'comparable', 'string', 'bool', 'byte', 'rune', 'int', 'int8', 'int16', 'int32', 'int64', 'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'uintptr', 'float32', 'float64', 'complex64', 'complex128']);

// ---------------------------------------------------------------------------------------------
// Resolver configuration: the few facts about package.json and tsconfig that module resolution needs.
// It is derived once at scan time, stored as small JSON, and reused so that an incremental run does not
// have to re-read those files.
// ---------------------------------------------------------------------------------------------

export interface PackageInfo {
  name?: string;
  main?: string;
  module?: string;
  types?: string;
  typings?: string;
  type?: string;
  exports?: unknown;
}

export interface ResolverConfig {
  /** `ts.CompilerOptions` as plain JSON. Paths are absolute under the virtual root. */
  options: Record<string, unknown>;
  /** Keyed by repo-relative path of each scanned package.json. */
  packageJsons: Record<string, PackageInfo>;
  workspaces: { name: string; dir: string }[];
  /** Each scanned go.mod: where it lives and the module path it declares. Absent when the repo has none. */
  goModules?: { dir: string; module: string }[];
  /** Each scanned Cargo.toml: where it lives and the crate name it gives (none for a workspace root). Absent when the repo has none. */
  cargoCrates?: RustCrate[];
}

const LENIENT_OPTIONS: ts.CompilerOptions = {
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  module: ts.ModuleKind.ESNext,
  target: ts.ScriptTarget.ESNext,
  allowJs: true,
  resolveJsonModule: true,
  allowImportingTsExtensions: true,
};

function dirOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i === -1 ? '' : path.slice(0, i);
}

function pickPackage(text: string): { info: PackageInfo; workspaces: string[] } | undefined {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return undefined;
  const j = json as Record<string, unknown>;
  const info: PackageInfo = {};
  for (const k of ['name', 'main', 'module', 'types', 'typings', 'type'] as const) {
    if (typeof j[k] === 'string') info[k] = j[k] as string;
  }
  if (j.exports !== undefined && JSON.stringify(j.exports).length <= 20_000) info.exports = j.exports;
  const ws = j.workspaces;
  const patterns = Array.isArray(ws)
    ? ws
    : typeof ws === 'object' && ws !== null && Array.isArray((ws as { packages?: unknown }).packages)
      ? (ws as { packages: unknown[] }).packages
      : [];
  return { info, workspaces: patterns.filter((p): p is string => typeof p === 'string') };
}

/** Read the scanned package.json and root tsconfig files and distil what resolution needs. */
export function deriveResolverConfig(files: readonly { path: string; content: string }[]): ResolverConfig {
  const text = new Map(files.map((f) => [normalizePath(f.path), f.content]));
  const packageJsons: Record<string, PackageInfo> = {};
  let rootWorkspaces: string[] = [];
  for (const [path, content] of [...text].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (path.slice(path.lastIndexOf('/') + 1) !== 'package.json') continue;
    const p = pickPackage(content);
    if (!p) continue;
    packageJsons[path] = p.info;
    if (path === 'package.json') rootWorkspaces = p.workspaces;
  }

  const goModules: { dir: string; module: string }[] = [];
  for (const [path, content] of [...text].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (path.slice(path.lastIndexOf('/') + 1) !== 'go.mod') continue;
    const module = parseGoMod(content);
    if (module) goModules.push({ dir: dirOf(path), module });
  }

  const workspaces: { name: string; dir: string }[] = [];
  const positive = rootWorkspaces.filter((g) => !g.startsWith('!')).map((g) => g.replace(/^\.\//, '').replace(/\/$/, ''));
  const negative = rootWorkspaces.filter((g) => g.startsWith('!')).map((g) => g.slice(1).replace(/^\.\//, '').replace(/\/$/, ''));
  if (positive.length > 0) {
    const isPos = picomatch(positive);
    const isNeg = negative.length > 0 ? picomatch(negative) : () => false;
    for (const [path, info] of Object.entries(packageJsons)) {
      const dir = dirOf(path);
      if (dir !== '' && info.name && isPos(dir) && !isNeg(dir)) workspaces.push({ name: info.name, dir });
    }
  }

  let options: ts.CompilerOptions = {};
  const tsconfig = text.get('tsconfig.json');
  if (tsconfig !== undefined) {
    const rel = (p: string): string => normalizePath(p.startsWith(ROOT + '/') ? p.slice(ROOT.length + 1) : p);
    const host: ts.ParseConfigHost = {
      useCaseSensitiveFileNames: true,
      readDirectory: () => [],
      fileExists: (p) => text.has(rel(p)),
      readFile: (p) => text.get(rel(p)),
    };
    const parsed = ts.parseConfigFileTextToJson(`${ROOT}/tsconfig.json`, tsconfig);
    if (!parsed.error && parsed.config) {
      options = ts.parseJsonConfigFileContent(parsed.config, host, ROOT, undefined, `${ROOT}/tsconfig.json`).options;
    }
  }
  options = JSON.parse(JSON.stringify(options)) as ts.CompilerOptions;
  delete options.configFilePath;

  // A workspace package name resolves to its directory, unless the user's own paths already claim the name.
  if (workspaces.length > 0) {
    const paths: Record<string, string[]> = { ...(options.paths ?? {}) };
    for (const w of workspaces) {
      if (!(w.name in paths)) paths[w.name] = [`${ROOT}/${w.dir}`];
      if (!(`${w.name}/*` in paths)) paths[`${w.name}/*`] = [`${ROOT}/${w.dir}/*`];
    }
    options.paths = paths;
    if (options.pathsBasePath === undefined && options.baseUrl === undefined) options.pathsBasePath = ROOT;
  }
  const cargoCrates: RustCrate[] = [];
  for (const [path, content] of [...text].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (path.slice(path.lastIndexOf('/') + 1) !== 'Cargo.toml') continue;
    const name = parseCargoName(content);
    cargoCrates.push({ dir: dirOf(path), ...(name !== undefined ? { name } : {}) });
  }
  return { options: options as Record<string, unknown>, packageJsons, workspaces, ...(goModules.length > 0 ? { goModules } : {}), ...(cargoCrates.length > 0 ? { cargoCrates } : {}) };
}

// ---------------------------------------------------------------------------------------------

export interface ResolveInput {
  projectName: string;
  /** Raw entities and references as extracted, in any order. */
  entities: Entity[];
  refs: RawRef[];
  /** Kept for callers that want to pass the scanned path list; entities are the source of truth. */
  filePaths?: string[];
  config: ResolverConfig;
}

export interface ResolveStats {
  entities: number;
  relationships: number;
  unresolved: number;
  byType: Record<string, number>;
  /** References deliberately not turned into edges, by reason. */
  dropped: { external: number; global: number; prose: number; nonCallable: number; unknownMember: number; noSource: number };
}

export interface ResolveResult {
  graph: Graph;
  stats: ResolveStats;
}

const GLOBALS = new Set([
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError', 'AggregateError',
  'Array', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Promise', 'Object', 'Function', 'Date', 'RegExp', 'Symbol',
  'EventTarget', 'Event', 'HTMLElement', 'Element', 'Node', 'Response', 'Request', 'Headers',
  'Uint8Array', 'Int32Array', 'Float64Array', 'ArrayBuffer', 'Buffer', 'Readable', 'Writable', 'Transform',
]);

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

type Resolution = { kind: 'internal'; path: string } | { kind: 'external'; name: string; builtin: boolean } | { kind: 'unresolved' };

function externalName(spec: string): { name: string; builtin: boolean } {
  if (spec.startsWith('node:')) return { name: safePrint(spec).slice(0, 200), builtin: true };
  const parts = spec.split('/');
  const pkg = spec.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? spec);
  if (NODE_BUILTINS.includes(spec) || (!spec.startsWith('@') && NODE_BUILTINS.includes(parts[0] ?? ''))) {
    return { name: `node:${safePrint(spec).slice(0, 200)}`, builtin: true };
  }
  return { name: safePrint(pkg).slice(0, 200), builtin: false };
}

function matchesPathsPattern(spec: string, paths: Record<string, unknown> | undefined): boolean {
  if (!paths) return false;
  for (const key of Object.keys(paths)) {
    const star = key.indexOf('*');
    if (star === -1) {
      if (key === spec) return true;
    } else if (spec.length >= key.length - 1 && spec.startsWith(key.slice(0, star)) && spec.endsWith(key.slice(star + 1))) return true;
  }
  return false;
}

interface Binding {
  local: string;
  imported: string;
}
type NameBinding = { kind: 'internal'; path: string; imported: string } | { kind: 'external' } | { kind: 'package'; dir: string };

/** `variants`: the same name declared in other files of a Go package, i.e. build-tag alternatives to `entity`. */
type Lookup = { kind: 'ok'; entity: Entity; variants?: Entity[] } | { kind: 'dropped'; why: 'external' | 'global' } | { kind: 'unresolved'; reason: string };

interface EdgeAcc {
  type: RelType;
  source: string;
  target: string;
  confidence: number;
  file: string | undefined;
  line: number | undefined;
  evidence: string | undefined;
  lines: Set<number>;
  /** Sum of the refs' counts: mentions and relates-to only. */
  count: number;
  /** What a model said links the two ends of a relates-to edge. Absent for co-occurrence. */
  predicate?: string;
  specifiers: string[];
  forms: Set<string>;
  groups: Set<string>;
  allDynamic: boolean;
  hasValueOrStatic: boolean;
}

/** Turn raw per-file entities and references into the canonical graph. Pure: no I/O, deterministic. */
export function resolveGraph(input: ResolveInput): ResolveResult {
  const { config } = input;
  const dropped = { external: 0, global: 0, prose: 0, nonCallable: 0, unknownMember: 0, noSource: 0 };

  // ---- indexes over the raw entities -------------------------------------------------------
  const byId = new Map<string, Entity>();
  for (const e of [...input.entities].sort((a, b) => cmp(a.id, b.id))) if (!byId.has(e.id)) byId.set(e.id, e);
  const fileEntities = [...byId.values()].filter((e) => e.kind === 'file');
  const filePaths = new Set(fileEntities.map((e) => e.file_path!));
  const dirPaths = new Set<string>([ROOT]);
  for (const p of filePaths) for (let d = dirOf(p); d !== ''; d = dirOf(d)) dirPaths.add(`${ROOT}/${d}`);

  const topLevel = new Map<string, Map<string, Entity>>();
  const byQualified = new Map<string, Map<string, Entity>>();
  for (const e of byId.values()) {
    if (e.kind === 'file' || !e.file_path) continue;
    const q = parseEntityId(e.id).qualified;
    if (q !== undefined) {
      const m = byQualified.get(e.file_path) ?? new Map<string, Entity>();
      if (!m.has(q)) m.set(q, e);
      byQualified.set(e.file_path, m);
    }
    // A Go method names its type's file when the type is declared elsewhere; it is still not a package-level name.
    if (e.metadata.parentId === entityId('file', e.file_path) && e.kind !== 'method') {
      const m = topLevel.get(e.file_path) ?? new Map<string, Entity>();
      if (!m.has(e.name)) m.set(e.name, e);
      topLevel.set(e.file_path, m);
    }
  }

  const refs = [...input.refs].sort(
    (a, b) => cmp(a.sourceId, b.sourceId) || (a.line ?? 0) - (b.line ?? 0) || cmp(a.targetText, b.targetText) || cmp(a.type, b.type),
  );
  const fileOf = (id: string): string | undefined => byId.get(id)?.file_path;

  // ---- module resolution on a virtual host ---------------------------------------------------
  const userOptions = config.options as ts.CompilerOptions;
  const primary: ts.CompilerOptions = { ...LENIENT_OPTIONS, ...userOptions, allowJs: true, resolveJsonModule: true };
  const lenient: ts.CompilerOptions = { ...LENIENT_OPTIONS };
  for (const k of ['baseUrl', 'paths', 'pathsBasePath', 'rootDirs'] as const) if (userOptions[k] !== undefined) (lenient as Record<string, unknown>)[k] = userOptions[k];
  const host: ts.ModuleResolutionHost = {
    fileExists: (p) => p.startsWith(ROOT + '/') && filePaths.has(p.slice(ROOT.length + 1)),
    readFile: (p) => {
      if (!p.startsWith(ROOT + '/')) return undefined;
      const info = config.packageJsons[p.slice(ROOT.length + 1)];
      return info ? JSON.stringify(info) : undefined;
    },
    directoryExists: (p) => dirPaths.has(p),
    getCurrentDirectory: () => ROOT,
    useCaseSensitiveFileNames: true,
  };
  const caches = [ts.createModuleResolutionCache(ROOT, (x) => x, primary), ts.createModuleResolutionCache(ROOT, (x) => x, lenient)];
  const optionSets = [primary, lenient];

  const resolved = new Map<string, Resolution>();
  function resolveModule(spec: string, from: string): Resolution {
    const key = `${from}\0${spec}`;
    const hit = resolved.get(key);
    if (hit) return hit;
    let out: Resolution | undefined;
    for (let i = 0; i < optionSets.length && !out; i++) {
      let r: ts.ResolvedModuleWithFailedLookupLocations | undefined;
      try {
        r = ts.resolveModuleName(spec, `${ROOT}/${from}`, optionSets[i]!, host, caches[i]);
      } catch {
        r = undefined; // a pathological specifier must not stop the run
      }
      const file = r?.resolvedModule?.resolvedFileName;
      if (file && file.startsWith(ROOT + '/') && filePaths.has(file.slice(ROOT.length + 1))) out = { kind: 'internal', path: file.slice(ROOT.length + 1) };
    }
    if (!out) {
      const relative = spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/') || spec.startsWith('#');
      if (relative || matchesPathsPattern(spec, userOptions.paths as Record<string, unknown> | undefined)) out = { kind: 'unresolved' };
      else out = { kind: 'external', ...externalName(spec) };
    }
    resolved.set(key, out);
    return out;
  }

  // ---- outputs ------------------------------------------------------------------------------
  const unresolved = new Map<string, Unresolved>();
  function addUnresolved(type: RelType, ref: RawRef, reason: string, targetText = ref.targetText): void {
    const source = ref.sourceId;
    const id = sha256Hex([type, source, targetText, reason].join('|')).slice(0, 16);
    if (unresolved.has(id)) return;
    unresolved.set(id, {
      id,
      source_entity_id: source,
      relationship_type: type,
      target_text: targetText,
      reason,
      source_file: fileOf(source),
      line_number: ref.line,
      evidence: ref.evidence,
    });
  }

  const edges = new Map<string, EdgeAcc>();
  function addEdge(
    type: RelType,
    source: string,
    target: string,
    confidence: number,
    ref: RawRef,
    extra: { specifiers?: string[]; form?: string; group?: string; dynamic?: boolean; file?: string; predicate?: string } = {},
  ): void {
    const key = extra.predicate === undefined ? `${type}|${source}|${target}` : `${type}|${source}|${target}|${extra.predicate}`;
    let e = edges.get(key);
    const lines = (ref.metadata.lines as number[] | undefined) ?? (ref.line !== undefined ? [ref.line] : []);
    if (!e) {
      e = {
        type,
        source,
        target,
        confidence,
        file: extra.file ?? fileOf(ref.sourceId),
        line: ref.line,
        evidence: ref.evidence,
        lines: new Set(),
        count: 0,
        ...(extra.predicate === undefined ? {} : { predicate: extra.predicate }),
        specifiers: [],
        forms: new Set(),
        groups: new Set(),
        allDynamic: true,
        hasValueOrStatic: false,
      };
      edges.set(key, e);
    }
    for (const l of lines) e.lines.add(l);
    if (type === 'mentions' || type === 'relates-to') e.count += typeof ref.metadata.count === 'number' && ref.metadata.count > 0 ? Math.floor(ref.metadata.count) : 1;
    if (ref.line !== undefined && (e.line === undefined || ref.line < e.line)) {
      e.line = ref.line;
      e.evidence = ref.evidence;
    }
    for (const s of extra.specifiers ?? []) if (!e.specifiers.includes(s)) e.specifiers.push(s);
    if (extra.form) e.forms.add(extra.form);
    if (extra.group) e.groups.add(extra.group);
    if (!extra.dynamic) e.allDynamic = false;
    e.hasValueOrStatic = true;
  }

  const externals = new Map<string, Entity>();
  function externalEntity(name: string, builtin: boolean, ref: RawRef): string {
    const id = externalId(name);
    if (!externals.has(id)) {
      externals.set(id, {
        id,
        name,
        kind: 'external-module',
        // No file or line: a package is not a place in this repo. Importers record where they use it, on their edges.
        metadata: { builtin },
      });
    }
    return id;
  }

  // ---- imports and type-only imports ----------------------------------------------------------
  const importBindings = new Map<string, Map<string, NameBinding>>();
  const isPython = (p: string): boolean => /\.pyi?$/.test(p);
  const pyIndex = createPythonIndex(filePaths);

  // Go: a package is a directory; its files share one scope, and test files stay out of everyone else's.
  const goFiles = [...filePaths].filter(isGoPath).sort();
  const goIndex = createGoIndex(goFiles, config.goModules ?? []);
  const goByDir = new Map<string, string[]>();
  for (const p of goFiles) goByDir.set(dirOf(p), [...(goByDir.get(dirOf(p)) ?? []), p]);
  const goPackageOf = (p: string): string => {
    const v = byId.get(entityId('file', p))?.metadata.package;
    return typeof v === 'string' ? v : '';
  };
  // `//go:build ignore` marks a file the compiler never sees (generators, examples), so it is not part of its package.
  const goIgnored = (p: string): boolean => byId.get(entityId('file', p))?.metadata.buildConstraint === 'ignore';
  const goPackageFiles = (dir: string): string[] => (goByDir.get(dir) ?? []).filter((p) => !isGoTestPath(p) && !goIgnored(p));
  /** The files whose top-level names `file` sees without an import: its own package, in its own directory. */
  function goScope(file: string): string[] {
    const pkg = goPackageOf(file);
    const test = isGoTestPath(file);
    return (goByDir.get(dirOf(file)) ?? []).filter((p) => (test || !isGoTestPath(p)) && goPackageOf(p) === pkg && (p === file || !goIgnored(p)));
  }
  function goPackageName(dir: string): string | undefined {
    for (const p of goPackageFiles(dir)) {
      const n = goPackageOf(p);
      if (n !== '') return n;
    }
    return undefined;
  }

  // Java, C# and PHP: a type is found by its namespace. `wildcardScopes` are the namespaces a file pulled in whole.
  const nsOf = (p: string): string => {
    const v = byId.get(entityId('file', p))?.metadata.namespace;
    return typeof v === 'string' ? v : '';
  };
  const nsIndex = createNamespaceIndex(
    [...filePaths].filter(isNamespacedPath).map((p) => ({ path: p, namespace: nsOf(p), types: [...(topLevel.get(p)?.keys() ?? [])] })),
  );
  const wildcardScopes = new Map<string, string[]>();

  function resolveNamespacedImport(ref: RawRef, path: string): void {
    const wildcard = ref.metadata.wildcard === true;
    const target = nsIndex.classify(ref.targetText, wildcard, path.endsWith('.java'));
    const m = importBindings.get(path) ?? new Map<string, NameBinding>();
    const local = typeof ref.metadata.name === 'string' ? ref.metadata.name : '';
    if (target.kind === 'type') {
      addEdge(ref.type, ref.sourceId, entityId('file', target.path), CONFIDENCE.resolved, ref, { form: 'import' });
      if (local !== '' && !m.has(local)) m.set(local, { kind: 'internal', path: target.path, imported: local });
    } else if (target.kind === 'member') {
      addEdge(ref.type, ref.sourceId, entityId('file', target.path), CONFIDENCE.resolved, ref, { form: 'import' });
    } else if (target.kind === 'namespace') {
      // A namespace is many files. Link the ones that declare a type this file uses by name; a file that declares itself is not a dependency.
      const used = byId.get(entityId('file', path))?.metadata.usedNames;
      const usedNames = new Set(Array.isArray(used) ? (used as string[]) : []);
      for (const f of target.files) if (f !== path && [...(topLevel.get(f)?.keys() ?? [])].some((n) => usedNames.has(n))) addEdge(ref.type, ref.sourceId, entityId('file', f), CONFIDENCE.heuristic, ref, { form: 'import' });
      wildcardScopes.set(path, [...(wildcardScopes.get(path) ?? []), ref.targetText]);
    } else if (target.kind === 'missing') {
      addUnresolved(ref.type, ref, 'symbol-not-found');
    } else {
      addEdge(ref.type, ref.sourceId, externalEntity(target.name, isBuiltinNamespace(path, target.name), ref), CONFIDENCE.resolved, ref, { form: 'import' });
      if (local !== '' && !wildcard && !m.has(local)) m.set(local, { kind: 'external' });
    }
    if (m.size > 0) importBindings.set(path, m);
  }

  // Rust: a `use` path names a module file by its place in the crate. `rustUses` remembers what each local name stands for, `rustGlobs` the modules a file pulled in whole.
  const rustIndex = createRustIndex([...filePaths].filter(isRustPath), config.cargoCrates ?? []);
  const rustUses = new Map<string, Map<string, { path: string[]; inline: string[] }>>();
  const rustGlobs = new Map<string, string[]>();

  function resolveRustImport(ref: RawRef, path: string): void {
    const inline = Array.isArray(ref.metadata.inline) ? (ref.metadata.inline as string[]) : [];
    const local = typeof ref.metadata.name === 'string' ? ref.metadata.name : '';
    // `mod x;` and `pub use` only declare or forward a module, so they are references: as imports, a parent and its children would always form a cycle.
    const kind = ref.metadata.form === 'mod' || ref.metadata.reexport === true ? 'references' : ref.type;
    const link = (target: string, confidence: number): void => {
      if (target !== path) addEdge(kind, ref.sourceId, entityId('file', target), confidence, ref, { form: 'import' });
    };
    if (ref.metadata.form === 'mod') {
      const child = rustIndex.child(path, inline, ref.targetText);
      if (child === undefined) addUnresolved(ref.type, ref, 'module-not-found');
      else link(child, CONFIDENCE.resolved);
      return;
    }
    const segments = ref.targetText.split('::');
    const wildcard = ref.metadata.wildcard === true;
    const target = rustIndex.locate(path, inline, segments);
    if (target.kind === 'found') {
      // An item we cannot see in that file may be a re-export, an inline module or a macro: the module is still the best guess.
      const known = target.item === undefined || topLevel.get(target.path)?.has(target.item) === true;
      link(target.path, known ? CONFIDENCE.resolved : CONFIDENCE.heuristic);
      if (wildcard && target.item === undefined) rustGlobs.set(path, [...(rustGlobs.get(path) ?? []), target.path]);
    } else if (target.kind === 'external') {
      // A first segment that names one of this file's own types is an enum or an alias, not a crate.
      if (topLevel.get(path)?.has(target.name)) return;
      addEdge(ref.type, ref.sourceId, externalEntity(target.name, isBuiltinCrate(target.name), ref), CONFIDENCE.resolved, ref, { form: 'import' });
    }
    if (!wildcard && local !== '') {
      const m = rustUses.get(path) ?? new Map<string, { path: string[]; inline: string[] }>();
      if (!m.has(local)) m.set(local, { path: segments, inline });
      rustUses.set(path, m);
    }
  }

  function resolveGoImport(ref: RawRef, path: string): void {
    const target = goIndex.resolve(ref.targetText);
    if (target.kind === 'unresolved') {
      addUnresolved(ref.type, ref, target.reason);
      return;
    }
    const alias = typeof ref.metadata.alias === 'string' ? ref.metadata.alias : undefined;
    const guessed = typeof ref.metadata.name === 'string' ? ref.metadata.name : '';
    const binds = ref.metadata.blank !== true && ref.metadata.dot !== true;
    const uses = (ref.metadata.uses as string[] | undefined) ?? [];
    let local: string | undefined;
    let binding: NameBinding;
    if (target.kind === 'external') {
      addEdge(ref.type, ref.sourceId, externalEntity(target.name, target.builtin, ref), CONFIDENCE.resolved, ref, { form: 'import' });
      local = alias ?? guessed;
      binding = { kind: 'external' };
    } else {
      const all = goPackageFiles(target.dir);
      // An import names a package, not a file: link the files that declare what this file uses, else the whole package.
      const hits = binds ? all.filter((p) => uses.some((u) => topLevel.get(p)?.has(u))) : [];
      const targets = hits.length > 0 ? hits : all;
      // A name declared in several files is a set of build-tag alternatives: only a name with one declarer proves its file.
      const declarers = (u: string): string[] => all.filter((p) => topLevel.get(p)?.has(u));
      const sure = new Set(uses.flatMap((u) => (declarers(u).length === 1 ? declarers(u) : [])));
      if (targets.length === 0) {
        addUnresolved(ref.type, ref, 'module-not-found');
        return;
      }
      for (const t of targets) addEdge(ref.type, ref.sourceId, entityId('file', t), sure.has(t) ? CONFIDENCE.resolved : CONFIDENCE.heuristic, ref, { form: 'import' });
      local = alias ?? goPackageName(target.dir) ?? guessed;
      binding = { kind: 'package', dir: target.dir };
    }
    if (!binds || local === '') return;
    const m = importBindings.get(path) ?? new Map<string, NameBinding>();
    if (!m.has(local)) m.set(local, binding);
    importBindings.set(path, m);
  }

  /** Python has its own module rules, so it never goes through the TypeScript resolver. */
  function resolvePythonImport(ref: RawRef, path: string): void {
    const form = String(ref.metadata.form ?? 'import');
    const dynamic = ref.metadata.dynamic === true;
    const level = Number(ref.metadata.level ?? 0);
    const module = String(ref.metadata.module ?? '');
    const specifiers = (ref.metadata.specifiers as string[] | undefined) ?? [];
    const targets: PyTarget[] = pyIndex.resolve({ level, module, specifiers }, path);
    const own = targets.find((t) => t.kind === 'internal' && !t.viaSubmodule);
    const m = importBindings.get(path) ?? new Map<string, NameBinding>();
    for (const t of targets) {
      if (t.kind === 'unresolved') {
        addUnresolved(ref.type, ref, t.reason, t.target);
        continue;
      }
      const targetId = t.kind === 'internal' ? entityId('file', t.path) : externalEntity(t.name, t.builtin, ref);
      addEdge(ref.type, ref.sourceId, targetId, CONFIDENCE.resolved, ref, { specifiers: t.specifiers, form, dynamic });
    }
    for (const b of (ref.metadata.bindings as Binding[] | undefined) ?? []) {
      if (m.has(b.local)) continue;
      const first = targets[0];
      if (!first || first.kind === 'unresolved') continue;
      if (first.kind === 'external') {
        m.set(b.local, { kind: 'external' });
      } else if (form === 'from') {
        const sub = targets.find((t) => t.kind === 'internal' && t.viaSubmodule && t.specifiers[0] === b.imported);
        if (sub?.kind === 'internal') m.set(b.local, { kind: 'internal', path: sub.path, imported: '*' });
        else if (own?.kind === 'internal') m.set(b.local, { kind: 'internal', path: own.path, imported: b.imported });
      } else if (first.kind === 'internal' && (!module.includes('.') || b.local !== module.split('.')[0])) {
        // `import a.b` binds `a`, the package, which this does not model; only a plain or aliased import binds its module.
        m.set(b.local, { kind: 'internal', path: first.path, imported: '*' });
      }
    }
    if (m.size > 0) importBindings.set(path, m);
  }
  const exportFromRefs = new Map<string, { ref: RawRef; target: string }[]>();
  for (const ref of refs) {
    if (ref.type !== 'imports' && ref.type !== 'type-depends-on') continue;
    const src = byId.get(ref.sourceId);
    if (!src || src.kind !== 'file' || !src.file_path) {
      dropped.noSource++;
      continue;
    }
    if (isPython(src.file_path)) {
      resolvePythonImport(ref, src.file_path);
      continue;
    }
    if (isGoPath(src.file_path)) {
      resolveGoImport(ref, src.file_path);
      continue;
    }
    if (isNamespacedPath(src.file_path)) {
      resolveNamespacedImport(ref, src.file_path);
      continue;
    }
    if (isRustPath(src.file_path)) {
      resolveRustImport(ref, src.file_path);
      continue;
    }
    const res = resolveModule(ref.targetText, src.file_path);
    if (res.kind === 'unresolved') {
      addUnresolved(ref.type, ref, 'module-not-found');
      continue;
    }
    const form = String(ref.metadata.form ?? 'import');
    const dynamic = ref.metadata.dynamic === true;
    const specifiers = (ref.metadata.specifiers as string[] | undefined) ?? [];
    let targetId: string;
    if (res.kind === 'internal') targetId = entityId('file', res.path);
    else targetId = externalEntity(res.name, res.builtin, ref);
    addEdge(ref.type, ref.sourceId, targetId, CONFIDENCE.resolved, ref, { specifiers, form, dynamic });

    const bindings = (ref.metadata.bindings as Binding[] | undefined) ?? [];
    if (form === 'import') {
      const m = importBindings.get(src.file_path) ?? new Map<string, NameBinding>();
      for (const b of bindings) {
        if (!m.has(b.local)) m.set(b.local, res.kind === 'internal' ? { kind: 'internal', path: res.path, imported: b.imported } : { kind: 'external' });
      }
      importBindings.set(src.file_path, m);
    } else if (form === 'export-from' && res.kind === 'internal') {
      const list = exportFromRefs.get(src.file_path) ?? [];
      list.push({ ref, target: res.path });
      exportFromRefs.set(src.file_path, list);
    }
  }

  // ---- export tables: what a file lets importers ask for, following re-exports -----------------
  const exportMemo = new Map<string, Map<string, string>>();
  const NO_NAMES = new Map<string, string>();

  /** Files whose tables this file's table is built from. */
  function exportSources(path: string): string[] {
    const out: string[] = [];
    if (isPython(path)) for (const b of importBindings.get(path)?.values() ?? []) if (b.kind === 'internal') out.push(b.path);
    for (const { target } of exportFromRefs.get(path) ?? []) out.push(target);
    return out;
  }

  /** One file's table, built from the tables the files it depends on had at the previous pass. */
  function exportTable(path: string, tables: ReadonlyMap<string, Map<string, string>>): Map<string, string> {
    const of = (p: string): Map<string, string> => tables.get(p) ?? exportMemo.get(p) ?? NO_NAMES;
    const out = new Map<string, string>();
    for (const e of topLevel.get(path)?.values() ?? []) {
      for (const n of (e.metadata.exportNames as string[] | undefined) ?? []) if (!out.has(n)) out.set(n, e.id);
    }
    if (isPython(path)) {
      // A Python module's namespace includes what it imported, so `from pkg import Name` works through an __init__ re-export.
      for (const [local, b] of importBindings.get(path) ?? []) {
        if (out.has(local) || b.kind !== 'internal') continue;
        const id = b.imported === '*' ? entityId('file', b.path) : of(b.path).get(b.imported);
        if (id) out.set(local, id);
      }
    }
    const stars: string[] = [];
    for (const { ref, target } of exportFromRefs.get(path) ?? []) {
      const bindings = (ref.metadata.bindings as Binding[] | undefined) ?? [];
      for (const b of bindings) {
        if (out.has(b.local)) continue;
        if (b.imported === '*') out.set(b.local, entityId('file', target));
        else {
          const id = of(target).get(b.imported);
          if (id) out.set(b.local, id);
        }
      }
      if (bindings.length === 0 && ((ref.metadata.specifiers as string[] | undefined) ?? []).includes('*')) stars.push(target);
    }
    for (const target of stars) {
      for (const [name, id] of of(target)) if (name !== 'default' && !out.has(name)) out.set(name, id);
    }
    return out;
  }

  const sameTable = (a: Map<string, string>, b: Map<string, string>): boolean => {
    if (a.size !== b.size) return false;
    for (const [k, v] of a) if (b.get(k) !== v) return false;
    return true;
  };

  /**
   * Files can re-export from each other in a cycle, so a table is found by repeating the whole group until no
   * table changes, instead of walking the cycle path by path (which takes factorial time). Every file the
   * group reaches is settled together, so the answer does not depend on which file asked first.
   */
  function exportsOf(path: string): Map<string, string> {
    const memo = exportMemo.get(path);
    if (memo) return memo;
    const group = new Set<string>([path]);
    const queue = [path];
    while (queue.length > 0) {
      for (const next of exportSources(queue.pop()!)) {
        if (group.has(next) || exportMemo.has(next)) continue;
        group.add(next);
        queue.push(next);
      }
    }
    const order = [...group].sort(cmp);
    let tables = new Map<string, Map<string, string>>(order.map((p) => [p, NO_NAMES]));
    for (let pass = 0; pass < order.length + 2; pass++) {
      const next = new Map<string, Map<string, string>>(order.map((p) => [p, exportTable(p, tables)]));
      const settled = order.every((p) => sameTable(tables.get(p)!, next.get(p)!));
      tables = next;
      if (settled) break;
    }
    for (const [p, t] of tables) exportMemo.set(p, t);
    return exportMemo.get(path)!;
  }

  /** Follow `.a.b` members from an entity, entering a file entity through its export table. */
  function descend(entity: Entity, rest: string[]): Lookup {
    let cur = entity;
    for (let i = 0; i < rest.length; i++) {
      const name = rest[i]!;
      if (cur.kind === 'file') {
        const id = exportsOf(cur.file_path!).get(name);
        const next = id ? byId.get(id) : undefined;
        if (!next) return { kind: 'unresolved', reason: 'symbol-not-found' };
        cur = next;
      } else {
        // A member of a Go package-level variable depends on the variable's type, which is not tracked: not missing, unknowable.
        if (cur.kind === 'variable' && cur.file_path && isGoPath(cur.file_path)) return { kind: 'dropped', why: 'global' };
        const q = parseEntityId(cur.id).qualified;
        const next = q !== undefined && cur.file_path ? byQualified.get(cur.file_path)?.get(`${q}.${name}`) : undefined;
        if (!next) return { kind: 'unresolved', reason: 'symbol-not-found' };
        cur = next;
      }
    }
    return { kind: 'ok', entity: cur };
  }

  /** `name` among the top-level names of `paths`; one declared in several files comes back with the others as variants. */
  function goFound(paths: string[], name: string, rest: string[]): Lookup {
    const found = paths.flatMap((p) => topLevel.get(p)?.get(name) ?? []);
    if (found.length === 0) return { kind: 'unresolved', reason: 'symbol-not-found' };
    const r = descend(found[0]!, rest);
    return r.kind === 'ok' && rest.length === 0 && found.length > 1 ? { ...r, variants: found.slice(1) } : r;
  }

  /** Resolve a name as written (`A`, `ns.A`, `A.m`) from inside `file`. */
  function lookupName(text: string, file: string, mode: 'heritage' | 'call'): Lookup {
    const [head, ...rest] = text.split('.') as [string, ...string[]];
    const local = topLevel.get(file)?.get(head);
    if (local) return descend(local, rest);
    const b = importBindings.get(file)?.get(head);
    if (b?.kind === 'external') return { kind: 'dropped', why: 'external' };
    if (b?.kind === 'package') {
      const [name, ...more] = rest;
      if (name === undefined) return { kind: 'dropped', why: 'global' };
      return goFound(goPackageFiles(b.dir), name, more);
    }
    if (b?.kind === 'internal') {
      if (b.imported === '*') {
        const target = byId.get(entityId('file', b.path));
        return target ? descend(target, rest) : { kind: 'unresolved', reason: 'symbol-not-found' };
      }
      const id = exportsOf(b.path).get(b.imported);
      const e = id ? byId.get(id) : undefined;
      return e ? descend(e, rest) : { kind: 'unresolved', reason: 'symbol-not-found' };
    }
    if (isRustPath(file)) {
      // A name written here is one of this file's imports, a name a glob brought in, or a path from the crate root; anything else (`Clone`, `Display`, std) is not ours to find.
      const use = rustUses.get(file)?.get(head);
      const segs = use ? [...use.path, ...rest] : [head, ...rest];
      const where = rustIndex.locate(file, use?.inline ?? [], segs);
      if (where.kind === 'found' && where.item !== undefined) {
        const e = topLevel.get(where.path)?.get(where.item);
        if (e) return descend(e, where.rest);
      }
      for (const f of rustGlobs.get(file) ?? []) {
        const e = topLevel.get(f)?.get(head);
        if (e) return descend(e, rest);
      }
      return { kind: 'dropped', why: 'global' };
    }
    if (isNamespacedPath(file)) {
      // Names a file sees without an import: its own namespace, then the namespaces it pulled in whole.
      for (const ns of [nsOf(file), ...(wildcardScopes.get(file) ?? [])]) {
        for (const p of nsIndex.files(ns)) {
          const e = topLevel.get(p)?.get(head);
          if (e) return descend(e, rest);
        }
      }
      // A name written in full, such as `com.acme.Api`.
      const full = nsIndex.reach(text);
      const entity = full ? topLevel.get(full.path)?.get(full.name) : undefined;
      if (full && entity) return descend(entity, full.rest);
      // A base type from the standard library, a package we do not have, or a name the language supplies: not provably missing.
      return { kind: 'dropped', why: 'global' };
    }
    if (isGoPath(file)) {
      const hit = goFound(goScope(file), head, rest);
      if (hit.kind !== 'unresolved') return hit;
      if (mode === 'heritage' && GO_PREDECLARED.has(head)) return { kind: 'dropped', why: 'global' };
    }
    if (mode === 'heritage' && isPython(file) && PYTHON_BUILTIN_CLASSES.has(head)) return { kind: 'dropped', why: 'global' };
    if (mode === 'heritage' && !GLOBALS.has(head)) return { kind: 'unresolved', reason: 'symbol-not-found' };
    return { kind: 'dropped', why: 'global' };
  }

  // ---- heritage and calls ---------------------------------------------------------------------
  const NAME = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/;
  const TYPE_KINDS = ['class', 'interface', 'type'];
  for (const ref of refs) {
    if (ref.type !== 'extends' && ref.type !== 'implements' && ref.type !== 'calls') continue;
    const src = byId.get(ref.sourceId);
    if (!src?.file_path) {
      dropped.noSource++;
      continue;
    }
    const file = src.file_path;
    if (ref.type === 'calls') {
      let target: Lookup;
      if (ref.targetText.startsWith('this.')) {
        const parent = typeof src.metadata.parentId === 'string' ? byId.get(src.metadata.parentId) : undefined;
        const q = parent ? parseEntityId(parent.id).qualified : undefined;
        let m = q !== undefined ? byQualified.get(file)?.get(`${q}.${ref.targetText.slice(5)}`) : undefined;
        // A Go method's type may live in another file of the package, and a method may exist once per build tag.
        let variants: Entity[] = [];
        if (isGoPath(file) && typeof src.metadata.receiver === 'string') {
          const all = goScope(file).flatMap((p) => byQualified.get(p)?.get(`${src.metadata.receiver}.${ref.targetText.slice(5)}`) ?? []);
          if (all.length > 0) [m, ...variants] = all;
        }
        target = m ? { kind: 'ok', entity: m, variants } : { kind: 'dropped', why: 'global' };
        if (!m) {
          dropped.unknownMember++;
          continue;
        }
      } else target = lookupName(ref.targetText, file, 'call');
      if (target.kind === 'dropped') dropped[target.why]++;
      else if (target.kind === 'unresolved') addUnresolved('calls', ref, target.reason);
      else if (target.entity.kind !== 'function' && target.entity.kind !== 'method') dropped.nonCallable++;
      else {
        addEdge('calls', ref.sourceId, target.entity.id, CONFIDENCE.heuristic, ref);
        for (const v of target.variants ?? []) if (v.kind === 'function' || v.kind === 'method') addEdge('calls', ref.sourceId, v.id, CONFIDENCE.heuristic, ref);
      }
      continue;
    }
    if (!NAME.test(ref.targetText)) {
      addUnresolved(ref.type, ref, 'unsupported-expression');
      continue;
    }
    const target = lookupName(ref.targetText, file, 'heritage');
    if (target.kind === 'dropped') dropped[target.why]++;
    else if (target.kind === 'unresolved') addUnresolved(ref.type, ref, target.reason);
    else if (!TYPE_KINDS.includes(target.entity.kind)) addUnresolved(ref.type, ref, 'not-a-type');
    else {
      // With build-tag alternatives the compiler picks one, so each link is a guess.
      const confidence = target.variants?.length ? CONFIDENCE.heuristic : CONFIDENCE.resolved;
      addEdge(ref.type, ref.sourceId, target.entity.id, confidence, ref);
      for (const v of target.variants ?? []) if (TYPE_KINDS.includes(v.kind)) addEdge(ref.type, ref.sourceId, v.id, confidence, ref);
    }
  }

  // ---- package.json dependencies --------------------------------------------------------------
  for (const ref of refs) {
    if (ref.type !== 'depends-on') continue;
    const src = byId.get(ref.sourceId);
    if (!src?.file_path) {
      dropped.noSource++;
      continue;
    }
    const target = entityId('dependency', src.file_path, ref.targetText);
    if (!byId.has(target)) {
      addUnresolved('depends-on', ref, 'dependency-not-found');
      continue;
    }
    const source = src.file_path === 'package.json' ? projectId(input.projectName) : src.id;
    addEdge('depends-on', source, target, CONFIDENCE.resolved, ref, { group: typeof ref.metadata.group === 'string' ? ref.metadata.group : undefined, file: src.file_path });
  }

  // ---- Markdown references --------------------------------------------------------------------
  const mdByStem = new Map<string, string[]>();
  for (const e of fileEntities) {
    if (e.language !== 'markdown') continue;
    const stem = e.name.replace(/\.[^.]+$/, '').toLowerCase();
    mdByStem.set(stem, [...(mdByStem.get(stem) ?? []), e.file_path!]);
  }
  const codeByName = new Map<string, Entity[]>();
  const CODE_KINDS = ['class', 'interface', 'function', 'type', 'enum', 'variable'];
  for (const e of byId.values()) {
    if (CODE_KINDS.includes(e.kind)) codeByName.set(e.name, [...(codeByName.get(e.name) ?? []), e]);
  }
  const normRel = (base: string, dest: string): string | undefined => {
    const parts = (dest.startsWith('/') ? dest.slice(1) : base === '' ? dest : `${base}/${dest}`).split('/');
    const out: string[] = [];
    for (const p of parts) {
      if (p === '' || p === '.') continue;
      if (p === '..') {
        if (out.length === 0) return undefined;
        out.pop();
      } else out.push(p);
    }
    return out.join('/');
  };

  for (const ref of refs) {
    if (ref.type !== 'references') continue;
    const src = byId.get(ref.sourceId);
    if (!src?.file_path) {
      dropped.noSource++;
      continue;
    }
    const form = String(ref.metadata.form ?? '');
    const base = dirOf(src.file_path);
    const add = (targetId: string, confidence: number): void => {
      if (targetId !== ref.sourceId) addEdge('references', ref.sourceId, targetId, confidence, ref, { form });
    };

    if (form === 'link' || form === 'code-path') {
      const candidates: (string | undefined)[] =
        form === 'link' ? [normRel(base, ref.targetText), normRel(base, ref.targetText + '.md')] : [normRel('', ref.targetText), normRel(base, ref.targetText)];
      if (form === 'link' && candidates[0] === undefined) {
        addUnresolved('references', ref, 'outside-root');
        continue;
      }
      const hit = candidates.find((c) => c !== undefined && filePaths.has(c));
      if (hit !== undefined) add(entityId('file', hit), CONFIDENCE.resolved);
      else addUnresolved('references', ref, 'not-found');
    } else if (form === 'wikilink') {
      const name = ref.targetText.replace(/\.md$/i, '').toLowerCase();
      let matches: string[];
      if (name.includes('/')) {
        matches = [...mdByStem.values()].flat().filter((p) => {
          const noExt = p.replace(/\.[^.]+$/, '').toLowerCase();
          return noExt === name || noExt.endsWith('/' + name);
        });
      } else matches = mdByStem.get(name) ?? [];
      if (matches.length === 1) add(entityId('file', matches[0]!), CONFIDENCE.resolved);
      else addUnresolved('references', ref, matches.length === 0 ? 'not-found' : 'ambiguous');
    } else if (form === 'code-name') {
      let matches: Entity[];
      if (ref.targetText.includes('.')) {
        matches = [...byQualified.values()].map((m) => m.get(ref.targetText)).filter((e): e is Entity => e !== undefined && (CODE_KINDS.includes(e.kind) || e.kind === 'method'));
      } else matches = codeByName.get(ref.targetText) ?? [];
      if (matches.length === 1) add(matches[0]!.id, CONFIDENCE.heuristic);
      else if (matches.length > 1) addUnresolved('references', ref, 'ambiguous');
      else dropped.prose++;
    }
  }

  // ---- Document terms ---------------------------------------------------------------------------
  // Terms are global: one entity per key, however many documents mention it. The extractors only emit refs.
  const termTally = new Map<string, { names: Map<string, number>; kinds: Map<string, number>; description: string; aliases: Set<string> }>();
  for (const ref of refs) {
    if (ref.type !== 'mentions') continue;
    const src = byId.get(ref.sourceId);
    if (!src || (src.kind !== 'file' && src.kind !== 'section') || ref.targetText === '') {
      dropped.noSource++;
      continue;
    }
    let t = termTally.get(ref.targetText);
    if (!t) termTally.set(ref.targetText, (t = { names: new Map(), kinds: new Map(), description: '', aliases: new Set() }));
    const name = safePrint(typeof ref.metadata.term === 'string' ? ref.metadata.term : ref.targetText).slice(0, 200);
    const n = typeof ref.metadata.count === 'number' && ref.metadata.count > 0 ? Math.floor(ref.metadata.count) : 1;
    t.names.set(name, (t.names.get(name) ?? 0) + n);
    const kind = ref.metadata.termKind;
    if (typeof kind === 'string' && kind !== 'term' && (GLOBAL_KINDS as readonly string[]).includes(kind)) t.kinds.set(kind, (t.kinds.get(kind) ?? 0) + n);
    const description = ref.metadata.description;
    if (t.description === '' && typeof description === 'string') t.description = safePrint(description).slice(0, 300);
    if (Array.isArray(ref.metadata.aliases)) {
      for (const a of ref.metadata.aliases) if (typeof a === 'string' && t.aliases.size < 20) t.aliases.add(safePrint(a).slice(0, 100));
    }
  }
  const terms = new Map<string, Entity>();
  for (const [key, t] of [...termTally.entries()].sort((a, b) => cmp(a[0], b[0]))) {
    // The spelling used most often; on a tie the one that sorts first.
    const name = [...t.names.entries()].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]))[0]![0];
    // A kind the model chose beats the generic "term"; between two chosen kinds, the one named more often.
    const kind = ([...t.kinds.entries()].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]))[0]?.[0] ?? 'term') as EntityKind;
    const metadata: Record<string, unknown> = { key };
    if (t.description !== '') metadata.description = t.description;
    const aliases = [...t.aliases].filter((a) => a !== '' && a !== name).sort(cmp);
    if (aliases.length > 0) metadata.aliases = aliases;
    terms.set(termId(key), { id: termId(key), name, kind, metadata });
  }
  for (const ref of refs) {
    if (ref.type !== 'mentions') continue;
    const src = byId.get(ref.sourceId);
    if (src && (src.kind === 'file' || src.kind === 'section') && terms.has(termId(ref.targetText))) {
      addEdge('mentions', ref.sourceId, termId(ref.targetText), CONFIDENCE.heuristic, ref);
    }
  }
  // A relates-to edge spans documents. The earliest document (by path, then line) is its provenance, and the
  // later ones only add to the count, so the result does not depend on the order the files came in.
  const relatesRefs = refs
    .filter((r) => r.type === 'relates-to')
    .map((r) => ({ r, from: r.sourceId, to: termId(r.targetText), file: typeof r.metadata.file === 'string' ? r.metadata.file : '' }))
    .sort((a, b) => cmp(a.file, b.file) || (a.r.line ?? 0) - (b.r.line ?? 0));
  for (const { r, from, to, file } of relatesRefs) {
    if (!terms.has(from) || !terms.has(to)) addUnresolved('relates-to', r, 'term-not-found');
    else if (from === to) dropped.noSource++;
    else {
      const named = typeof r.metadata.predicate === 'string' && r.metadata.predicate !== 'co-occurs' ? safePrint(r.metadata.predicate).slice(0, 100).trim() : '';
      const fileExtra = file !== '' && byId.has(entityId('file', file)) ? { file } : {};
      if (named !== '') {
        // A relation a model named has a direction and a predicate of its own: no swapping, one edge per predicate.
        const seen = edges.has(`relates-to|${from}|${to}|${named}`);
        addEdge('relates-to', from, to, CONFIDENCE.heuristic, seen ? { ...r, line: undefined } : r, { ...fileExtra, predicate: named });
      } else {
        const [a, b] = from < to ? [from, to] : [to, from];
        const seen = edges.has(`relates-to|${a}|${b}`);
        addEdge('relates-to', a, b, CONFIDENCE.heuristic, seen ? { ...r, line: undefined } : r, fileExtra);
      }
    }
  }

  // ---- project, directories and containment ---------------------------------------------------
  const project: Entity = { id: projectId(input.projectName), name: input.projectName, kind: 'project', metadata: {} };
  const dirs = new Map<string, Entity>();
  for (const p of [...filePaths].sort(cmp)) {
    for (let d = dirOf(p); d !== ''; d = dirOf(d)) {
      if (!dirs.has(d)) dirs.set(d, { id: dirId(d), name: d.slice(d.lastIndexOf('/') + 1), kind: 'directory', metadata: { path: d } });
    }
  }

  const contains: Relationship[] = [];
  const addContains = (parent: string, child: Entity): void => {
    const file = child.kind === 'directory' ? undefined : child.file_path;
    const rel: Relationship = {
      id: relationshipId('contains', parent, child.id, file ?? ''),
      source_entity_id: parent,
      target_entity_id: child.id,
      relationship_type: 'contains',
      weight: REL_WEIGHTS.contains,
      confidence: CONFIDENCE.resolved,
      metadata: {},
    };
    if (child.kind !== 'directory' && child.kind !== 'file' && file !== undefined) {
      rel.source_file = file;
      if (child.line_start !== undefined) rel.line_number = child.line_start;
      if (typeof child.metadata.evidence === 'string') rel.evidence = child.metadata.evidence;
    }
    contains.push(rel);
  };
  for (const d of dirs.values()) addContains(dirs.has(dirOf(d.metadata.path as string)) ? dirId(dirOf(d.metadata.path as string)) : project.id, d);
  for (const e of byId.values()) {
    if (e.kind === 'file') {
      const d = dirOf(e.file_path!);
      addContains(d === '' ? project.id : dirId(d), e);
    } else if (typeof e.metadata.parentId === 'string' && byId.has(e.metadata.parentId)) addContains(e.metadata.parentId, e);
  }

  // ---- assemble ------------------------------------------------------------------------------
  const relationships: Relationship[] = [...contains];
  for (const e of edges.values()) {
    const rel: Relationship = {
      id: relationshipId(e.type, e.source, e.target, (e.file ?? '') + (e.predicate === undefined ? '' : `|${e.predicate}`)),
      source_entity_id: e.source,
      target_entity_id: e.target,
      relationship_type: e.type,
      weight: REL_WEIGHTS[e.type],
      confidence: e.confidence,
      metadata: {},
    };
    if (e.file !== undefined) rel.source_file = e.file;
    if (e.line !== undefined) rel.line_number = e.line;
    if (e.evidence !== undefined) rel.evidence = e.evidence;
    const lines = [...e.lines].sort((a, b) => a - b).slice(0, MAX_LINES_KEPT);
    if (lines.length > 0) rel.metadata.lines = lines;
    if (e.type === 'imports' || e.type === 'type-depends-on') {
      rel.metadata.specifiers = e.specifiers;
      rel.metadata.forms = [...e.forms].sort();
      if (e.allDynamic && e.hasValueOrStatic) rel.metadata.dynamic = true;
    }
    if (e.type === 'mentions') rel.metadata.count = e.count;
    if (e.type === 'relates-to') {
      rel.metadata.predicate = e.predicate ?? 'co-occurs';
      rel.metadata.count = e.count;
    }
    if (e.groups.size > 0) rel.metadata.groups = [...e.groups].sort();
    if (e.type === 'references' && e.forms.size > 0) rel.metadata.forms = [...e.forms].sort();
    relationships.push(rel);
  }

  const entities = [project, ...dirs.values(), ...byId.values(), ...terms.values(), ...externals.values()].sort((a, b) => cmp(a.id, b.id));
  relationships.sort(
    (a, b) => cmp(a.relationship_type, b.relationship_type) || cmp(a.source_entity_id, b.source_entity_id) || cmp(a.target_entity_id, b.target_entity_id) || cmp(a.id, b.id),
  );
  const unresolvedList = [...unresolved.values()].sort((a, b) => cmp(a.id, b.id));
  const byType: Record<string, number> = {};
  for (const r of relationships) byType[r.relationship_type] = (byType[r.relationship_type] ?? 0) + 1;
  return {
    graph: { entities, relationships, unresolved: unresolvedList },
    stats: { entities: entities.length, relationships: relationships.length, unresolved: unresolvedList.length, byType, dropped },
  };
}
