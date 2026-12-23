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
  base = await mkdtemp(join(tmpdir(), 'kg-rust-'));
  root = join(base, 'demo');
  await mkdir(root);
  await put('Cargo.toml', '[package]\nname = "demo"\n');
  await put('src/lib.rs', 'mod util;\nmod api;\n');
  await put('src/util.rs', 'pub fn helper() {}\n');
  await put('src/api.rs', 'use crate::util::helper;\npub fn run() { helper(); }\n');
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('buildGraph on Rust sources', () => {
  it('loads the Rust parser, reads Cargo.toml and links modules by their path', async () => {
    const report = await buildGraph({ root });
    expect(report.filesScanned).toBe(4);
    expect(await imports()).toEqual(['file:src/api.rs -> file:src/util.rs']);
  });

  it('follows an edit to the importing file, and drops the link when the module file is removed', async () => {
    await buildGraph({ root });
    await put('src/api.rs', 'use crate::util::helper;\npub fn run() { helper(); }\npub fn more() {}\n');
    await updateGraph({ root });
    expect(await imports()).toContain('file:src/api.rs -> file:src/util.rs');
    await rm(join(root, 'src/util.rs'));
    await updateGraph({ root });
    const after = await imports();
    expect(after.some((e) => e.endsWith('file:src/util.rs'))).toBe(false);
  });

  it('re-links when only Cargo.toml changes the crate name another crate uses', async () => {
    await put('crates/b/Cargo.toml', '[package]\nname = "bee"\n');
    await put('crates/b/src/lib.rs', 'use other::x;\n');
    await put('crates/c/Cargo.toml', '[package]\nname = "other"\n');
    await put('crates/c/src/lib.rs', 'pub mod x;\n');
    await put('crates/c/src/x.rs', '');
    await buildGraph({ root });
    expect(await imports()).toEqual(['file:crates/b/src/lib.rs -> file:crates/c/src/x.rs', 'file:src/api.rs -> file:src/util.rs']);
    await put('crates/c/Cargo.toml', '[package]\nname = "renamed"\n');
    await updateGraph({ root });
    // `other` is no crate in this repository any more, so it is an external module and no file is linked.
    expect(await imports()).toEqual(['file:crates/b/src/lib.rs -> external-module:other', 'file:src/api.rs -> file:src/util.rs']);
  });
});
