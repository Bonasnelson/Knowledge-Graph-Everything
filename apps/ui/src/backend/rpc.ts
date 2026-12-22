import type { Backend, Handlers, Progress } from './types.js';

// The page talks to the engine in a Web Worker through these messages. Both ends take a port, so the tests
// connect them with a MessageChannel and the page with the worker itself.

/** The part of MessagePort / Worker this file uses. */
export interface PortLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  start?(): void;
}

type Op = keyof Backend;
/** Methods whose last argument is the handlers (progress, cancel); the handlers cannot travel, so each end rebuilds its half. */
/** The value is how many arguments come before the handlers. */
const WITH_HANDLERS = new Map<Op, number>([
  ['load', 1],
  ['runModel', 1],
]);

interface Call {
  id: number;
  op: Op;
  args: unknown[];
}
interface Cancel {
  cancel: number;
}
type Reply = { id: number; kind: 'progress'; progress: Progress } | { id: number; kind: 'done'; value: unknown } | { id: number; kind: 'fail'; name: string; message: string; code?: string };

/** An error from the other side of the port, with the same message and (for model errors) the same code. */
export class RemoteError extends Error {
  constructor(
    message: string,
    readonly remoteName: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'RemoteError';
  }
}

export function serve(backend: Backend, port: PortLike): void {
  const running = new Map<number, AbortController>();
  port.addEventListener('message', (event) => {
    const data = event.data as Call | Cancel;
    if ('cancel' in data) {
      running.get(data.cancel)?.abort();
      return;
    }
    const { id, op, args } = data;
    const controller = new AbortController();
    running.set(id, controller);
    const call = args.slice();
    if (WITH_HANDLERS.has(op)) {
      const handlers: Handlers = { signal: controller.signal, onProgress: (progress) => port.postMessage({ id, kind: 'progress', progress } satisfies Reply) };
      call.push(handlers);
    }
    void (async () => {
      try {
        const value = await (backend[op] as (...a: unknown[]) => Promise<unknown>)(...call);
        const bytes = (value as { bytes?: unknown } | undefined)?.bytes;
        port.postMessage({ id, kind: 'done', value } satisfies Reply, bytes instanceof Uint8Array ? [bytes.buffer as ArrayBuffer] : []);
      } catch (error) {
        const e = error as { name?: string; message?: string; code?: string };
        port.postMessage({ id, kind: 'fail', name: e.name ?? 'Error', message: e.message ?? String(error), ...(e.code !== undefined ? { code: e.code } : {}) } satisfies Reply);
      } finally {
        running.delete(id);
      }
    })();
  });
  port.start?.();
}

export function connect(port: PortLike): Backend {
  let next = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; onProgress?: (p: Progress) => void }>();
  port.addEventListener('message', (event) => {
    const reply = event.data as Reply;
    const p = pending.get(reply.id);
    if (p === undefined) return;
    if (reply.kind === 'progress') {
      p.onProgress?.(reply.progress);
      return;
    }
    pending.delete(reply.id);
    if (reply.kind === 'done') p.resolve(reply.value);
    else p.reject(new RemoteError(reply.message, reply.name, reply.code));
  });
  port.start?.();

  const call = (op: Op, args: unknown[]): Promise<unknown> => {
    const id = next++;
    let handlers: Handlers | undefined;
    const before = WITH_HANDLERS.get(op);
    if (before !== undefined) handlers = args.splice(before)[0] as Handlers | undefined;
    return new Promise((resolve, reject) => {
      const signal = handlers?.signal;
      if (signal?.aborted) return reject(new RemoteError('Cancelled.', 'AbortError', 'aborted'));
      pending.set(id, { resolve, reject, onProgress: handlers?.onProgress });
      signal?.addEventListener('abort', () => port.postMessage({ cancel: id } satisfies Cancel));
      port.postMessage({ id, op, args } satisfies Call);
    });
  };

  const backend = {} as Record<string, unknown>;
  for (const op of ['load', 'modelOffer', 'runModel', 'search', 'detail', 'hubs', 'cycles', 'impact', 'exportZip'] as Op[]) {
    backend[op] = (...args: unknown[]) => call(op, args);
  }
  return backend as unknown as Backend;
}
