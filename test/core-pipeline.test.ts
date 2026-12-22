import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildGraph } from '../src/build.js';
import { buildFromFiles, projectNameOf } from '../src/core/pipeline.js';
import { sha256Hex } from '../src/core/sha256.js';
import type { ScanFile } from '../src/scan.js';
import { openStore } from '../src/store.js';

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'demo-app', dependencies: { zod: '^4.0.0' } }),
  'src/a.ts': "import { b } from './b.js';\nimport { z } from 'zod';\nimport fs from 'node:fs';\nexport function a() { return b() + String(z) + String(fs); }\n",
  'src/b.ts': 'export function b(): number { return 1; }\nexport class K { m(): number { return b(); } }\n',
  'src/c.ts': "import './missing.js';\nexport const c = 1;\n",
  'README.md': '# Demo\n\n## Usage\n\ntext\n',
  'config.yaml': 'name: demo\nitems:\n  - a\n',
  'data.json': '{"k": 1}',
};
const LANGUAGE: Record<string, string> = { ts: 'typescript', md: 'markdown', yaml: 'yaml', json: 'json' };

const scanFiles = (): ScanFile[] =>
  Object.entries(FILES).map(([path, content]) => ({
    path,
    content,
    hash: sha256Hex(content),
    size: Buffer.byteLength(content),
    language: LANGUAGE[path.slice(path.lastIndexOf('.') + 1)]!,
  }));

const byId = <T extends { id: string }>(xs: T[]): T[] => [...xs].sort((a, b) => (a.id < b.id ? -1 : 1));

let base: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-core-'));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('buildFromFiles', () => {
  it('gives the same graph as a build from disk', async () => {
    const root = join(base, 'demo-app');
    for (const [rel, content] of Object.entries(FILES)) {
      await mkdir(dirname(join(root, rel)), { recursive: true });
      await writeFile(join(root, rel), content);
    }
    await buildGraph({ root });
    const store = await openStore(join(root, '.kg', 'graph.db'));
    const stored = { entities: await store.entities(), relationships: await store.relationships(), unresolved: await store.unresolved() };
    await store.close();

    const { graph, problems } = buildFromFiles(scanFiles(), { projectName: 'fallback' });

    expect(problems.filter((p) => p.severity === 'error')).toEqual([]);
    expect(byId(graph.entities)).toEqual(byId(stored.entities));
    expect(byId(graph.relationships)).toEqual(byId(stored.relationships));
    expect(byId(graph.unresolved)).toEqual(byId(stored.unresolved));
  });

  it('is deterministic whatever order the files arrive in', () => {
    const forward = buildFromFiles(scanFiles(), { projectName: 'p' }).graph;
    const backward = buildFromFiles(scanFiles().reverse(), { projectName: 'p' }).graph;
    expect(byId(backward.entities)).toEqual(byId(forward.entities));
    expect(byId(backward.relationships)).toEqual(byId(forward.relationships));
  });

  it('reports a file no extractor handles and still builds the rest', () => {
    const files = scanFiles();
    files.push({ path: 'legacy.cob', content: 'IDENTIFICATION DIVISION.', hash: sha256Hex('x'), size: 24, language: 'cobol' });
    const { graph, errors } = buildFromFiles(files, { projectName: 'p' });
    expect(errors).toEqual([{ severity: 'warning', code: 'extract-failed', message: 'no extractor for cobol', path: 'legacy.cob' }]);
    expect(graph.entities.some((e) => e.file_path === 'src/a.ts')).toBe(true);
  });
});

describe('projectNameOf', () => {
  it('prefers the package name, then the fallback', () => {
    expect(projectNameOf('{"name":"  my-pkg "}', 'folder')).toBe('my-pkg');
    expect(projectNameOf('{"name":""}', 'folder')).toBe('folder');
    expect(projectNameOf('not json', 'folder')).toBe('folder');
    expect(projectNameOf(undefined, '')).toBe('project');
  });
});
