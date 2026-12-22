import { describe, it, expect } from 'vitest';
import { unusedCandidates } from '../src/change.js';
import type { Graph } from '../src/contracts.js';
import type { Entity, EntityKind, Relationship, RelType } from '../src/schema.js';

const file = (path: string, extra: Record<string, unknown> = {}): Entity => ({
  id: `file:${path}`, name: path, kind: 'file', file_path: path, language: 'typescript', metadata: { isTest: /\.test\./.test(path), ...extra },
});
const sym = (path: string, name: string, exported = true, kind: EntityKind = 'function'): Entity => ({
  id: `${kind}:${path}#${name}`, name, kind, file_path: path, line_start: 3, metadata: { exported },
});
let n = 0;
const rel = (type: RelType, s: string, t: string, metadata: Record<string, unknown> = {}): Relationship => ({
  id: `r${n++}`, source_entity_id: s, target_entity_id: t, relationship_type: type, weight: 0.5, confidence: 1, metadata,
});
const graph = (entities: Entity[], relationships: Relationship[]): Graph => ({ entities, relationships, unresolved: [] });

const used = sym('src/lib.ts', 'used');
const dead = sym('src/lib.ts', 'dead');
const onlyTests = sym('src/lib.ts', 'onlyTests');
const hidden = sym('src/lib.ts', 'hidden', false);
const helper = sym('src/lib.ts', 'helper', false); // not exported, and nothing calls it
const G = graph(
  [file('src/lib.ts'), file('src/app.ts'), file('test/lib.test.ts'), used, dead, onlyTests, hidden, helper, sym('src/app.ts', 'main')],
  [
    rel('calls', 'function:src/app.ts#main', used.id),
    rel('calls', 'function:src/app.ts#main', hidden.id),
    rel('imports', 'file:src/app.ts', 'file:src/lib.ts', { specifiers: ['used'], form: 'import' }),
    rel('imports', 'file:test/lib.test.ts', onlyTests.id),
    rel('references', 'file:src/lib.ts', dead.id),
    // the file holding a symbol is not a user of it
    rel('contains', 'file:src/lib.ts', dead.id),
  ],
);

describe('unusedCandidates: imports name what they use', () => {
  const lib = (...names: string[]) => [file('src/lib.ts'), ...names.map((x) => sym('src/lib.ts', x))];
  const listed = (g: Graph) => unusedCandidates(g).symbols.map((x) => x.id.split('#')[1]);

  it('counts a symbol as used when another file imports it by name, and no other symbol in that file', () => {
    const g = graph([...lib('used', 'other'), file('src/app.ts')], [rel('imports', 'file:src/app.ts', 'file:src/lib.ts', { specifiers: ['used'], form: 'import' })]);
    expect(listed(g)).toEqual(['other']);
  });

  it('follows an export alias: an importer asks for the name it is exported under', () => {
    const aliased: Entity = { ...sym('src/lib.ts', 'local'), metadata: { exported: true, exportNames: ['public'] } };
    const g = graph([file('src/lib.ts'), aliased, file('src/app.ts')], [rel('imports', 'file:src/app.ts', 'file:src/lib.ts', { specifiers: ['public'], form: 'import' })]);
    expect(listed(g)).toEqual([]);
    const wrong = graph([file('src/lib.ts'), aliased, file('src/app.ts')], [rel('imports', 'file:src/app.ts', 'file:src/lib.ts', { specifiers: ['local'], form: 'import' })]);
    expect(listed(wrong)).toEqual(['local']);
  });

  it('counts a type-only import of a name as a use', () => {
    const g = graph([...lib('T'), file('src/app.ts')], [rel('type-depends-on', 'file:src/app.ts', 'file:src/lib.ts', { specifiers: ['T'], form: 'import' })]);
    expect(listed(g)).toEqual([]);
  });

  it('counts every export as used after a namespace import, a re-export of all, or a require', () => {
    for (const specifiers of [['*'], []]) {
      const g = graph([...lib('a', 'b'), file('src/app.ts')], [rel('imports', 'file:src/app.ts', 'file:src/lib.ts', { specifiers, form: specifiers.length ? 'import' : 'require' })]);
      expect(listed(g)).toEqual([]);
    }
  });

  it('does not count a side-effect import as a use of any export', () => {
    const g = graph([...lib('a'), file('src/app.ts')], [rel('imports', 'file:src/app.ts', 'file:src/lib.ts', { specifiers: [], form: 'side-effect' })]);
    expect(listed(g)).toEqual(['a']);
  });

  it('reports a symbol only tests import by name as tests-only', () => {
    const g = graph([...lib('a'), file('test/lib.test.ts')], [rel('imports', 'file:test/lib.test.ts', 'file:src/lib.ts', { specifiers: ['a'], form: 'import' })]);
    expect(unusedCandidates(g).symbols.map((x) => x.reason)).toEqual(['tests-only']);
  });
});

