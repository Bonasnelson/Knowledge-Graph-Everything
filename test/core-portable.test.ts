import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src');

// Static value imports and re-exports. `import type` is erased at build time and `import()` is loaded on
// demand (the disk writer), so neither can pull a Node built-in into a browser bundle.
const STATIC = /^\s*(?:import|export)\s+(?!type\b)[^'"]*?from\s+['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]/gm;

function staticImports(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  return [...text.matchAll(STATIC)].map((m) => (m[1] ?? m[2])!);
}

/** Every file reachable from `entry` through relative static imports, with the bare specifiers each one uses. */
function reach(entry: string): Map<string, string[]> {
  const seen = new Map<string, string[]>();
  const todo = [entry];
  while (todo.length > 0) {
    const file = todo.pop()!;
    if (seen.has(file)) continue;
    const specs = staticImports(file);
    seen.set(file, specs.filter((s) => !s.startsWith('.')));
    for (const s of specs) if (s.startsWith('.')) todo.push(resolve(dirname(file), s.replace(/\.js$/, '.ts')));
  }
  return seen;
}

describe('browser-safe core', () => {
  const reached = reach(resolve(SRC, 'core', 'index.ts'));

  it('reaches the pipeline and the exporters', () => {
    const names = [...reached.keys()].map((f) => f.slice(SRC.length + 1).replace(/\\/g, '/'));
    expect(names).toEqual(expect.arrayContaining(['core/pipeline.ts', 'resolve.ts', 'export/json.ts', 'export/sink.ts']));
  });

  it('never statically imports a Node built-in, the disk writer, the store or the CLI', () => {
    const offenders: string[] = [];
    for (const [file, bare] of reached) {
      const rel = file.slice(SRC.length + 1).replace(/\\/g, '/');
      for (const spec of bare) if (spec.startsWith('node:')) offenders.push(`${rel} imports ${spec}`);
      if (/^(export\/writer|store|sqlite|scan|build|cli|mcp|embed|config-file|extract\/python-node)\.ts$/.test(rel)) offenders.push(`${rel} is reachable`);
    }
    expect(offenders).toEqual([]);
  });
});
