import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { interruptHandling } from '../src/cli.js';

function setup() {
  const proc = new EventEmitter();
  const exits: number[] = [];
  const h = interruptHandling(proc, (code) => void exits.push(code));
  return { proc, exits, h };
}

describe('interruptHandling', () => {
  it('ends a command that did not claim the interrupt, at once, with the usual code 130', () => {
    // Bug it catches: a first Ctrl+C that is swallowed during "kg build" because only "kg watch" listens for it.
    const { proc, exits } = setup();
    proc.emit('SIGINT');
    expect(exits).toEqual([130]);
  });

  it('hands a claimed interrupt to the command instead of exiting, for SIGINT and SIGTERM', () => {
    for (const sig of ['SIGINT', 'SIGTERM']) {
      const { proc, exits, h } = setup();
      const signal = h.claim();
      expect(signal.aborted).toBe(false);
      proc.emit(sig);
      expect(signal.aborted).toBe(true);
      expect(exits).toEqual([]);
    }
  });

  it('lets a second interrupt through to the default, so a stuck command can still be stopped', () => {
    const { proc, h } = setup();
    h.claim();
    proc.emit('SIGINT');
    expect(proc.listenerCount('SIGINT')).toBe(0);
  });

  it('claiming twice returns the same signal', () => {
    const { h } = setup();
    expect(h.claim()).toBe(h.claim());
  });
});
