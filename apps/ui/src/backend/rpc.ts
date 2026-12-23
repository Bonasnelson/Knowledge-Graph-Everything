import type { HostApi } from './host.js';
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
/** The worker asks the page to do something only the page can (call a native command). */
interface HostCall {
  host: number;
  op: keyof HostApi;
  args: unknown[];
}
type HostReply = { hostReply: number; ok: true; value: unknown } | { hostReply: number; ok: false; message: string };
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
    const data = event.data as Call | Cancel | HostReply;
    if ('hostReply' in data) return; // an answer to the worker's own host call, read by hostClient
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

const transferOf = (value: unknown): Transferable[] => (value instanceof Uint8Array ? [value.buffer as ArrayBuffer] : []);

/** In the worker: the page's host functions, called through the port. */
export function hostClient(port: PortLike): HostApi {
  let next = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  port.addEventListener('message', (event) => {
    const data = event.data as { hostReply?: number; ok?: boolean; value?: unknown; message?: string };
    if (typeof data.hostReply !== 'number') return;
    const p = pending.get(data.hostReply);
    if (p === undefined) return;
    pending.delete(data.hostReply);
    if (data.ok) p.resolve(data.value);
    else p.reject(new Error(data.message ?? 'The app could not do that.'));
  });
  port.start?.();
  const call = (op: keyof HostApi, args: unknown[]) =>
    new Promise<unknown>((resolve, reject) => {
      const id = next++;
      pending.set(id, { resolve, reject });
      port.postMessage({ host: id, op, args } satisfies HostCall);
    });
  return {
    readFile: (path) => call('readFile', [path]) as Promise<Uint8Array>,
    llmRequest: (request) => call('llmRequest', [request]) as ReturnType<HostApi['llmRequest']>,
  };
}

/** In the page: `host` answers the worker's host calls. */
export function connect(port: PortLike, host?: HostApi): Backend {
  let next = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; onProgress?: (p: Progress) => void }>();
  port.addEventListener('message', (event) => {
    const data = event.data as Reply | HostCall;
    if ('host' in data) {
      void answerHost(data);
      return;
    }
    const reply = data;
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

  async function answerHost(data: HostCall): Promise<void> {
    try {
      if (host === undefined) throw new Error('This page has no app behind it.');
      const value = await (host[data.op] as (...a: unknown[]) => Promise<unknown>)(...data.args);
      port.postMessage({ hostReply: data.host, ok: true, value } satisfies HostReply, transferOf(value));
    } catch (error) {
      // Only the message crosses; it never carries more than the native side chose to say.
      port.postMessage({ hostReply: data.host, ok: false, message: error instanceof Error ? error.message : String(error) } satisfies HostReply);
    }
  }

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
  for (const op of ['load', 'modelOffer', 'runModel', 'search', 'detail', 'hubs', 'cycles', 'impact', 'groups', 'unused', 'path', 'openGraph', 'compare', 'exportZip'] as Op[]) {
    backend[op] = (...args: unknown[]) => call(op, args);
  }
  return backend as unknown as Backend;
}
