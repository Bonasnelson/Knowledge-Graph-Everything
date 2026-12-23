import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGraph, updateGraph } from '../src/build.js';
import { runCli } from '../src/cli.js';
import { importScip, clearScip } from '../src/scip-import.js';
import { openStore } from '../src/store.js';
import { doc, index, occ, ROLE } from './scip-encode.js';

let base: string;
let root: string;
const db = () => join(root, '.kg', 'graph.db');

async function put(rel: string, content: string | Uint8Array): Promise<void> {
  const p = join(root, rel);
  await mkdir(join(p, '..'), { recursive: true });
  await writeFile(p, content);
}
const links = async (): Promise<{ edge: string; confidence: number; evidence?: string }[]> => {
  const s = await openStore(db());
  try {
    return (await s.relationships())
      .filter((r) => r.relationship_type === 'calls' || r.relationship_type === 'references')
      .map((r) => ({ edge: `${r.relationship_type} ${r.source_entity_id} -> ${r.target_entity_id}`, confidence: r.confidence, evidence: r.evidence }))
      .sort((a, b) => (a.edge < b.edge ? -1 : 1));
  } finally {
    await s.close();
  }
};

const F = 'pkg demo/f().';
const K = 'pkg demo/K#';
// a.ts line 1 declares f and line 4 class K; b.ts line 1 imports both, line 2 declares g, line 3 calls f twice, line 5 uses K as a type.
const sample = index([
  doc('a.ts', [occ(0, F, ROLE.definition), occ(3, K, ROLE.definition)]),
  doc('b.ts', [occ(0, F, ROLE.import), occ(0, K, ROLE.import), occ(1, 'pkg demo/g().', ROLE.definition), occ(2, F, ROLE.read), occ(2, F, ROLE.read), occ(4, K, ROLE.read)]),
]);

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-scip-'));
  root = join(base, 'demo');
  await mkdir(root);
  await put('package.json', JSON.stringify({ name: 'demo' }));
  await put('a.ts', 'export function f(): number {\n  return 1;\n}\nexport class K {}\n');
  await put('b.ts', "import { f, K } from './a';\nexport function g(): number {\n  return f() + f();\n}\nexport let k: K | undefined;\n");
  await put('index.scip', sample);
});
afterEach(() => rm(base, { recursive: true, force: true }));

describe('importing a SCIP index', () => {
  it('adds the resolved call, and keeps it through a full rebuild and an update that leaves its files alone', async () => {
    await buildGraph({ root });
    // The extractor already sees the call, as a guess.
    expect(await links()).toEqual([{ edge: 'calls function:b.ts#g -> function:a.ts#f', confidence: 0.6, evidence: 'return f() + f();' }]);
    const r = await importScip(join(root, 'index.scip'), { root });
    expect(r.summary).toMatchObject({ documents: 2, matched: 2, edges: { calls: 1, references: 1, extends: 0, implements: 0 } });
    expect(r.report.scip).toEqual({ added: 1, confirmed: 1, stale: 0 });
    const want = [
      { edge: 'calls function:b.ts#g -> function:a.ts#f', confidence: 1, evidence: 'return f() + f();' },
      { edge: 'references file:b.ts -> class:a.ts#K', confidence: 1, evidence: `scip: ${K}` },
    ];
    expect(await links()).toEqual(want);
    await buildGraph({ root });
    expect(await links()).toEqual(want);
    await put('c.ts', 'export const c = 1;\n');
    await updateGraph({ root });
    expect(await links()).toEqual(want);
  });

  it('drops the edge when a file it rests on changes, and says so', async () => {
    await buildGraph({ root });
    await importScip(join(root, 'index.scip'), { root });
    await put('b.ts', "import { f, K } from './a';\n// moved down\nexport function g(): number {\n  return f() + f();\n}\nexport let k: K | undefined;\n");
    const report = await updateGraph({ root });
    expect(report.scip).toEqual({ added: 0, confirmed: 0, stale: 2 });
    // The extractor's own guess stays, at its own confidence; the compiler-only edge is gone.
    expect(await links()).toEqual([{ edge: 'calls function:b.ts#g -> function:a.ts#f', confidence: 0.6, evidence: 'return f() + f();' }]);
  });

  it('forgets the index on clear', async () => {
    await buildGraph({ root });
    await importScip(join(root, 'index.scip'), { root });
    const report = await clearScip({ root });
    expect(report.scip).toBeUndefined();
    expect(await links()).toEqual([{ edge: 'calls function:b.ts#g -> function:a.ts#f', confidence: 0.6, evidence: 'return f() + f();' }]);
  });

  it('refuses without a graph, with a file that is not an index, and with an index for another folder; none changes the graph', async () => {
    await expect(importScip(join(root, 'index.scip'), { root })).rejects.toThrow(/Run "kg build" first/);
    await buildGraph({ root });
    await put('junk.scip', Uint8Array.from([0x0b, 1, 2, 3]));
    await expect(importScip(join(root, 'junk.scip'), { root })).rejects.toThrow(/not a SCIP index/);
    await put('other.scip', index([doc('elsewhere/x.ts', [occ(0, 's', ROLE.definition)])]));
    await expect(importScip(join(root, 'other.scip'), { root })).rejects.toThrow(/None of the 1 documents/);
    await expect(importScip(join(root, 'missing.scip'), { root })).rejects.toThrow(/does not exist/);
    const s = await openStore(db());
    try {
      expect(await s.getMeta('scip')).toBeUndefined();
    } finally {
      await s.close();
    }
  });
});

describe('kg scip', () => {
  async function kg(...args: string[]): Promise<{ code: number; out: string; err: string }> {
    let out = '';
    let err = '';
    const code = await runCli(args, { out: (s) => (out += s), err: (s) => (err += s), cwd: base });
    return { code, out, err };
  }

  it('imports, reports what it added, and clears', async () => {
    await kg('build', root);
    const imp = await kg('scip', 'import', join(root, 'index.scip'), '--root', root);
    expect(imp.code).toBe(0);
    expect(imp.out).toContain('2 of 2 documents are files in this graph');
    expect(imp.out).toContain('1 calls, 1 references');
    expect(imp.out).toContain('Applied to the graph: 1 new edges, 1 existing edges raised to confidence 1.0');
    const clear = await kg('scip', 'clear', '--root', root);
    expect(clear.code).toBe(0);
    expect(clear.out).not.toContain('SCIP:');
  });

  it('fails with a message, not a stack trace, for a missing index', async () => {
    await kg('build', root);
    const r = await kg('scip', 'import', join(root, 'nope.scip'), '--root', root);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('does not exist');
    expect(r.err).not.toContain('at ');
  });
});
