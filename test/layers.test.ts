import { describe, it, expect } from 'vitest';
import { checkLayers, parseLayers } from '../src/layers.js';
import { AnalysisError } from '../src/analysis.js';
import type { Graph } from '../src/contracts.js';
import { ent, rel } from './support/sample-graph.js';

const file = (path: string) => ent(`file:${path}`, { name: path, file_path: path });
const RULES = parseLayers([
  { name: 'ui', paths: ['src/ui/**'], allow: ['core'] },
  { name: 'core', paths: ['src/core/**'] },
  { name: 'data', paths: ['src/data/**'], allow: ['core'] },
]);

function graph(): Graph {
  return {
    entities: [
      file('src/ui/page.ts'),
      file('src/ui/button.ts'),
      file('src/core/model.ts'),
      file('src/data/repo.ts'),
      file('src/misc.ts'),
      ent('function:src/core/model.ts#run', { name: 'run', kind: 'function', file_path: 'src/core/model.ts' }),
      ent('function:src/ui/page.ts#draw', { name: 'draw', kind: 'function', file_path: 'src/ui/page.ts' }),
      ent('external-module:zod', { name: 'zod', kind: 'external-module', file_path: undefined, line_start: undefined }),
    ],
    relationships: [
      rel('ok1', 'file:src/ui/page.ts', 'file:src/core/model.ts'),
      rel('ok2', 'file:src/ui/page.ts', 'file:src/ui/button.ts'),
      rel('ok3', 'file:src/ui/page.ts', 'external-module:zod'),
      rel('ok4', 'file:src/misc.ts', 'file:src/data/repo.ts'),
      rel('ok5', 'file:src/data/repo.ts', 'file:src/misc.ts'),
      rel('ok6', 'file:src/core/model.ts', 'function:src/core/model.ts#run', { relationship_type: 'contains', weight: 1 }),
      rel('v1', 'file:src/core/model.ts', 'file:src/data/repo.ts', { line_number: 5 }),
      rel('v2', 'file:src/data/repo.ts', 'file:src/ui/page.ts', { relationship_type: 'type-depends-on', weight: 0.1, line_number: 2 }),
      rel('v3', 'function:src/core/model.ts#run', 'function:src/ui/page.ts#draw', { relationship_type: 'calls', weight: 0.7, line_number: 8 }),
    ],
    unresolved: [],
  };
}

describe('checkLayers', () => {
  it('reports each dependency that crosses into a layer that is not allowed, and nothing else', () => {
    const found = checkLayers(graph(), RULES).map((v) => `${v.fromLayer}>${v.toLayer} ${v.from} ${v.to} ${v.type} ${v.relationshipId} line ${v.line}`);
    expect(found).toEqual([
      'core>data file:src/core/model.ts file:src/data/repo.ts imports v1 line 5',
      // a call between symbols is lifted onto the files that hold them
      'core>ui file:src/core/model.ts file:src/ui/page.ts calls v3 line 8',
      // type-only dependencies count: the layers are about structure, not run time
      'data>ui file:src/data/repo.ts file:src/ui/page.ts type-depends-on v2 line 2',
    ]);
  });

  it('puts a file in the first layer that matches it, and matches dot-folders', () => {
    const rules = parseLayers([
      { name: 'first', paths: ['src/**'], allow: [] },
      { name: 'second', paths: ['src/core/**', '.github/**'], allow: [] },
    ]);
    const g: Graph = {
      entities: [file('src/core/a.ts'), file('.github/ci.ts'), file('src/x.ts')],
      relationships: [rel('r1', 'file:src/core/a.ts', 'file:src/x.ts'), rel('r2', 'file:.github/ci.ts', 'file:src/x.ts')],
      unresolved: [],
    };
    // a.ts is in "first" (listed first), so a.ts -> x.ts stays inside one layer; the dot-folder file is in "second".
    expect(checkLayers(g, rules).map((v) => `${v.fromLayer}>${v.toLayer} ${v.relationshipId}`)).toEqual(['second>first r2']);
  });

  it('lets ** reach into folders whose names start with a dot', () => {
    const rules = parseLayers([{ name: 'a', paths: ['src/**'] }, { name: 'b', paths: ['lib/**'] }]);
    const g: Graph = {
      entities: [file('src/.cache/x.ts'), file('lib/y.ts')],
      relationships: [rel('r1', 'file:src/.cache/x.ts', 'file:lib/y.ts')],
      unresolved: [],
    };
    expect(checkLayers(g, rules).map((v) => v.relationshipId)).toEqual(['r1']);
  });

  it('finds nothing when there are no rules', () => {
    expect(checkLayers(graph(), [])).toEqual([]);
  });
});

describe('parseLayers', () => {
  it('treats a missing setting as no rules and defaults allow to nothing', () => {
    expect(parseLayers(undefined)).toEqual([]);
    expect(parseLayers([{ name: 'a', paths: ['a/**'] }])).toEqual([{ name: 'a', paths: ['a/**'], allow: [] }]);
  });

  it.each([
    ['not a list', { name: 'a' }, /must be a list/],
    ['an entry that is not an object', ['a'], /layer 1 must be an object/],
    ['a missing name', [{ paths: ['a/**'] }], /name/],
    ['a name that is too long', [{ name: 'x'.repeat(65), paths: ['a'] }], /name/],
    ['a name with a line break', [{ name: 'a\nb', paths: ['a'] }], /name/],
    ['a duplicate name', [{ name: 'a', paths: ['a'] }, { name: 'a', paths: ['b'] }], /twice/],
    ['no paths', [{ name: 'a', paths: [] }], /paths/],
    ['a path that is not text', [{ name: 'a', paths: [3] }], /paths/],
    ['a path that leaves the project', [{ name: 'a', paths: ['../x/**'] }], /inside the project/],
    ['an absolute path', [{ name: 'a', paths: ['/etc/**'] }], /inside the project/],
    ['an allow entry for a layer that does not exist', [{ name: 'a', paths: ['a'], allow: ['nope'] }], /unknown layer "nope"/],
    ['too many layers', Array.from({ length: 51 }, (_, i) => ({ name: `l${i}`, paths: ['a'] })), /at most 50/],
  ])('rejects %s', (_label, raw, message) => {
    expect(() => parseLayers(raw)).toThrow(AnalysisError);
    expect(() => parseLayers(raw)).toThrow(message);
  });
});
