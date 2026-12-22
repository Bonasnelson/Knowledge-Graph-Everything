import { builtinModules } from 'node:module';
import { describe, expect, it } from 'vitest';
import { NODE_BUILTINS } from '../src/core/builtins.js';

describe('NODE_BUILTINS', () => {
  // If a newer Node adds a module, this fails and says which one to add; the resolver would otherwise
  // report that module as an npm package.
  it('lists every module of the running Node', () => {
    const missing = builtinModules.filter((m) => !NODE_BUILTINS.includes(m));
    expect(missing).toEqual([]);
  });

  it('has no duplicates', () => {
    expect(new Set(NODE_BUILTINS).size).toBe(NODE_BUILTINS.length);
  });
});
