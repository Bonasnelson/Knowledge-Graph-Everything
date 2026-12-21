import { describe, it, expect } from 'vitest';
import { extractTsEntities } from '../src/extract/ts-entities.js';
import type { ScanFile } from '../src/scan.js';

function file(path: string, content: string): ScanFile {
  return {
    path,
    content,
    hash: 'h-' + path,
    size: content.length,
    language: /\.(js|jsx|mjs|cjs)$/.test(path) ? 'javascript' : 'typescript',
  };
}

const SRC = `import { x } from './x';
export interface Shape extends Base, Other<T> {
  area(): number;
}
export class Circle extends Shape2 implements Shape, Named {
  constructor(private r: number) { super(); }
  area(): number { return 1; }
  static make(): Circle { return new Circle(1); }
  private hidden(): void {}
}
export function f(a: string): void;
export function f(a: number): void;
export function f(a: any): void {}
function g() {}
export type Id = string;
export enum Color { Red, Green }
export const K = 1;
const hidden = 2;
export const arrow = () => 1;
`;

const byId = (r: ReturnType<typeof extractTsEntities>) => new Map(r.entities.map((e) => [e.id, e]));

describe('extractTsEntities', () => {
  const r = extractTsEntities(file('src/a.ts', SRC));
  const m = byId(r);

  it('creates the file entity with line count and hash', () => {
    const f = m.get('file:src/a.ts')!;
    expect(f.kind).toBe('file');
    expect(f.name).toBe('a.ts');
    expect(f.language).toBe('typescript');
    expect(f.line_start).toBe(1);
    expect(f.line_end).toBe(19);
    expect(f.source_hash).toBe('h-src/a.ts');
  });

  it('extracts each declaration kind with its line range', () => {
    const range = (id: string) => [m.get(id)!.line_start, m.get(id)!.line_end];
    expect(range('interface:src/a.ts#Shape')).toEqual([2, 4]);
    expect(range('class:src/a.ts#Circle')).toEqual([5, 10]);
    expect(range('method:src/a.ts#Circle.area')).toEqual([7, 7]);
    expect(range('method:src/a.ts#Circle.make')).toEqual([8, 8]);
    expect(range('method:src/a.ts#Circle.hidden')).toEqual([9, 9]);
    expect(range('function:src/a.ts#g')).toEqual([14, 14]);
    expect(range('type:src/a.ts#Id')).toEqual([15, 15]);
    expect(range('enum:src/a.ts#Color')).toEqual([16, 16]);
    expect(range('variable:src/a.ts#K')).toEqual([17, 17]);
  });

  it('merges overloads into one function spanning all signatures', () => {
    const fns = r.entities.filter((e) => e.kind === 'function' && e.name === 'f');
    expect(fns).toHaveLength(1);
    expect([fns[0]!.line_start, fns[0]!.line_end]).toEqual([11, 13]);
  });

  it('treats an exported arrow function as a function and skips non-exported variables', () => {
    expect(m.has('function:src/a.ts#arrow')).toBe(true);
    expect(m.has('variable:src/a.ts#arrow')).toBe(false);
    expect(m.has('variable:src/a.ts#hidden')).toBe(false);
  });

  it('does not create an entity for the constructor', () => {
    expect(r.entities.some((e) => e.name.includes('constructor'))).toBe(false);
  });

  it('records visibility, export and parent for structure', () => {
    expect(m.get('class:src/a.ts#Circle')!.metadata).toMatchObject({ exported: true, parentId: 'file:src/a.ts' });
    expect(m.get('function:src/a.ts#g')!.metadata).toMatchObject({ exported: false, parentId: 'file:src/a.ts' });
    expect(m.get('function:src/a.ts#g')!.visibility).toBe('internal');
    expect(m.get('method:src/a.ts#Circle.hidden')!.visibility).toBe('private');
    expect(m.get('method:src/a.ts#Circle.area')!.visibility).toBe('public');
    expect(m.get('method:src/a.ts#Circle.make')!.metadata).toMatchObject({ static: true, parentId: 'class:src/a.ts#Circle' });
  });

  it('keeps bounded evidence and never the value of a variable', () => {
    expect(m.get('variable:src/a.ts#K')!.metadata.evidence).toBe('export const K');
    const x = extractTsEntities(file('src/v.ts', "export const NAME = 'marker-value-123';\n"));
    expect(JSON.stringify(x)).not.toContain('marker-value-123');
  });

  it('emits extends and implements refs with names as written, without type arguments', () => {
    const refs = r.refs.map((x) => [x.type, x.sourceId, x.targetText, x.line]);
    expect(refs).toEqual([
      ['extends', 'interface:src/a.ts#Shape', 'Base', 2],
      ['extends', 'interface:src/a.ts#Shape', 'Other', 2],
      ['extends', 'class:src/a.ts#Circle', 'Shape2', 5],
      ['implements', 'class:src/a.ts#Circle', 'Shape', 5],
      ['implements', 'class:src/a.ts#Circle', 'Named', 5],
    ]);
  });

  it('honours export lists for names declared earlier', () => {
    const x = extractTsEntities(file('src/b.ts', 'const v = 1;\nfunction h() {}\nexport { v, h as hh };\n'));
    const ids = x.entities.map((e) => e.id);
    expect(ids).toContain('variable:src/b.ts#v');
    expect(x.entities.find((e) => e.name === 'h')!.metadata.exported).toBe(true);
  });

  it('gives duplicate non-overload declarations a ~2 suffix', () => {
    const x = extractTsEntities(file('src/c.js', 'function d() { return 1; }\nfunction d() { return 2; }\n'));
    expect(x.entities.filter((e) => e.kind === 'function').map((e) => e.id)).toEqual([
      'function:src/c.js#d',
      'function:src/c.js#d~2',
    ]);
  });

  it('merges declaration-merged interfaces', () => {
    const x = extractTsEntities(file('src/d.ts', 'interface A { a: 1 }\ninterface A { b: 2 }\n'));
    const a = x.entities.filter((e) => e.kind === 'interface');
    expect(a).toHaveLength(1);
    expect([a[0]!.line_start, a[0]!.line_end]).toEqual([1, 2]);
  });

  it('qualifies declarations inside a namespace', () => {
    const x = extractTsEntities(file('src/e.ts', 'export namespace N {\n  export class C {}\n}\n'));
    expect(x.entities.map((e) => e.id)).toContain('class:src/e.ts#N.C');
  });

  it('flags test files', () => {
    expect(extractTsEntities(file('src/a.test.ts', '')).entities[0]!.metadata.isTest).toBe(true);
    expect(extractTsEntities(file('test/x.ts', '')).entities[0]!.metadata.isTest).toBe(true);
    expect(extractTsEntities(file('src/a.ts', '')).entities[0]!.metadata.isTest).toBe(false);
  });

  it('tolerates a syntax error: keeps the file entity and what parsed, and counts errors', () => {
    const x = extractTsEntities(file('src/broken.ts', 'export class Ok {}\nexport function (( {{{\nexport const Z = 1;\n'));
    const f = x.entities.find((e) => e.kind === 'file')!;
    expect(f.metadata.syntaxErrors).toBeGreaterThan(0);
    expect(x.entities.map((e) => e.id)).toContain('class:src/broken.ts#Ok');
  });

  it('survives a deeply nested expression without throwing', () => {
    const deep = 'export const D = ' + '('.repeat(20000) + '1' + ')'.repeat(20000) + ';\n';
    const x = extractTsEntities(file('src/deep.ts', deep));
    expect(x.entities.find((e) => e.kind === 'file')).toBeDefined();
  });

  it('is deterministic', () => {
    expect(extractTsEntities(file('src/a.ts', SRC))).toEqual(r);
  });
});

describe('exportNames', () => {
  it('records declared, default and aliased export names for top-level declarations', () => {
    const r = extractTsEntities(
      file(
        'src/e.ts',
        `export class A {}
export default class B {}
function c() {}
const d = () => 1;
function hidden() {}
export { c as cc, d };
export default hidden;
`,
      ),
    );
    const names = Object.fromEntries(r.entities.filter((e) => e.kind !== 'file').map((e) => [e.name, e.metadata.exportNames]));
    expect(names).toEqual({ A: ['A'], B: ['default'], c: ['cc'], d: ['d'], hidden: ['default'] });
  });
});
