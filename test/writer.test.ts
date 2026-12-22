import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openWriter, makeSlugger, ExportError, MANIFEST } from '../src/export/writer.js';

let base: string;
let out: string;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-writer-'));
  out = join(base, 'out');
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const exists = (p: string) => stat(p).then(() => true, () => false);
const manifestOf = async () => JSON.parse(await readFile(join(out, MANIFEST), 'utf8')) as { files: Record<string, string> };
const codeOf = async (p: Promise<unknown>) => ((await p.catch((e: unknown) => e)) as ExportError).code;

describe('makeSlugger', () => {
  const hostile = ['../../etc/passwd', 'CON', 'con.txt', 'a:b*c?"<>|', 'x'.repeat(500), '', '   ', 'trailing. ', '日本語.ts', 'file:src/a.ts#Foo', '.hidden', 'NUL', 'COM1', 'lpt9.log'];

  it('turns hostile names into safe, short file names', () => {
    const slug = makeSlugger();
    for (const name of hostile) {
      const s = slug(name);
      expect(s, name).toMatch(SAFE);
      expect(s.length, name).toBeLessThanOrEqual(80);
      expect(s, name).not.toMatch(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i);
      expect(s.endsWith('.')).toBe(false);
    }
  });

  it('is stable, and names that differ only by case stay different', () => {
    const a = makeSlugger(), b = makeSlugger();
    expect(a('src/Foo.ts')).toBe(b('src/Foo.ts'));
    expect(a('src/Foo.ts')).toBe(a('src/Foo.ts'));
    const lower = new Set(['src/Foo.ts', 'src/foo.ts', 'SRC/FOO.TS'].map((n) => a(n).toLowerCase()));
    expect(lower.size).toBe(3);
  });
});

describe('openWriter', () => {
  it('writes files, records content hashes and leaves no temp files', async () => {
    const w = await openWriter(out);
    await w.write('graph.json', 'hello');
    await w.write('notes/a.md', 'x');
    const summary = await w.finish();
    expect(summary.written).toEqual(['graph.json', 'notes/a.md']);
    expect((await manifestOf()).files['graph.json']).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
    expect(await readFile(join(out, 'notes/a.md'), 'utf8')).toBe('x');
    expect((await readdir(out)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect((await readdir(join(out, 'notes'))).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it.each(['../x', '/abs', 'a/../../x', 'C:\\x', 'C:/x', 'a\\b', '', 'a//b', 'CON', 'a/nul.txt', 'x.', '.kg-export', 'a/.kg-export', 'naïve.md', './a', 'a/./b'])(
    'refuses the path %j',
    async (rel) => {
      const w = await openWriter(out);
      expect(await codeOf(w.write(rel, 'x'))).toBe('bad-path');
      await w.finish();
      expect(await exists(join(base, 'x'))).toBe(false);
    },
  );

  it('refuses to write through a linked folder', async () => {
    const elsewhere = join(base, 'elsewhere');
    await mkdir(elsewhere);
    await mkdir(out);
    const w = await openWriter(out);
    await symlink(elsewhere, join(out, 'link'), 'junction');
    expect(await codeOf(w.write('link/a.md', 'x'))).toBe('symlink');
    expect(await readdir(elsewhere)).toEqual([]);
  });

  it('refuses a non-empty folder with no manifest unless forced, and never touches the files in it', async () => {
    await mkdir(out);
    await writeFile(join(out, 'mine.md'), 'keep');
    expect(await codeOf(openWriter(out))).toBe('not-empty');
    const w = await openWriter(out, { force: true });
    await w.write('mine.md', 'overwrite?');
    await w.write('new.md', 'ok');
    const summary = await w.finish();
    expect(await readFile(join(out, 'mine.md'), 'utf8')).toBe('keep');
    expect(summary.skipped).toEqual([{ path: 'mine.md', reason: 'exists' }]);
    expect(summary.written).toEqual(['new.md']);
    expect(Object.keys((await manifestOf()).files)).toEqual(['new.md']);
  });

  it('skips a generated file the user edited, overwrites an untouched one, and reports it', async () => {
    let w = await openWriter(out);
    await w.write('a.md', 'v1');
    await w.write('b.md', 'v1');
    await w.finish();
    await writeFile(join(out, 'a.md'), 'my edit');
    w = await openWriter(out);
    await w.write('a.md', 'v2');
    await w.write('b.md', 'v2');
    const summary = await w.finish();
    expect(await readFile(join(out, 'a.md'), 'utf8')).toBe('my edit');
    expect(await readFile(join(out, 'b.md'), 'utf8')).toBe('v2');
    expect(summary.skipped).toEqual([{ path: 'a.md', reason: 'edited' }]);
    // still managed, with the hash of what we last wrote, so a later run can tell it is still edited
    expect((await manifestOf()).files['a.md']).toBe('3bfc269594ef649228e9a74bab00f042efc91d5acc6fbee31a382e80d42388fe'); // sha256 of 'v1'
  });

  it('removes stale generated files only, and keeps an edited one', async () => {
    let w = await openWriter(out);
    await w.write('a.md', 'v1');
    await w.write('b.md', 'v1');
    await w.write('c.md', 'v1');
    await w.finish();
    await writeFile(join(out, 'c.md'), 'edited');
    await writeFile(join(out, 'unrelated.md'), 'mine');
    w = await openWriter(out);
    await w.write('a.md', 'v2');
    const summary = await w.finish();
    expect(summary.removed).toEqual(['b.md']);
    expect(await exists(join(out, 'b.md'))).toBe(false);
    expect(await exists(join(out, 'c.md'))).toBe(true);
    expect(await exists(join(out, 'unrelated.md'))).toBe(true);
    expect(summary.skipped).toContainEqual({ path: 'c.md', reason: 'edited' });
  });

  it('refuses two paths that differ only by case', async () => {
    const w = await openWriter(out);
    await w.write('Foo.md', 'a');
    expect(await codeOf(w.write('foo.md', 'b'))).toBe('duplicate');
  });

  it('refuses a manifest it cannot trust', async () => {
    await mkdir(out);
    await writeFile(join(out, MANIFEST), JSON.stringify({ kind: 'kg-export', version: 1, files: { '../evil': 'x' } }));
    expect(await codeOf(openWriter(out))).toBe('bad-manifest');
    await writeFile(join(out, MANIFEST), 'not json');
    expect(await codeOf(openWriter(out))).toBe('bad-manifest');
  });
});
