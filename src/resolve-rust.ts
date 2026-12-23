/**
 * Rust names a module by its place in the crate: `src/a/b.rs` and `src/a/b/mod.rs` are both `crate::a::b`.
 * This index turns a `use` path into the file it names. Pure; no file access.
 */

export const isRustPath = (p: string): boolean => p.endsWith('.rs');

/** The crates the standard distribution ships, so a dependency on them is not a package to install. */
export const isBuiltinCrate = (name: string): boolean => name === 'std' || name === 'core' || name === 'alloc' || name === 'proc_macro' || name === 'test';

export interface RustCrate {
  /** Directory of the Cargo.toml, '' for the repository root. */
  dir: string;
  /** The name other crates write in `use`; undefined for a manifest that has none (a workspace root). */
  name?: string;
}

/** The crate name a Cargo.toml gives: `[lib] name`, else `[package] name`, with hyphens read as underscores. */
export function parseCargoName(content: string): string | undefined {
  let section = '';
  let pkg: string | undefined;
  let lib: string | undefined;
  for (const raw of content.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    const head = /^\[\s*([^\]]+?)\s*\]$/.exec(line);
    if (head) {
      section = head[1]!;
      continue;
    }
    const m = /^name\s*=\s*"([^"]+)"/.exec(line);
    if (!m) continue;
    if (section === 'package') pkg ??= m[1];
    else if (section === 'lib') lib ??= m[1];
  }
  const name = lib ?? pkg;
  return name === undefined ? undefined : name.replace(/-/g, '_');
}

export type RustTarget =
  /** `path` is the longest module file on the way; `item` is the segment after it, `rest` what follows that. No item: the path names the module itself. */
  | { kind: 'found'; path: string; item?: string; rest: string[] }
  | { kind: 'external'; name: string }
  /** The path cannot be placed (`super` above the root, a helper file shared by several crates, a file we did not scan). */
  | { kind: 'unknown' };

const dirOf = (p: string): string => (p.lastIndexOf('/') === -1 ? '' : p.slice(0, p.lastIndexOf('/')));
const baseOf = (p: string): string => p.slice(p.lastIndexOf('/') + 1);
const under = (p: string, dir: string): boolean => dir === '' || p.startsWith(`${dir}/`);

interface Info {
  /** Files in one group share a module tree: a crate's `src/`, or a folder of test, example or bench crates. */
  group: string;
  path: string[];
  /** A file that is the root of its own crate. */
  root: boolean;
}

