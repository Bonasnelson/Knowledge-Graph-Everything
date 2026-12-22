import { describe, it, expect } from 'vitest';
import { extractFile } from '../src/extract/index.js';
import { deriveResolverConfig, resolveGraph } from '../src/resolve.js';
import { validateGraph } from '../src/validate.js';
import type { RawRef } from '../src/contracts.js';
import type { Entity } from '../src/schema.js';

const LANG: Record<string, string> = { ts: 'typescript', tsx: 'typescript', js: 'javascript', json: 'json', md: 'markdown', yaml: 'yaml' };

/** Build a graph from an in-memory repo, the same way the pipeline will: extract each file, then resolve. */
function build(files: Record<string, string>, opts: { reverse?: boolean } = {}) {
  let paths = Object.keys(files).sort();
  if (opts.reverse) paths = paths.reverse();
  const entities: Entity[] = [];
  const refs: RawRef[] = [];
  const scanned = paths.map((path) => ({ path, content: files[path]!, language: LANG[path.split('.').pop()!] ?? 'text' }));
  for (const f of scanned) {
    const ex = extractFile({ ...f, hash: 'h', size: f.content.length });
    entities.push(...ex.entities);
    refs.push(...ex.refs);
  }
  const config = deriveResolverConfig(scanned);
  const res = resolveGraph({ projectName: 'proj', filePaths: paths, entities, refs, config });
  return { ...res, g: res.graph };
}

type G = ReturnType<typeof build>['g'];
const edges = (g: G, type: string) =>
  g.relationships.filter((r) => r.relationship_type === type).map((r) => `${r.source_entity_id} -> ${r.target_entity_id}`).sort();

describe('imports', () => {
  it('keeps value and type-only imports of one module as two relationships', () => {
    const { g } = build({
      'src/user.ts': 'export interface User { n: string }\nexport class UserService {}\n',
      'src/app.ts': "import { type User, UserService } from './user';\nexport const s = new UserService();\n",
    });
    const runtime = g.relationships.filter((r) => r.relationship_type === 'imports' && r.source_entity_id === 'file:src/app.ts');
    const type = g.relationships.filter((r) => r.relationship_type === 'type-depends-on');
    expect(runtime).toHaveLength(1);
    expect(type).toHaveLength(1);
    expect(runtime[0]).toMatchObject({ target_entity_id: 'file:src/user.ts', weight: 0.9, confidence: 1, line_number: 1 });
    expect(runtime[0]!.metadata.specifiers).toEqual(['UserService']);
    expect(type[0]).toMatchObject({ target_entity_id: 'file:src/user.ts', weight: 0.1 });
    expect(type[0]!.metadata.specifiers).toEqual(['User']);
    expect(runtime[0]!.id).not.toBe(type[0]!.id);
  });

  it('resolves .js specifiers to .ts sources, index files and json', () => {
    const { g } = build({
      'a.ts': "import './b.js';\nimport './dir';\nimport c from './c.json';\n",
      'b.ts': 'export {};\n',
      'dir/index.ts': 'export {};\n',
      'c.json': '{"a":1}',
    });
    expect(edges(g, 'imports')).toEqual(['file:a.ts -> file:b.ts', 'file:a.ts -> file:c.json', 'file:a.ts -> file:dir/index.ts']);
  });

  it('merges repeated imports of one target into one edge with all lines', () => {
    const { g } = build({
      'a.ts': "import { x } from './b';\nimport { y } from './b';\n",
      'b.ts': 'export const x = 1;\nexport const y = 2;\n',
    });
    const r = g.relationships.filter((e) => e.relationship_type === 'imports');
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ line_number: 1 });
    expect(r[0]!.metadata.lines).toEqual([1, 2]);
    expect(r[0]!.metadata.specifiers).toEqual(['x', 'y']);
  });

  it('marks an edge dynamic only when every import of it is dynamic', () => {
    const { g } = build({
      'a.ts': "export async function f() { return import('./b'); }\nexport async function h() { return import('./c'); }\n",
      'b.ts': 'export {};\n',
      'c.ts': 'export {};\n',
      'd.ts': "import './c';\n",
    });
    const dyn = (src: string, dst: string) =>
      g.relationships.find((r) => r.source_entity_id === src && r.target_entity_id === dst)!.metadata.dynamic;
    expect(dyn('file:a.ts', 'file:b.ts')).toBe(true);
    expect(dyn('file:a.ts', 'file:c.ts')).toBe(true);
    expect(dyn('file:d.ts', 'file:c.ts')).toBeUndefined();
  });

  it('maps bare specifiers to external modules and normalises node builtins', () => {
    const { g } = build({
      'a.ts': "import z from 'zod';\nimport { x } from '@scope/pkg/deep/file';\nimport fs from 'fs';\nimport { join } from 'node:path';\nimport p from 'fs/promises';\n",
    });
    const ext = g.entities.filter((e) => e.kind === 'external-module').map((e) => e.id).sort();
    expect(ext).toEqual(['external-module:@scope/pkg', 'external-module:node:fs', 'external-module:node:fs/promises', 'external-module:node:path', 'external-module:zod']);
    const zod = g.entities.find((e) => e.id === 'external-module:zod')!;
    // A package is not a place in the repo. Giving it the first importer's path made every analysis treat it as part of that file.
    expect(zod).toMatchObject({ name: 'zod', metadata: { builtin: false } });
    expect(zod.file_path).toBeUndefined();
    expect(zod.line_start).toBeUndefined();
    // Where the import happens is recorded on the edge instead.
    const edge = g.relationships.find((r) => r.target_entity_id === 'external-module:zod')!;
    expect(edge).toMatchObject({ source_entity_id: 'file:a.ts', line_number: 1 });
    expect(edges(g, 'imports')).toHaveLength(5);
  });

  it('sends unresolvable relative specifiers to unresolved, never to external modules', () => {
    const { g } = build({ 'a.ts': "import { x } from './missing';\n" });
    expect(g.entities.some((e) => e.kind === 'external-module')).toBe(false);
    expect(edges(g, 'imports')).toEqual([]);
    expect(g.unresolved).toHaveLength(1);
    expect(g.unresolved[0]).toMatchObject({
      source_entity_id: 'file:a.ts',
      relationship_type: 'imports',
      target_text: './missing',
      reason: 'module-not-found',
      source_file: 'a.ts',
      line_number: 1,
    });
  });

  it('resolves tsconfig paths aliases and workspace package names inside the repo', () => {
    const { g } = build({
      'package.json': JSON.stringify({ name: 'root', workspaces: ['packages/*'] }),
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
      'src/util.ts': 'export const u = 1;\n',
      'src/app.ts': "import { u } from '@/util';\nimport { core } from '@ws/core';\nimport { nope } from '@/nope';\n",
      'packages/core/package.json': JSON.stringify({ name: '@ws/core', main: 'src/index.ts' }),
      'packages/core/src/index.ts': 'export const core = 1;\n',
    });
    expect(edges(g, 'imports')).toEqual(['file:src/app.ts -> file:packages/core/src/index.ts', 'file:src/app.ts -> file:src/util.ts']);
    expect(g.unresolved.map((u) => u.target_text)).toEqual(['@/nope']);
    expect(g.entities.some((e) => e.kind === 'external-module')).toBe(false);
  });
});

