import { describe, it, expect } from 'vitest';
import { createGoIndex, parseGoMod } from '../src/resolve-go.js';
import { initGo } from '../src/extract/go-node.js';
import { extractFile } from '../src/extract/index.js';
import { deriveResolverConfig, resolveGraph } from '../src/resolve.js';
import type { RawRef } from '../src/contracts.js';
import type { Entity } from '../src/schema.js';

await initGo();

const langOf = (p: string): string => (p.endsWith('go.mod') ? 'gomod' : p.endsWith('.go') ? 'go' : 'text');

function build(files: Record<string, string>) {
  const paths = Object.keys(files).sort();
  const entities: Entity[] = [];
  const refs: RawRef[] = [];
  const scanned = paths.map((path) => ({ path, content: files[path]!, language: langOf(path) }));
  for (const f of scanned) {
    const ex = extractFile({ ...f, hash: 'h', size: f.content.length });
    entities.push(...ex.entities);
    refs.push(...ex.refs);
  }
  return resolveGraph({ projectName: 'proj', filePaths: paths, entities, refs, config: deriveResolverConfig(scanned) }).graph;
}
type G = ReturnType<typeof build>;
const edges = (g: G, type: string) =>
  g.relationships.filter((r) => r.relationship_type === type).map((r) => `${r.source_entity_id} -> ${r.target_entity_id}`).sort();
const MOD = 'module example.com/app\n\ngo 1.22\n';

describe('go.mod and import paths', () => {
  it('reads the module path, quoted or not, ignoring comments', () => {
    expect(parseGoMod('// c\nmodule example.com/app // trailing\n\ngo 1.22\n')).toBe('example.com/app');
    expect(parseGoMod('module "example.com/q"\n')).toBe('example.com/q');
    expect(parseGoMod('go 1.22\n')).toBeUndefined();
  });

  it('maps an import under a module to its directory and the longest module wins', () => {
    const idx = createGoIndex(['a/x.go', 'sub/y.go', 'sub/z/w.go'], [
      { dir: '', module: 'example.com/app' },
      { dir: 'sub', module: 'example.com/app/sub' },
    ]);
    expect(idx.resolve('example.com/app/a')).toEqual({ kind: 'internal', dir: 'a' });
    expect(idx.resolve('example.com/app/sub/z')).toEqual({ kind: 'internal', dir: 'sub/z' });
    expect(idx.resolve('example.com/app/sub')).toEqual({ kind: 'internal', dir: 'sub' });
    // A module need not live at the directory its path suggests.
    const moved = createGoIndex(['svc/z/w.go'], [{ dir: '', module: 'example.com/app' }, { dir: 'svc', module: 'example.com/app/sub' }]);
    expect(moved.resolve('example.com/app/sub/z')).toEqual({ kind: 'internal', dir: 'svc/z' });
  });

  it('tells the standard library from third-party packages by the dot in the first segment', () => {
    const idx = createGoIndex([], []);
    expect(idx.resolve('net/http')).toEqual({ kind: 'external', name: 'net/http', builtin: true });
    expect(idx.resolve('github.com/x/y')).toEqual({ kind: 'external', name: 'github.com/x/y', builtin: false });
  });

  it('does not treat a module prefix match inside a path segment as internal', () => {
    const idx = createGoIndex(['a/x.go'], [{ dir: '', module: 'example.com/app' }]);
    expect(idx.resolve('example.com/application/a')).toEqual({ kind: 'external', name: 'example.com/application/a', builtin: false });
  });

  it('reports an internal package that has no Go files', () => {
    const idx = createGoIndex(['a/x.go'], [{ dir: '', module: 'example.com/app' }]);
    expect(idx.resolve('example.com/app/missing')).toEqual({ kind: 'unresolved', reason: 'module-not-found' });
  });
});

