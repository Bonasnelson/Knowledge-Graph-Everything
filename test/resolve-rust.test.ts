import { describe, expect, it } from 'vitest';
import { createRustIndex, isBuiltinCrate, isRustPath, parseCargoName } from '../src/resolve-rust.js';

const FILES = [
  'src/lib.rs',
  'src/main.rs',
  'src/util.rs',
  'src/util/sub.rs',
  'src/api/mod.rs',
  'src/api/v1.rs',
  'src/bin/tool.rs',
  'tests/it.rs',
  'tests/other.rs',
  'tests/common/mod.rs',
  'crates/core/src/lib.rs',
  'crates/core/src/model.rs',
];
const idx = createRustIndex(FILES, [
  { dir: '', name: 'app' },
  { dir: 'crates/core', name: 'core_lib' },
]);

describe('parseCargoName', () => {
  it('reads the package name and turns hyphens into underscores', () => {
    expect(parseCargoName('[package]\nname = "my-app"\nversion = "1.0.0"\n')).toBe('my_app');
  });
  it('prefers the [lib] name over the package name', () => {
    expect(parseCargoName('[package]\nname = "my-app"\n\n[lib]\nname = "mylib"\n')).toBe('mylib');
  });
  it('ignores a name key in other sections such as a dependency table', () => {
    expect(parseCargoName('[dependencies.foo]\nname = "nope"\n[package]\nname = "real"\n')).toBe('real');
  });
  it('gives undefined for a workspace manifest that has no package', () => {
    expect(parseCargoName('[workspace]\nmembers = ["a"]\n')).toBeUndefined();
  });
});

describe('isRustPath / isBuiltinCrate', () => {
  it('knows Rust files and the standard crates', () => {
    expect(isRustPath('a/b.rs')).toBe(true);
    expect(isRustPath('a/b.rst')).toBe(false);
    expect(isBuiltinCrate('std')).toBe(true);
    expect(isBuiltinCrate('core')).toBe(true);
    expect(isBuiltinCrate('alloc')).toBe(true);
    expect(isBuiltinCrate('serde')).toBe(false);
  });
});

describe('moduleOf', () => {
  it('gives the module path of a file inside its crate source directory', () => {
    expect(idx.moduleOf('src/lib.rs')).toEqual([]);
    expect(idx.moduleOf('src/util.rs')).toEqual(['util']);
    expect(idx.moduleOf('src/api/mod.rs')).toEqual(['api']);
    expect(idx.moduleOf('src/api/v1.rs')).toEqual(['api', 'v1']);
    expect(idx.moduleOf('crates/core/src/model.rs')).toEqual(['model']);
  });
});

