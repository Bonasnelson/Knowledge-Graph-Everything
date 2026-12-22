import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/core/sha256.js';

const node = (s: string): string => createHash('sha256').update(s).digest('hex');

describe('sha256Hex', () => {
  it('matches the known empty and abc digests', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('matches node:crypto at every padding boundary', () => {
    for (let n = 0; n <= 200; n++) {
      const s = 'x'.repeat(n);
      expect(sha256Hex(s), `length ${n}`).toBe(node(s));
    }
  });

  it('hashes non-ASCII text as UTF-8, including astral characters and lone surrogates', () => {
    for (const s of ['héllo wörld', '日本語のテキスト', 'a😀b', 'pipe|and#hash:colon%', '\ud800', 'x\udc00y', '\u0000\u001f']) {
      expect(sha256Hex(s), JSON.stringify(s)).toBe(node(s));
    }
  });

  it('matches node:crypto on a large input', () => {
    const s = 'line of text\n'.repeat(50_000);
    expect(sha256Hex(s)).toBe(node(s));
  });
});