describe('go imports', () => {
  const files = {
    'go.mod': MOD,
    'util/x.go': 'package util\n\nfunc Foo() {}\n',
    'util/y.go': 'package util\n\nfunc Bar() {}\n',
    'util/y_test.go': 'package util\n\nfunc TestBar() {}\n',
    'main.go': 'package main\n\nimport "example.com/app/util"\n\nfunc main() { util.Foo() }\n',
  };

  it('links the importing file to the files that declare the names it uses, not the whole package', () => {
    const g = build(files);
    expect(edges(g, 'imports')).toEqual(['file:main.go -> file:util/x.go']);
  });

  it('falls back to every non-test file of the package when no used name is known', () => {
    const g = build({ ...files, 'main.go': 'package main\n\nimport _ "example.com/app/util"\n\nfunc main() {}\n' });
    expect(edges(g, 'imports')).toEqual(['file:main.go -> file:util/x.go', 'file:main.go -> file:util/y.go']);
  });

  it('marks a package-wide fallback edge heuristic and a name-matched edge resolved', () => {
    const named = build(files).relationships.find((r) => r.relationship_type === 'imports')!;
    const blank = build({ ...files, 'main.go': 'package main\n\nimport _ "example.com/app/util"\n' }).relationships.find((r) => r.relationship_type === 'imports')!;
    expect(named.confidence).toBe(1);
    expect(blank.confidence).toBe(0.6);
  });

  it('links standard-library and third-party imports to external modules', () => {
    const g = build({
      'go.mod': MOD,
      'main.go': 'package main\n\nimport (\n\t"fmt"\n\t"github.com/x/y"\n)\n\nfunc main() { fmt.Println(y.Z) }\n',
    });
    expect(edges(g, 'imports')).toEqual(['file:main.go -> external-module:fmt', 'file:main.go -> external-module:github.com/x/y']);
    const fmt = g.entities.find((e) => e.id === 'external-module:fmt')!;
    const y = g.entities.find((e) => e.id === 'external-module:github.com/x/y')!;
    expect([fmt.metadata.builtin, y.metadata.builtin]).toEqual([true, false]);
  });

  it('records an internal import of a missing package as unresolved', () => {
    const g = build({ 'go.mod': MOD, 'main.go': 'package main\n\nimport "example.com/app/nope"\n' });
    expect(g.unresolved.map((u) => [u.target_text, u.reason])).toEqual([['example.com/app/nope', 'module-not-found']]);
  });

  it('resolves imports of a nested module through its own go.mod', () => {
    const g = build({
      'svc/go.mod': 'module example.com/svc\n',
      'svc/pkg/p.go': 'package pkg\n\nfunc P() {}\n',
      'svc/main.go': 'package main\n\nimport "example.com/svc/pkg"\n\nfunc main() { pkg.P() }\n',
    });
    expect(edges(g, 'imports')).toEqual(['file:svc/main.go -> file:svc/pkg/p.go']);
  });
});

