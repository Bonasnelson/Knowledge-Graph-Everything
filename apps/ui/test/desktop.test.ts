import { describe, expect, it } from 'vitest';
import type { LlmClient } from '../../../src/core/index.js';
import { bridgeFetch } from '../src/lib/bridge-fetch.js';
import { connect, hostClient, serve } from '../src/backend/rpc.js';
import type { HostApi, LlmReply, LlmRequest } from '../src/backend/host.js';
import { Service } from '../src/backend/service.js';
import type { PickedFile } from '../src/backend/types.js';

const NOTES = 'Ada Lovelace met Charles Babbage in London.\n\nAda Lovelace wrote about the Analytical Engine.\n';
const bytes = (text: string) => new TextEncoder().encode(text);
const noPdf = async () => {
  throw new Error('no pdf in this test');
};
const listed = (path: string, text: string): PickedFile => ({ path, size: text.length });

function host(overrides: Partial<HostApi> = {}): HostApi {
  return {
    readFile: async () => {
      throw new Error('not expected');
    },
    llmRequest: async () => {
      throw new Error('not expected');
    },
    ...overrides,
  };
}

describe('files listed by the desktop app', () => {
  it('reads a file that has no blob through the native reader', async () => {
    const asked: string[] = [];
    const s = new Service({
      pdfjs: noPdf,
      readNative: async (p) => {
        asked.push(p);
        return bytes(NOTES);
      },
    });
    const r = await s.load({ files: [listed('Study/notes.txt', NOTES)], project: 'Study' });
    expect(asked).toEqual(['Study/notes.txt']);
    expect(r.view.nodes.map((n) => n.label)).toContain('Ada Lovelace');
  });

  it('skips a listed file when the app cannot read it, and keeps the others', async () => {
    const s = new Service({
      pdfjs: noPdf,
      readNative: async (p) => {
        if (p.endsWith('gone.txt')) throw new Error('The file is not available.');
        return bytes(NOTES);
      },
    });
    const r = await s.load({ files: [listed('Study/gone.txt', 'x'), listed('Study/notes.txt', NOTES)], project: 'Study' });
    expect(r.skipped).toEqual([{ path: 'Study/gone.txt', reason: 'could not be read' }]);
    expect(r.view.nodes.map((n) => n.label)).toContain('Charles Babbage');
  });

  it('skips a listed file when there is no native reader at all (the web page)', async () => {
    const s = new Service({ pdfjs: noPdf });
    const r = await s.load({ files: [listed('a.txt', 'x'), { path: 'b.txt', size: NOTES.length, blob: new Blob([NOTES]) }], project: 'x' });
    expect(r.skipped).toEqual([{ path: 'a.txt', reason: 'could not be read' }]);
    expect(r.view.nodes.map((n) => n.label)).toContain('Ada Lovelace');
  });
});

describe('host calls from the worker to the page', () => {
  function link(api: HostApi) {
    const { port1, port2 } = new MessageChannel();
    // port1 plays the worker, port2 the page.
    const service = new Service({ pdfjs: noPdf, readNative: (p) => hostClient(port1).readFile(p) });
    serve(service, port1);
    const backend = connect(port2, api);
    return { backend, close: () => (port1.close(), port2.close()) };
  }

  it('carries file bytes from the page to the engine and the graph back', async () => {
    const { backend, close } = link(host({ readFile: async (p) => (p === 'Study/notes.txt' ? bytes(NOTES) : new Uint8Array()) }));
    const r = await backend.load({ files: [listed('Study/notes.txt', NOTES)], project: 'Study' });
    expect(r.view.nodes.map((n) => n.label)).toContain('Ada Lovelace');
    close();
  });

  it('turns a failing host call into a skipped file, not a crash', async () => {
    const { backend, close } = link(
      host({
        readFile: async () => {
          throw new Error('The file is not available.');
        },
      }),
    );
    const r = await backend.load({ files: [listed('a.txt', 'x'), { path: 'b.txt', size: 3, blob: new Blob(['Ada Lovelace']) }], project: 'x' });
    expect(r.skipped.map((s) => [s.path, s.reason])).toEqual([['a.txt', 'could not be read']]);
    close();
  });

  it('answers two overlapping host calls each with its own result', async () => {
    const delays: Record<string, number> = { 'a.txt': 30, 'b.txt': 1 };
    const { port1, port2 } = new MessageChannel();
    connect(port2, host({ readFile: async (p) => (await new Promise((r) => setTimeout(r, delays[p])), bytes(`text of ${p}`)) }));
    const client = hostClient(port1);
    const [a, b] = await Promise.all([client.readFile('a.txt'), client.readFile('b.txt')]);
    expect(new TextDecoder().decode(a)).toBe('text of a.txt');
    expect(new TextDecoder().decode(b)).toBe('text of b.txt');
    port1.close();
    port2.close();
  });
});