describe('structure', () => {
  it('builds project, directory and member containment and validates clean', () => {
    const { g } = build({
      'top.ts': 'export const t = 1;\n',
      'src/a/x.ts': 'export class C { m() {} }\n',
    });
    expect(g.entities.find((e) => e.kind === 'project')).toMatchObject({ id: 'project:proj', name: 'proj' });
    expect(g.entities.filter((e) => e.kind === 'directory').map((e) => e.id).sort()).toEqual(['dir:src', 'dir:src/a']);
    expect(edges(g, 'contains')).toEqual([
      'class:src/a/x.ts#C -> method:src/a/x.ts#C.m',
      'dir:src -> dir:src/a',
      'dir:src/a -> file:src/a/x.ts',
      'file:src/a/x.ts -> class:src/a/x.ts#C',
      'file:top.ts -> variable:top.ts#t',
      'project:proj -> dir:src',
      'project:proj -> file:top.ts',
    ]);
    expect(g.relationships.every((r) => r.relationship_type !== 'contains' || (r.weight === 1 && r.confidence === 1))).toBe(true);
    expect(validateGraph(g)).toEqual([]);
  });
});

describe('heritage', () => {
  const files = {
    'base.ts': 'export interface Shape {}\nexport class Base {}\n',
    'barrel.ts': "export * from './base';\n",
    'alias.ts': "export { Base as Root } from './base';\n",
    'a.ts': `import { Base } from './base';
import { Shape as S } from './barrel';
import { Root } from './alias';
import * as ns from './base';
import { Ext } from 'external-lib';
export class A extends Base implements S {}
export class B extends Root {}
export class C extends ns.Base {}
export class D extends Ext {}
export class E extends Missing {}
export class F extends Error {}
export class G extends mixin(Base) {}
class Local {}
export class H extends Local {}
`,
  };

  it('resolves through same-file declarations, imports, aliases, namespaces and export-star barrels', () => {
    const { g } = build(files);
    expect(edges(g, 'extends')).toEqual([
      'class:a.ts#A -> class:base.ts#Base',
      'class:a.ts#B -> class:base.ts#Base',
      'class:a.ts#C -> class:base.ts#Base',
      'class:a.ts#H -> class:a.ts#Local',
    ]);
    expect(edges(g, 'implements')).toEqual(['class:a.ts#A -> interface:base.ts#Shape']);
    const e = g.relationships.find((r) => r.relationship_type === 'extends' && r.source_entity_id === 'class:a.ts#A')!;
    expect(e).toMatchObject({ weight: 0.9, confidence: 1, source_file: 'a.ts', line_number: 6 });
  });

  it('records unknown names and complex expressions as unresolved, and drops externals and globals', () => {
    const { g, stats } = build(files);
    const u = g.unresolved.filter((x) => x.relationship_type === 'extends').map((x) => `${x.target_text}:${x.reason}`).sort();
    expect(u).toEqual(['Missing:symbol-not-found', 'mixin(Base):unsupported-expression']);
    expect(stats.dropped.external).toBeGreaterThanOrEqual(1); // Ext
    expect(stats.dropped.global).toBeGreaterThanOrEqual(1); // Error
  });
});

