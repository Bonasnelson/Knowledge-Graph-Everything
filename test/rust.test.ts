import { describe, expect, it } from 'vitest';
import { extractRust } from '../src/extract/rust.js';
import { initRust } from '../src/extract/grammars-node.js';
import { extractFile } from '../src/extract/index.js';
import { isTestPath } from '../src/extract/common.js';
import { deriveResolverConfig, resolveGraph } from '../src/resolve.js';
import type { RawRef } from '../src/contracts.js';
import type { Entity } from '../src/schema.js';
import type { ScanFile } from '../src/scan.js';

await initRust();

const file = (path: string, content: string): ScanFile => ({ path, content, hash: 'h', size: content.length, language: 'rust' });

describe('rust extractor', () => {
  const SRC = [
    'use std::collections::HashMap;', // 1
    'use crate::util::{self, helper as h, Strs};', // 2
    'use super::sibling::Thing;', // 3
    'use self::inner::*;', // 4
    'pub use crate::api::Api;', // 5
    'mod inner;', // 6
    'pub mod open { pub fn f() {} use super::Mode; pub struct Deep; }', // 7
    'pub struct Service<T> { x: T }', // 8
    'pub(crate) enum Mode { A, B }', // 9
    'pub trait Port: Runnable + std::fmt::Debug { fn open(&self); fn dflt(&self) {} }', // 10
    'pub type Alias = Vec<u8>;', // 11
    'impl<T> Service<T> { pub fn run(&self) {} fn helper() {} }', // 12
    'impl Port for Service<u8> { fn open(&self) {} }', // 13
    'impl crate::api::Api for Mode {}', // 14
    'impl Display for Foreign { fn fmt(&self) {} }', // 15
    'impl Foreign { fn extra() {} }', // 16
    'pub fn top() {}', // 17
    '#[cfg(test)]', // 18
    'mod tests { use super::*; fn t() {} }', // 19
    '#[path = "x.rs"]', // 20
    'mod pathed;', // 21
  ].join('\n');
  const out = extractRust(file('src/lib.rs', SRC));
  const byId = new Map(out.entities.map((e) => [e.id, e]));
  const refs = (type: string): string[] => out.refs.filter((r) => r.type === type).map((r) => `${r.sourceId.split('#')[1] ?? 'file'} -> ${r.targetText}@${r.line}`);

  it('creates the file, types, traits, functions and methods with hand-checked ids; skips a test module\'s items', () => {
    expect(out.entities.map((e) => e.id).sort()).toEqual(
      [
        'file:src/lib.rs',
        'function:src/lib.rs#open.f',
        'class:src/lib.rs#open.Deep',
        'class:src/lib.rs#Service',
        'class:src/lib.rs#Mode',
        'interface:src/lib.rs#Port',
        'method:src/lib.rs#Port.open',
        'method:src/lib.rs#Port.dflt',
        'type:src/lib.rs#Alias',
        'method:src/lib.rs#Service.run',
        'method:src/lib.rs#Service.helper',
        'method:src/lib.rs#Service.open',
        'method:src/lib.rs#Foreign.extra',
        'function:src/lib.rs#top',
      ].sort(),
    );
  });

  it('reads visibility: pub is public, pub(crate) is internal, nothing is private; trait items are public', () => {
    const vis = (id: string) => byId.get(id)!.visibility;
    expect(vis('class:src/lib.rs#Service')).toBe('public');
    expect(vis('class:src/lib.rs#Mode')).toBe('internal');
    expect(vis('method:src/lib.rs#Service.run')).toBe('public');
    expect(vis('method:src/lib.rs#Service.helper')).toBe('private');
    expect(vis('method:src/lib.rs#Service.open')).toBe('public');
    expect(vis('method:src/lib.rs#Port.dflt')).toBe('public');
  });

  it('exports only top-level public names, and marks enums', () => {
    expect(byId.get('class:src/lib.rs#Service')!.metadata.exportNames).toEqual(['Service']);
    expect(byId.get('function:src/lib.rs#top')!.metadata.exportNames).toEqual(['top']);
    expect(byId.get('class:src/lib.rs#Mode')!.metadata.exportNames).toBeUndefined();
    expect(byId.get('function:src/lib.rs#open.f')!.metadata.exportNames).toBeUndefined();
    expect(byId.get('class:src/lib.rs#open.Deep')!.metadata.exportNames).toBeUndefined();
    expect(byId.get('class:src/lib.rs#Mode')!.metadata.enum).toBe(true);
    expect(byId.get('class:src/lib.rs#Service')!.metadata.enum).toBeUndefined();
  });

  it('parents a method to its type when the type is in the file, else to the file', () => {
    expect(byId.get('method:src/lib.rs#Service.run')!.metadata.parentId).toBe('class:src/lib.rs#Service');
    expect(byId.get('method:src/lib.rs#Service.open')!.metadata.parentId).toBe('class:src/lib.rs#Service');
    expect(byId.get('method:src/lib.rs#Foreign.extra')!.metadata.parentId).toBe('file:src/lib.rs');
    expect(byId.get('method:src/lib.rs#Port.open')!.metadata.parentId).toBe('interface:src/lib.rs#Port');
  });

  it('flattens use trees: groups, self, an alias, a glob, super, and marks pub use as a re-export', () => {
    expect(out.refs.filter((r) => r.type === 'imports').map((r) => [r.targetText, r.line, r.metadata])).toEqual([
      ['std::collections::HashMap', 1, { form: 'import', name: 'HashMap' }],
      ['crate::util', 2, { form: 'import', name: 'util' }],
      ['crate::util::Strs', 2, { form: 'import', name: 'Strs' }],
      ['crate::util::helper', 2, { form: 'import', name: 'h', alias: true }],
      ['super::sibling::Thing', 3, { form: 'import', name: 'Thing' }],
      ['self::inner', 4, { form: 'import', name: '*', wildcard: true }],
      ['crate::api::Api', 5, { form: 'import', name: 'Api', reexport: true }],
      ['inner', 6, { form: 'mod', name: 'inner' }],
      ['super::Mode', 7, { form: 'import', name: 'Mode', inline: ['open'] }],
      ['super', 19, { form: 'import', name: '*', wildcard: true, inline: ['tests'] }],
    ]);
  });

  it('skips a mod declaration that has a #[path] attribute', () => {
    expect(out.refs.some((r) => r.line === 21)).toBe(false);
  });

  it('reads supertraits as extends and trait impls as implements, only for a type declared in the file', () => {
    expect(refs('extends')).toEqual(['Port -> Runnable@10', 'Port -> std.fmt.Debug@10']);
    expect(refs('implements')).toEqual(['Service -> Port@13', 'Mode -> crate.api.Api@14']);
  });

  it('counts syntax errors and keeps going', () => {
    const broken = extractRust(file('e.rs', 'fn ( {\npub struct Ok;\n'));
    expect(Number(broken.entities[0]!.metadata.syntaxErrors)).toBeGreaterThan(0);
  });

  it('reads a unit struct, a union and a nested generic impl', () => {
    const o = extractRust(file('a.rs', 'pub struct Unit;\nunion U { a: u32 }\nimpl<T: Clone> Wrapper<T> where T: Copy { fn get(&self) {} }\nstruct Wrapper<T>(T);\n'));
    expect(o.entities.map((e) => e.id)).toEqual(['file:a.rs', 'class:a.rs#Unit', 'class:a.rs#U', 'method:a.rs#Wrapper.get', 'class:a.rs#Wrapper']);
    expect(o.entities.find((e) => e.id === 'method:a.rs#Wrapper.get')!.metadata.parentId).toBe('class:a.rs#Wrapper');
  });

  it('treats tests folders as tests', () => {
    expect(isTestPath('tests/it.rs')).toBe(true);
    expect(isTestPath('src/contest.rs')).toBe(false);
  });

  it('is reached through extractFile, and a Cargo.toml gives only a file entity', () => {
    expect(extractFile(file('x.rs', 'pub fn a() {}')).entities.map((e) => e.id)).toEqual(['file:x.rs', 'function:x.rs#a']);
    const toml = extractFile({ path: 'Cargo.toml', content: '[package]\nname = "x"\n', hash: 'h', size: 20, language: 'cargo' });
    expect(toml.entities.map((e) => e.id)).toEqual(['file:Cargo.toml']);
    expect(toml.refs).toEqual([]);
  });
});

