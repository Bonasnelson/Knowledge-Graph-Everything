import { describe, expect, it } from 'vitest';
import { REL_TYPES, REL_WEIGHTS, DEPENDENCY_TYPES, RUNTIME_TYPES } from '../src/schema.js';

describe('relationship weights', () => {
  it('match the architecture table', () => {
    expect(REL_WEIGHTS).toEqual({
      imports: 0.9,
      'type-depends-on': 0.1,
      extends: 0.9,
      implements: 0.7,
      'depends-on': 0.8,
      calls: 0.7,
      references: 0.3,
      contains: 1.0,
      mentions: 0.5,
      'relates-to': 0.3,
    });
    expect([...REL_TYPES].sort()).toEqual(Object.keys(REL_WEIGHTS).sort());
  });

  it('keeps type-only and structural edges out of runtime analysis', () => {
    expect(RUNTIME_TYPES).toContain('imports');
    expect(RUNTIME_TYPES).not.toContain('type-depends-on');
    expect(RUNTIME_TYPES).not.toContain('contains');
    expect(DEPENDENCY_TYPES).not.toContain('contains');
    expect(DEPENDENCY_TYPES).toContain('type-depends-on');
  });

  it('keeps document edges out of every dependency list', () => {
    for (const t of ['mentions', 'relates-to'] as const) {
      expect(RUNTIME_TYPES).not.toContain(t);
      expect(DEPENDENCY_TYPES).not.toContain(t);
    }
  });
});
