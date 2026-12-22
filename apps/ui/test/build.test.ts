import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildGraph } from '../../../src/build.js';
import { loadPdfJs } from '../../../src/core/documents/pdf-node.js';
import { makePdf } from '../../../test/support/pdf.js';
import { makeDocx } from '../../../test/support/zip.js';
import { InputError, type InputFile } from '../src/lib/input.js';
import { buildFromScanFiles, collectFiles } from '../src/lib/build.js';

const enc = new TextEncoder();
const para = (t: string) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`;

const FIXTURE: Record<string, string | Uint8Array> = {
  'notes.txt': 'Ada Lovelace met Charles Babbage in London.\n\nAda Lovelace wrote about the Analytical Engine.\n\nCharles Babbage built the Analytical Engine.\n',
  'docs/readme.md': '# Studies\n\nGrace Hopper wrote the first compiler. Grace Hopper again.\n\n## More\n\nCharles Babbage is mentioned here too.\n',
  'report.docx': makeDocx(para('Ada Lovelace and Charles Babbage worked together.') + para('Ada Lovelace published notes.')),
  'paper.pdf': makePdf([[{ text: 'Alan Turing and Kurt Godel met at Princeton.', size: 12, y: 700 }, { text: 'Alan Turing wrote a famous paper.', size: 12, y: 680 }]]),
  'src/a.ts': "import { b } from './b';\nexport function a(): number { return b() + 1; }\n",
  'src/b.ts': 'export function b(): number { return 1; }\n',
  'package.json': '{"name":"fixture-app"}',
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kg-ui-'));
  for (const [rel, body] of Object.entries(FIXTURE)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), body);
  }
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const inputs = (): InputFile[] =>
  Object.entries(FIXTURE).map(([path, body]) => {
    const bytes = typeof body === 'string' ? enc.encode(body) : body;
    return { path, size: bytes.length, read: async () => bytes };
  });

describe('the page builds the same graph as kg build --documents', () => {
  it('has equal entity, relationship and unresolved counts on the same files', async () => {
    const report = await buildGraph({ root: dir, dbPath: join(dir, '.kg', 'graph.db'), documents: true });
    const read = await collectFiles(inputs(), undefined, { pdfjs: () => loadPdfJs() });
    expect(read.skipped).toEqual([]);
    const built = buildFromScanFiles(read.files, 'fixture');
    expect(built.graph.entities.length).toBe(report.entities);
    expect(built.graph.relationships.length).toBe(report.relationships);
    expect(built.graph.unresolved.length).toBe(report.unresolved);
    expect(built.graph.entities.length).toBeGreaterThan(20);
    expect(built.graph.entities.map((e) => e.name)).toContain('Ada Lovelace');
    expect(built.graph.entities.some((e) => e.kind === 'term')).toBe(true);
    expect(built.graph.relationships.some((r) => r.relationship_type === 'imports')).toBe(true);
  });
});

describe('collectFiles', () => {
  it('adds pasted text as pasted-text.txt, and it replaces a file of that name', async () => {
    const a = await collectFiles([], 'Grace Hopper wrote a compiler.\n\nGrace Hopper again.\n');
    expect(a.files.map((f) => f.path)).toEqual(['pasted-text.txt']);
    const b = await collectFiles([{ path: 'pasted-text.txt', size: 3, read: async () => enc.encode('old') }], 'New words here.\n');
    expect(b.files).toHaveLength(1);
    expect(b.files[0]!.content).toContain('New words here.');
  });

  it('says so when there is nothing to read, or the paste is only whitespace', async () => {
    await expect(collectFiles([], undefined)).rejects.toThrowError(InputError);
    await expect(collectFiles([], undefined)).rejects.toThrowError(/Nothing to read/);
    await expect(collectFiles([], '  \n\t ')).rejects.toThrowError(/pasted text is empty/);
  });

  it('says so when every file was skipped, and lists them', async () => {
    await expect(collectFiles([{ path: 'pic.png', size: 1, read: async () => new Uint8Array(1) }], undefined)).rejects.toThrowError(/None of the 1 picked file/);
  });

  it('builds a graph from a corrupt word file plus a good text file, listing the corrupt one', async () => {
    const r = await collectFiles(
      [
      { path: 'bad.docx', size: 5, read: async () => enc.encode('nope!') },
      { path: 'ok.txt', size: 40, read: async () => enc.encode('Ada Lovelace met Charles Babbage.\n\nAda Lovelace wrote.\n') },
      ],
      undefined,
    );
    expect(r.skipped.map((s) => s.path)).toEqual(['bad.docx']);
    const built = buildFromScanFiles(r.files, 'x');
    expect(built.graph.entities.length).toBeGreaterThan(0);
  });
});
