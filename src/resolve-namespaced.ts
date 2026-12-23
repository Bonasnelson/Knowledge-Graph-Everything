/**
 * Java, C# and PHP name a type by its namespace, not by where its file lives. This index maps the two ways a name is
 * written: `ns.Type` (one type) and `ns` (every file that declares that namespace). Pure; no file access.
 * Namespaces are written with dots in every language here (PHP backslashes are turned into dots by its extractor).
 */

export const isNamespacedPath = (p: string): boolean => /\.(java|cs|php)$/.test(p);

export interface NsFile {
  path: string;
  /** '' for the default or global namespace. */
  namespace: string;
  /** Names of the top-level declarations. */
  types: readonly string[];
}

export type NsImport =
  | { kind: 'type'; path: string }
  /** The import names a type that is a member of one in this repo (a nested class, a static member): the file is known, the member is not. */
  | { kind: 'member'; path: string }
  | { kind: 'namespace'; files: string[] }
  | { kind: 'missing'; namespace: string }
  | { kind: 'external'; name: string };

const lastDot = (s: string): number => s.lastIndexOf('.');

export function createNamespaceIndex(files: readonly NsFile[]) {
  const byNamespace = new Map<string, string[]>();
  const byType = new Map<string, string>();
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    byNamespace.set(f.namespace, [...(byNamespace.get(f.namespace) ?? []), f.path]);
    for (const t of f.types) {
      const key = f.namespace === '' ? t : `${f.namespace}.${t}`;
      if (!byType.has(key)) byType.set(key, f.path);
    }
  }

  return {
    /** Files that declare `namespace`, in path order. */
    files: (namespace: string): string[] => byNamespace.get(namespace) ?? [],

    /** The longest prefix of a dotted name that is a type here, with what follows it (`a.B.c` gives type `a.B` and rest `['c']`). */
    reach(text: string): { path: string; name: string; rest: string[] } | undefined {
      const parts = text.split('.');
      for (let i = parts.length; i >= 1; i--) {
        const key = parts.slice(0, i).join('.');
        const path = byType.get(key);
        if (path !== undefined) return { path, name: parts[i - 1]!, rest: parts.slice(i) };
      }
      return undefined;
    },

    /** What an import names. `wildcard` is `import a.b.*` and C# `using a.b;`; either way the text is a namespace. */
    classify(text: string, wildcard: boolean, reportMissing = true): NsImport {
      if (wildcard) {
        const files = byNamespace.get(text) ?? [];
        return files.length > 0 ? { kind: 'namespace', files } : { kind: 'external', name: text };
      }
      const direct = byType.get(text);
      if (direct !== undefined) return { kind: 'type', path: direct };
      const reached = this.reach(text);
      if (reached !== undefined) return { kind: 'member', path: reached.path };
      const namespace = lastDot(text) < 0 ? '' : text.slice(0, lastDot(text));
      // The namespace is ours but the type is not there: a typo, a generated file, or a type that was deleted.
      // Only where a namespace belongs to one project. C# and PHP namespaces span packages, so a type we lack may live in a dependency.
      if (reportMissing && byNamespace.has(namespace) && namespace !== '') return { kind: 'missing', namespace };
      return { kind: 'external', name: namespace === '' ? text : namespace };
    },
  };
}

/** Namespaces that ship with the language, so a dependency on them is not a package to install. */
export function isBuiltinNamespace(path: string, name: string): boolean {
  if (path.endsWith('.java')) return /^(java|javax|jdk|sun|com\.sun)(\.|$)/.test(name);
  if (path.endsWith('.cs')) return /^(System|Microsoft)(\.|$)/.test(name);
  return false;
}