describe('unusedCandidates: types', () => {
  const g = graph([file('src/a.ts'), sym('src/a.ts', 'Opts', true, 'interface'), sym('src/a.ts', 'run')], []);

  it('leaves out interfaces and type aliases unless asked, because annotations leave few edges', () => {
    expect(unusedCandidates(g).symbols.map((s) => s.id)).toEqual(['function:src/a.ts#run']);
  });

  it('lists them with includeTypes', () => {
    expect(unusedCandidates(g, { includeTypes: true }).symbols.map((s) => s.id)).toEqual(['function:src/a.ts#run', 'interface:src/a.ts#Opts']);
  });
});

describe('unusedCandidates', () => {
  it('lists exported symbols nothing depends on, and says when only tests do', () => {
    const r = unusedCandidates(G);
    expect(r.symbols.map((s) => `${s.id} ${s.reason}`)).toEqual([
      'function:src/app.ts#main no-dependants',
      'function:src/lib.ts#dead no-dependants',
      'function:src/lib.ts#onlyTests tests-only',
    ]);
  });

  it('never lists a symbol that is not exported, since only its own file can use it', () => {
    expect(unusedCandidates(G).symbols.map((s) => s.id)).not.toContain(hidden.id);
  });

  it('does not count a mention in prose as a use, but reports it', () => {
    const dead = unusedCandidates(G).symbols.find((s) => s.id === 'function:src/lib.ts#dead');
    expect(dead).toMatchObject({ documented: true, file: 'src/lib.ts', line: 3 });
  });

  it('counts a call from a sibling in the same file as a use', () => {
    const g = graph([file('src/a.ts'), sym('src/a.ts', 'f'), sym('src/a.ts', 'g')], [rel('calls', 'function:src/a.ts#g', 'function:src/a.ts#f')]);
    // f is called only by g, a sibling in the same file: that is use, so f is not listed; g has no caller, so it is
    expect(unusedCandidates(g).symbols.map((s) => s.id)).toEqual(['function:src/a.ts#g']);
  });

  it('skips symbols in test files', () => {
    const g = graph([file('test/a.test.ts'), sym('test/a.test.ts', 'helper')], []);
    expect(unusedCandidates(g).symbols).toEqual([]);
  });

  it('lists files nothing imports, except entry points, declarations and tests', () => {
    const g = graph(
      [file('src/app.ts'), file('src/lib.ts'), file('src/orphan.ts'), file('src/index.ts'), file('src/types.d.ts'), file('vite.config.ts'), file('test/a.test.ts'), { ...file('data.json'), language: 'json' }],
      [rel('imports', 'file:src/app.ts', 'file:src/lib.ts')],
    );
    expect(unusedCandidates(g).files.map((f) => f.id)).toEqual(['file:src/app.ts', 'file:src/orphan.ts']);
  });

  it('lists a file whose own symbols call each other, because no other file uses it', () => {
    const g = graph([file('src/a.ts'), sym('src/a.ts', 'f'), sym('src/a.ts', 'g')], [rel('calls', 'function:src/a.ts#g', 'function:src/a.ts#f')]);
    expect(unusedCandidates(g).files.map((f) => f.id)).toEqual(['file:src/a.ts']);
  });

  it('counts an import of any symbol in a file as a use of the file', () => {
    const g = graph([file('src/a.ts'), file('src/b.ts'), sym('src/a.ts', 'x'), sym('src/b.ts', 'f')], [rel('calls', 'function:src/a.ts#x', 'function:src/b.ts#f')]);
    expect(unusedCandidates(g).files.map((f) => f.id)).not.toContain('file:src/b.ts');
  });

  it('lists a file only tests import as tests-only', () => {
    const g = graph([file('src/lib.ts'), file('test/lib.test.ts')], [rel('imports', 'file:test/lib.test.ts', 'file:src/lib.ts')]);
    expect(unusedCandidates(g).files.map((f) => `${f.id} ${f.reason}`)).toEqual(['file:src/lib.ts tests-only']);
  });
});
