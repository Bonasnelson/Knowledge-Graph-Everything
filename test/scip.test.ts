import { describe, it, expect } from 'vitest';
import { applyOverlay, buildOverlay, decodeScip, ScipError, type ScipOverlay } from '../src/scip.js';
import { entityId, relationshipId } from '../src/ids.js';
import { validateGraph } from '../src/validate.js';
import type { Graph, FileRecord } from '../src/contracts.js';
import { REL_WEIGHTS, type Entity, type EntityKind, type Relationship } from '../src/schema.js';
import { doc, fixed32, fixed64, index, info, msg, num, occ, ROLE, str } from './scip-encode.js';

describe('decodeScip', () => {
  it('reads the tool, paths, symbols, roles and 1-based lines', () => {
    const r = decodeScip(index([doc('a.ts', [occ(4, 'pkg a/F().', ROLE.definition), occ(9, 'pkg a/G().', ROLE.read), info('pkg a/F().', ['pkg a/Base#'])])], 'scip-typescript'));
    expect(r.tool).toBe('scip-typescript');
    expect(r.documents).toEqual([
      {
        path: 'a.ts',
        occurrences: [
          { line: 5, symbol: 'pkg a/F().', roles: 1 },
          { line: 10, symbol: 'pkg a/G().', roles: 8 },
        ],
        symbols: [{ symbol: 'pkg a/F().', implements: ['pkg a/Base#'] }],
      },
    ]);
  });

  it('takes the line from a typed single-line or multi-line range, and from an unpacked range', () => {
    const typedSingle = msg(2, [...msg(8, num(1, 6)), ...str(2, 's1')]);
    const typedMulti = msg(2, [...msg(9, num(1, 20)), ...str(2, 's2')]);
    const unpacked = msg(2, [...num(1, 30), ...num(1, 0), ...num(1, 3), ...str(2, 's3')]);
    const r = decodeScip(index([doc('a.ts', [typedSingle, typedMulti, unpacked])]));
    expect(r.documents[0]!.occurrences.map((o) => `${o.symbol}@${o.line}`)).toEqual(['s1@7', 's2@21', 's3@31']);
  });

  it('skips fields it does not use, whatever their wire type', () => {
    const noise = [...num(99, 12345), ...fixed64(98), ...fixed32(97), ...str(5, 'x'.repeat(500))];
    const r = decodeScip(Uint8Array.from([...noise, ...doc('a.ts', [noise, occ(0, 's', 0)]), ...noise]));
    expect(r.documents.map((d) => d.path)).toEqual(['a.ts']);
    expect(r.documents[0]!.occurrences).toEqual([{ line: 1, symbol: 's', roles: 0 }]);
  });

  it('reads an empty file as an index without documents', () => {
    expect(decodeScip(new Uint8Array())).toEqual({ documents: [] });
  });

  it('refuses a truncated file, and a file that is not protobuf', () => {
    const whole = index([doc('a.ts', [occ(0, 'symbol', 1)])]);
    expect(() => decodeScip(whole.subarray(0, whole.length - 3))).toThrow(ScipError);
    expect(() => decodeScip(Uint8Array.from([0x0b, 1, 2]))).toThrow(ScipError); // wire type 3, a group
    expect(() => decodeScip(Uint8Array.from([0x80]))).toThrow(ScipError); // a number that never ends
  });
});

const ent = (kind: EntityKind, path: string, name: string, start: number, end: number): Entity => ({
  id: entityId(kind, path, name),
  name,
  kind,
  file_path: path,
  line_start: start,
  line_end: end,
  metadata: {},
});
const fileEnt = (path: string): Entity => ({ id: entityId('file', path), name: path, kind: 'file', file_path: path, metadata: {} });

const entities: Entity[] = [
  fileEnt('a.ts'),
  fileEnt('b.ts'),
  ent('function', 'a.ts', 'f', 1, 3),
  ent('class', 'a.ts', 'Base', 5, 10),
  ent('method', 'a.ts', 'Base.run', 6, 8),
  ent('interface', 'a.ts', 'Shape', 12, 14),
  ent('function', 'a.ts', 'h', 16, 18),
  ent('function', 'b.ts', 'g', 1, 5),
  ent('class', 'b.ts', 'Child', 7, 12),
  ent('method', 'b.ts', 'Child.run', 8, 10),
  ent('class', 'b.ts', 'Square', 14, 16),
];
const files: FileRecord[] = [
  { path: 'a.ts', hash: 'ha', size: 1 },
  { path: 'b.ts', hash: 'hb', size: 1 },
  { path: '.env', hash: '', size: 0, skipped: 'secret-deny-list' },
];
const id = (kind: EntityKind, path: string, name: string): string => entityId(kind, path, name);

