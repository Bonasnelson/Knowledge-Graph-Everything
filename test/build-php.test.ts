import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGraph, updateGraph } from '../src/build.js';
import { openStore } from '../src/store.js';

let base: string;
let root: string;

async function put(rel: string, content: string): Promise<void> {
  const p = join(root, rel);
  await mkdir(join(p, '..'), { recursive: true });
  await writeFile(p, content);
}
const imports = async (): Promise<string[]> => {
  const s = await openStore(join(root, '.kg', 'graph.db'));
  try {
    return (await s.relationships()).filter((r) => r.relationship_type === 'imports').map((r) => `${r.source_entity_id} -> ${r.target_entity_id}`).sort();
  } finally {
    await s.close();
  }
};

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-php-'));
  root = join(base, 'demo');
  await mkdir(root);
  await put('src/a/Api.php', '<?php\nnamespace A;\nclass Api {}\n');
  await put('src/m/Main.php', '<?php\nnamespace M;\nuse A\\Api;\nclass Main extends Api {}\n');
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('buildGraph on PHP sources', () => {
  it('loads the PHP parser and links an import by namespace', async () => {
    const report = await buildGraph({ root });
    expect(report.filesScanned).toBe(2);
    expect(await imports()).toEqual(['file:src/m/Main.php -> file:src/a/Api.php']);
  });

  it('keeps the link when only the importing file changes, and drops it when the type is removed', async () => {
    await buildGraph({ root });
    await put('src/m/Main.php', '<?php\nnamespace M;\nuse A\\Api;\nclass Main extends Api { function f() {} }\n');
    await updateGraph({ root });
    expect(await imports()).toEqual(['file:src/m/Main.php -> file:src/a/Api.php']);
    await put('src/a/Api.php', '<?php\nnamespace A;\nclass Other {}\n');
    await updateGraph({ root });
    expect(await imports()).not.toContain('file:src/m/Main.php -> file:src/a/Api.php');
  });
});