describe('locate', () => {
  it('follows crate:: to the longest module file and names the item after it', () => {
    expect(idx.locate('src/lib.rs', [], ['crate', 'util', 'helper'])).toEqual({ kind: 'found', path: 'src/util.rs', item: 'helper', rest: [] });
    expect(idx.locate('src/lib.rs', [], ['crate', 'api', 'v1', 'Thing'])).toEqual({ kind: 'found', path: 'src/api/v1.rs', item: 'Thing', rest: [] });
    expect(idx.locate('src/lib.rs', [], ['crate', 'api', 'Api'])).toEqual({ kind: 'found', path: 'src/api/mod.rs', item: 'Api', rest: [] });
  });

  it('names the module itself when no item follows', () => {
    expect(idx.locate('src/lib.rs', [], ['crate', 'util'])).toEqual({ kind: 'found', path: 'src/util.rs', rest: [] });
  });

  it('keeps what follows the first non-module segment as the rest (a nested item or an inline module)', () => {
    expect(idx.locate('src/lib.rs', [], ['crate', 'api', 'missing', 'Deep'])).toEqual({ kind: 'found', path: 'src/api/mod.rs', item: 'missing', rest: ['Deep'] });
  });

  it('resolves super:: and self:: against the importing module', () => {
    expect(idx.locate('src/api/v1.rs', [], ['super', 'Api'])).toEqual({ kind: 'found', path: 'src/api/mod.rs', item: 'Api', rest: [] });
    expect(idx.locate('src/api/v1.rs', [], ['super', 'super', 'util', 'x'])).toEqual({ kind: 'found', path: 'src/util.rs', item: 'x', rest: [] });
    expect(idx.locate('src/api/v1.rs', [], ['self', 'Local'])).toEqual({ kind: 'found', path: 'src/api/v1.rs', item: 'Local', rest: [] });
  });

  it('gives unknown for super:: above the crate root', () => {
    expect(idx.locate('src/lib.rs', [], ['super', 'x'])).toEqual({ kind: 'unknown' });
    expect(idx.locate('src/util.rs', [], ['super', 'super', 'x'])).toEqual({ kind: 'unknown' });
  });

  it('counts inline modules (mod tests { use super::*; }) as part of the importing module', () => {
    expect(idx.locate('src/util.rs', ['tests'], ['super'])).toEqual({ kind: 'found', path: 'src/util.rs', rest: [] });
    expect(idx.locate('src/util.rs', ['tests'], ['super', 'super', 'api', 'Api'])).toEqual({ kind: 'found', path: 'src/api/mod.rs', item: 'Api', rest: [] });
  });

  it('resolves a path that starts with another workspace crate, or this crate from its tests', () => {
    expect(idx.locate('src/util.rs', [], ['core_lib', 'model', 'M'])).toEqual({ kind: 'found', path: 'crates/core/src/model.rs', item: 'M', rest: [] });
    expect(idx.locate('tests/it.rs', [], ['app', 'util', 'x'])).toEqual({ kind: 'found', path: 'src/util.rs', item: 'x', rest: [] });
    expect(idx.locate('src/util.rs', [], ['core_lib'])).toEqual({ kind: 'found', path: 'crates/core/src/lib.rs', rest: [] });
  });

  it('reads a path that starts with a child module as relative to the current module', () => {
    expect(idx.locate('src/lib.rs', [], ['util', 'x'])).toEqual({ kind: 'found', path: 'src/util.rs', item: 'x', rest: [] });
    expect(idx.locate('src/util.rs', [], ['sub', 'y'])).toEqual({ kind: 'found', path: 'src/util/sub.rs', item: 'y', rest: [] });
  });

  it('calls any other first segment an external crate', () => {
    expect(idx.locate('src/lib.rs', [], ['std', 'collections', 'HashMap'])).toEqual({ kind: 'external', name: 'std' });
    expect(idx.locate('src/lib.rs', [], ['serde', 'Serialize'])).toEqual({ kind: 'external', name: 'serde' });
    // A local type such as an enum is not a module; the caller checks the file's own names.
    expect(idx.locate('src/util.rs', [], ['Mode', 'A'])).toEqual({ kind: 'external', name: 'Mode' });
  });

  it('treats a file directly in tests/ as its own crate root and finds its helper modules', () => {
    expect(idx.locate('tests/it.rs', [], ['common', 'setup'])).toEqual({ kind: 'found', path: 'tests/common/mod.rs', item: 'setup', rest: [] });
    expect(idx.locate('tests/it.rs', [], ['crate', 'common', 'setup'])).toEqual({ kind: 'found', path: 'tests/common/mod.rs', item: 'setup', rest: [] });
    expect(idx.locate('tests/it.rs', [], ['crate', 'x'])).toEqual({ kind: 'found', path: 'tests/it.rs', item: 'x', rest: [] });
  });

  it('gives unknown for crate:: from a helper file shared by several test crates', () => {
    expect(idx.locate('tests/common/mod.rs', [], ['crate', 'x'])).toEqual({ kind: 'unknown' });
  });

  it('treats src/bin/<name>.rs as its own crate root', () => {
    expect(idx.locate('src/bin/tool.rs', [], ['crate', 'x'])).toEqual({ kind: 'found', path: 'src/bin/tool.rs', item: 'x', rest: [] });
  });

  it('gives unknown for an empty path or a file it does not know', () => {
    expect(idx.locate('src/lib.rs', [], [])).toEqual({ kind: 'unknown' });
    expect(idx.locate('nowhere/x.rs', [], ['crate', 'a'])).toEqual({ kind: 'unknown' });
  });
});

