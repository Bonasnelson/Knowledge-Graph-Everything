import { invoke } from '@tauri-apps/api/core';
import { connect } from './rpc.js';
import type { HostApi, LlmReply } from './host.js';
import type { Backend } from './types.js';

/** The engine in a Web Worker, with files and model requests carried by the desktop app. */
export function createDesktopBackend(): Backend & { terminate(): void } {
  const worker = new Worker(new URL('../worker-desktop.ts', import.meta.url), { type: 'module' });
  const host: HostApi = {
    readFile: async (path) => new Uint8Array(await invoke<ArrayBuffer>('read_file', { path })),
    llmRequest: async (request) => {
      const reply = await invoke<{ status: number; content_type: string; body: string }>('llm_request', { request });
      return { status: reply.status, contentType: reply.content_type, body: reply.body } satisfies LlmReply;
    },
  };
  return Object.assign(connect(worker, host), { terminate: () => worker.terminate() });
}
