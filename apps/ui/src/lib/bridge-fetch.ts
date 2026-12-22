import type { HostApi } from '../backend/host.js';

// A `fetch` for the model SDK that hands each request to the desktop app instead of the network. The app
// checks the path, adds the key and sends it, so the page and its worker never see the key.

function abortError(): Error {
  return Object.assign(new Error('The request was cancelled.'), { name: 'AbortError' });
}

export function bridgeFetch(host: Pick<HostApi, 'llmRequest'>): typeof fetch {
  return async (input, init) => {
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) throw abortError();
    const url = new URL(input instanceof Request ? input.url : String(input));
    const body = init?.body ?? undefined;
    if (body !== undefined && typeof body !== 'string') throw new Error('Only text requests can go through the app.');
    const headers = [...new Headers(init?.headers).entries()] as [string, string][];

    // The native request itself is not cancelled (it ends by itself); the caller just stops waiting for it.
    const answer = host.llmRequest({ path: url.pathname, headers, body: body ?? '' });
    const cancelled = new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(abortError()), { once: true }));
    const reply = await Promise.race([answer, cancelled]);
    return new Response(reply.body, { status: reply.status, headers: { 'content-type': reply.contentType } });
  };
}
