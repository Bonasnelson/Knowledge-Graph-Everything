import { describe, it, expect } from 'vitest';
import { diffGraphs, formatDiffMarkdown, type GraphDiff } from '../src/change.js';
import { parseLayers } from '../src/layers.js';
import type { Graph } from '../src/contracts.js';
import type { Entity, Relationship, RelType } from '../src/schema.js';

const file = (path: string): Entity => ({ id: `file:${path}`, name: path, kind: 'file', file_path: path, metadata: {} });
let n = 0;
const rel = (type: RelType, s: string, t: string, extra: Partial<Relationship> = {}): Relationship => ({
  // a fresh id every time: two builds of one project do not share relationship ids
  id: `r${n++}`, source_entity_id: s, target_entity_id: t, relationship_type: type, weight: 0.5, confidence: 1, metadata: {}, ...extra,
});
const graph = (entities: Entity[], relationships: Relationship[]): Graph => ({ entities, relationships, unresolved: [] });
const A = 'file:src/a.ts', B = 'file:src/b.ts', C = 'file:src/c.ts';

describe('diffGraphs', () => {
  it('reports added and removed files and dependencies by what they connect, not by relationship id', () => {
    const base = graph([file('src/a.ts'), file('src/b.ts')], [rel('imports', A, B), rel('contains', 'file:src', A)]);
    const head = graph([file('src/a.ts'), file('src/c.ts')], [rel('imports', A, B), rel('imports', A, C, { line_number: 4, source_file: 'src/a.ts', evidence: "import './c'" })]);
    const d = diffGraphs(base, head);
    expect(d.entities).toEqual({ added: [{ id: C, kind: 'file' }], removed: [{ id: B, kind: 'file' }] });
    // the unchanged a > b edge has a new relationship id in head and is still not a change
    expect(d.relationships.added.map((r) => `${r.from}>${r.to} ${r.type} ${r.sourceFile}:${r.line}`)).toEqual(['file:src/a.ts>file:src/c.ts imports src/a.ts:4']);
    expect(d.relationships.removed).toEqual([]);
  });

  it('counts two lines that import the same file as one dependency', () => {
    const fs = [file('src/a.ts'), file('src/b.ts')];
    const head = graph(fs, [rel('imports', A, B, { line_number: 1 }), rel('imports', A, B, { line_number: 2 })]);
    expect(diffGraphs(graph(fs, []), head).relationships.added).toHaveLength(1);
  });

  it('counts a changed edge type as one removed and one added', () => {
    const base = graph([file('src/a.ts'), file('src/b.ts')], [rel('imports', A, B)]);
    const head = graph([file('src/a.ts'), file('src/b.ts')], [rel('type-depends-on', A, B)]);
    const d = diffGraphs(base, head);
    expect(d.relationships.removed.map((r) => r.type)).toEqual(['imports']);
    expect(d.relationships.added.map((r) => r.type)).toEqual(['type-depends-on']);
  });

  it('finds a cycle that the change introduced, and one it removed', () => {
    const fs = [file('src/a.ts'), file('src/b.ts'), file('src/c.ts')];
    const base = graph(fs, [rel('imports', A, B), rel('imports', B, A)]);
    const head = graph(fs, [rel('imports', A, B), rel('imports', B, C), rel('imports', C, B)]);
    const d = diffGraphs(base, head);
    expect(d.cycles.added.map((c) => c.nodes)).toEqual([[B, C]]);
    expect(d.cycles.removed.map((c) => c.nodes)).toEqual([[A, B]]);
  });

  it('does not report an old cycle again because an edge inside it moved', () => {
    const fs = [file('src/a.ts'), file('src/b.ts')];
    const base = graph(fs, [rel('imports', A, B, { line_number: 1 }), rel('imports', B, A)]);
    const head = graph(fs, [rel('imports', A, B, { line_number: 9 }), rel('imports', B, A)]);
    expect(diffGraphs(base, head).cycles).toEqual({ added: [], removed: [] });
  });

  it('finds new layer violations only when rules are given', () => {
    const rules = parseLayers([{ name: 'core', paths: ['src/core/**'], allow: [] }, { name: 'ui', paths: ['src/ui/**'], allow: ['core'] }]);
    const fs = [file('src/core/m.ts'), file('src/ui/p.ts')];
    const base = graph(fs, []);
    const head = graph(fs, [rel('imports', 'file:src/core/m.ts', 'file:src/ui/p.ts')]);
    expect(diffGraphs(base, head).layerViolations).toBeUndefined();
    const d = diffGraphs(base, head, { layers: rules });
    expect(d.layerViolations?.added.map((v) => `${v.fromLayer}>${v.toLayer}`)).toEqual(['core>ui']);
    expect(d.layerViolations?.removed).toEqual([]);
  });

  it('reports nothing for two identical graphs', () => {
    const g = graph([file('src/a.ts'), file('src/b.ts')], [rel('imports', A, B), rel('imports', B, A)]);
    expect(diffGraphs(g, g, { layers: [] })).toEqual({
      entities: { added: [], removed: [] },
      relationships: { added: [], removed: [] },
      cycles: { added: [], removed: [] },
      layerViolations: { added: [], removed: [] },
    });
  });
});