// Lines below are 0-based, as in SCIP: `f` is declared on 0-based line 0, which is line 1 of the file.
const F = 'pkg a/f().';
const BASE = 'pkg a/Base#';
const BASE_RUN = 'pkg a/Base#run().';
const SHAPE = 'pkg a/Shape#';
const sample = index([
  doc('a.ts', [
    occ(0, F, ROLE.definition),
    occ(1, F), // f calls itself
    occ(4, BASE, ROLE.definition),
    occ(5, BASE_RUN, ROLE.definition),
    occ(11, SHAPE, ROLE.definition),
    occ(15, 'pkg a/h().', ROLE.definition),
    occ(16, F), // h calls f, in the same file
    occ(16, 'npm lib 1.0.0 x/y().'), // declared outside the index
    occ(1, 'local 1'),
  ]),
  doc('b.ts', [
    occ(0, F, ROLE.import),
    occ(1, F, ROLE.read), // g calls f
    occ(2, F, ROLE.read),
    occ(6, 'pkg b/Child#', ROLE.definition),
    occ(6, BASE), // the extends clause, inside a class body
    occ(7, 'pkg b/Child#run().', ROLE.definition),
    occ(19, BASE), // top-level use
    occ(13, 'pkg b/Square#', ROLE.definition),
    occ(13, SHAPE),
    occ(3, 'pkg z/Z#'), // declared in a document that is not in the graph
    info('pkg b/Child#', [BASE]),
    info('pkg b/Child#run().', [BASE_RUN]),
    info('pkg b/Square#', [SHAPE]),
  ]),
  doc('zzz.ts', [occ(0, 'pkg z/Z#', ROLE.definition)]),
]);

describe('buildOverlay', () => {
  const { overlay, summary } = buildOverlay(decodeScip(sample), entities, files, '2026-12-23T00:00:00.000Z');

  it('links a call between functions, counting repeats and keeping the first line', () => {
    expect(overlay.edges.filter((e) => e.type === 'calls')).toEqual([
      { type: 'calls', source: id('function', 'a.ts', 'h'), target: id('function', 'a.ts', 'f'), line: 17, count: 1, symbol: F },
      { type: 'calls', source: id('function', 'b.ts', 'g'), target: id('function', 'a.ts', 'f'), line: 2, count: 2, symbol: F },
    ]);
  });

  it('records a use outside any function as a reference from its file, and none within one file', () => {
    expect(overlay.edges.filter((e) => e.type === 'references')).toEqual([
      { type: 'references', source: entityId('file', 'b.ts'), target: id('class', 'a.ts', 'Base'), line: 7, count: 2, symbol: BASE },
      { type: 'references', source: entityId('file', 'b.ts'), target: id('interface', 'a.ts', 'Shape'), line: 14, count: 1, symbol: SHAPE },
    ]);
  });

  it('turns an implementation relation into extends for a class and implements for an interface', () => {
    expect(overlay.edges.filter((e) => e.type === 'extends' || e.type === 'implements')).toEqual([
      { type: 'extends', source: id('class', 'b.ts', 'Child'), target: id('class', 'a.ts', 'Base'), line: 7, count: 1, symbol: BASE },
      { type: 'implements', source: id('class', 'b.ts', 'Square'), target: id('interface', 'a.ts', 'Shape'), line: 14, count: 1, symbol: SHAPE },
    ]);
  });

  it('counts what it leaves out: a self call and a method override are dropped; outside names are external', () => {
    expect(summary).toEqual({
      documents: 3,
      matched: 2,
      edges: { calls: 2, references: 2, extends: 1, implements: 1 },
      confirmedPairs: 1,
      external: 2,
      dropped: 2,
    });
  });

  it('confirms the file pair from an import line and from uses, and keeps the hashes the edges rest on', () => {
    expect(overlay.confirms).toEqual([['b.ts', 'a.ts']]);
    expect(overlay.hashes).toEqual({ 'a.ts': 'ha', 'b.ts': 'hb' });
    expect(overlay.tool).toBe('scip-test');
  });

  it('never matches a document to a file that was skipped, or reads a path as a location on disk', () => {
    const r = buildOverlay(decodeScip(index([doc('.env', [occ(0, 's', ROLE.definition)]), doc('../../etc/passwd', [])])), entities, files, 'now');
    expect(r.summary.matched).toBe(0);
    expect(r.overlay.edges).toEqual([]);
  });

  it('picks the smallest entity around a line, and the lower id when two are the same size', () => {
    const twins: Entity[] = [fileEnt('a.ts'), fileEnt('b.ts'), ent('class', 'a.ts', 'Outer', 1, 20), ent('function', 'a.ts', 'inner', 5, 6), ent('function', 'a.ts', 'inner2', 5, 6), ent('function', 'b.ts', 'user', 1, 2)];
    const idx = index([doc('a.ts', [occ(4, 'p inner().', ROLE.definition)]), doc('b.ts', [occ(0, 'p inner().', 0)])]);
    const r = buildOverlay(decodeScip(idx), twins, files, 'now');
    expect(r.overlay.edges.map((e) => e.target)).toEqual([id('function', 'a.ts', 'inner')]);
  });
});

