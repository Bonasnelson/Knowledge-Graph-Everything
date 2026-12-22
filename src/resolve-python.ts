import { PYTHON_STDLIB } from './python-stdlib.js';

/** Where one imported name or module ends up. `specifiers` are the names that import asked for from that file. */
export type PyTarget =
  | { kind: 'internal'; path: string; specifiers: string[]; viaSubmodule: boolean }
  | { kind: 'external'; name: string; builtin: boolean; specifiers: string[] }
  | { kind: 'unresolved'; reason: string; target: string };

export interface PyImport {
  /** Leading dots of a relative import; 0 for an absolute one. */
  level: number;
  /** The dotted module without leading dots (empty for `from . import x`). */
  module: string;
  /** Names after `from ... import`; empty for `import a.b`. */
  specifiers: string[];
}

export interface PythonIndex {
  resolve(imp: PyImport, fromPath: string): PyTarget[];
}

/** Class names that exist without an import, so a base class named this is not an unresolved reference. */
export const PYTHON_BUILTIN_CLASSES: ReadonlySet<string> = new Set(
  (
    'object type int str float bool bytes bytearray complex list dict set frozenset tuple range slice memoryview property ' +
    'staticmethod classmethod super BaseException Exception ArithmeticError AssertionError AttributeError BufferError EOFError ' +
    'ImportError LookupError IndexError KeyError MemoryError NameError NotImplementedError OSError IOError OverflowError ' +
    'RecursionError RuntimeError StopIteration SyntaxError SystemError TypeError ValueError Warning UserWarning ' +
    'DeprecationWarning RuntimeWarning UnicodeError ZeroDivisionError'
  ).split(' '),
);

const dirOf = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const join = (...parts: string[]): string => parts.filter((p) => p !== '').join('/');
const isInit = (p: string): boolean => /(^|\/)__init__\.pyi?$/.test(p);

/** Module lookup over the scanned files only; nothing here touches the file system. */
export function createPythonIndex(filePaths: Iterable<string>): PythonIndex {
  const files = new Set<string>();
  const dirs = new Set<string>(['']);
  for (const p of filePaths) {
    if (!/\.pyi?$/.test(p)) continue;
    files.add(p);
    for (let d = dirOf(p); d !== ''; d = dirOf(d)) dirs.add(d);
  }

  /** `base/a/b` as a module file: `b.py`, then a package's `__init__.py`; `.py` wins over a `.pyi` stub. */
  function findModule(base: string, parts: string[]): string | undefined {
    const p = join(base, ...parts);
    const candidates =
      parts.length === 0
        ? [join(base, '__init__.py'), join(base, '__init__.pyi')]
        : [`${p}.py`, join(p, '__init__.py'), `${p}.pyi`, join(p, '__init__.pyi')];
    return candidates.find((c) => files.has(c));
  }

  /** The directory a file's package starts in: the first ancestor without an `__init__.py`. */
  function packageRoot(from: string): string {
    let d = dirOf(from);
    while (d !== '' && (files.has(`${d}/__init__.py`) || files.has(`${d}/__init__.pyi`))) d = dirOf(d);
    return d;
  }

  function importRoots(from: string): string[] {
    const roots = [packageRoot(from), '', ...(dirs.has('src') ? ['src'] : [])];
    return [...new Set(roots)];
  }

  /** The module's file and, when it is a package or a namespace folder, the folder holding its submodules. */
  function locate(base: string[], parts: string[]): { file?: string; folder?: string } {
    for (const root of base) {
      const file = findModule(root, parts);
      const folder = join(root, ...parts);
      if (file || (parts.length > 0 && dirs.has(folder))) {
        const isPackage = file === undefined || isInit(file);
        return { ...(file ? { file } : {}), ...(isPackage ? { folder } : {}) };
      }
    }
    return {};
  }

  function resolve(imp: PyImport, from: string): PyTarget[] {
    const parts = imp.module === '' ? [] : imp.module.split('.');
    const shown = '.'.repeat(imp.level) + imp.module;
    let found: { file?: string; folder?: string };
    let bases: string[];
    if (imp.level > 0) {
      let base = dirOf(from);
      for (let i = 1; i < imp.level; i++) {
        if (base === '') return [{ kind: 'unresolved', reason: 'relative-beyond-top-level', target: shown }];
        base = dirOf(base);
      }
      bases = [base];
      const file = findModule(base, parts);
      const folder = join(base, ...parts);
      found = { ...(file ? { file } : {}), ...(file === undefined || isInit(file) ? { folder } : {}) };
      if (parts.length > 0 && !file && !dirs.has(folder)) found = {};
    } else {
      bases = importRoots(from);
      found = locate(bases, parts);
    }

    const out: PyTarget[] = [];
    const wanted = imp.specifiers.filter((s) => s !== '*');
    if (!found.file && found.folder === undefined) {
      if (imp.level === 0) {
        // Not in the repository. If its first segment is a folder or module here, it is a broken local import.
        const head = parts[0] ?? '';
        const local = bases.some((r) => findModule(r, [head]) !== undefined || dirs.has(join(r, head)));
        if (local) return [{ kind: 'unresolved', reason: 'module-not-found', target: shown }];
        return [{ kind: 'external', name: head, builtin: PYTHON_STDLIB.has(head), specifiers: imp.specifiers }];
      }
      return [{ kind: 'unresolved', reason: 'module-not-found', target: shown }];
    }

    const submodules = new Map<string, string>();
    if (found.folder !== undefined) {
      for (const s of wanted) {
        const sub = findModule(found.folder, [s]);
        if (sub && sub !== found.file) submodules.set(s, sub);
      }
    }
    // A folder with no __init__ is a namespace package: Python prefers a real module of the same name (`tests/typing/`
    // does not shadow the stdlib `typing`), so with no submodule to point at it falls back to the outside module.
    if (!found.file && submodules.size === 0 && imp.level === 0) {
      const head = parts[0] ?? '';
      if (PYTHON_STDLIB.has(head)) return [{ kind: 'external', name: head, builtin: true, specifiers: imp.specifiers }];
      if (wanted.length === 0) return [{ kind: 'unresolved', reason: 'namespace-package', target: shown }];
    }
    // `from . import sub` names only submodules: the package itself is always loaded first, so an edge to its
    // __init__ would turn every parent/child pair into a cycle without saying anything about a dependency.
    const onlySubmodules = wanted.length > 0 && wanted.every((s) => submodules.has(s));
    if (found.file && !onlySubmodules) {
      out.push({ kind: 'internal', path: found.file, specifiers: imp.specifiers, viaSubmodule: false });
    }
    for (const [name, path] of submodules) out.push({ kind: 'internal', path, specifiers: [name], viaSubmodule: true });
    // A name that is neither a submodule nor reachable through a package file has nothing to point at.
    if (!found.file) {
      for (const s of wanted) if (!submodules.has(s)) out.push({ kind: 'unresolved', reason: 'module-not-found', target: shown.endsWith('.') ? shown + s : `${shown}.${s}` });
    }
    return out;
  }

  return { resolve };
}