describe('formatDiffMarkdown', () => {
  const empty: GraphDiff = { entities: { added: [], removed: [] }, relationships: { added: [], removed: [] }, cycles: { added: [], removed: [] } };

  it('says plainly when nothing changed', () => {
    expect(formatDiffMarkdown(empty)).toContain('No structural change');
  });

  it('puts names in code spans, so a hostile file name cannot add markup or links', () => {
    const d: GraphDiff = { ...empty, entities: { added: [{ id: 'file:src/`x`<img src=x onerror=alert(1)>[a](http://evil).ts', kind: 'file' }], removed: [] } };
    const md = formatDiffMarkdown(d);
    // the whole name, backticks turned to quotes, is the only thing on its line and sits inside one code span
    expect(md.split('\n')).toContain("- `file:src/'x'<img src=x onerror=alert(1)>[a](http://evil).ts`");
  });

  it('puts the source file of a dependency in a code span too, so it cannot mention a user or add a link', () => {
    // Bug it catches: "(imports, <file>:3)" printed as plain text lets a file called "@octocat [x](http://evil)" ping people from a PR comment.
    const edge = { from: 'file:a.ts', to: 'file:b.ts', type: 'imports' as const, confidence: 0.9, sourceFile: 'src/@octocat [x](http://evil).ts', line: 3 };
    const md = formatDiffMarkdown({ ...empty, relationships: { added: [edge], removed: [] } });
    expect(md).toContain('(imports, `src/@octocat [x](http://evil).ts`:3)');
  });

  it('keeps a name with a line break on one line', () => {
    const d: GraphDiff = { ...empty, entities: { added: [{ id: 'file:a\n## injected heading.ts', kind: 'file' }], removed: [] } };
    expect(formatDiffMarkdown(d)).not.toMatch(/^## injected/m);
  });

  it('caps long lists and says how many were left out', () => {
    const added = Array.from({ length: 7 }, (_, i) => ({ id: `file:src/f${i}.ts`, kind: 'file' as const }));
    const md = formatDiffMarkdown({ ...empty, entities: { added, removed: [] } }, { limit: 3 });
    expect(md).toContain('`file:src/f2.ts`');
    expect(md).not.toContain('`file:src/f3.ts`');
    expect(md).toContain('and 4 more');
  });

  it('lists a new cycle as a path', () => {
    const md = formatDiffMarkdown({ ...empty, cycles: { added: [{ nodes: [A, B], path: [A, B, A], selfLoop: false }], removed: [] } });
    expect(md).toContain('New cycles (1)');
    expect(md).toContain('`file:src/a.ts` → `file:src/b.ts` → `file:src/a.ts`');
  });
});