describe('buildOverlay: cases that need their own index', () => {
  const build = (docs: ReturnType<typeof doc>[]) => buildOverlay(decodeScip(index(docs)), entities, files, 'now').overlay.edges.map((e) => `${e.type} ${e.source} -> ${e.target}`);

  it('records a call made outside any function as a reference from the file', () => {
    const edges = build([doc('a.ts', [occ(0, F, ROLE.definition)]), doc('b.ts', [occ(19, F)])]);
    expect(edges).toEqual([`references ${entityId('file', 'b.ts')} -> ${id('function', 'a.ts', 'f')}`]);
  });

  it('records a call made in a class body, outside its methods, as a reference from the file', () => {
    const edges = build([doc('a.ts', [occ(0, F, ROLE.definition)]), doc('b.ts', [occ(10, F)])]);
    expect(edges).toEqual([`references ${entityId('file', 'b.ts')} -> ${id('function', 'a.ts', 'f')}`]);
  });

  it('reads an implementation flag written as false as no relation', () => {
    const explicitFalse = msg(3, [...str(1, 'pkg b/Child#'), ...msg(4, [...str(1, BASE), ...num(3, 0)])]);
    expect(build([doc('a.ts', [occ(4, BASE, ROLE.definition)]), doc('b.ts', [occ(6, 'pkg b/Child#', ROLE.definition), explicitFalse])])).toEqual([]);
  });

  it('makes no edge for a non-call use inside the file that declares the name', () => {
    expect(build([doc('a.ts', [occ(4, BASE, ROLE.definition), occ(16, BASE)])])).toEqual([]);
  });

  it('reads only implementation relations as extends or implements', () => {
    const edges = build([doc('a.ts', [occ(4, BASE, ROLE.definition), occ(11, SHAPE, ROLE.definition)]), doc('b.ts', [occ(6, 'pkg b/Child#', ROLE.definition), info('pkg b/Child#', [], [BASE])])]);
    expect(edges).toEqual([]);
  });

  it('trusts a symbol\'s relations only from the document that declares it', () => {
    const edges = build([doc('a.ts', [occ(4, BASE, ROLE.definition)]), doc('b.ts', [occ(6, 'pkg b/Child#', ROLE.definition)]), doc('a.ts', [info('pkg b/Child#', [BASE])])]);
    expect(edges).toEqual([]);
  });
});

