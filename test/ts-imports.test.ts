import { describe, it, expect } from 'vitest';
import { extractTypeScript } from '../src/extract/typescript.js';
import type { ScanFile } from '../src/scan.js';
import type { RawRef } from '../src/contracts.js';

function file(path: string, content: string): ScanFile {
  return { path, content, hash: 'h', size: content.length, language: 'typescript' };
}

const imports = (refs: RawRef[]) =>
  refs.filter((r) => r.type === 'imports' || r.type === 'type-depends-on');

const SRC = `import Def, { a, type T, b as bb } from './m';
import type { U } from './u';
import { type V } from './v';
import * as ns from './ns';
import './side';
import type * as tn from './tn';
export { x } from './x';
export * from './star';
export type { Y } from './y';
export * as ex from './ex';
const r = require('./r');
import eq = require('./eq');
async function lazy() { const m = await import('./dyn'); }
type Z = import('./imp').Q;
import ext from 'external-pkg';
const bad = require(name);
`;

describe('imports and exports', () => {
  const { refs } = extractTypeScript(file('src/a.ts', SRC));
  const rows = imports(refs).map((r) => [r.line, r.type, r.targetText, r.metadata.specifiers]);

  it('splits a mixed import into a value ref and a type-only ref with the right specifiers', () => {
    expect(rows.filter((r) => r[0] === 1)).toEqual([
      [1, 'imports', './m', ['default', 'a', 'b']],
      [1, 'type-depends-on', './m', ['T']],
    ]);
  });

  it('treats import type, an all-type-specifier import and import type * as type-only', () => {
    expect(rows).toContainEqual([2, 'type-depends-on', './u', ['U']]);
    expect(rows).toContainEqual([3, 'type-depends-on', './v', ['V']]);
    expect(rows).toContainEqual([6, 'type-depends-on', './tn', ['*']]);
  });

  it('handles namespace, side-effect and re-export forms', () => {
    expect(rows).toContainEqual([4, 'imports', './ns', ['*']]);
    expect(rows).toContainEqual([5, 'imports', './side', []]);
    expect(rows).toContainEqual([7, 'imports', './x', ['x']]);
    expect(rows).toContainEqual([8, 'imports', './star', ['*']]);
    expect(rows).toContainEqual([9, 'type-depends-on', './y', ['Y']]);
    expect(rows).toContainEqual([10, 'imports', './ex', ['*']]);
  });

  it('handles require, import-equals, dynamic import and import types', () => {
    expect(rows).toContainEqual([11, 'imports', './r', []]);
    expect(rows).toContainEqual([12, 'imports', './eq', []]);
    expect(rows).toContainEqual([13, 'imports', './dyn', []]);
    expect(rows).toContainEqual([14, 'type-depends-on', './imp', []]);
    expect(rows).toContainEqual([15, 'imports', 'external-pkg', ['default']]);
  });

  it('marks dynamic imports and records how each import was written', () => {
    const dyn = refs.find((r) => r.targetText === './dyn')!;
    expect(dyn.metadata).toMatchObject({ dynamic: true, form: 'dynamic' });
    expect(refs.find((r) => r.targetText === './side')!.metadata.form).toBe('side-effect');
    expect(refs.find((r) => r.targetText === './r')!.metadata.form).toBe('require');
    expect(refs.find((r) => r.targetText === './x')!.metadata.form).toBe('export-from');
    expect(refs.find((r) => r.targetText === './m' && r.type === 'imports')!.metadata.form).toBe('import');
  });

  it('ignores require with a non-literal argument', () => {
    expect(refs.some((r) => r.line === 16)).toBe(false);
  });

  it('sources every import from the file entity and keeps evidence', () => {
    for (const r of imports(refs)) expect(r.sourceId).toBe('file:src/a.ts');
    expect(refs.find((r) => r.targetText === './u')!.evidence).toBe("import type { U } from './u';");
  });

  it('redacts secrets that appear in evidence', () => {
    const key = ['AK', 'IA', 'ABCDEFGHIJKLMNOP'].join('');
    const x = extractTypeScript(file('src/s.ts', `const k = '${key}'; require('./a');\n`));
    expect(JSON.stringify(x.refs)).not.toContain(key);
  });
});

