import { describe, it, expect } from 'vitest';
import { validateGraph } from '../src/validate.js';
import type { Graph } from '../src/contracts.js';
import type { Entity, Relationship } from '../src/schema.js';

const ent = (id: string, kind: Entity['kind'], extra: Partial<Entity> = {}): Entity => ({
  id,
  name: id,
  kind,
  file_path: kind === 'project' || kind === 'directory' ? undefined : 'a.ts',
  line_start: 1,
  metadata: {},
  ...extra,
});

const rel = (id: string, type: Relationship['relationship_type'], s: string, t: string, extra: Partial<Relationship> = {}): Relationship => ({
  id,
  source_entity_id: s,
  target_entity_id: t,
  relationship_type: type,
  weight: { imports: 0.9, 'type-depends-on': 0.1, extends: 0.9, implements: 0.7, 'depends-on': 0.8, calls: 0.7, references: 0.3, contains: 1 }[type],
  confidence: 1,
  source_file: 'a.ts',
  line_number: 1,
  evidence: 'x',
  metadata: {},
  ...extra,
});

function good(): Graph {
  const entities = [
    ent('project:p', 'project'),
    ent('file:a.ts', 'file'),
    ent('file:b.ts', 'file'),
    ent('external-module:zod', 'external-module'),
  ];
  const relationships = [
    rel('c1', 'contains', 'project:p', 'file:a.ts', { source_file: undefined, evidence: undefined }),
    rel('c2', 'contains', 'project:p', 'file:b.ts', { source_file: undefined, evidence: undefined }),
    rel('i1', 'imports', 'file:a.ts', 'file:b.ts'),
    rel('i2', 'imports', 'file:a.ts', 'external-module:zod'),
  ];
  return { entities, relationships, unresolved: [] };
}

const codes = (g: Graph) => validateGraph(g).map((p) => p.code);

describe('validateGraph', () => {
  it('accepts a well-formed graph', () => {
    expect(validateGraph(good())).toEqual([]);
  });

  it('reports duplicate entity and relationship ids', () => {
    const g = good();
    g.entities.push(ent('file:a.ts', 'file'));
    g.relationships.push(rel('i1', 'imports', 'file:b.ts', 'file:a.ts'));
    expect(codes(g)).toEqual(expect.arrayContaining(['duplicate-entity-id', 'duplicate-relationship-id']));
  });

  it('reports dangling edges', () => {
    const g = good();
    g.relationships.push(rel('i3', 'imports', 'file:a.ts', 'file:ghost.ts'));
    const p = validateGraph(g).find((x) => x.code === 'dangling-edge');
    expect(p?.severity).toBe('error');
    expect(p?.path).toBe('i3');
  });

  it('reports invalid kinds and types', () => {
    const g = good();
    (g.entities[1] as { kind: string }).kind = 'banana';
    (g.relationships[2] as { relationship_type: string }).relationship_type = 'likes';
    expect(codes(g)).toEqual(expect.arrayContaining(['invalid-kind', 'invalid-type']));
  });

  it('reports a weight that does not match the type, and a bad confidence', () => {
    const g = good();
    g.relationships[2]!.weight = 0.1;
    g.relationships[3]!.confidence = 1.5;
    expect(codes(g)).toEqual(expect.arrayContaining(['weight-mismatch', 'invalid-confidence']));
  });

  it('enforces endpoint kinds per relationship type', () => {
    const g = good();
    g.entities.push(ent('class:a.ts#A', 'class'), ent('function:a.ts#f', 'function'));
    g.relationships.push(
      rel('x1', 'imports', 'class:a.ts#A', 'file:b.ts'), // source must be a file
      rel('x2', 'extends', 'class:a.ts#A', 'function:a.ts#f'), // target must be class/interface/type
      rel('x3', 'calls', 'file:a.ts', 'function:a.ts#f'), // source must be function/method
      rel('x4', 'depends-on', 'file:a.ts', 'file:b.ts'), // target must be a dependency
    );
    const bad = validateGraph(g).filter((p) => p.code === 'endpoint-kind').map((p) => p.path);
    expect(bad.sort()).toEqual(['x1', 'x2', 'x3', 'x4']);
  });

  it('warns about entities without a container', () => {
    const g = good();
    g.entities.push(ent('file:lost.ts', 'file'));
    const p = validateGraph(g).find((x) => x.code === 'orphan');
    expect(p).toMatchObject({ severity: 'warning', path: 'file:lost.ts' });
  });

  it('reports two containers for one entity and a contains self-loop', () => {
    const g = good();
    g.entities.push(ent('dir:src', 'directory'));
    g.relationships.push(
      rel('c3', 'contains', 'dir:src', 'file:a.ts', { source_file: undefined, evidence: undefined }),
      rel('c4', 'contains', 'dir:src', 'dir:src', { source_file: undefined, evidence: undefined }),
    );
    expect(codes(g)).toEqual(expect.arrayContaining(['multiple-parents', 'self-contains']));
  });

  it('requires provenance on derived edges but not on structural ones', () => {
    const g = good();
    delete g.relationships[2]!.source_file;
    delete g.relationships[3]!.evidence;
    const missing = validateGraph(g).filter((p) => p.code === 'missing-provenance').map((p) => p.path);
    expect(missing.sort()).toEqual(['i1', 'i2']);
  });
});
