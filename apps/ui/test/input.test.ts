import { describe, expect, it } from 'vitest';
import type { PdfJs } from '../../../src/core/index.js';
import { makeDocx } from '../../../test/support/zip.js';
import { InputError, readInputs, stripCommonRoot, type InputFile } from '../src/lib/input.js';

const enc = new TextEncoder();
const file = (path: string, content: string | Uint8Array, size?: number): InputFile => {
  const bytes = typeof content === 'string' ? enc.encode(content) : content;
  return { path, size: size ?? bytes.length, read: async () => bytes };
};
const para = (t: string) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`;
function fakePdf(text: string): PdfJs {
  return {
    getDocument: () => ({
      promise: Promise.resolve({
        numPages: 1,
        getPage: async () => ({ getTextContent: async () => ({ items: [{ str: text, width: 50, height: 12, transform: [12, 0, 0, 12, 72, 700] }] }) }),
      }),
      destroy: () => undefined,
    }),
  };
}

describe('readInputs', () => {
  it('reads text, markdown, word, pdf and code into scan files', async () => {
    const r = await readInputs(
      [
        file('notes.txt', 'Ada Lovelace met Charles Babbage.\n'),
        file('readme.md', '# Title\n\nBody text here.\n'),
        file('report.docx', makeDocx(para('Grace Hopper wrote a compiler.'))),
        file('paper.pdf', new Uint8Array([0x25, 0x50, 0x44, 0x46])),
        file('src/a.ts', 'export const a = 1;\n'),
        file('data/c.json', '{"a":1}'),
      ],
      { pdfjs: fakePdf('Alan Turing and Kurt Godel') },
    );
    expect(r.skipped).toEqual([]);
    const by = Object.fromEntries(r.files.map((f) => [f.path, f]));
    expect(Object.keys(by).sort()).toEqual(['data/c.json', 'notes.txt', 'paper.pdf', 'readme.md', 'report.docx', 'src/a.ts']);
    expect(by['notes.txt']!.language).toBe('text');
    expect(by['report.docx']!.language).toBe('docx');
    expect(by['report.docx']!.content).toContain('Grace Hopper wrote a compiler.');
    expect(by['paper.pdf']!.content).toContain('Alan Turing');
    expect(by['readme.md']!.language).toBe('markdown');
    expect(by['src/a.ts']!.language).toBe('typescript');
    expect(by['src/a.ts']!.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(by['src/a.ts']!.size).toBe(20);
  });

  it('skips ignored folders, unknown types and code the browser cannot parse yet, each with a reason', async () => {
    const r = await readInputs([
      file('node_modules/x/index.js', 'x'),
      file('a/.git/config', 'x'),
      file('dist/out.js', 'x'),
      file('photo.png', 'x'),
      file('tool.py', 'print(1)'),
      file('main.go', 'package main'),
      file('keep.txt', 'Some text here.\n'),
    ]);
    expect(r.files.map((f) => f.path)).toEqual(['keep.txt']);
    const reason = Object.fromEntries(r.skipped.map((s) => [s.path, s.reason]));
    expect(reason['node_modules/x/index.js']).toMatch(/ignored folder/);
    expect(reason['a/.git/config']).toMatch(/ignored folder/);
    expect(reason['dist/out.js']).toMatch(/ignored folder/);
    expect(reason['photo.png']).toMatch(/not a supported/);
    expect(reason['tool.py']).toMatch(/not supported in the browser/);
    expect(reason['main.go']).toMatch(/not supported in the browser/);
  });

  it('skips a code file over the size cap without reading it, and a binary file with a NUL byte', async () => {
    let read = false;
    const big: InputFile = { path: 'big.ts', size: 2_000_000, read: async () => ((read = true), new Uint8Array(1)) };
    const bin = file('b.json', new Uint8Array([123, 0, 0, 125]));
    const r = await readInputs([big, bin]);
    expect(read).toBe(false);
    expect(r.files).toEqual([]);
    expect(r.skipped.find((s) => s.path === 'big.ts')!.reason).toMatch(/too large/);
    expect(r.skipped.find((s) => s.path === 'b.json')!.reason).toMatch(/binary/);
  });

  it('lists a corrupt word file and a pdf without a reader with a reason, and still reads the rest', async () => {
    const r = await readInputs([file('bad.docx', 'not a zip at all'), file('p.pdf', new Uint8Array([0x25])), file('ok.txt', 'Fine text here.\n')]);
    expect(r.files.map((f) => f.path)).toEqual(['ok.txt']);
    const reason = Object.fromEntries(r.skipped.map((s) => [s.path, s.reason]));
    expect(reason['bad.docx']).toMatch(/corrupt|not a valid/i);
    expect(reason['p.pdf']).toMatch(/PDF reader/i);
  });

  it('keeps a scanned pdf as a file with its note', async () => {
    const r = await readInputs([file('scan.pdf', new Uint8Array([0x25]))], { pdfjs: fakePdf('') });
    expect(r.files).toHaveLength(1);
    expect(r.files[0]!.notes!.join(' ')).toMatch(/scanned PDF/);
  });

  it('keeps one entry for a path that appears twice and says so', async () => {
    const r = await readInputs([file('a.txt', 'First version here.\n'), file('a.txt', 'Second version.\n'), file('.\\sub\\b.txt', 'Windows style path.\n')]);
    expect(r.files.map((f) => f.path)).toEqual(['a.txt', 'sub/b.txt']);
    expect(r.files[0]!.content).toContain('First version');
    expect(r.notes.join(' ')).toMatch(/a\.txt.*twice|twice.*a\.txt/);
  });

  it('refuses a path that climbs out of the folder', async () => {
    const r = await readInputs([file('../secret.txt', 'x'), file('a/../../b.txt', 'x'), file('/abs.txt', 'rooted\n')]);
    expect(r.files.map((f) => f.path)).toEqual(['abs.txt']);
    expect(r.skipped.map((s) => s.reason)).toEqual(['unsafe path', 'unsafe path']);
  });

  it('keeps a hostile file name as plain text', async () => {
    const name = '<img src=x onerror=alert(1)>.md';
    const r = await readInputs([file(name, '# Hello\n\nSome words.\n')]);
    expect(r.files[0]!.path).toBe(name);
  });

  it('stops with a message when there are more files than the limit, before reading any', async () => {
    let reads = 0;
    const many = Array.from({ length: 6 }, (_, i): InputFile => ({ path: `f${i}.txt`, size: 5, read: async () => ((reads += 1), enc.encode('hello')) }));
    await expect(readInputs(many, { limits: { maxFiles: 5 } })).rejects.toThrowError(InputError);
    await expect(readInputs(many, { limits: { maxFiles: 5 } })).rejects.toThrowError(/6 files.*5/);
    expect(reads).toBe(0);
  });

  it('stops when the total size is over the limit, and does not count skipped files', async () => {
    const a = [file('a.txt', 'x', 60), file('b.txt', 'x', 60)];
    await expect(readInputs(a, { limits: { maxTotalBytes: 100 } })).rejects.toThrowError(/total/);
    const ok = await readInputs([file('a.txt', 'abc', 60), file('node_modules/z.js', 'x', 5000)], { limits: { maxTotalBytes: 100 } });
    expect(ok.files).toHaveLength(1);
  });

  it('reports progress per file and stops when cancelled', async () => {
    const seen: string[] = [];
    await readInputs([file('a.txt', 'Words here.\n'), file('b.txt', 'More words.\n')], { onProgress: (done, total, path) => seen.push(`${done}/${total} ${path}`) });
    expect(seen).toEqual(['1/2 a.txt', '2/2 b.txt']);
    const ctl = new AbortController();
    ctl.abort();
    await expect(readInputs([file('a.txt', 'x')], { signal: ctl.signal })).rejects.toThrowError(/cancel/i);
  });

  it('gives nothing for an empty selection', async () => {
    expect(await readInputs([])).toEqual({ files: [], skipped: [], notes: [] });
  });
});

describe('stripCommonRoot', () => {
  const f = (p: string) => file(p, 'x');
  it('removes the folder name every path starts with, as a folder picker adds it', () => {
    expect(stripCommonRoot([f('demo/a.txt'), f('demo/src/b.ts')]).map((x) => x.path)).toEqual(['a.txt', 'src/b.ts']);
  });
  it('leaves paths alone when they do not share one first folder, or when a file sits at the top', () => {
    expect(stripCommonRoot([f('a.txt'), f('demo/b.ts')]).map((x) => x.path)).toEqual(['a.txt', 'demo/b.ts']);
    expect(stripCommonRoot([f('demo/a.txt'), f('other/b.ts')]).map((x) => x.path)).toEqual(['demo/a.txt', 'other/b.ts']);
    expect(stripCommonRoot([f('only.txt')]).map((x) => x.path)).toEqual(['only.txt']);
  });
  it('keeps the read function working', async () => {
    const [x] = stripCommonRoot([file('demo/a.txt', 'hi'), file('demo/b.txt', 'yo')]);
    expect(new TextDecoder().decode(await x!.read())).toBe('hi');
  });

  it('does not read files that look like secrets and says why', async () => {
    let read = 0;
    const secret = (path: string): InputFile => ({ path, size: 10, read: async () => (read++, enc.encode('x=1')) });
    const r = await readInputs([secret('app/.env'), secret('app/server.pem'), secret('app/secrets/a.txt'), file('app/notes.txt', 'hello')]);
    expect(read).toBe(0);
    expect(r.files.map((f) => f.path)).toEqual(['app/notes.txt']);
    expect(r.skipped.map((s) => s.path).sort()).toEqual(['app/.env', 'app/secrets/a.txt', 'app/server.pem']);
    expect(r.skipped.every((s) => /secret/.test(s.reason))).toBe(true);
  });
});