export function createRustIndex(files: readonly string[], crates: readonly RustCrate[]) {
  const rs = [...files].filter(isRustPath).sort();
  const crateDirs = [...new Set(crates.map((c) => c.dir))].sort((a, b) => b.length - a.length);
  const info = new Map<string, Info>();
  const modules = new Map<string, string>(); // `${group}\0${a::b}` to the file, first path wins
  const roots = new Map<string, string[]>(); // group to its root files
  const key = (group: string, path: readonly string[]): string => `${group}\0${path.join('::')}`;

  const standard = /^(src|tests|examples|benches)\//;
  const crateDirOf = (file: string): string => crateDirs.find((d) => under(file, d)) ?? '';
  const relOf = (file: string): string => (crateDirOf(file) === '' ? file : file.slice(crateDirOf(file).length + 1));
  // A `main.rs` or `lib.rs` outside the usual folders is a crate root named by a `[[bin]]` or `[lib]` path: its folder is a module tree of its own.
  const looseDirs = rs
    .filter((f) => !standard.test(relOf(f)) && /(^|\/)(main|lib)\.rs$/.test(f))
    .map(dirOf)
    .sort((a, b) => b.length - a.length);

  for (const file of rs) {
    const dir = crateDirOf(file);
    const rel = relOf(file);
    const parts = rel.replace(/\.rs$/, '').split('/');
    let group: string;
    let inner: string[];
    let root = false;
    const bin = /^src\/bin\/([^/]+)(\/.*)?$/.exec(rel);
    if (bin && bin[2] === undefined) {
      group = file; // src/bin/tool.rs: a crate of one file
      inner = [];
      root = true;
    } else if (bin) {
      group = `${dir}/src/bin/${bin[1]}`;
      inner = parts.slice(3);
      if (inner.join('/') === 'main') {
        inner = [];
        root = true;
      }
    } else if (parts[0] === 'src') {
      group = `${dir}/src`;
      inner = parts.slice(1);
      if (inner.length === 1 && (inner[0] === 'lib' || inner[0] === 'main')) {
        inner = [];
        root = true;
      }
    } else if (parts.length === 2 && (parts[0] === 'tests' || parts[0] === 'examples' || parts[0] === 'benches')) {
      group = `${dir}/${parts[0]}`;
      inner = [];
      root = true;
    } else if (parts[0] === 'tests' || parts[0] === 'examples' || parts[0] === 'benches') {
      group = `${dir}/${parts[0]}`;
      inner = parts.slice(1);
    } else {
      const loose = looseDirs.find((d) => d === dirOf(file) || under(file, d));
      if (loose !== undefined) {
        group = `${dir}/loose:${loose}`;
        inner = file.slice(loose === '' ? 0 : loose.length + 1).replace(/\.rs$/, '').split('/');
        if (inner.length === 1 && (inner[0] === 'main' || inner[0] === 'lib')) {
          inner = [];
          root = true;
        }
      } else {
        group = `${dir}/`;
        inner = parts;
        if (inner.length === 1 && inner[0] === 'build') {
          inner = [];
          root = true;
        }
      }
    }
    if (inner[inner.length - 1] === 'mod') inner = inner.slice(0, -1);
    info.set(file, { group, path: inner, root });
    if (root) roots.set(group, [...(roots.get(group) ?? []), file]);
    else if (!modules.has(key(group, inner))) modules.set(key(group, inner), file);
  }

  /** The file whose module is `path` in `group`; for the crate root, the one that applies to `from`. */
  function moduleFile(group: string, path: readonly string[], from: string): string | undefined {
    if (path.length > 0) return modules.get(key(group, path));
    const own = roots.get(group) ?? [];
    if (own.includes(from)) return from;
    // lib.rs wins over main.rs, so `crate::` from a binary's module means the library root only where there is no other root.
    return own.length === 1 ? own[0] : own.find((f) => baseOf(f) === 'lib.rs');
  }

  const crateRoot = new Map<string, string>(); // crate name to its lib.rs
  for (const c of crates) {
    if (c.name === undefined) continue;
    const lib = `${c.dir === '' ? '' : `${c.dir}/`}src/lib.rs`;
    if (info.has(lib) && !crateRoot.has(c.name)) crateRoot.set(c.name, lib);
  }

  function walk(group: string, from: string, start: readonly string[], rest: readonly string[]): RustTarget {
    const full = [...start, ...rest];
    for (let k = full.length; k >= 0; k--) {
      const path = moduleFile(group, full.slice(0, k), from);
      if (path === undefined) continue;
      const item = full[k];
      return item === undefined ? { kind: 'found', path, rest: [] } : { kind: 'found', path, item, rest: full.slice(k + 1) };
    }
    return { kind: 'unknown' };
  }

  return {
    /** The module path of a file inside its crate, or undefined for a file that is not Rust. */
    moduleOf: (file: string): string[] | undefined => info.get(file)?.path,

    /** What a `use` path names. `inline` is the chain of `mod x { }` blocks the `use` sits in. */
    locate(from: string, inline: readonly string[], segments: readonly string[]): RustTarget {
      const here = info.get(from);
      const first = segments[0];
      if (!here || first === undefined) return { kind: 'unknown' };
      const current = [...here.path, ...inline];
      if (first === 'crate') return walk(here.group, from, [], segments.slice(1));
      if (first === 'self') return walk(here.group, from, current, segments.slice(1));
      if (first === 'super') {
        let i = 0;
        const up = [...current];
        while (segments[i] === 'super') {
          if (up.length === 0) return { kind: 'unknown' };
          up.pop();
          i++;
        }
        return walk(here.group, from, up, segments.slice(i));
      }
      const other = crateRoot.get(first);
      if (other !== undefined) return walk(info.get(other)!.group, other, [], segments.slice(1));
      if (modules.has(key(here.group, [...current, first]))) return walk(here.group, from, current, segments);
      return { kind: 'external', name: first };
    },

    /** The file `mod name;` pulls in: `name.rs` or `name/mod.rs` in the folder this module owns. */
    child(from: string, inline: readonly string[], name: string): string | undefined {
      const here = info.get(from);
      if (!here) return undefined;
      const base = baseOf(from);
      // A crate root and a mod.rs own their own folder; any other file owns a folder named after it.
      const folder = here.root || base === 'mod.rs' ? dirOf(from) : `${dirOf(from) === '' ? '' : `${dirOf(from)}/`}${base.replace(/\.rs$/, '')}`;
      const dir = [folder, ...inline].filter((s) => s !== '').join('/');
      const prefix = dir === '' ? '' : `${dir}/`;
      return [`${prefix}${name}.rs`, `${prefix}${name}/mod.rs`].find((p) => info.has(p));
    },
  };
}
