import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { parse } from 'yaml';
import { obsidianAdapter } from '../src/export/obsidian.js';
import { ExportError } from '../src/export/writer.js';
import type { Graph } from '../src/contracts.js';
import type { Entity, Relationship } from '../src/schema.js';

let base: string;
let out: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-obs-'));
  out = join(base, 'vault');
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const HOSTILE = 'x]] ![[evil]] <% tp.system.exec("calc") %> {{x}} ---\n# fake heading\n```js\n';

const ent = (id: string, extra: Partial<Entity> = {}): Entity => ({ id, name: id, kind: 'file', file_path: 'src/a.ts', line_start: 1, metadata: {}, ...extra });
const rel = (id: string, type: Relationship['relationship_type'], s: string, t: string, extra: Partial<Relationship> = {}): Relationship => ({
  id, source_entity_id: s, target_entity_id: t, relationship_type: type,
  weight: { imports: 0.9, 'type-depends-on': 0.1, extends: 0.9, calls: 0.7, contains: 1 }[type as string] ?? 0.5,
  confidence: 1, source_file: 'src/a.ts', line_number: 3, evidence: 'import x', metadata: {}, ...extra,
});

function sample(): Graph {
  return {
    entities: [
      ent('project:demo', { name: 'demo', kind: 'project', file_path: undefined, line_start: undefined }),
      ent('dir:src', { name: 'src', kind: 'directory', file_path: undefined, line_start: undefined }),
      ent('file:src/a.ts', { name: 'src/a.ts', language: 'typescript' }),
      ent('file:src/b.ts', { name: HOSTILE, file_path: 'src/b.ts', description: 'text with ```` four ticks\n``` and three', language: 'typescript' }),
      ent('class:src/a.ts#Foo', { name: 'Foo', kind: 'class', line_start: 4, line_end: 9, visibility: 'public' }),
      ent('external-module:zod', { name: 'zod', kind: 'external-module', file_path: undefined, line_start: undefined }),
    ],
    relationships: [
      rel('c1', 'contains', 'project:demo', 'dir:src', { source_file: undefined, evidence: undefined, line_number: undefined }),
      rel('c2', 'contains', 'dir:src', 'file:src/a.ts', { source_file: undefined, evidence: undefined, line_number: undefined }),
      rel('c3', 'contains', 'dir:src', 'file:src/b.ts', { source_file: undefined, evidence: undefined, line_number: undefined }),
      rel('c4', 'contains', 'file:src/a.ts', 'class:src/a.ts#Foo', { source_file: undefined, evidence: undefined, line_number: undefined }),
      rel('r1', 'imports', 'file:src/a.ts', 'file:src/b.ts', { evidence: 'import { B } from `./b`' }),
      rel('r2', 'type-depends-on', 'file:src/a.ts', 'external-module:zod', { evidence: 'import type { Z } from "zod"', line_number: 1 }),
      rel('r3', 'calls', 'class:src/a.ts#Foo', 'file:src/b.ts', { confidence: 0.6, evidence: 'b()' }),
    ],
    unresolved: [{ id: 'u1', source_entity_id: 'file:src/a.ts', relationship_type: 'imports', target_text: './x', reason: 'module-not-found' }],
  };
}

const note = (rel: string) => readFile(join(out, rel), 'utf8');
async function allNotes(): Promise<Record<string, string>> {
  const res: Record<string, string> = {};
  const walk = async (dir: string, prefix: string) => {
    for (const d of await readdir(dir, { withFileTypes: true })) {
      if (d.name === '.kg-export') continue;
      if (d.isDirectory()) await walk(join(dir, d.name), `${prefix}${d.name}/`);
      else res[`${prefix}${d.name}`] = await readFile(join(dir, d.name), 'utf8');
    }
  };
  await walk(out, '');
  return res;
}
const find = (names: string[], re: RegExp) => names.find((n) => re.test(n))!;