describe('calls', () => {
  const files = {
    'lib.ts': 'export function f() {}\nexport function g2() {}\nexport class K { static make() {} }\n',
    'a.ts': `import { f as ff, K } from './lib';
import * as lib from './lib';
import { gone } from './lib';
import ext from 'external-lib';
function local() {}
export function run() { local(); ff(); lib.g2(); K.make(); gone(); ext(); console.log(1); }
export class W { a() { this.b(); } b() {} }
`,
  };

  it('resolves same-file, aliased, namespace, static and this calls with confidence 0.6', () => {
    const { g } = build(files);
    expect(edges(g, 'calls')).toEqual([
      'function:a.ts#run -> function:a.ts#local',
      'function:a.ts#run -> function:lib.ts#f',
      'function:a.ts#run -> function:lib.ts#g2',
      'function:a.ts#run -> method:lib.ts#K.make',
      'method:a.ts#W.a -> method:a.ts#W.b',
    ]);
    expect(g.relationships.filter((r) => r.relationship_type === 'calls').every((r) => r.confidence === 0.6 && r.weight === 0.7)).toBe(true);
  });

  it('stores only calls to a name that binds to an import but is not exported; counts the rest as dropped', () => {
    const { g, stats } = build(files);
    const u = g.unresolved.filter((x) => x.relationship_type === 'calls');
    expect(u.map((x) => `${x.target_text}:${x.reason}`)).toEqual(['gone:symbol-not-found']);
    expect(stats.dropped.external).toBeGreaterThanOrEqual(1); // ext()
    expect(stats.dropped.global).toBeGreaterThanOrEqual(1); // console.log
  });
});

describe('package.json', () => {
  it('links the project to each dependency once, merging groups', () => {
    const { g } = build({
      'package.json': JSON.stringify({ name: 'root', dependencies: { zod: '^3' }, devDependencies: { zod: '^3', vitest: '^2' } }),
      'sub/package.json': JSON.stringify({ name: 'sub', dependencies: { left: '1' } }),
    });
    expect(edges(g, 'depends-on')).toEqual([
      'file:sub/package.json -> dependency:sub/package.json#left',
      'project:proj -> dependency:package.json#vitest',
      'project:proj -> dependency:package.json#zod',
    ]);
    const z = g.relationships.find((r) => r.relationship_type === 'depends-on' && r.target_entity_id === 'dependency:package.json#zod')!;
    expect(z).toMatchObject({ weight: 0.8, source_file: 'package.json' });
    expect((z.metadata.groups as string[]).sort()).toEqual(['dependencies', 'devDependencies']);
  });
});

