import { describe, expect, it } from 'vitest';
import { extractJava } from '../src/extract/java.js';
import { initJava } from '../src/extract/grammars-node.js';
import { extractFile } from '../src/extract/index.js';
import { isTestPath } from '../src/extract/common.js';
import { deriveResolverConfig, resolveGraph } from '../src/resolve.js';
import type { RawRef } from '../src/contracts.js';
import type { Entity } from '../src/schema.js';
import type { ScanFile } from '../src/scan.js';

await initJava();

const file = (path: string, content: string): ScanFile => ({ path, content, hash: 'h', size: content.length, language: 'java' });

describe('java extractor', () => {
  const SRC = [
    'package com.acme.core;', // 1
    '', // 2
    'import java.util.List;', // 3
    'import com.acme.util.*;', // 4
    'import static com.acme.util.Maths.max;', // 5
    '', // 6
    'public class Service<T> extends Base<T> implements Runnable, com.acme.Api {', // 7
    '  public void run() {}', // 8
    '  private int helper() { return 1; }', // 9
    '  static class Inner {', // 10
    '    void go() {}', // 11
    '  }', // 12
    '}', // 13
    'interface Port extends Runnable, Closeable { void open(); }', // 14
    'enum Mode implements Runnable { A, B; public void run() {} }', // 15
    'record Point(int x, int y) implements Shape {}', // 16
  ].join('\n');
  const out = extractJava(file('src/Service.java', SRC));
  const byId = new Map(out.entities.map((e) => [e.id, e]));
  const refs = (type: string): string[] => out.refs.filter((r) => r.type === type).map((r) => `${r.sourceId} -> ${r.targetText}@${r.line}`);

  it('creates the file, types, nested types and methods with hand-checked ids', () => {
    expect(out.entities.map((e) => e.id).sort()).toEqual(
      [
        'file:src/Service.java',
        'class:src/Service.java#Service',
        'method:src/Service.java#Service.run',
        'method:src/Service.java#Service.helper',
        'class:src/Service.java#Service.Inner',
        'method:src/Service.java#Service.Inner.go',
        'interface:src/Service.java#Port',
        'method:src/Service.java#Port.open',
        'class:src/Service.java#Mode',
        'method:src/Service.java#Mode.run',
        'class:src/Service.java#Point',
      ].sort(),
    );
  });

  it('records the package as the file namespace', () => {
    expect(byId.get('file:src/Service.java')!.metadata.namespace).toBe('com.acme.core');
  });

  it('exports only top-level types, and gives members their parent', () => {
    expect(byId.get('class:src/Service.java#Service')!.metadata.exportNames).toEqual(['Service']);
    expect(byId.get('class:src/Service.java#Service.Inner')!.metadata.exportNames).toBeUndefined();
    expect(byId.get('method:src/Service.java#Service.run')!.metadata.parentId).toBe('class:src/Service.java#Service');
    expect(byId.get('class:src/Service.java#Service.Inner')!.metadata.parentId).toBe('class:src/Service.java#Service');
  });

  it('reads visibility: no modifier is package-private, interface members are public', () => {
    const vis = (id: string) => byId.get(id)!.visibility;
    expect([vis('class:src/Service.java#Service'), vis('method:src/Service.java#Service.helper'), vis('class:src/Service.java#Service.Inner'), vis('interface:src/Service.java#Port'), vis('method:src/Service.java#Port.open')]).toEqual([
      'public',
      'private',
      'internal',
      'internal',
      'public',
    ]);
  });

  it('turns each import into a ref with the dotted name, the last segment, and the wildcard and static flags', () => {
    const imports = out.refs.filter((r) => r.type === 'imports').map((r) => [r.targetText, r.line, r.metadata]);
    expect(imports).toEqual([
      ['java.util.List', 3, { form: 'import', name: 'List' }],
      ['com.acme.util', 4, { form: 'import', name: 'util', wildcard: true }],
      ['com.acme.util.Maths.max', 5, { form: 'import', name: 'max', static: true }],
    ]);
  });

  it('reads extends and implements, without type arguments, keeping a fully written name', () => {
    expect(refs('extends')).toEqual(['class:src/Service.java#Service -> Base@7', 'interface:src/Service.java#Port -> Closeable@14', 'interface:src/Service.java#Port -> Runnable@14']);
    expect(refs('implements')).toEqual([
      'class:src/Service.java#Service -> Runnable@7',
      'class:src/Service.java#Service -> com.acme.Api@7',
      'class:src/Service.java#Mode -> Runnable@15',
      'class:src/Service.java#Point -> Shape@16',
    ]);
  });

  it('lists the capitalised names a file uses, leaving out its package and import lines', () => {
    const o = extractJava(file('U.java', 'package a.Pkg;\nimport x.Imported;\nclass Z extends W { Q q; void f() { R.go(); lower(); } }\n'));
    expect(o.entities[0]!.metadata.usedNames).toEqual(['Q', 'R', 'W', 'Z']);
  });

  it('counts syntax errors and keeps going', () => {
    const broken = extractJava(file('B.java', 'public class B { void ( }\n'));
    expect(Number(broken.entities[0]!.metadata.syntaxErrors)).toBeGreaterThan(0);
    expect(broken.entities.map((e) => e.id)).toContain('class:B.java#B');
  });

  it('gives a repeated name a suffix instead of overwriting', () => {
    const two = extractJava(file('D.java', 'class D { void f() {} void f(int a) {} }\n'));
    expect(two.entities.map((e) => e.id).sort()).toEqual(['class:D.java#D', 'file:D.java', 'method:D.java#D.f', 'method:D.java#D.f~2']);
  });

  it('treats Maven and Gradle test folders and Test classes as tests', () => {
    expect(isTestPath('src/test/java/a/B.java')).toBe(true);
    expect(isTestPath('src/main/java/a/BTest.java')).toBe(true);
    expect(isTestPath('src/main/java/a/BIT.java')).toBe(true);
    expect(isTestPath('src/main/java/a/Contest.java')).toBe(false);
  });
});