/** Lines outside code fences; throws when a fence is left open. */
function outsideFences(text: string): string[] {
  const kept: string[] = [];
  let open = 0;
  for (const line of text.split('\n')) {
    const m = /^(`{3,})/.exec(line);
    if (open === 0 && m) open = m[1]!.length;
    else if (open > 0 && m && m[1]!.length >= open && line.trim() === m[1]) open = 0;
    else if (open === 0) kept.push(line);
  }
  expect(open).toBe(0);
  return kept;
}
const body = (text: string) => text.split('\n---\n').slice(1).join('\n---\n');
const frontmatter = (text: string) => parse(text.slice(4, text.indexOf('\n---\n', 4)));

describe('obsidian adapter', () => {
  it('writes an index plus one note per project, directory, file and external module', async () => {
    const report = await obsidianAdapter.export(sample(), out);
    expect(report.files).toHaveLength(6);
    expect(report.files.filter((f) => /^files\/(src-a\.ts|x-)[^/]*-[0-9a-f]{8}\.md$/.test(f))).toHaveLength(2);
    expect(report.files.some((f) => /^modules\/zod-[0-9a-f]{8}\.md$/.test(f))).toBe(true);
    expect(report.files.some((f) => /^directories\/src-[0-9a-f]{8}\.md$/.test(f))).toBe(true);
    expect(report.files.some((f) => /^project\/demo-[0-9a-f]{8}\.md$/.test(f))).toBe(true);
    expect(report.files).toContain('index.md');
    expect(report.losses.join('\n')).toMatch(/symbols/i);
    expect(report.losses.join('\n')).toMatch(/unresolved/i);
  });

  it('writes frontmatter that parses back to the entity, even for hostile names', async () => {
    await obsidianAdapter.export(sample(), out);
    const notes = await allNotes();
    const evil = notes[find(Object.keys(notes), /^files\/x-/)]!;
    expect(frontmatter(evil)).toMatchObject({ kg_id: 'file:src/b.ts', kind: 'file', name: HOSTILE, file_path: 'src/b.ts', language: 'typescript', aliases: [HOSTILE] });
    const a = notes[find(Object.keys(notes), /^files\/src-a\.ts/)]!;
    expect(frontmatter(a)).toEqual({ kg_id: 'file:src/a.ts', kind: 'file', name: 'src/a.ts', file_path: 'src/a.ts', language: 'typescript', aliases: ['src/a.ts'], tags: ['kg', 'kg/file'], kg_generated: true });
  });

  it('only links to notes that exist, and hostile text adds no links, headings or fences', async () => {
    await obsidianAdapter.export(sample(), out);
    const notes = await allNotes();
    const names = new Set(Object.keys(notes).map((n) => basename(n, '.md')));
    const linkRe = /(?<!\\)\[\[([^\]|]*)(?:\|[^\]]*)?\]\]/g;
    let links = 0;
    for (const [name, text] of Object.entries(notes)) {
      const lines = outsideFences(body(text)).join('\n');
      for (const m of lines.matchAll(linkRe)) {
        links++;
        expect(names.has(m[1]!), `${name} links to missing note ${m[1]}`).toBe(true);
      }
      expect(lines, name).not.toMatch(/(?<!\\)<%|(?<!\\)\{\{|(?<!\\)!\[\[/);
      // one title, then only section headings we wrote: hostile text never becomes a heading
      const heads = lines.split('\n').filter((l) => l.startsWith('#'));
      expect(heads.filter((h) => !h.startsWith('## ')), name).toHaveLength(1);
      for (const h of heads.filter((h) => h.startsWith('## '))) {
        expect(h, name).toMatch(/^## (Description|Parent|Contains|Declares|Depends on|Depended on by|Summary|Top-level folders|External modules)$/);
      }
    }
    expect(links).toBeGreaterThan(5);
    const evilNote = notes[find(Object.keys(notes), /^files\/x-/)]!;
    const mentions = outsideFences(body(evilNote)).filter((l) => l.includes('fake heading'));
    expect(mentions.every((l) => l.startsWith('# x') && l.includes('\\# fake heading'))).toBe(true);
    expect(mentions.length).toBeGreaterThan(0);
  });

  it('shows value and type-only dependencies separately, with confidence and evidence in a code span', async () => {
    await obsidianAdapter.export(sample(), out);
    const notes = await allNotes();
    const a = body(notes[find(Object.keys(notes), /^files\/src-a\.ts/)]!);
    const importLine = a.split('\n').find((l) => l.includes('`imports`'))!;
    expect(importLine).toMatch(/line 3/);
    expect(importLine).toContain('`` import { B } from `./b` ``');
    const typeLine = a.split('\n').find((l) => l.includes('`type-depends-on`'))!;
    expect(typeLine).toMatch(/zod/);
    expect(typeLine).not.toContain('`imports`');
    const callLine = a.split('\n').find((l) => l.includes('`calls`'))!;
    expect(callLine).toMatch(/Foo/);
    expect(callLine).toMatch(/confidence 0\.6/);
    const b = body(notes[find(Object.keys(notes), /^files\/x-/)]!);
    expect(b).toMatch(/Depended on by/);
  });

  it('fences untrusted descriptions with a fence longer than any backtick run inside', async () => {
    await obsidianAdapter.export(sample(), out);
    const notes = await allNotes();
    const text = body(notes[find(Object.keys(notes), /^files\/x-/)]!);
    expect(text).toContain('`````text\ntext with ```` four ticks\n``` and three\n`````');
  });

  it('is identical across runs and input orders', async () => {
    const g = sample();
    await obsidianAdapter.export(g, out);
    const first = await allNotes();
    await obsidianAdapter.export({ ...g, entities: [...g.entities].reverse(), relationships: [...g.relationships].reverse() }, out);
    expect(await allNotes()).toEqual(first);
  });

  it('leaves a note the user edited alone, reports it, and never touches other files', async () => {
    const g = sample();
    await obsidianAdapter.export(g, out);
    const notes = Object.keys(await allNotes());
    const aName = find(notes, /^files\/src-a\.ts/);
    await writeFile(join(out, aName), 'my own notes');
    await writeFile(join(out, 'mine.md'), 'keep me');
    const removedZod = { ...g, entities: g.entities.filter((e) => e.id !== 'external-module:zod'), relationships: g.relationships.filter((r) => r.id !== 'r2') };
    const report = await obsidianAdapter.export(removedZod, out);
    expect(report.skipped).toContainEqual({ path: aName, reason: 'edited' });
    expect(await note(aName)).toBe('my own notes');
    expect(await note('mine.md')).toBe('keep me');
    expect(report.removed).toHaveLength(1);
    expect(report.removed![0]).toMatch(/^modules\/zod-/);
  });

  it('refuses a graph with a dangling edge or an unknown kind', async () => {
    const g = sample();
    g.relationships.push(rel('r9', 'imports', 'file:src/a.ts', 'file:gone.ts'));
    g.entities.push(ent('weird:1', { kind: 'bogus' as never }));
    expect(obsidianAdapter.validate(g).map((p) => p.code).sort()).toEqual(['bad-kind', 'dangling-edge']);
    const err = await obsidianAdapter.export(g, out).catch((e: unknown) => e);
    expect((err as ExportError).code).toBe('invalid-graph');
  });

  it('reports its format', () => {
    expect(obsidianAdapter.getFormatMetadata()).toEqual({ name: 'obsidian', extension: 'md', mediaType: 'text/markdown' });
    expect(obsidianAdapter.getSupportedFeatures()).toEqual(['directed', 'properties', 'provenance']);
  });
});