describe('applyOverlay', () => {
  const { overlay } = buildOverlay(decodeScip(sample), entities, files, 'now');
  const rel = (type: Relationship['relationship_type'], source: string, target: string, file: string, confidence: number): Relationship => ({
    id: relationshipId(type, source, target, file),
    source_entity_id: source,
    target_entity_id: target,
    relationship_type: type,
    weight: REL_WEIGHTS[type],
    confidence,
    source_file: file,
    line_number: 1,
    evidence: 'import',
    metadata: {},
  });
  const g = id('function', 'b.ts', 'g');
  const f = id('function', 'a.ts', 'f');
  const base: Graph = {
    entities,
    relationships: [rel('imports', entityId('file', 'b.ts'), entityId('file', 'a.ts'), 'b.ts', 0.6), rel('calls', g, f, 'b.ts', 0.6)],
    unresolved: [],
  } as Graph;
  const hashes = new Map([['a.ts', 'ha'], ['b.ts', 'hb']]);

  it('adds the edges the graph lacks and raises the ones it had at a guess, without duplicating', () => {
    const r = applyOverlay(base, overlay, hashes);
    expect({ added: r.added, confirmed: r.confirmed, stale: r.stale }).toEqual({ added: 5, confirmed: 2, stale: 0 });
    expect(r.graph.relationships).toHaveLength(2 + 5);
    const at = (s: string, t: string) => r.graph.relationships.find((x) => x.source_entity_id === s && x.target_entity_id === t && x.relationship_type !== 'imports');
    expect(at(g, f)).toMatchObject({ confidence: 1, metadata: { confirmedBy: 'scip' } });
    expect(r.graph.relationships.find((x) => x.relationship_type === 'imports')).toMatchObject({ confidence: 1 });
    expect(at(id('class', 'b.ts', 'Child'), id('class', 'a.ts', 'Base'))).toMatchObject({ relationship_type: 'extends', confidence: 1, source_file: 'b.ts', line_number: 7, evidence: `scip: ${BASE}`, metadata: { via: 'scip', count: 1 } });
  });

  it('is idempotent: applying to its own result changes nothing', () => {
    const once = applyOverlay(base, overlay, hashes);
    const twice = applyOverlay(once.graph, overlay, hashes);
    expect({ added: twice.added, confirmed: twice.confirmed }).toEqual({ added: 0, confirmed: 0 });
    expect(twice.graph.relationships).toEqual(once.graph.relationships);
  });

  it('produces a graph the validator accepts', () => {
    const r = applyOverlay(base, overlay, hashes);
    expect(validateGraph(r.graph).filter((p) => p.severity === 'error')).toEqual([]);
  });

  it('drops edges whose file changed since the import, and leaves the file link a guess', () => {
    const r = applyOverlay(base, overlay, new Map([['a.ts', 'ha'], ['b.ts', 'CHANGED']]));
    expect({ added: r.added, confirmed: r.confirmed, stale: r.stale }).toEqual({ added: 1, confirmed: 0, stale: 5 });
    expect(r.graph.relationships.find((x) => x.relationship_type === 'imports')!.confidence).toBe(0.6);
    expect(r.graph.relationships.find((x) => x.source_entity_id === g)!.confidence).toBe(0.6);
  });

  it('drops an edge whose entity is gone, and one whose file is no longer in the graph', () => {
    const noShape: Graph = { ...base, entities: entities.filter((e) => e.name !== 'Shape') } as Graph;
    expect(applyOverlay(noShape, overlay, hashes).stale).toBe(2);
    expect(applyOverlay(base, overlay, new Map([['b.ts', 'hb']])).stale).toBe(6);
  });

  it('raises a type-only file link too, and only when both files are unchanged', () => {
    const typeOnly = rel('type-depends-on', entityId('file', 'b.ts'), entityId('file', 'a.ts'), 'b.ts', 0.6);
    const withType = { ...base, relationships: [typeOnly] } as Graph;
    expect(applyOverlay(withType, overlay, hashes).graph.relationships.find((x) => x.id === typeOnly.id)!.confidence).toBe(1);
    // a.ts changed: b.ts's own edges are stale as well as those into a.ts, and the link stays a guess.
    const aChanged = applyOverlay(withType, overlay, new Map([['a.ts', 'new'], ['b.ts', 'hb']]));
    expect(aChanged.graph.relationships.find((x) => x.id === typeOnly.id)!.confidence).toBe(0.6);
    const bChanged = applyOverlay(withType, overlay, new Map([['a.ts', 'ha'], ['b.ts', 'new']]));
    expect(bChanged.graph.relationships.find((x) => x.id === typeOnly.id)!.confidence).toBe(0.6);
  });

  it('never lowers a confidence or removes an edge', () => {
    const kept = rel('imports', entityId('file', 'a.ts'), entityId('file', 'b.ts'), 'a.ts', 0.9);
    const r = applyOverlay({ ...base, relationships: [kept] } as Graph, overlay, hashes);
    expect(r.graph.relationships).toContainEqual(kept);
  });
});

describe('overlay storage', () => {
  it('is plain data: it survives JSON', () => {
    const { overlay } = buildOverlay(decodeScip(sample), entities, files, 'now');
    expect(JSON.parse(JSON.stringify(overlay)) as ScipOverlay).toEqual(overlay);
  });
});
