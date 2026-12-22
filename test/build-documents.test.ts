import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGraph, updateGraph } from '../src/build.js';
import { openStore } from '../src/store.js';
import { buildFromFiles } from '../src/core/pipeline.js';
import { extractFile } from '../src/extract/index.js';
import type { ScanFile } from '../src/scan.js';
import { termId } from '../src/ids.js';
import { makeZip } from './support/zip.js';

let base: string;
let root: string;

async function put(rel: string, content: string | Uint8Array): Promise<void> {
  const p = join(root, rel);
  await mkdir(join(p, '..'), { recursive: true });
  await writeFile(p, content);
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-builddoc-'));
  root = join(base, 'demo');
  await mkdir(root);
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const dbOf = () => join(root, '.kg', 'graph.db');
async function fileIds(): Promise<string[]> {
  const s = await openStore(dbOf());
  try {
    return (await s.entities({ kind: 'file' })).map((e) => e.id).sort();
  } finally {
    await s.close();
  }
}

const file = (path: string, language: string, content: string, notes?: string[]): ScanFile => ({
  path,
  language,
  content,
  hash: 'h'.repeat(64),
  size: content.length,
  ...(notes ? { notes } : {}),
});

describe('extractFile with documents', () => {
  it('extracts text files as documents, and markdown only when documents are on', () => {
    const txt = extractFile(file('a.txt', 'text', 'Hello.\n'));
    expect(txt.entities[0]).toMatchObject({ id: 'file:a.txt', kind: 'file', language: 'text' });
    const md = file('a.md', 'markdown', '# Title\n\nSome words.\n');
    // Off: the markdown path is unchanged, so the default build cannot change.
    expect(extractFile(md).entities.map((e) => e.kind)).toEqual(['file', 'section']);
    expect(extractFile(md, { documents: true }).entities.map((e) => e.kind)).toEqual(['file', 'section']);
  });

  it('copies the reader notes onto the file entity', () => {
    const e = extractFile(file('empty.txt', 'text', '', ['no text found']));
    expect(e.entities[0]!.metadata.notes).toEqual(['no text found']);
  });

  it('adds term mentions to markdown only when documents are on', () => {
    const text = '# Notes\n\nAda Lovelace met Charles Babbage.\n\nAda Lovelace wrote to Charles Babbage.\n';
    const md = file('n.md', 'markdown', text);
    expect(extractFile(md).refs.some((r) => r.type === 'mentions')).toBe(false);
    expect(extractFile(md, { documents: true }).refs.some((r) => r.type === 'mentions')).toBe(true);
  });
});

describe('buildFromFiles with documents', () => {
  it('builds a graph of a text document without touching the disk', () => {
    const r = buildFromFiles([file('a.txt', 'text', 'Hello world.\n')], { projectName: 'demo', documents: true });
    expect(r.graph.entities.some((e) => e.id === 'file:a.txt')).toBe(true);
    expect(r.problems.filter((p) => p.severity === 'error')).toEqual([]);
  });
});

describe('buildGraph with documents', () => {
  it('leaves documents out by default and reads them when asked', async () => {
    await put('notes.txt', 'Plain notes about a project.\n');
    await put('README.md', '# Readme\n');
    await buildGraph({ root });
    expect(await fileIds()).toEqual(['file:README.md']);
    const report = await buildGraph({ root, documents: true });
    expect(await fileIds()).toEqual(['file:README.md', 'file:notes.txt']);
    expect(report.filesChanged).toBeGreaterThanOrEqual(1);
  });

  it('does nothing on an unchanged folder, and re-extracts markdown when the flag is switched on', async () => {
    await put('README.md', '# Readme\n\nAda Lovelace.\n');
    await updateGraph({ root });
    // Markdown is unchanged on disk, but with documents on it is read differently, so it must be extracted again.
    expect((await updateGraph({ root, documents: true })).filesChanged).toBe(1);
    expect((await updateGraph({ root, documents: true })).filesChanged).toBe(0);
    expect((await updateGraph({ root })).filesChanged).toBe(1);
  });

  it('stores one term for a name two documents share, with a mention from each', async () => {
    const t = 'Ada Lovelace met Charles Babbage.\n\nAda Lovelace wrote to Charles Babbage.\n';
    await put('a.txt', t);
    await put('b.txt', t);
    await buildGraph({ root, documents: true });
    const s = await openStore(dbOf());
    try {
      expect((await s.entities({ kind: 'term' })).map((e) => e.name).sort()).toEqual(['Ada Lovelace', 'Charles Babbage']);
      const m = (await s.relationships()).filter((r) => r.relationship_type === 'mentions' && r.target_entity_id === termId('ada lovelace'));
      expect(m.map((r) => r.source_entity_id).sort()).toEqual(['file:a.txt', 'file:b.txt']);
    } finally {
      await s.close();
    }
  });

  it('skips a corrupt document with a reason and keeps building', async () => {
    await put('bad.docx', makeZip([{ name: 'readme', data: new TextEncoder().encode('x') }]));
    await put('ok.txt', 'Fine.\n');
    const report = await buildGraph({ root, documents: true });
    expect(report.skipped).toContainEqual({ path: 'bad.docx', reason: 'corrupt' });
    expect(await fileIds()).toEqual(['file:ok.txt']);
  });

  it('records an empty text file with a note instead of dropping it', async () => {
    await put('empty.txt', '');
    await buildGraph({ root, documents: true });
    const s = await openStore(dbOf());
    try {
      const e = (await s.entities({ kind: 'file' })).find((x) => x.id === 'file:empty.txt');
      expect(e?.metadata.notes).toEqual(['no text found']);
    } finally {
      await s.close();
    }
  });
});
