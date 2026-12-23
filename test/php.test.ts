import { describe, expect, it } from 'vitest';
import { extractPhp } from '../src/extract/php.js';
import { initPhp } from '../src/extract/grammars-node.js';
import { extractFile } from '../src/extract/index.js';
import { isTestPath } from '../src/extract/common.js';
import { deriveResolverConfig, resolveGraph } from '../src/resolve.js';
import type { RawRef } from '../src/contracts.js';
import type { Entity } from '../src/schema.js';
import type { ScanFile } from '../src/scan.js';

await initPhp();

const file = (path: string, content: string): ScanFile => ({ path, content, hash: 'h', size: content.length, language: 'php' });

describe('php extractor', () => {
  const SRC = [
    '<?php', // 1
    'namespace Acme\\Core;', // 2
    '', // 3
    'use Acme\\Util\\Maths;', // 4
    'use Acme\\Util\\{Strs, Arrs as A};', // 5
    'use function Acme\\Util\\helper;', // 6
    'use \\Psr\\Log\\LoggerInterface;', // 7
    '', // 8
    'interface Port extends Runnable, \\Countable { public function open(): void; }', // 9
    'trait Loggable { public function log(): void {} }', // 10
    'abstract class Service extends Base implements IRunnable, \\Acme\\IApi, Sub\\Thing {', // 11
    '    use Loggable;', // 12
    '    public function run(): void {}', // 13
    '    private function helper(): int { return 1; }', // 14
    '    function plain() {}', // 15
    '}', // 16
    'enum Mode: string { case A = "a"; }', // 17
    'final class Child extends \\Acme\\Base {}', // 18
    'function top() {}', // 19
  ].join('\n');
  const out = extractPhp(file('src/Service.php', SRC));
  const byId = new Map(out.entities.map((e) => [e.id, e]));
  const refs = (type: string): string[] => out.refs.filter((r) => r.type === type).map((r) => `${r.sourceId.split('#')[1]} -> ${r.targetText}@${r.line}`);

  it('creates the file, types, functions and methods with hand-checked ids', () => {
    expect(out.entities.map((e) => e.id).sort()).toEqual(
      [
        'file:src/Service.php',
        'interface:src/Service.php#Port',
        'method:src/Service.php#Port.open',
        'class:src/Service.php#Loggable',
        'method:src/Service.php#Loggable.log',
        'class:src/Service.php#Service',
        'method:src/Service.php#Service.run',
        'method:src/Service.php#Service.helper',
        'method:src/Service.php#Service.plain',
        'class:src/Service.php#Mode',
        'class:src/Service.php#Child',
        'function:src/Service.php#top',
      ].sort(),
    );
  });

  it('records the namespace with dots, and exports each top-level name', () => {
    expect(byId.get('file:src/Service.php')!.metadata.namespace).toBe('Acme.Core');
    expect(byId.get('class:src/Service.php#Service')!.metadata.exportNames).toEqual(['Service']);
    expect(byId.get('function:src/Service.php#top')!.metadata.exportNames).toEqual(['top']);
    expect(byId.get('method:src/Service.php#Service.run')!.metadata.parentId).toBe('class:src/Service.php#Service');
  });

  it('reads method visibility, public when there is no modifier', () => {
    const vis = (id: string) => byId.get(id)!.visibility;
    expect([vis('method:src/Service.php#Service.run'), vis('method:src/Service.php#Service.helper'), vis('method:src/Service.php#Service.plain')]).toEqual(['public', 'private', 'public']);
  });

  it('reads use, group use, an alias, use function and a leading backslash', () => {
    expect(out.refs.filter((r) => r.type === 'imports').map((r) => [r.targetText, r.line, r.metadata])).toEqual([
      ['Acme.Util.Maths', 4, { form: 'import', name: 'Maths' }],
      ['Acme.Util.Arrs', 5, { form: 'import', name: 'Arrs', alias: true }],
      ['Acme.Util.Strs', 5, { form: 'import', name: 'Strs' }],
      ['Acme.Util.helper', 6, { form: 'import', name: 'helper' }],
      ['Psr.Log.LoggerInterface', 7, { form: 'import', name: 'LoggerInterface' }],
    ]);
  });

  it('reads extends, implements and trait use, with absolute names kept and relative ones put under the file namespace', () => {
    expect(refs('extends')).toEqual([
      'Port -> Countable@9',
      'Port -> Runnable@9',
      'Service -> Base@11',
      'Service -> Loggable@12',
      'Child -> Acme.Base@18',
    ]);
    expect(refs('implements')).toEqual(['Service -> Acme.Core.Sub.Thing@11', 'Service -> Acme.IApi@11', 'Service -> IRunnable@11']);
  });

  it('reads a braced namespace and uses the file\'s first declaration for its namespace', () => {
    const o = extractPhp(file('A.php', '<?php\nnamespace A { class X {} }\nnamespace B { class Y {} }\n'));
    expect(o.entities[0]!.metadata.namespace).toBe('A');
    expect(o.entities.map((e) => e.id)).toEqual(['file:A.php', 'class:A.php#X', 'class:A.php#Y']);
  });

  it('keeps a lone namespace line and leaves a file without one unset', () => {
    expect(extractPhp(file('B.php', '<?php\nnamespace Only\\Ns;\n')).entities[0]!.metadata.namespace).toBe('Only.Ns');
    expect(extractPhp(file('C.php', '<?php\nclass C {}\n')).entities[0]!.metadata.namespace).toBeUndefined();
  });

  it('counts syntax errors and keeps going', () => {
    const broken = extractPhp(file('E.php', '<?php\nclass E { function ( }\n'));
    expect(Number(broken.entities[0]!.metadata.syntaxErrors)).toBeGreaterThan(0);
  });

  it('treats a Test class and tests folders as tests', () => {
    expect(isTestPath('src/FooTest.php')).toBe(true);
    expect(isTestPath('tests/Foo.php')).toBe(true);
    expect(isTestPath('src/Contest.php')).toBe(false);
  });
});

