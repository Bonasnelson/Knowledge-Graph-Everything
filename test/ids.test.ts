import { describe, expect, it } from 'vitest';
import { decodePart, encodePart, entityId, normalizePath, parseEntityId, relationshipId } from '../src/ids.js';

describe('entity ids', () => {
  it('is deterministic and uses forward slashes', () => {
    expect(entityId('class', 'src\\auth\\user.ts', 'UserService')).toBe('class:src/auth/user.ts#UserService');
    expect(entityId('class', 'src/auth/user.ts', 'UserService')).toBe('class:src/auth/user.ts#UserService');
  });

  it('gives the same name in two files two ids', () => {
    expect(entityId('function', 'a.ts', 'run')).not.toBe(entityId('function', 'b.ts', 'run'));
  });

  it('encodes the separators so ids cannot collide', () => {
    const tricky = entityId('class', 'a#b.ts', 'X');
    const other = entityId('class', 'a.ts', 'b.ts#X');
    expect(tricky).not.toBe(other);
    expect(parseEntityId(tricky)).toEqual({ kind: 'class', path: 'a#b.ts', qualified: 'X' });
    expect(parseEntityId(other)).toEqual({ kind: 'class', path: 'a.ts', qualified: 'b.ts#X' });
  });

  it('round-trips awkward text', () => {
    for (const s of ['a:b', '100%', 'x#y', 'tab\there', 'ünï', 'new\nline']) {
      expect(decodePart(encodePart(s))).toBe(s.normalize('NFC'));
    }
  });

  it('normalises unicode so composed and decomposed names match', () => {
    expect(encodePart('e\u0301')).toBe(encodePart('\u00e9'));
  });

  it('builds ids without a qualified part', () => {
    expect(entityId('file', 'src/a.ts')).toBe('file:src/a.ts');
    expect(parseEntityId('file:src/a.ts')).toEqual({ kind: 'file', path: 'src/a.ts', qualified: undefined });
  });

  it('normalizePath strips leading ./ and backslashes', () => {
    expect(normalizePath('.\\src\\a.ts')).toBe('src/a.ts');
  });
});

describe('relationship ids', () => {
  it('is stable and depends on type, ends and file', () => {
    const a = relationshipId('imports', 'file:a.ts', 'file:b.ts', 'a.ts');
    expect(a).toBe(relationshipId('imports', 'file:a.ts', 'file:b.ts', 'a.ts'));
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(a).not.toBe(relationshipId('type-depends-on', 'file:a.ts', 'file:b.ts', 'a.ts'));
  });
});

describe('non-file ids', () => {
  it('uses the documented prefixes and keeps node: readable', async () => {
    const { projectId, dirId, externalId } = await import('../src/ids.js');
    expect(projectId('my proj')).toBe('project:my proj');
    expect(dirId('src\\a')).toBe('dir:src/a');
    expect(externalId('node:fs')).toBe('external-module:node:fs');
    expect(externalId('@s/p')).toBe('external-module:@s/p');
    expect(externalId('a#b')).toBe('external-module:a%23b');
  });
});
