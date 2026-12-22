import { connect } from './rpc.js';
import type { Backend } from './types.js';

/** The engine in a Web Worker. Everything the person picked stays in this page and its worker. */
export function createWebBackend(): Backend & { terminate(): void } {
  const worker = new Worker(new URL('../worker.ts', import.meta.url), { type: 'module' });
  return Object.assign(connect(worker), { terminate: () => worker.terminate() });
}