function build(files: Record<string, string>) {
  const paths = Object.keys(files).sort();
  const entities: Entity[] = [];
  const refs: RawRef[] = [];
  const scanned = paths.map((path) => ({ path, content: files[path]!, language: 'php' }));
  for (const f of scanned) {
    const ex = extractFile({ ...f, hash: 'h', size: f.content.length });
    entities.push(...ex.entities);
    refs.push(...ex.refs);
  }
  return resolveGraph({ projectName: 'proj', filePaths: paths, entities, refs, config: deriveResolverConfig(scanned) }).graph;
}
type G = ReturnType<typeof build>;
const edges = (g: G, type: string) => g.relationships.filter((r) => r.relationship_type === type).map((r) => `${r.source_entity_id} -> ${r.target_entity_id}`).sort();
const BASE = '<?php\nnamespace Acme;\nclass Base {}\nfunction helper() {}\n';

describe('php resolution', () => {
  it('links a use to the file that declares the class, wherever it lives', () => {
    const g = build({ 'lib/x/Anything.php': BASE, 'm/Main.php': '<?php\nnamespace M;\nuse Acme\\Base;\nclass Main {}\n' });
    expect(edges(g, 'imports')).toEqual(['file:m/Main.php -> file:lib/x/Anything.php']);
    expect(g.relationships.find((r) => r.relationship_type === 'imports')!.confidence).toBe(1);
  });

  it('links use function and an alias to the declaring file', () => {
    const g = build({ 'a/Base.php': BASE, 'm/Main.php': '<?php\nnamespace M;\nuse function Acme\\helper;\nuse Acme\\Base as B;\nclass Main {}\n' });
    expect(edges(g, 'imports')).toEqual(['file:m/Main.php -> file:a/Base.php']);
    expect(g.unresolved).toEqual([]);
  });

  it('links a vendor class to an external module and reports no missing type, since a namespace can span packages', () => {
    const g = build({ 'a/Base.php': BASE, 'm/Main.php': '<?php\nnamespace M;\nuse Psr\\Log\\LoggerInterface;\nuse Acme\\Gone;\nclass Main {}\n' });
    expect(edges(g, 'imports')).toEqual(['file:m/Main.php -> external-module:Acme', 'file:m/Main.php -> external-module:Psr.Log']);
    expect(g.unresolved).toEqual([]);
    expect(g.entities.find((e) => e.id === 'external-module:Psr.Log')!.metadata.builtin).toBe(false);
  });

  it('resolves a base class from the same namespace, a use, an alias and an absolute name', () => {
    const g = build({
      'a/Base.php': BASE,
      'a/Same.php': '<?php\nnamespace Acme;\nclass Same extends Base {}\n',
      'b/Used.php': '<?php\nnamespace B;\nuse Acme\\Base;\nclass Used extends Base {}\n',
      'c/Full.php': '<?php\nnamespace C;\nclass Full extends \\Acme\\Base {}\n',
    });
    expect(edges(g, 'extends')).toEqual([
      'class:a/Same.php#Same -> class:a/Base.php#Base',
      'class:b/Used.php#Used -> class:a/Base.php#Base',
      'class:c/Full.php#Full -> class:a/Base.php#Base',
    ]);
  });

  it('resolves a relative qualified base name under the file\'s own namespace', () => {
    const g = build({
      'a/Thing.php': '<?php\nnamespace Acme\\Sub;\nclass Thing {}\n',
      'a/Main.php': '<?php\nnamespace Acme;\nclass Main extends Sub\\Thing {}\n',
    });
    expect(edges(g, 'extends')).toEqual(['class:a/Main.php#Main -> class:a/Thing.php#Thing']);
  });

  it('links a trait use to the trait', () => {
    const g = build({
      'a/Loggable.php': '<?php\nnamespace Acme;\ntrait Loggable {}\n',
      'a/Svc.php': '<?php\nnamespace Acme;\nclass Svc { use Loggable; }\n',
    });
    expect(edges(g, 'extends')).toEqual(['class:a/Svc.php#Svc -> class:a/Loggable.php#Loggable']);
  });

  it('does not report a base class from outside the repo as unresolved', () => {
    const g = build({ 'm/Main.php': '<?php\nnamespace M;\nclass Main extends \\Exception implements \\Countable {}\n' });
    expect(g.unresolved).toEqual([]);
  });
});
