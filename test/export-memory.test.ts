import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Graph } from '../src/contracts.js';
import { exportGraph, FORMATS } from '../src/export/index.js';
import { ExportError } from '../src/export/names.js';
import { MemorySink } from '../src/export/sink.js';
import type { Entity, Relationship } from '../src/schema.js';

let base: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-mem-'));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const ent = (id: string, extra: Partial<Entity> = {}): Entity => ({ id, name: id, kind: 'file', file_path: 'a.ts', metadata: {}, ...extra });
const rel = (id: string, s: string, t: string, extra: Partial<Relationship> = {}): Relationship => ({
  id, source_entity_id: s, target_entity_id: t, relationship_type: 'imports', weight: 0.9, confidence: 1,
  source_file: 'a.ts', line_number: 1, evidence: 'import x', metadata: {}, ...extra,
});

// Hostile names on purpose: the memory sink must apply the same safe-path rules as the disk writer.
const graph: Graph = {
  entities: [
    ent('file:a.ts'),
    ent('file:b.ts', { file_path: 'b.ts', name: 'B: "b"', description: 'two\nlines' }),
    ent('file:../../etc/passwd', { name: '../../etc/passwd', file_path: '../../etc/passwd' }),
    ent('class:a.ts#CON', { kind: 'class', name: 'CON' }),
  ],
  relationships: [rel('r1', 'file:a.ts', 'file:b.ts'), rel('r2', 'file:b.ts', 'file:a.ts')],
  unresolved: [{ id: 'u1', source_entity_id: 'file:a.ts', relationship_type: 'imports', target_text: './gone', reason: 'module-not-found' }],
};

async function walk(dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.isDirectory()) out.push(...(await walk(join(dir, e.name), `${prefix}${e.name}/`)));
    else out.push(`${prefix}${e.name}`);
  }
  return out.sort();
}

describe('export to memory', () => {
  for (const format of FORMATS) {
    it(`${format}: same files and bytes as the disk writer`, async () => {
      const out = join(base, format);
      const onDisk = await exportGraph(graph, format, out);
      const sink = new MemorySink();
      const inMemory = await exportGraph(graph, format, sink);

      const diskNames = (await walk(out)).filter((n) => n !== '.kg-export');
      expect([...sink.files.keys()].sort()).toEqual(diskNames);
      for (const name of diskNames) expect(sink.files.get(name), name).toBe(await readFile(join(out, name), 'utf8'));
      expect(inMemory.files).toEqual(onDisk.files);
      expect(inMemory.losses).toEqual(onDisk.losses);
    });
  }

  it('refuses a graph with duplicate ids and writes nothing', async () => {
    const sink = new MemorySink();
    const bad: Graph = { ...graph, entities: [ent('file:a.ts'), ent('file:a.ts')] };
    await expect(exportGraph(bad, 'json', sink)).rejects.toBeInstanceOf(ExportError);
    expect(sink.files.size).toBe(0);
  });
});

describe('MemorySink', () => {
  it('rejects unsafe paths', async () => {
    const sink = new MemorySink();
    for (const p of ['../x', '/etc/x', 'a//b', 'con.txt', 'a\\b', '.kg-export', 'x.']) {
      await expect(sink.write(p, 'x'), p).rejects.toBeInstanceOf(ExportError);
    }
  });

  it('rejects two paths that differ only by case', async () => {
    const sink = new MemorySink();
    await sink.write('Notes/A.md', '1');
    await expect(sink.write('notes/a.md', '2')).rejects.toBeInstanceOf(ExportError);
  });
});