describe('bridgeFetch', () => {
  const reply = (over: Partial<LlmReply> = {}): LlmReply => ({ status: 200, contentType: 'application/json', body: '{"ok":true}', ...over });

  it('sends only the path, the headers and the text body to the app, and returns its answer as a Response', async () => {
    let seen: LlmRequest | undefined;
    const f = bridgeFetch(
      host({
        llmRequest: async (r) => ((seen = r), reply()),
      }),
    );
    const res = await f('https://api.anthropic.com/v1/messages?x=1', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'placeholder' }, body: '{"a":1}' });
    expect(seen?.path).toBe('/v1/messages');
    expect(seen?.body).toBe('{"a":1}');
    expect(seen?.headers).toContainEqual(['content-type', 'application/json']);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(await res.json()).toEqual({ ok: true });
  });

  it('accepts a Headers object and header pairs too', async () => {
    const seen: LlmRequest[] = [];
    const f = bridgeFetch(host({ llmRequest: async (r) => (seen.push(r), reply()) }));
    await f('https://h/v1/messages', { method: 'POST', headers: new Headers({ 'anthropic-version': '2023-06-01' }), body: '{}' });
    await f('https://h/v1/messages', { method: 'POST', headers: [['anthropic-beta', 'x']], body: '{}' });
    expect(seen[0]!.headers).toContainEqual(['anthropic-version', '2023-06-01']);
    expect(seen[1]!.headers).toContainEqual(['anthropic-beta', 'x']);
  });

  it('passes an error status through so the SDK can tell a rate limit from a bad key', async () => {
    const f = bridgeFetch(host({ llmRequest: async () => reply({ status: 429, body: '{"error":{"type":"rate_limit_error"}}' }) }));
    const res = await f('https://h/v1/messages', { method: 'POST', body: '{}' });
    expect(res.status).toBe(429);
    expect(await res.text()).toContain('rate_limit_error');
  });

  it('rejects with an AbortError when the signal is already aborted, without asking the app', async () => {
    let asked = 0;
    const f = bridgeFetch(host({ llmRequest: async () => (asked++, reply()) }));
    const c = new AbortController();
    c.abort();
    await expect(f('https://h/v1/messages', { method: 'POST', body: '{}', signal: c.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(asked).toBe(0);
  });

  it('rejects with an AbortError when the signal fires while the app is still working', async () => {
    const f = bridgeFetch(host({ llmRequest: () => new Promise(() => {}) }));
    const c = new AbortController();
    const pending = f('https://h/v1/messages', { method: 'POST', body: '{}', signal: c.signal });
    c.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('refuses a body that is not text, since the app takes text only', async () => {
    const f = bridgeFetch(host());
    await expect(f('https://h/v1/messages', { method: 'POST', body: new Uint8Array([1, 2]) })).rejects.toThrow(/text/);
  });
});

describe('a model run on the desktop', () => {
  it('goes through the app with no key from the page, only the paths the app allows', async () => {
    const sent: LlmRequest[] = [];
    const { port1, port2 } = new MessageChannel(); // port1 is the worker, port2 the page
    const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const stream =
      event('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } }) +
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) +
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '{"entities":[],"relations":[]}' } }) +
      event('content_block_stop', { index: 0 }) +
      event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }) +
      event('message_stop', {});
    const api = host({
      readFile: async () => bytes(NOTES),
      llmRequest: async (r) => (sent.push(r), r.path.endsWith('count_tokens') ? { status: 200, contentType: 'application/json', body: '{"input_tokens":120}' } : { status: 200, contentType: 'text/event-stream', body: stream }),
    });
    const makeClient = async (o: { apiKey?: string; model?: string }): Promise<LlmClient> => {
      expect(o.apiKey).toBeUndefined();
      const { createAnthropicClient } = await import('../../../src/llm/anthropic.js');
      return createAnthropicClient({ apiKey: 'held-by-the-desktop-app', model: o.model, browser: true, fetch: bridgeFetch(hostClient(port1)) });
    };
    serve(new Service({ pdfjs: noPdf, readNative: (p) => hostClient(port1).readFile(p), makeClient }), port1);
    const page = connect(port2, api);
    await page.load({ files: [listed('Study/notes.txt', NOTES)], project: 'Study' });
    const offer = await page.modelOffer();
    expect(offer.chunks).toBeGreaterThan(0);
    const outcome = await page.runModel({});
    expect(outcome.failed).toEqual([]);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.map((r) => r.path)).toContain('/v1/messages');
    expect(sent.every((r) => r.path === '/v1/messages' || r.path === '/v1/messages/count_tokens')).toBe(true);
    port1.close();
    port2.close();
  });
});
