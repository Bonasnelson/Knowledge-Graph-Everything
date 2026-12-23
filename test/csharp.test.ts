import { describe, expect, it } from 'vitest';
import { extractCSharp } from '../src/extract/csharp.js';
import { initCSharp } from '../src/extract/grammars-node.js';
import { extractFile } from '../src/extract/index.js';
import { isTestPath } from '../src/extract/common.js';
import { deriveResolverConfig, resolveGraph } from '../src/resolve.js';
import type { RawRef } from '../src/contracts.js';
import type { Entity } from '../src/schema.js';
import type { ScanFile } from '../src/scan.js';

await initCSharp();

const file = (path: string, content: string): ScanFile => ({ path, content, hash: 'h', size: content.length, language: 'csharp' });

describe('c# extractor', () => {
  const SRC = [
    'using System;', // 1
    'using System.Collections.Generic;', // 2
    'using Acme.Util;', // 3
    'using static Acme.Util.Maths;', // 4
    'using Alias = Acme.Core.Thing;', // 5
    '', // 6
    'namespace Acme.Core', // 7
    '{', // 8
    '    public class Service<T> : Base<T>, IRunnable, Acme.IApi', // 9
    '    {', // 10
    '        public void Run() {}', // 11
    '        private int Helper() { return 1; }', // 12
    '        void NoModifier() {}', // 13
    '        internal class Inner { void Go() {} }', // 14
    '        public int Prop { get; set; }', // 15
    '    }', // 16
    '    interface IPort : IRunnable, IClosable { void Open(); }', // 17
    '    public enum Mode : byte { A, B }', // 18
    '    public record Point(int X, int Y) : Shape;', // 19
    '    public struct S : Marker, IFoo {}', // 20
    '}', // 21
  ].join('\n');
  const out = extractCSharp(file('src/Service.cs', SRC));
  const byId = new Map(out.entities.map((e) => [e.id, e]));
  const refs = (type: string): string[] => out.refs.filter((r) => r.type === type).map((r) => `${r.sourceId.split('#')[1]} -> ${r.targetText}@${r.line}`);

  it('creates the file, types, nested types and methods with hand-checked ids', () => {
    expect(out.entities.map((e) => e.id).sort()).toEqual(
      [
        'file:src/Service.cs',
        'class:src/Service.cs#Service',
        'method:src/Service.cs#Service.Run',
        'method:src/Service.cs#Service.Helper',
        'method:src/Service.cs#Service.NoModifier',
        'class:src/Service.cs#Service.Inner',
        'method:src/Service.cs#Service.Inner.Go',
        'interface:src/Service.cs#IPort',
        'method:src/Service.cs#IPort.Open',
        'class:src/Service.cs#Mode',
        'class:src/Service.cs#Point',
        'class:src/Service.cs#S',
      ].sort(),
    );
  });

  it('records the namespace of the file', () => {
    expect(byId.get('file:src/Service.cs')!.metadata.namespace).toBe('Acme.Core');
  });

  it('reads visibility: types default to internal, members to private, interface members to public', () => {
    const vis = (id: string) => byId.get(id)!.visibility;
    expect([
      vis('class:src/Service.cs#Service'),
      vis('method:src/Service.cs#Service.Helper'),
      vis('method:src/Service.cs#Service.NoModifier'),
      vis('class:src/Service.cs#Service.Inner'),
      vis('interface:src/Service.cs#IPort'),
      vis('method:src/Service.cs#IPort.Open'),
    ]).toEqual(['public', 'private', 'private', 'internal', 'internal', 'public']);
  });

  it('exports only types that are not nested', () => {
    expect(byId.get('class:src/Service.cs#Service')!.metadata.exportNames).toEqual(['Service']);
    expect(byId.get('class:src/Service.cs#Service.Inner')!.metadata.exportNames).toBeUndefined();
  });

  it('reads a using as a namespace, a static using and an alias as a type', () => {
    expect(out.refs.filter((r) => r.type === 'imports').map((r) => [r.targetText, r.line, r.metadata])).toEqual([
      ['System', 1, { form: 'import', name: 'System', wildcard: true }],
      ['System.Collections.Generic', 2, { form: 'import', name: 'Generic', wildcard: true }],
      ['Acme.Util', 3, { form: 'import', name: 'Util', wildcard: true }],
      ['Acme.Util.Maths', 4, { form: 'import', name: 'Maths', static: true }],
      ['Acme.Core.Thing', 5, { form: 'import', name: 'Thing', alias: true }],
    ]);
  });

  it('takes the first base as the class and the rest as interfaces, interface names starting with I are never the class', () => {
    expect(refs('extends')).toEqual(['Service -> Base@9', 'IPort -> IClosable@17', 'IPort -> IRunnable@17', 'Point -> Shape@19']);
    expect(refs('implements')).toEqual(['Service -> Acme.IApi@9', 'Service -> IRunnable@9', 'S -> IFoo@20', 'S -> Marker@20']);
  });

  it('does not read an enum\'s underlying type as a base', () => {
    expect(out.refs.some((r) => r.sourceId.endsWith('#Mode'))).toBe(false);
  });

  it('reads a lone interface name as an interface even when it comes first, and a lone other name as the class', () => {
    const o = extractCSharp(file('F.cs', 'class OnlyI : IFoo {}\nclass OnlyB : Base {}\nclass Dotted : Acme.IFoo {}\n'));
    expect(o.refs.map((r) => `${r.type} ${r.targetText}`)).toEqual(['implements IFoo', 'extends Base', 'implements Acme.IFoo']);
  });

  it('gives a nested type without a modifier private visibility', () => {
    const o = extractCSharp(file('G.cs', 'class Outer { class Hidden {} }\n'));
    expect(o.entities.find((e) => e.id === 'class:G.cs#Outer.Hidden')!.visibility).toBe('private');
  });

  it('takes the namespace of the first type when a file has several, and a lone namespace when there is no type', () => {
    const two = extractCSharp(file('H.cs', 'namespace A { class X {} }\nnamespace B { class Y {} }\n'));
    expect(two.entities[0]!.metadata.namespace).toBe('A');
    const none = extractCSharp(file('I.cs', 'namespace Empty;\n'));
    expect(none.entities[0]!.metadata.namespace).toBe('Empty');
  });

  it('reads a file-scoped namespace and a nested namespace', () => {
    const scoped = extractCSharp(file('A.cs', 'namespace Other.Ns;\npublic class Late {}\n'));
    expect(scoped.entities[0]!.metadata.namespace).toBe('Other.Ns');
    const nested = extractCSharp(file('B.cs', 'namespace A { namespace B { class X {} } }\n'));
    expect(nested.entities[0]!.metadata.namespace).toBe('A.B');
  });

  it('reads a using placed inside a namespace', () => {
    const inner = extractCSharp(file('C.cs', 'namespace A\n{\n    using System.Text;\n    class X {}\n}\n'));
    expect(inner.refs.map((r) => r.targetText)).toEqual(['System.Text']);
  });

  it('leaves the namespace unset in a file without one', () => {
    expect(extractCSharp(file('D.cs', 'class D {}\n')).entities[0]!.metadata.namespace).toBeUndefined();
  });

  it('lists the capitalised names a file uses, leaving out its using lines and namespace name', () => {
    const o = extractCSharp(file('U.cs', 'using Acme.Util;\nnamespace Acme.Core { class Z : W { Q q; void F() { R.Go(); lower(); } } }\n'));
    expect(o.entities[0]!.metadata.usedNames).toEqual(['F', 'Go', 'Q', 'R', 'W', 'Z']);
    const scoped = extractCSharp(file('V.cs', 'namespace Acme.Core;\nclass Y {}\n'));
    expect(scoped.entities[0]!.metadata.usedNames).toEqual(['Y']);
  });

  it('counts syntax errors and keeps going', () => {
    const broken = extractCSharp(file('E.cs', 'public class E { void ( }\n'));
    expect(Number(broken.entities[0]!.metadata.syntaxErrors)).toBeGreaterThan(0);
    expect(broken.entities.map((e) => e.id)).toContain('class:E.cs#E');
  });

  it('treats test projects and Test classes as tests', () => {
    expect(isTestPath('Acme.Tests/Foo.cs')).toBe(true);
    expect(isTestPath('src/Acme.Test/Foo.cs')).toBe(true);
    expect(isTestPath('src/FooTests.cs')).toBe(true);
    expect(isTestPath('src/Contest.cs')).toBe(false);
    expect(isTestPath('src/Latest.cs')).toBe(false);
  });
});

