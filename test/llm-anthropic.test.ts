import { describe, it, expect } from 'vitest';
import { createAnthropicClient, DEFAULT_MODEL, type SdkModule } from '../src/llm/anthropic.js';
import { REPLY_SCHEMA } from '../src/core/llm/schema.js';
import { LlmError } from '../src/core/llm/client.js';

interface Seen {
  ctor?: Record<string, unknown>;
  stream?: Record<string, unknown>;
  streamOptions?: Record<string, unknown>;
  count?: Record<string, unknown>;
}

function fakeSdk(result: () => unknown, seen: Seen = {}): SdkModule {
  class Fake {
    constructor(opts: Record<string, unknown>) {
      seen.ctor = opts;
    }
    messages = {
      stream: (params: Record<string, unknown>, options?: Record<string, unknown>) => {
        seen.stream = params;
        seen.streamOptions = options;
        return {
          finalMessage: async () => {
            const r = result();
            if (r instanceof Error) throw r;
            return r;
          },
        };
      },
      countTokens: async (params: Record<string, unknown>) => {
        seen.count = params;
        return { input_tokens: 1234 };
      },
    };
  }
  return { default: Fake as unknown as SdkModule['default'] };
}
const reply = (text: string, stop_reason = 'end_turn') => ({ stop_reason, content: [{ type: 'thinking', thinking: '' }, { type: 'text', text }] });
const KEY = ['sk', 'ant', 'test', 'abcdefghijklmnop'].join('-'); // built at run time

describe('createAnthropicClient', () => {
  it('hands a custom fetch to the SDK, so a host can carry the requests, and not when none is given', async () => {
    const seen: Seen = {};
    const carry = (async () => new Response('{}')) as unknown as typeof fetch;
    await createAnthropicClient({ apiKey: KEY, fetch: carry, sdk: fakeSdk(() => reply('{}'), seen) });
    expect(seen.ctor!.fetch).toBe(carry);
    const plain: Seen = {};
    await createAnthropicClient({ apiKey: KEY, sdk: fakeSdk(() => reply('{}'), plain) });
    expect('fetch' in plain.ctor!).toBe(false);
  });

  it('sends one streamed request with the schema, no tools, and the key only to the SDK', async () => {
    const seen: Seen = {};
    const client = await createAnthropicClient({ apiKey: KEY, sdk: fakeSdk(() => reply('{"entities":[],"relations":[]}'), seen) });
    expect(client.model).toBe('claude-opus-5-5');
    expect(DEFAULT_MODEL).toBe('claude-opus-5-5');
    const out = await client.complete({ system: 'SYS', user: 'USER', maxTokens: 1000 });
    expect(out).toEqual({ entities: [], relations: [] });
    expect(seen.ctor).toMatchObject({ apiKey: KEY });
    expect(seen.ctor!.dangerouslyAllowBrowser).toBeUndefined();
    expect(seen.stream).toMatchObject({
      model: 'claude-opus-5-5',
      max_tokens: 1000,
      messages: [{ role: 'user', content: 'USER' }],
      output_config: { effort: 'low', format: { type: 'json_schema', schema: REPLY_SCHEMA } },
    });
    expect(seen.stream!.system).toEqual([{ type: 'text', text: 'SYS', cache_control: { type: 'ephemeral' } }]);
    expect(seen.stream).not.toHaveProperty('tools');
    expect(JSON.stringify(seen.stream)).not.toContain(KEY);
  });

  it('uses the chosen model and the browser flag', async () => {
    const seen: Seen = {};
    const client = await createAnthropicClient({ apiKey: KEY, model: 'claude-sonnet-5-5', browser: true, sdk: fakeSdk(() => reply('{"entities":[],"relations":[]}'), seen) });
    await client.complete({ system: 's', user: 'u', maxTokens: 10 });
    expect(seen.stream!.model).toBe('claude-sonnet-5-5');
    expect(seen.ctor!.dangerouslyAllowBrowser).toBe(true);
    expect(client.model).toBe('claude-sonnet-5-5');
  });

  it('counts tokens without running the model', async () => {
    const seen: Seen = {};
    const client = await createAnthropicClient({ apiKey: KEY, sdk: fakeSdk(() => new Error('must not run'), seen) });
    expect(await client.countTokens({ system: 'S', user: 'U' })).toBe(1234);
    expect(seen.count).toMatchObject({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'U' }] });
    expect(seen.stream).toBeUndefined();
  });

  it('turns a refusal, a cut-off reply and bad JSON into errors with a code', async () => {
    const run = async (r: unknown): Promise<LlmError> => {
      const c = await createAnthropicClient({ apiKey: KEY, sdk: fakeSdk(() => r) });
      return c.complete({ system: 's', user: 'u', maxTokens: 10 }).then(
        () => Promise.reject(new Error('should have failed')),
        (e: unknown) => e as LlmError,
      );
    };
    expect(await run(reply('', 'refusal'))).toMatchObject({ name: 'LlmError', code: 'refusal' });
    expect(await run(reply('{"entities":', 'max_tokens'))).toMatchObject({ code: 'truncated' });
    expect(await run(reply('not json'))).toMatchObject({ code: 'invalid' });
    expect(await run({ stop_reason: 'end_turn', content: [] })).toMatchObject({ code: 'invalid' });
  });

  it('maps API failures: bad key, rate limit, model not found, abort; and keeps the key out of messages', async () => {
    const fail = async (e: Error & { status?: number }, signal?: AbortSignal): Promise<LlmError> => {
      const c = await createAnthropicClient({ apiKey: KEY, sdk: fakeSdk(() => e) });
      return c.complete({ system: 's', user: 'u', maxTokens: 10, signal }).then(
        () => Promise.reject(new Error('should have failed')),
        (x: unknown) => x as LlmError,
      );
    };
    const withStatus = (status: number, message: string) => Object.assign(new Error(message), { status });
    expect(await fail(withStatus(401, `invalid x-api-key ${KEY}`))).toMatchObject({ code: 'auth' });
    expect((await fail(withStatus(401, `invalid x-api-key ${KEY}`))).message).not.toContain(KEY);
    expect(await fail(withStatus(403, 'forbidden'))).toMatchObject({ code: 'auth' });
    expect(await fail(withStatus(429, 'slow down'))).toMatchObject({ code: 'network' });
    expect(await fail(withStatus(529, 'overloaded'))).toMatchObject({ code: 'network' });
    expect(await fail(withStatus(404, 'model: nope'))).toMatchObject({ code: 'unavailable' });
    expect(await fail(new Error('socket hang up'))).toMatchObject({ code: 'network' });
    const ctl = new AbortController();
    ctl.abort();
    expect(await fail(new Error('Request was aborted.'), ctl.signal)).toMatchObject({ code: 'aborted' });
  });

  it('says how to install the SDK when it is missing', async () => {
    await expect(
      createAnthropicClient({
        apiKey: KEY,
        loadSdk: async () => {
          throw new Error("Cannot find package '@anthropic-ai/sdk'");
        },
      }),
    ).rejects.toMatchObject({ code: 'unavailable', message: expect.stringContaining('npm install @anthropic-ai/sdk') });
  });

  it('refuses an empty key', async () => {
    await expect(createAnthropicClient({ apiKey: '  ', sdk: fakeSdk(() => ({})) })).rejects.toMatchObject({ code: 'auth' });
  });
});
