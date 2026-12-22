import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, rename, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGraph, updateGraph, BuildError } from '../src/build.js';
import { openStore } from '../src/store.js';

let base: string;
let root: string;

async function put(rel: string, content: string, dir = root): Promise<void> {
  const p = join(dir, rel);
  await mkdir(join(p, '..'), { recursive: true });
  await writeFile(p, content);
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-build-'));
  root = join(base, 'demo');
  await mkdir(root);
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const dbOf = (dir = root) => join(dir, '.kg', 'graph.db');

async function dump(dbPath: string) {
  const s = await openStore(dbPath);
  try {
    return {
      entities: await s.entities(),
      relationships: await s.relationships(),
      unresolved: await s.unresolved(),
    };
  } finally {
    await s.close();
  }
}

async function seed(dir = root): Promise<void> {
  await put('package.json', '{"name":"demo","dependencies":{"left-pad":"1.0.0"}}', dir);
  await put('src/a.ts', "import { type User, UserService } from './b';\nexport class App extends UserService { run(u: User) {} }\n", dir);
  await put('src/b.ts', 'export interface User { id: string }\nexport class UserService {}\n', dir);
  await put('README.md', 'See [a](src/a.ts) and `src/b.ts`.\n', dir);
}

describe('buildGraph', () => {
  it('builds a graph from a small repo and stores it', async () => {
    await seed();
    const report = await buildGraph({ root });
    expect(report.projectName).toBe('demo');
    expect(report.filesScanned).toBe(4);
    expect(report.filesChanged).toBe(4);
    const g = await dump(dbOf());
    const types = g.relationships.filter((r) => r.source_entity_id === 'file:src/a.ts' && r.target_entity_id === 'file:src/b.ts').map((r) => r.relationship_type).sort();
    // one value import (UserService) and one type-only import (User): never merged
    expect(types).toEqual(['imports', 'type-depends-on']);
    expect(report.entities).toBe(g.entities.length);
    expect(report.relationships).toBe(g.relationships.length);
  });

  it('gives identical output when run twice', async () => {
    await seed();
    await buildGraph({ root });
    const first = await dump(dbOf());
    await buildGraph({ root });
    expect(await dump(dbOf())).toEqual(first);
  });

  it('gives identical output for the same repo built in a different folder', async () => {
    await seed();
    await buildGraph({ root });
    const first = await dump(dbOf());
    const root2 = join(base, 'copy', 'demo');
    await seed(root2);
    await buildGraph({ root: root2 });
    expect(await dump(dbOf(root2))).toEqual(first);
  });

  it('builds an empty repo with just the project entity', async () => {
    const report = await buildGraph({ root });
    expect(report.filesScanned).toBe(0);
    expect(report.entities).toBe(1);
    expect(report.relationships).toBe(0);
    expect((await dump(dbOf())).entities[0]!.id).toBe('project:demo');
  });
});

describe('updateGraph', () => {
  it('re-extracts only the changed file and equals a full rebuild', async () => {
    await seed();
    await buildGraph({ root });
    await put('src/b.ts', 'export interface User { id: string; name: string }\nexport class UserService { list() {} }\n');
    const report = await updateGraph({ root });
    expect(report.filesChanged).toBe(1);
    const incremental = await dump(dbOf());
    await rm(join(root, '.kg'), { recursive: true });
    await buildGraph({ root });
    expect(await dump(dbOf())).toEqual(incremental);
  });

  it('changes nothing when nothing changed', async () => {
    await seed();
    await buildGraph({ root });
    const before = await dump(dbOf());
    const report = await updateGraph({ root });
    expect(report.filesChanged).toBe(0);
    expect(await dump(dbOf())).toEqual(before);
  });

  it('removes a deleted file and the edges into it', async () => {
    await seed();
    await buildGraph({ root });
    await rm(join(root, 'src/b.ts'));
    const report = await updateGraph({ root });
    expect(report.filesDeleted).toBe(1);
    const g = await dump(dbOf());
    expect(g.entities.some((e) => e.file_path === 'src/b.ts')).toBe(false);
    expect(g.relationships.some((r) => r.target_entity_id === 'file:src/b.ts')).toBe(false);
    // the import now points at nothing and is reported, not invented
    expect(g.unresolved.some((u) => u.target_text === './b')).toBe(true);
  });

  it('treats an identical file at a new path as a move and keeps an alias for the old id', async () => {
    await seed();
    await buildGraph({ root });
    await mkdir(join(root, 'lib'));
    await rename(join(root, 'src/b.ts'), join(root, 'lib/b.ts'));
    const report = await updateGraph({ root });
    expect(report.filesMoved).toBe(1);
    expect(report.filesDeleted).toBe(0);
    const s = await openStore(dbOf());
    try {
      const aliases = await s.aliases();
      expect(aliases['file:src/b.ts']).toBe('file:lib/b.ts');
      expect(aliases['class:src/b.ts#UserService']).toBe('class:lib/b.ts#UserService');
    } finally {
      await s.close();
    }
  });

  it('follows a chain of moves to the latest id', async () => {
    await seed();
    await buildGraph({ root });
    await mkdir(join(root, 'lib'));
    await rename(join(root, 'src/b.ts'), join(root, 'lib/b.ts'));
    await updateGraph({ root });
    await mkdir(join(root, 'core'));
    await rename(join(root, 'lib/b.ts'), join(root, 'core/b.ts'));
    await updateGraph({ root });
    const s = await openStore(dbOf());
    try {
      const aliases = await s.aliases();
      expect(aliases['file:src/b.ts']).toBe('file:core/b.ts');
      expect(aliases['file:lib/b.ts']).toBe('file:core/b.ts');
    } finally {
      await s.close();
    }
  });
});

describe('safety', () => {
  const secret = ['ghp', '_', 'A1b2C3d4'.repeat(5)].join('');

  it('never opens .env and never stores a planted secret', async () => {
    await seed();
    await put('.env', `TOKEN=${secret}\n`);
    await put('src/c.ts', `// ${secret}\nexport const note = "${secret}";\n`);
    const opened: string[] = [];
    const report = await buildGraph({ root, onOpen: (p) => opened.push(p) });
    expect(opened).not.toContain('.env');
    expect(report.skipped).toContainEqual({ path: '.env', reason: 'secret-deny-list' });
    for (const name of await readdir(join(root, '.kg'))) {
      const bytes = (await readFile(join(root, '.kg', name))).toString('latin1');
      expect(bytes.includes(secret)).toBe(false);
    }
  });

  it('records a denied file without content and drops it when it disappears', async () => {
    await put('.env', 'A=1\n');
    await buildGraph({ root });
    let s = await openStore(dbOf());
    expect(await s.getFile('.env')).toMatchObject({ skipped: 'secret-deny-list', size: 0 });
    await s.close();
    await rm(join(root, '.env'));
    await updateGraph({ root });
    s = await openStore(dbOf());
    expect(await s.getFile('.env')).toBeUndefined();
    await s.close();
  });

  it('keeps the old graph when the run crashes before it is committed', async () => {
    await seed();
    await buildGraph({ root });
    const before = await dump(dbOf());
    await put('src/b.ts', 'export class Other {}\n');
    await expect(
      updateGraph({
        root,
        onPhase: (p) => {
          if (p === 'resolved') throw new Error('boom');
        },
      }),
    ).rejects.toThrow('boom');
    expect(await dump(dbOf())).toEqual(before);
    // the lock was released, so the next run works and sees the edit
    const report = await updateGraph({ root });
    expect(report.filesChanged).toBe(1);
  });

  it('refuses to run while another live run holds the lock', async () => {
    await seed();
    await mkdir(join(root, '.kg'), { recursive: true });
    await writeFile(join(root, '.kg', 'lock'), JSON.stringify({ pid: process.pid, at: Date.now() }));
    const err = await buildGraph({ root }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BuildError);
    expect((err as BuildError).code).toBe('locked');
  });

  it('takes over a lock left by a dead process', async () => {
    await seed();
    await mkdir(join(root, '.kg'), { recursive: true });
    await writeFile(join(root, '.kg', 'lock'), JSON.stringify({ pid: 2_000_000_000, at: Date.now() }));
    const report = await buildGraph({ root });
    expect(report.filesScanned).toBe(4);
  });

  it('builds past a malformed file and records its syntax errors', async () => {
    await seed();
    await put('bad.json', '{ "a": ');
    const report = await buildGraph({ root });
    expect(report.filesScanned).toBe(5);
    const bad = (await dump(dbOf())).entities.find((e) => e.id === 'file:bad.json');
    expect(bad!.metadata.syntaxErrors).toBeGreaterThan(0);
  });

  it('refuses a project folder that does not exist and creates nothing there', async () => {
    const missing = join(base, 'typo');
    await expect(buildGraph({ root: missing })).rejects.toThrow(/does not exist/);
    await expect(readdir(missing)).rejects.toThrow();
  });
});