function build(files: Record<string, string>) {
  const paths = Object.keys(files).sort();
  const entities: Entity[] = [];
  const refs: RawRef[] = [];
  const scanned = paths.map((path) => ({ path, content: files[path]!, language: 'csharp' }));
  for (const f of scanned) {
    const ex = extractFile({ ...f, hash: 'h', size: f.content.length });
    entities.push(...ex.entities);
    refs.push(...ex.refs);
  }
  return resolveGraph({ projectName: 'proj', filePaths: paths, entities, refs, config: deriveResolverConfig(scanned) }).graph;
}
type G = ReturnType<typeof build>;
const edges = (g: G, type: string) => g.relationships.filter((r) => r.relationship_type === type).map((r) => `${r.source_entity_id} -> ${r.target_entity_id}`).sort();
const BASE = 'namespace Acme;\npublic class Base {}\n';

describe('c# resolution', () => {
  it('links a using of a namespace to the files whose types the importer names, at confidence 0.6, not to itself', () => {
    const g = build({
      'a/Base.cs': BASE,
      'a/Other.cs': 'namespace Acme;\nusing Acme;\nclass Other { Base b; Other o; }\n',
      'a/Unused.cs': 'namespace Acme;\nclass Unused {}\n',
      'm/Main.cs': 'using Acme;\nnamespace M { class Main { Base b; Other o; } }\n',
    });
    expect(edges(g, 'imports')).toEqual(['file:a/Other.cs -> file:a/Base.cs', 'file:m/Main.cs -> file:a/Base.cs', 'file:m/Main.cs -> file:a/Other.cs']);
    expect(g.relationships.filter((r) => r.relationship_type === 'imports').every((r) => r.confidence === 0.6)).toBe(true);
  });

  it('links a static using and an alias to the type\'s file at full confidence', () => {
    const g = build({
      'a/Maths.cs': 'namespace Acme;\npublic static class Maths {}\n',
      'm/Main.cs': 'using static Acme.Maths;\nusing M = Acme.Maths;\nclass Main {}\n',
    });
    expect(edges(g, 'imports')).toEqual(['file:m/Main.cs -> file:a/Maths.cs']);
    expect(g.relationships.find((r) => r.relationship_type === 'imports')!.confidence).toBe(1);
    expect(g.unresolved).toEqual([]);
  });

  it('links System usings to a builtin external module and others to a non-builtin one', () => {
    const g = build({ 'm/Main.cs': 'using System.Linq;\nusing Newtonsoft.Json;\nclass Main {}\n' });
    expect(edges(g, 'imports')).toEqual(['file:m/Main.cs -> external-module:Newtonsoft.Json', 'file:m/Main.cs -> external-module:System.Linq']);
    const ext = (n: string) => g.entities.find((e) => e.id === `external-module:${n}`)!.metadata.builtin;
    expect([ext('System.Linq'), ext('Newtonsoft.Json')]).toEqual([true, false]);
  });

  it('does not call a type missing from a shared namespace unresolved, because a package may supply it', () => {
    const g = build({ 'a/Base.cs': BASE, 'm/Main.cs': 'using static Acme.Gone;\nclass Main {}\n' });
    expect(g.unresolved).toEqual([]);
    expect(edges(g, 'imports')).toEqual(['file:m/Main.cs -> external-module:Acme']);
  });

  it('ignores a type that is only named in a using or a namespace line', () => {
    const g = build({
      'a/Util.cs': 'namespace Acme;\npublic class Util {}\n',
      'm/Main.cs': 'using Acme;\nnamespace Util { class Main {} }\n',
    });
    expect(edges(g, 'imports')).toEqual([]);
  });

  it('resolves a base class from the same namespace, a using, and a full name', () => {
    const g = build({
      'a/Base.cs': BASE,
      'a/Same.cs': 'namespace Acme;\nclass Same : Base {}\n',
      'b/Used.cs': 'using Acme;\nnamespace B { class Used : Base {} }\n',
      'c/Full.cs': 'namespace C { class Full : Acme.Base {} }\n',
    });
    expect(edges(g, 'extends')).toEqual([
      'class:a/Same.cs#Same -> class:a/Base.cs#Base',
      'class:b/Used.cs#Used -> class:a/Base.cs#Base',
      'class:c/Full.cs#Full -> class:a/Base.cs#Base',
    ]);
  });

  it('does not report a base class that is not in the repo as unresolved', () => {
    const g = build({ 'm/Main.cs': 'namespace M { class Main : Exception, IDisposable {} }\n' });
    expect(g.unresolved).toEqual([]);
  });
});