describe('child (mod name;)', () => {
  it('finds name.rs and name/mod.rs beside a crate root or a mod.rs', () => {
    expect(idx.child('src/lib.rs', [], 'util')).toBe('src/util.rs');
    expect(idx.child('src/lib.rs', [], 'api')).toBe('src/api/mod.rs');
    expect(idx.child('src/api/mod.rs', [], 'v1')).toBe('src/api/v1.rs');
  });
  it('looks in a folder named after the file when the file is not a mod.rs', () => {
    expect(idx.child('src/util.rs', [], 'sub')).toBe('src/util/sub.rs');
  });
  it('looks inside the folder of an enclosing inline module', () => {
    expect(idx.child('src/lib.rs', ['api'], 'v1')).toBe('src/api/v1.rs');
  });
  it('finds a sibling of a test crate root', () => {
    expect(idx.child('tests/it.rs', [], 'common')).toBe('tests/common/mod.rs');
  });
  it('gives undefined when no such file exists', () => {
    expect(idx.child('src/lib.rs', [], 'ghost')).toBeUndefined();
    expect(idx.child('src/util.rs', [], 'api')).toBeUndefined();
  });
});

describe('a crate root outside src/ (a [[bin]] path)', () => {
  const loose = createRustIndex(
    ['crates/core/main.rs', 'crates/core/flags/mod.rs', 'crates/core/flags/defs.rs', 'crates/core/search.rs', 'crates/other/util.rs'],
    [{ dir: '', name: 'rg' }],
  );
  it('owns its own folder, so its mod declarations find files beside it', () => {
    expect(loose.child('crates/core/main.rs', [], 'flags')).toBe('crates/core/flags/mod.rs');
    expect(loose.child('crates/core/main.rs', [], 'search')).toBe('crates/core/search.rs');
  });
  it('is the crate:: root for the files below it', () => {
    expect(loose.moduleOf('crates/core/flags/defs.rs')).toEqual(['flags', 'defs']);
    expect(loose.locate('crates/core/flags/defs.rs', [], ['crate', 'search', 'x'])).toEqual({ kind: 'found', path: 'crates/core/search.rs', item: 'x', rest: [] });
    expect(loose.locate('crates/core/flags/defs.rs', [], ['super', 'Flag'])).toEqual({ kind: 'found', path: 'crates/core/flags/mod.rs', item: 'Flag', rest: [] });
  });
  it('does not claim a file that lies outside it', () => {
    expect(loose.moduleOf('crates/other/util.rs')).not.toEqual(['util']);
  });
});

describe('two crates with one name', () => {
  it('lets the first one listed keep the name', () => {
    const two = createRustIndex(['a/src/lib.rs', 'b/src/lib.rs'], [{ dir: 'a', name: 'dup' }, { dir: 'b', name: 'dup' }]);
    expect(two.locate('a/src/lib.rs', [], ['dup'])).toEqual({ kind: 'found', path: 'a/src/lib.rs', rest: [] });
    expect(two.locate('b/src/lib.rs', [], ['dup'])).toEqual({ kind: 'found', path: 'a/src/lib.rs', rest: [] });
  });
});

describe('without any manifest', () => {
  it('still reads src/lib.rs as a crate root at the repository root', () => {
    const bare = createRustIndex(['src/lib.rs', 'src/a.rs'], []);
    expect(bare.locate('src/lib.rs', [], ['crate', 'a', 'f'])).toEqual({ kind: 'found', path: 'src/a.rs', item: 'f', rest: [] });
  });
});
