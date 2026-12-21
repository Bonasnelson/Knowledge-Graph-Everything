import { describe, it, expect } from 'vitest';
import { resolveConfig, SECRET_DENY_GLOBS, DEFAULT_LIMITS } from '../src/config.js';

describe('resolveConfig', () => {
  it('always keeps the secret deny-list', () => {
    const c = resolveConfig('/r', { exclude: ['docs/**'] });
    for (const g of SECRET_DENY_GLOBS) expect(c.exclude).toContain(g);
    expect(c.exclude).toContain('docs/**');
  });

  it('ignores non-string excludes', () => {
    const c = resolveConfig('/r', { exclude: [1, null, 'a/**'] });
    expect(c.exclude).toContain('a/**');
    expect(c.exclude).not.toContain(1 as never);
  });

  it('lets limits go down but never up', () => {
    expect(resolveConfig('/r', { limits: { maxFiles: 10 } }).limits.maxFiles).toBe(10);
    expect(resolveConfig('/r', { limits: { maxFiles: 10 ** 9 } }).limits.maxFiles).toBe(DEFAULT_LIMITS.maxFiles);
  });

  it('falls back to defaults for invalid limits', () => {
    const c = resolveConfig('/r', { limits: { maxFileBytes: -5, maxFiles: 'x' } });
    expect(c.limits.maxFileBytes).toBe(DEFAULT_LIMITS.maxFileBytes);
    expect(c.limits.maxFiles).toBe(DEFAULT_LIMITS.maxFiles);
  });
});