function build(files: Record<string, string>) {
  const paths = Object.keys(files).sort();
  const entities: Entity[] = [];
  const refs: RawRef[] = [];
  const scanned = paths.map((path) => ({ path, content: files[path]!, language: 'java' }));
  for (const f of scanned) {
    const ex = extractFile({ ...f, hash: 'h', size: f.content.length });
    entities.push(...ex.entities);
    refs.push(...ex.refs);
  }
  return resolveGraph({ projectName: 'proj', filePaths: paths, entities, refs, config: deriveResolverConfig(scanned) }).graph;
}
type G = ReturnType<typeof build>;
const edges = (g: G, type: string) => g.relationships.filter((r) => r.relationship_type === type).map((r) => `${r.source_entity_id} -> ${r.target_entity_id}`).sort();
const A = 'package a;\n\npublic class A {}\n';

describe('java resolution', () => {
  it('links a type import to the file that declares the type, whatever its folder', () => {
    const g = build({ 'x/Wherever.java': A, 'm/Main.java': 'package m;\nimport a.A;\nclass Main {}\n' });
    expect(edges(g, 'imports')).toEqual(['file:m/Main.java -> file:x/Wherever.java']);
    const e = g.relationships.find((r) => r.relationship_type === 'imports')!;
    expect(e.confidence).toBe(1);
  });

  it('links a wildcard import to the files whose types the importer names, at lower confidence, never to itself', () => {
    const g = build({
      'a/A.java': A,
      'a/B.java': 'package a;\n\npublic class B {}\n',
      'a/Unused.java': 'package a;\n\npublic class Unused {}\n',
      'm/Main.java': 'package m;\nimport a.*;\nclass Main { A x; void f() { B.go(); } }\n',
      'a/C.java': 'package a;\nimport a.*;\nclass C { A a; C other; }\n',
    });
    expect(edges(g, 'imports')).toEqual(['file:a/C.java -> file:a/A.java', 'file:m/Main.java -> file:a/A.java', 'file:m/Main.java -> file:a/B.java']);
    expect(g.relationships.filter((r) => r.relationship_type === 'imports').every((r) => r.confidence === 0.6)).toBe(true);
  });

  it('links a standard-library import to a builtin external module and a library one to a non-builtin', () => {
    const g = build({ 'm/Main.java': 'package m;\nimport java.util.List;\nimport org.junit.Test;\nclass Main {}\n' });
    expect(edges(g, 'imports')).toEqual(['file:m/Main.java -> external-module:java.util', 'file:m/Main.java -> external-module:org.junit']);
    const ext = (n: string) => g.entities.find((e) => e.id === `external-module:${n}`)!.metadata.builtin;
    expect([ext('java.util'), ext('org.junit')]).toEqual([true, false]);
  });

  it('reports a missing type of a namespace in the repo as unresolved', () => {
    const g = build({ 'a/A.java': A, 'm/Main.java': 'package m;\nimport a.Gone;\nclass Main {}\n' });
    expect(g.unresolved.map((u) => [u.target_text, u.reason])).toEqual([['a.Gone', 'symbol-not-found']]);
  });

  it('links an import of a nested class or a static member to the outer type\'s file', () => {
    const g = build({
      'a/A.java': 'package a;\npublic class A { public static class In {} public static int max() { return 1; } }\n',
      'm/Main.java': 'package m;\nimport a.A.In;\nimport static a.A.max;\nclass Main {}\n',
    });
    // Both imports name the same file, so they are one edge.
    expect(edges(g, 'imports')).toEqual(['file:m/Main.java -> file:a/A.java']);
    expect(g.unresolved).toEqual([]);
  });

  it('resolves a base class through an import, the same package, a wildcard and a full name', () => {
    const g = build({
      'a/Base.java': 'package a;\npublic class Base {}\n',
      'a/Same.java': 'package a;\nclass Same extends Base {}\n',
      'b/Imp.java': 'package b;\nimport a.Base;\nclass Imp extends Base {}\n',
      'c/Wild.java': 'package c;\nimport a.*;\nclass Wild extends Base {}\n',
      'd/Full.java': 'package d;\nclass Full extends a.Base {}\n',
    });
    expect(edges(g, 'extends')).toEqual([
      'class:b/Imp.java#Imp -> class:a/Base.java#Base',
      'class:c/Wild.java#Wild -> class:a/Base.java#Base',
      'class:d/Full.java#Full -> class:a/Base.java#Base',
      'class:a/Same.java#Same -> class:a/Base.java#Base',
    ].sort());
  });

  it('does not report a base class from the library or an unknown package as unresolved', () => {
    const g = build({ 'm/Main.java': 'package m;\nclass Main extends Thread implements Runnable, org.x.Y {}\n' });
    expect(edges(g, 'extends')).toEqual([]);
    expect(g.unresolved).toEqual([]);
  });

  it('keeps a local name from leaking into another namespace', () => {
    // `Helper` exists in package a only. Main is in package m and imports nothing, so Helper is not visible to it.
    const g = build({ 'a/Helper.java': 'package a;\npublic class Helper {}\n', 'm/Main.java': 'package m;\nclass Main extends Helper {}\n' });
    expect(edges(g, 'extends')).toEqual([]);
  });
});