describe('go calls', () => {
  it('resolves a package-qualified call to the function in the imported package', () => {
    const g = build({
      'go.mod': MOD,
      'util/x.go': 'package util\n\nfunc Foo() {}\n',
      'main.go': 'package main\n\nimport "example.com/app/util"\n\nfunc main() { util.Foo() }\n',
    });
    expect(edges(g, 'calls')).toEqual(['function:main.go#main -> function:util/x.go#Foo']);
    const r = g.relationships.find((x) => x.relationship_type === 'calls')!;
    expect([r.confidence, r.weight]).toEqual([0.6, 0.7]);
  });

  it('binds the imported package by its declared name when it differs from the directory', () => {
    const g = build({
      'go.mod': MOD,
      'util/x.go': 'package helpers\n\nfunc Foo() {}\n',
      'main.go': 'package main\n\nimport "example.com/app/util"\n\nfunc main() { helpers.Foo() }\n',
    });
    expect(edges(g, 'calls')).toEqual(['function:main.go#main -> function:util/x.go#Foo']);
  });

  it('binds an aliased import under its alias, not the package name', () => {
    const g = build({
      'go.mod': MOD,
      'util/x.go': 'package util\n\nfunc Foo() {}\n',
      'main.go': 'package main\n\nimport u "example.com/app/util"\n\nfunc main() { u.Foo() }\n',
    });
    expect(edges(g, 'calls')).toEqual(['function:main.go#main -> function:util/x.go#Foo']);
  });

  it('resolves a bare call to a function in another file of the same package', () => {
    const g = build({
      'go.mod': MOD,
      'a.go': 'package app\n\nfunc A() { B() }\n',
      'b.go': 'package app\n\nfunc B() {}\n',
    });
    expect(edges(g, 'calls')).toEqual(['function:a.go#A -> function:b.go#B']);
  });

  it('does not see a function in another directory without an import', () => {
    const g = build({
      'go.mod': MOD,
      'a/a.go': 'package a\n\nfunc A() { B() }\n',
      'b/b.go': 'package b\n\nfunc B() {}\n',
    });
    expect(edges(g, 'calls')).toEqual([]);
  });

  it('resolves a call on the receiver to a method declared in another file', () => {
    const g = build({
      'go.mod': MOD,
      'a.go': 'package app\n\ntype T struct{}\n\nfunc (t *T) Run() { t.Step() }\n',
      'b.go': 'package app\n\nfunc (t *T) Step() {}\n',
    });
    expect(edges(g, 'calls')).toEqual(['method:a.go#T.Run -> method:b.go#T.Step']);
  });

  it('does not turn a method into a package-level name', () => {
    const g = build({
      'go.mod': MOD,
      'a.go': 'package app\n\nfunc (t T) Run() {}\n',
      'b.go': 'package app\n\ntype T struct{}\n',
      'c.go': 'package app\n\nfunc C() { Run() }\n',
    });
    expect(edges(g, 'calls')).toEqual([]);
  });

  it('hides test-file declarations from non-test files and does not link imports to them', () => {
    const g = build({
      'go.mod': MOD,
      'a.go': 'package app\n\nfunc A() { helper() }\n',
      'a_test.go': 'package app\n\nfunc helper() {}\n',
    });
    expect(edges(g, 'calls')).toEqual([]);
  });

  it('keeps an external test package out of the package it tests', () => {
    const g = build({
      'go.mod': MOD,
      'a.go': 'package app\n\nfunc A() {}\n',
      'a_test.go': 'package app_test\n\nfunc TestA() { A() }\n',
    });
    expect(edges(g, 'calls')).toEqual([]);
  });

  it('links a dot import to the whole package without binding a name', () => {
    const g = build({
      'go.mod': MOD,
      'util/x.go': 'package util\n\nfunc Foo() {}\n',
      'main.go': 'package main\n\nimport . "example.com/app/util"\n\nfunc main() { Foo() }\n',
    });
    expect(edges(g, 'imports')).toEqual(['file:main.go -> file:util/x.go']);
    expect(edges(g, 'calls')).toEqual([]);
  });

  it('lets a test file call into its own package', () => {
    const g = build({
      'go.mod': MOD,
      'a.go': 'package app\n\nfunc A() {}\n',
      'a_test.go': 'package app\n\nfunc TestA() { A() }\n',
    });
    expect(edges(g, 'calls')).toEqual(['function:a_test.go#TestA -> function:a.go#A']);
  });

  // `var Default = impl{}` then `Default.Run()`: the variable's type is not tracked, so the member is unknowable, not missing.
  it('drops a call on a package-level variable instead of reporting it unresolved', () => {
    const g = build({
      'go.mod': MOD,
      'util/u.go': 'package util\n\ntype impl struct{}\n\nfunc (impl) Run() {}\n\nvar Default = impl{}\n\nfunc Own() { Default.Run() }\n',
      'main.go': 'package main\n\nimport "example.com/app/util"\n\nfunc main() { util.Default.Run() }\n',
    });
    expect(edges(g, 'calls')).toEqual([]);
    expect(g.unresolved).toEqual([]);
  });

  it('still reports a missing function of an imported package', () => {
    const g = build({
      'go.mod': MOD,
      'util/u.go': 'package util\n\nfunc Foo() {}\n',
      'main.go': 'package main\n\nimport "example.com/app/util"\n\nfunc main() { util.Gone() }\n',
    });
    expect(g.unresolved.map((u) => [u.target_text, u.reason])).toEqual([['util.Gone', 'symbol-not-found']]);
  });

  it('drops calls to the standard library and to builtins without noise', () => {
    const g = build({
      'go.mod': MOD,
      'a.go': 'package app\n\nimport "fmt"\n\nfunc A(xs []int) { fmt.Println(len(xs)) }\n',
    });
    expect(edges(g, 'calls')).toEqual([]);
    expect(g.unresolved).toEqual([]);
  });
});

