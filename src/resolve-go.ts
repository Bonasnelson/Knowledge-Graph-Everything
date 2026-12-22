/** Go import paths: which are inside this repository (through go.mod) and which are not. Pure; no file access. */

export interface GoModule {
  /** Directory of the go.mod, '' for the repository root. */
  dir: string;
  module: string;
}

export type GoTarget =
  | { kind: 'internal'; dir: string }
  | { kind: 'external'; name: string; builtin: boolean }
  | { kind: 'unresolved'; reason: string };

export const isGoPath = (p: string): boolean => p.endsWith('.go');
export const isGoTestPath = (p: string): boolean => p.endsWith('_test.go');

/** The module path of a go.mod file, or undefined when it has none. */
export function parseGoMod(content: string): string | undefined {
  for (const raw of content.split('\n')) {
    const m = /^\s*module\s+(?:"([^"]+)"|`([^`]+)`|(\S+))/.exec(raw.replace(/\/\/.*$/, ''));
    if (m) return m[1] ?? m[2] ?? m[3];
  }
  return undefined;
}

const dirOf = (p: string): string => (p.lastIndexOf('/') === -1 ? '' : p.slice(0, p.lastIndexOf('/')));

export function createGoIndex(goFiles: readonly string[], modules: readonly GoModule[]) {
  const dirs = new Set(goFiles.map(dirOf));
  // Longest module path first, so a nested module claims its own packages.
  const sorted = [...modules].sort((a, b) => b.module.length - a.module.length || (a.dir < b.dir ? -1 : 1));

  return {
    resolve(importPath: string): GoTarget {
      for (const m of sorted) {
        if (importPath !== m.module && !importPath.startsWith(m.module + '/')) continue;
        const rest = importPath.slice(m.module.length + 1);
        const dir = [m.dir, rest].filter((s) => s !== '').join('/');
        return dirs.has(dir) ? { kind: 'internal', dir } : { kind: 'unresolved', reason: 'module-not-found' };
      }
      // The standard library is the import paths whose first element has no dot.
      return { kind: 'external', name: importPath, builtin: !(importPath.split('/')[0] ?? '').includes('.') };
    },
  };
}