describe('references', () => {
  const files = {
    'docs/guide.md': `# Guide
See [the api](./api.md) and [[Notes]] and [[Dup]] and \`src/svc.ts\` and \`missing/path.ts\`.
Use \`Service\` and \`Twin\` and \`Nothing\`.
`,
    'docs/api.md': '# API\n',
    'docs/Notes.md': '# Notes\n',
    'docs/a/Dup.md': '# Dup\n',
    'docs/b/Dup.md': '# Dup\n',
    'src/svc.ts': 'export class Service {}\nexport class Twin {}\n',
    'src/other.ts': 'export class Twin {}\n',
  };

  it('resolves links, wikilinks, code paths and unique code names', () => {
    const { g } = build(files);
    const from = 'section:docs/guide.md#guide';
    expect(edges(g, 'references')).toEqual([
      `${from} -> class:src/svc.ts#Service`,
      `${from} -> file:docs/Notes.md`,
      `${from} -> file:docs/api.md`,
      `${from} -> file:src/svc.ts`,
    ]);
    const byTarget = (t: string) => g.relationships.find((r) => r.relationship_type === 'references' && r.target_entity_id === t)!;
    expect(byTarget('file:docs/api.md')).toMatchObject({ confidence: 1, weight: 0.3, source_file: 'docs/guide.md', line_number: 2 });
    expect(byTarget('class:src/svc.ts#Service').confidence).toBe(0.6);
  });

  it('reports ambiguous and missing targets as unresolved and ignores unknown prose names', () => {
    const { g } = build(files);
    const u = g.unresolved.map((x) => `${x.target_text}:${x.reason}`).sort();
    expect(u).toEqual(['Dup:ambiguous', 'Twin:ambiguous', 'missing/path.ts:not-found']);
  });
});

describe('markdown names that match a package dependency', () => {
  // Bug caught: a dotted name in inline code (`sql.js`) matched the package.json dependency of that name, and a
  // references edge from a section to a dependency fails validation, so the whole build was rejected.
  const files = {
    'package.json': '{ "name": "p", "dependencies": { "sql.js": "1.0.0" } }\n',
    'src/svc.ts': 'export class Svc { run() {} }\n',
    'README.md': '# R\nUses `sql.js` and `Svc.run`.\n',
  };

  it('does not link prose to a dependency, and the graph still validates', () => {
    const { g } = build(files);
    expect(g.relationships.filter((r) => r.relationship_type === 'references' && r.target_entity_id.startsWith('dependency:'))).toEqual([]);
    expect(validateGraph(g).filter((p) => p.severity === 'error')).toEqual([]);
  });

  it('still links a dotted code name to the method it names, at heuristic confidence', () => {
    const { g } = build(files);
    const hit = g.relationships.filter((r) => r.relationship_type === 'references' && r.target_entity_id === 'method:src/svc.ts#Svc.run');
    expect(hit).toHaveLength(1);
    expect(hit[0]!.confidence).toBe(0.6);
  });
});

describe('determinism and validity', () => {
  const files = {
    'a.ts': "import { b } from './b';\nimport z from 'zod';\nexport class A extends B {}\nimport { B } from './b';\nexport function r() { b(); }\n",
    'b.ts': 'export function b() {}\nexport class B {}\n',
    'README.md': '# R\nsee [a](a.ts) `B2`\n',
  };

  it('produces identical output regardless of input order', () => {
    expect(build(files, { reverse: true }).g).toEqual(build(files).g);
  });

  it('produces a graph that passes validation with no errors', () => {
    const { g } = build(files);
    expect(validateGraph(g).filter((p) => p.severity === 'error')).toEqual([]);
  });

  it('gives every derived edge a file, line and evidence', () => {
    const { g } = build(files);
    for (const r of g.relationships.filter((x) => x.relationship_type !== 'contains')) {
      expect(r.source_file, r.id).toBeTruthy();
      expect(r.line_number, r.id).toBeGreaterThan(0);
      expect(r.evidence, r.id).toBeTruthy();
    }
  });
});

describe('hazards', () => {
  it('terminates on cyclic re-export barrels and leaves the name unresolved', () => {
    const { g } = build({
      'a.ts': "export * from './b';\n",
      'b.ts': "export * from './a';\n",
      'c.ts': "import { X } from './a';\nexport class C extends X {}\n",
    });
    expect(g.unresolved.map((u) => `${u.target_text}:${u.reason}`)).toEqual(['X:symbol-not-found']);
    expect(edges(g, 'imports')).toContain('file:c.ts -> file:a.ts');
  });

  it('counts references whose source entity is missing instead of crashing', () => {
    const files = { 'a.ts': "import './b';\n", 'b.ts': 'export {};\n' };
    const { stats } = build(files);
    expect(stats.dropped.noSource).toBe(0);
    const scanned = Object.entries(files).map(([path, content]) => ({ path, content, language: 'typescript' }));
    const ex = scanned.flatMap((f) => extractFile({ ...f, hash: 'h', size: 1 }).entities);
    const stale: RawRef = { type: 'imports', sourceId: 'file:gone.ts', targetText: './b', line: 1, evidence: 'x', metadata: {} };
    const r = resolveGraph({ projectName: 'p', entities: ex, refs: [stale], config: deriveResolverConfig(scanned) });
    expect(r.stats.dropped.noSource).toBe(1);
    expect(r.graph.relationships.filter((x) => x.relationship_type === 'imports')).toEqual([]);
  });
});
