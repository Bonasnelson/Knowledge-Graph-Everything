import { expect, it } from 'vitest';
import { FORMATS } from '../../../src/core/index.js';
import { EXPORT_FORMATS } from '../src/lib/formats.js';

it('lists every format the engine can export, and nothing else', () => {
  expect([...EXPORT_FORMATS].sort()).toEqual([...FORMATS].sort());
});
