import { describe, it, expect } from 'vitest';
import { extractJson } from '../src/extract/json.js';
import type { ScanFile } from '../src/scan.js';

function js(path: string, content: string): ScanFile {
  return { path, content, hash: 'h', size: content.length, language: 'json' };
}

const PKG = `{
  "name": "demo",
  "workspaces": ["packages/*"],
  "scripts": { "build": "tsc --secretflag=hunter2" },
  "dependencies": { "left-pad": "^1.0.0", "constructor": "1.0.0" },
  "devDependencies": { "left-pad": "~1.1.0", "private-git": "git+https://user:pw0rd@example.com/r.git" }
}
`;

describe('extractJson: package.json', () => {
  const r = extractJson(js('package.json', PKG));
  const ids = r.entities.map((e) => e.id);

  it('records the package name and workspaces on the file entity', () => {
    expect(r.entities[0]!.metadata).toMatchObject({ packageName: 'demo', workspaces: ['packages/*'] });
  });

  it('creates one dependency entity per package and one depends-on ref per group', () => {
    expect(ids).toContain('dependency:package.json#left-pad');
    expect(ids.filter((i) => i === 'dependency:package.json#left-pad')).toHaveLength(1);
    const refs = r.refs.filter((x) => x.type === 'depends-on').map((x) => [x.sourceId, x.targetText, x.metadata.group, x.line]);
    expect(refs).toContainEqual(['file:package.json', 'left-pad', 'dependencies', 5]);
    expect(refs).toContainEqual(['file:package.json', 'left-pad', 'devDependencies', 6]);
  });

  it('is safe for keys such as constructor and __proto__', () => {
    expect(ids).toContain('dependency:package.json#constructor');
    const p = extractJson(js('package.json', '{"dependencies":{"__proto__":"1"},"x":{"__proto__":{"polluted":1}}}'));
    expect(p.entities.map((e) => e.id)).toContain('dependency:package.json#__proto__');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('creates config-property entities for key names only, never values', () => {
    expect(ids).toContain('config-property:package.json#scripts.build');
    const all = JSON.stringify(r);
    expect(all).not.toContain('hunter2');
    expect(all).not.toContain('pw0rd');
  });

  it('does not repeat dependency names as config properties', () => {
    expect(ids).not.toContain('config-property:package.json#dependencies.left-pad');
  });
});

describe('extractJson: other files', () => {
  it('reads tsconfig keys to depth 3 and respects the key cap', () => {
    const t = extractJson(js('tsconfig.base.json', '{"compilerOptions":{"paths":{"@/*":["src/*"],"deep":{"x":1}}}}'));
    const ids = t.entities.map((e) => e.id);
    expect(ids).toContain('config-property:tsconfig.base.json#compilerOptions.paths.@/*');
    expect(ids.some((i) => i.includes('paths.deep.x'))).toBe(false);
    const many = '{' + Array.from({ length: 300 }, (_, i) => `"k${i}":1`).join(',') + '}';
    const m = extractJson(js('tsconfig.json', many));
    expect(m.entities.filter((e) => e.kind === 'config-property')).toHaveLength(200);
  });

  it('gives other JSON and lockfiles only a file entity', () => {
    expect(extractJson(js('data/x.json', '{"a":1}')).entities).toHaveLength(1);
    const lock = extractJson(js('package-lock.json', '{"name":"x","packages":{}}'));
    expect(lock.entities).toHaveLength(1);
    expect(lock.entities[0]!.metadata.skippedContent).toBe('lockfile');
  });

  it('counts syntax errors without throwing', () => {
    const x = extractJson(js('package.json', '{"name": "a", '));
    expect(x.entities[0]!.metadata.syntaxErrors).toBeGreaterThan(0);
  });
});
