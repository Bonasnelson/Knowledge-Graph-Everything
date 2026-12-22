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
const calls = async (): Promise<string[]> => {
  const s = await openStore(join(root, '.kg', 'graph.db'));
  try {
    return (await s.relationships()).filter((r) => r.relationship_type === 'calls').map((r) => `${r.source_entity_id} -> ${r.target_entity_id}`).sort();
  } finally {
    await s.close();
  }
};

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-go-'));
  root = join(base, 'demo');
  await mkdir(root);
  await put('go.mod', 'module example.com/demo\n\ngo 1.22\n');
  await put('util/u.go', 'package util\n\nfunc Foo() {}\n');
  await put('main.go', 'package main\n\nimport "example.com/demo/util"\n\nfunc main() { util.Foo() }\n');
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('buildGraph on a Go module', () => {
  it('reads go.mod and links calls across packages', async () => {
    const report = await buildGraph({ root });
    expect(report.filesScanned).toBe(3);
    expect(await calls()).toEqual(['function:main.go#main -> function:util/u.go#Foo']);
  });

  it('drops the call edge when the callee is removed, on an incremental update', async () => {
    await buildGraph({ root });
    await put('util/u.go', 'package util\n\nfunc Other() {}\n');
    await updateGraph({ root });
    expect(await calls()).toEqual([]);
  });
});