describe('calls', () => {
  const src = `import { helper } from './h';
import * as lib from './lib';
function a(x) { helper(); local(); x(); lib.run(); other.thing(); this.z(); }
function local() { a(); }
class K { m() { this.n(); K.s(); } n() {} static s() {} }
function shadow(helper) { helper(); }
function inner() { const local = () => 1; local(); }
`;
  const calls = extractTypeScript(file('src/c.ts', src)).refs
    .filter((r) => r.type === 'calls')
    .map((r) => [r.sourceId, r.targetText, r.line]);

  it('records calls to plain names, namespace members and this/Class members', () => {
    expect(calls).toContainEqual(['function:src/c.ts#a', 'helper', 3]);
    expect(calls).toContainEqual(['function:src/c.ts#a', 'local', 3]);
    expect(calls).toContainEqual(['function:src/c.ts#a', 'lib.run', 3]);
    expect(calls).toContainEqual(['function:src/c.ts#a', 'other.thing', 3]);
    expect(calls).toContainEqual(['function:src/c.ts#local', 'a', 4]);
    expect(calls).toContainEqual(['method:src/c.ts#K.m', 'this.n', 5]);
    expect(calls).toContainEqual(['method:src/c.ts#K.m', 'K.s', 5]);
  });

  it('skips names shadowed by a parameter or a local, and this outside a method', () => {
    expect(calls.some((c) => c[1] === 'x')).toBe(false);
    expect(calls.some((c) => c[0] === 'function:src/c.ts#shadow')).toBe(false);
    expect(calls.some((c) => c[0] === 'function:src/c.ts#inner')).toBe(false);
    expect(calls.some((c) => c[1] === 'this.z')).toBe(false);
  });

  it('emits one ref per caller and callee even when called twice', () => {
    const x = extractTypeScript(file('src/d.ts', 'function f() { g(); g(); }\nfunction g() {}\n'));
    expect(x.refs.filter((r) => r.type === 'calls')).toHaveLength(1);
    expect(x.refs.find((r) => r.type === 'calls')!.metadata.lines).toEqual([1]);
  });

  it('combines entities, heritage, imports and calls in one deterministic result', () => {
    const a = extractTypeScript(file('src/c.ts', src));
    expect(a.entities.some((e) => e.id === 'class:src/c.ts#K')).toBe(true);
    expect(extractTypeScript(file('src/c.ts', src))).toEqual(a);
  });
});

describe('bindings', () => {
  it('records local-to-imported names for imports and re-exports', () => {
    const { refs } = extractTypeScript(
      file('src/b.ts', "import Def, { a, type T, b as bb } from './m';\nimport * as ns from './n';\nexport { c as cc } from './c';\nexport * from './s';\nexport * as ex from './e';\n"),
    );
    const bind = (target: string, type: string) => refs.find((r) => r.targetText === target && r.type === type)!.metadata.bindings;
    expect(bind('./m', 'imports')).toEqual([
      { local: 'Def', imported: 'default' },
      { local: 'a', imported: 'a' },
      { local: 'bb', imported: 'b' },
    ]);
    expect(bind('./m', 'type-depends-on')).toEqual([{ local: 'T', imported: 'T' }]);
    expect(bind('./n', 'imports')).toEqual([{ local: 'ns', imported: '*' }]);
    expect(bind('./c', 'imports')).toEqual([{ local: 'cc', imported: 'c' }]);
    expect(bind('./s', 'imports')).toEqual([]);
    expect(bind('./e', 'imports')).toEqual([{ local: 'ex', imported: '*' }]);
  });
});