function build(files: Record<string, string>) {
  const paths = Object.keys(files).sort();
  const entities: Entity[] = [];
  const refs: RawRef[] = [];
  const scanned = paths.map((path) => ({ path, content: files[path]!, language: path.endsWith('Cargo.toml') ? 'cargo' : 'rust' }));
  for (const f of scanned) {
    const ex = extractFile({ ...f, hash: 'h', size: f.content.length });
    entities.push(...ex.entities);
    refs.push(...ex.refs);
  }
  return resolveGraph({ projectName: 'proj', filePaths: paths, entities, refs, config: deriveResolverConfig(scanned) }).graph;
}
type G = ReturnType<typeof build>;
const edges = (g: G, type: string) => g.relationships.filter((r) => r.relationship_type === type).map((r) => `${r.source_entity_id} -> ${r.target_entity_id}`).sort();
const CARGO = '[package]\nname = "app"\n';

describe('rust resolution', () => {
  it('links crate:: and super:: paths to the module file, with full confidence when the item is there', () => {
    const g = build({
      'Cargo.toml': CARGO,
      'src/lib.rs': 'mod util;\nmod api;\nuse crate::util::helper;\n',
      'src/util.rs': 'pub fn helper() {}\n',
      'src/api/mod.rs': 'mod v1;\n',
      'src/api/v1.rs': 'use super::Gone;\nuse crate::util::helper;\n',
    });
    expect(edges(g, 'imports')).toEqual(['file:src/api/v1.rs -> file:src/api/mod.rs', 'file:src/api/v1.rs -> file:src/util.rs', 'file:src/lib.rs -> file:src/util.rs']);
    // A `mod x;` line declares a child; it is not a dependency, so parent and child do not form a cycle.
    expect(edges(g, 'references')).toEqual(['file:src/api/mod.rs -> file:src/api/v1.rs', 'file:src/lib.rs -> file:src/api/mod.rs', 'file:src/lib.rs -> file:src/util.rs']);
    const conf = (a: string, b: string) => g.relationships.find((r) => r.source_entity_id === a && r.target_entity_id === b && r.relationship_type === 'imports')!.confidence;
    expect(conf('file:src/lib.rs', 'file:src/util.rs')).toBe(1);
    // `Gone` is not in mod.rs; it may be a re-export or a macro item, so the edge to the module stays but is a guess.
    expect(conf('file:src/api/v1.rs', 'file:src/api/mod.rs')).toBe(0.6);
  });

  it('reports a mod declaration with no file, and links one with a file', () => {
    const g = build({ 'Cargo.toml': CARGO, 'src/lib.rs': 'mod here;\nmod ghost;\n', 'src/here.rs': '' });
    expect(edges(g, 'references')).toEqual(['file:src/lib.rs -> file:src/here.rs']);
    expect(g.unresolved.map((u) => [u.reason, u.target_text])).toEqual([['module-not-found', 'ghost']]);
  });

  it('links std and a dependency to external modules, marking only std as built in', () => {
    const g = build({ 'Cargo.toml': CARGO, 'src/lib.rs': 'use std::fmt;\nuse std::io::Read;\nuse serde::Serialize;\n' });
    expect(edges(g, 'imports')).toEqual(['file:src/lib.rs -> external-module:serde', 'file:src/lib.rs -> external-module:std']);
    expect(g.entities.find((e) => e.id === 'external-module:std')!.metadata.builtin).toBe(true);
    expect(g.entities.find((e) => e.id === 'external-module:serde')!.metadata.builtin).toBe(false);
  });

  it('does not call a local enum an external crate, and does not link a file to itself', () => {
    const g = build({
      'Cargo.toml': CARGO,
      'src/lib.rs': 'pub enum Mode { A }\nuse Mode::*;\n#[cfg(test)]\nmod tests { use super::*; }\n',
    });
    expect(edges(g, 'imports')).toEqual([]);
    expect(g.entities.some((e) => e.kind === 'external-module')).toBe(false);
  });

  it('links a workspace crate by the name its Cargo.toml gives', () => {
    const g = build({
      'Cargo.toml': '[workspace]\nmembers = ["crates/core"]\n',
      'crates/core/Cargo.toml': '[package]\nname = "core-lib"\n',
      'crates/core/src/lib.rs': 'pub mod model;\n',
      'crates/core/src/model.rs': 'pub struct M;\n',
      'crates/app/Cargo.toml': '[package]\nname = "app"\n',
      'crates/app/src/main.rs': 'use core_lib::model::M;\n',
    });
    expect(edges(g, 'imports')).toEqual(['file:crates/app/src/main.rs -> file:crates/core/src/model.rs']);
    expect(edges(g, 'references')).toEqual(['file:crates/core/src/lib.rs -> file:crates/core/src/model.rs']);
  });

  it('resolves a trait impl and a supertrait through use, through a glob, and through a full path', () => {
    const g = build({
      'Cargo.toml': CARGO,
      'src/lib.rs': 'mod api;\nmod a;\nmod b;\nmod c;\n',
      'src/api.rs': 'pub trait Port {}\npub trait Base {}\n',
      'src/a.rs': 'use crate::api::Port;\nuse crate::api::Base;\npub struct A;\nimpl Port for A {}\npub trait Sub: Base {}\n',
      'src/b.rs': 'use crate::api::*;\npub struct B;\nimpl Port for B {}\n',
      'src/c.rs': 'pub struct C;\nimpl crate::api::Port for C {}\nimpl std::fmt::Display for C {}\nimpl Clone for C {}\n',
    });
    expect(edges(g, 'implements')).toEqual(['class:src/a.rs#A -> interface:src/api.rs#Port', 'class:src/b.rs#B -> interface:src/api.rs#Port', 'class:src/c.rs#C -> interface:src/api.rs#Port']);
    expect(edges(g, 'extends')).toEqual(['interface:src/a.rs#Sub -> interface:src/api.rs#Base']);
    // Display and Clone come from the standard library; they are not missing.
    expect(g.unresolved).toEqual([]);
  });

  it('resolves a trait through an alias, through a module name, and when it is only pub(crate)', () => {
    const g = build({
      'Cargo.toml': CARGO,
      'src/lib.rs': 'mod api;\nmod a;\nmod b;\nmod c;\n',
      'src/api.rs': 'pub(crate) trait Port {}\npub trait Other {}\n',
      'src/a.rs': 'use crate::api::Other as O;\npub struct A;\nimpl O for A {}\n',
      'src/b.rs': 'use crate::api;\npub struct B;\nimpl api::Other for B {}\n',
      'src/c.rs': 'use crate::api::Port;\npub struct C;\nimpl Port for C {}\n',
    });
    expect(edges(g, 'implements')).toEqual(['class:src/a.rs#A -> interface:src/api.rs#Other', 'class:src/b.rs#B -> interface:src/api.rs#Other', 'class:src/c.rs#C -> interface:src/api.rs#Port']);
    expect(g.unresolved).toEqual([]);
  });

  it('puts a file without any manifest in a crate at the repository root', () => {
    const g = build({ 'src/lib.rs': 'mod a;\nuse crate::a::f;\n', 'src/a.rs': 'pub fn f() {}\n' });
    expect(edges(g, 'imports')).toEqual(['file:src/lib.rs -> file:src/a.rs']);
  });

  it('records a pub use re-export as a reference, so a facade and its modules are not a cycle', () => {
    const g = build({
      'Cargo.toml': CARGO,
      'src/lib.rs': 'mod glob;\npub use crate::glob::Glob;\n',
      'src/glob.rs': 'use crate::Error;\npub struct Glob;\n',
    });
    expect(edges(g, 'imports')).toEqual(['file:src/glob.rs -> file:src/lib.rs']);
    expect(edges(g, 'references')).toEqual(['file:src/lib.rs -> file:src/glob.rs']);
  });

  it('keeps an inline module\'s super:: relative to the file it sits in', () => {
    const g = build({
      'Cargo.toml': CARGO,
      'src/lib.rs': 'mod x;\nmod y;\n',
      'src/x.rs': 'pub trait X {}\n',
      'src/y.rs': 'mod inner { use super::super::x::X; pub struct S; impl X for S {} }\n',
    });
    expect(edges(g, 'imports')).toEqual(['file:src/y.rs -> file:src/x.rs']);
    expect(edges(g, 'implements')).toEqual(['class:src/y.rs#inner.S -> interface:src/x.rs#X']);
  });
});