describe('go embedding', () => {
  it('links an embedded struct in the same package even when declared in another file', () => {
    const g = build({
      'go.mod': MOD,
      'a.go': 'package app\n\ntype Base struct{}\n',
      'b.go': 'package app\n\ntype Child struct {\n\tBase\n}\n',
    });
    expect(edges(g, 'extends')).toEqual(['class:b.go#Child -> class:a.go#Base']);
  });

  it('links an embedded type from an imported package', () => {
    const g = build({
      'go.mod': MOD,
      'util/u.go': 'package util\n\ntype Base struct{}\n',
      'main.go': 'package main\n\nimport "example.com/app/util"\n\ntype Child struct {\n\t*util.Base\n}\n',
    });
    expect(edges(g, 'extends')).toEqual(['class:main.go#Child -> class:util/u.go#Base']);
  });

  it('leaves embedded predeclared and external types alone', () => {
    const g = build({
      'go.mod': MOD,
      'a.go': 'package app\n\nimport "sync"\n\ntype S struct {\n\tsync.Mutex\n}\n\ntype E interface {\n\terror\n}\n',
    });
    expect(edges(g, 'extends')).toEqual([]);
    expect(g.unresolved).toEqual([]);
  });
});

describe('go build variants', () => {
  // Two files declare the same name under opposite constraints, as gin's binding.go and binding_nomsgpack.go do.
  const variants = {
    'go.mod': MOD,
    'util/a.go': '//go:build !alt\n\npackage util\n\nfunc Foo() {}\n\nfunc Only() {}\n',
    'util/b.go': '//go:build alt\n\npackage util\n\nfunc Foo() {}\n',
  };

  it('links a qualified call to every variant of the callee', () => {
    const g = build({ ...variants, 'main.go': 'package main\n\nimport "example.com/app/util"\n\nfunc main() { util.Foo() }\n' });
    expect(edges(g, 'calls')).toEqual(['function:main.go#main -> function:util/a.go#Foo', 'function:main.go#main -> function:util/b.go#Foo']);
  });

  it('links a bare call to every variant in the package', () => {
    const g = build({ ...variants, 'util/c.go': 'package util\n\nfunc C() { Foo() }\n' });
    expect(edges(g, 'calls')).toEqual(['function:util/c.go#C -> function:util/a.go#Foo', 'function:util/c.go#C -> function:util/b.go#Foo']);
  });

  it('links a receiver call to every variant of the method', () => {
    const g = build({
      'go.mod': MOD,
      'a.go': 'package app\n\ntype T struct{}\n\nfunc (t *T) Run() { t.Step() }\n',
      'step_linux.go': 'package app\n\nfunc (t *T) Step() {}\n',
      'step_other.go': 'package app\n\nfunc (t *T) Step() {}\n',
    });
    expect(edges(g, 'calls')).toEqual(['method:a.go#T.Run -> method:step_linux.go#T.Step', 'method:a.go#T.Run -> method:step_other.go#T.Step']);
  });

  it('links an embedded type to every variant', () => {
    const g = build({
      'go.mod': MOD,
      'a.go': '//go:build x\n\npackage app\n\ntype Base struct{}\n',
      'b.go': '//go:build !x\n\npackage app\n\ntype Base struct{}\n',
      'c.go': 'package app\n\ntype Child struct {\n\tBase\n}\n',
    });
    expect(edges(g, 'extends')).toEqual(['class:c.go#Child -> class:a.go#Base', 'class:c.go#Child -> class:b.go#Base']);
    expect(g.relationships.filter((r) => r.relationship_type === 'extends').map((r) => r.confidence)).toEqual([0.6, 0.6]);
  });

  it('keeps a file linked with full confidence when it alone declares a used name, and marks the variant-only file as a guess', () => {
    const g = build({ ...variants, 'main.go': 'package main\n\nimport "example.com/app/util"\n\nfunc main() { util.Foo(); util.Only() }\n' });
    const conf = (target: string) => g.relationships.find((r) => r.relationship_type === 'imports' && r.target_entity_id === target)!.confidence;
    expect([conf('file:util/a.go'), conf('file:util/b.go')]).toEqual([1, 0.6]);
  });

  it('leaves files marked //go:build ignore out of the package', () => {
    const g = build({
      'go.mod': MOD,
      'util/u.go': 'package util\n\nfunc Foo() {}\n',
      'util/gen.go': '//go:build ignore\n\npackage util\n\nfunc Foo() {}\n\nfunc Helper() {}\n',
      'util/v.go': 'package util\n\nfunc V() { Foo(); Helper() }\n',
      'main.go': 'package main\n\nimport _ "example.com/app/util"\n',
    });
    expect(edges(g, 'calls')).toEqual(['function:util/v.go#V -> function:util/u.go#Foo']);
    expect(edges(g, 'imports')).toEqual(['file:main.go -> file:util/u.go', 'file:main.go -> file:util/v.go']);
  });
});
