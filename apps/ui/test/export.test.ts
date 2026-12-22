import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { exportGraph, FORMATS, type Graph } from '../../../src/core/index.js';
import { ent, rel, HOSTILE_NAME } from '../../../test/support/sample-graph.js';
import { exportZip, ExportEmptyError } from '../src/lib/export.js';

const graph = (): Graph => ({
  entities: [
    ent('file:a.md', { kind: 'file', name: 'a.md', file_path: 'a.md' }),
    ent('person:ada', { kind: 'person', name: 'Ada Lovelace', file_path: 'a.md', description: 'Mathematician' }),
    ent('term:engine', { kind: 'concept', name: HOSTILE_NAME, file_path: 'a.md' }),
  ],
  relationships: [
    rel('r1', 'file:a.md', 'person:ada', { relationship_type: 'mentions' }),
    rel('r2', 'person:ada', 'term:engine', { relationship_type: 'relates-to', metadata: { predicate: 'wrote about' } }),
  ],
  unresolved: [],
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kg-zip-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function readTree(root: string, rel = ''): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const e of await readdir(join(root, rel), { withFileTypes: true })) {
    const p = rel === '' ? e.name : `${rel}/${e.name}`;
    if (e.isDirectory()) for (const [k, v] of await readTree(root, p)) out.set(k, v);
    else out.set(p, await readFile(join(root, p), 'utf8'));
  }
  return out;
}

describe('exportZip', () => {
  it.each(FORMATS.map((f) => [f]))('%s: the zip holds the same files and bytes as an export to a folder', async (format) => {
    const g = graph();
    const zip = await exportZip(g, format, 'My Project');
    const unzipped = unzipSync(zip.bytes);
    await exportGraph(g, format, join(dir, 'out'));
    // The folder export also leaves a manifest that lets a later export replace it safely; a download has no use for it.
    const disk = await readTree(join(dir, 'out'));
    disk.delete('.kg-export');
    expect(Object.keys(unzipped).sort()).toEqual([...disk.keys()].sort());
    for (const [name, text] of disk) expect(strFromU8(unzipped[name]!)).toBe(text);
    expect(zip.files.sort()).toEqual([...disk.keys()].sort());
    expect(zip.name).toBe(`my-project-${format}.zip`);
  });

  it('names the zip safely whatever the project is called', async () => {
    const z = await exportZip(graph(), 'json', '../..\\<Evil> "name"');
    expect(z.name).toMatch(/^[a-z0-9-]+-json\.zip$/);
    expect((await exportZip(graph(), 'json', '')).name).toBe('graph-json.zip');
  });

  it('refuses an empty graph with a clear message instead of an empty zip', async () => {
    await expect(exportZip({ entities: [], relationships: [], unresolved: [] }, 'json', 'x')).rejects.toThrowError(ExportEmptyError);
    await expect(exportZip({ entities: [], relationships: [], unresolved: [] }, 'json', 'x')).rejects.toThrowError(/nothing to export/i);
  });

  it('rejects an unknown format', async () => {
    await expect(exportZip(graph(), 'nope', 'x')).rejects.toThrowError(/Unknown export format/);
  });

  it('guards spreadsheet formulas in the neo4j csv without being asked', async () => {
    const g = graph();
    g.entities.push(ent('term:evil', { kind: 'concept', name: '=HYPERLINK("http://x","y")', file_path: 'a.md' }));
    const r = await exportZip(g, 'neo4j-csv', 'p');
    const nodes = strFromU8(unzipSync(r.bytes)['nodes.csv']!);
    expect(nodes).toContain(`"'=HYPERLINK(""http://x"",""y"")"`);
    expect(nodes).not.toMatch(/(^|,)"?=HYPERLINK/m);
  });
});
