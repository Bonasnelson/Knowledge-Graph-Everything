import { LlmError, type LlmClient, type LlmRequest } from '../core/llm/client.js';
import { REPLY_SCHEMA } from '../core/llm/schema.js';

// The real client: the official SDK behind the LlmClient interface. The SDK is an optional package, loaded
// when first needed, so installing kg does not pull it in and the browser-safe core never imports it.

export const DEFAULT_MODEL = 'claude-opus-5-5';

interface SdkMessage {
  stop_reason?: string | null;
  content?: { type: string; text?: string }[];
}
interface SdkClient {
  messages: {
    stream(params: Record<string, unknown>, options?: Record<string, unknown>): { finalMessage(): Promise<SdkMessage> };
    countTokens(params: Record<string, unknown>, options?: Record<string, unknown>): Promise<{ input_tokens: number }>;
  };
}
/** The part of the SDK module this file uses. */
export interface SdkModule {
  default: new (options: Record<string, unknown>) => SdkClient;
}

export interface AnthropicClientOptions {
  apiKey: string;
  model?: string;
  /** Set when running in a browser page, where the SDK refuses to run unless told it is deliberate. */
  browser?: boolean;
  baseURL?: string;
  /** Carries the requests instead of the platform's fetch. The desktop app uses it to send them through its native side. */
  fetch?: typeof fetch;
  /** A module to use instead of the installed SDK. Tests only. */
  sdk?: SdkModule;
  /** How to load the SDK. Tests only. */
  loadSdk?: () => Promise<SdkModule>;
}

async function load(options: AnthropicClientOptions): Promise<SdkModule> {
  if (options.sdk !== undefined) return options.sdk;
  try {
    return options.loadSdk !== undefined ? await options.loadSdk() : ((await import('@anthropic-ai/sdk')) as unknown as SdkModule);
  } catch {
    throw new LlmError('unavailable', 'The model client needs the optional package @anthropic-ai/sdk. Install it with: npm install @anthropic-ai/sdk');
  }
}

/** Build an LlmClient on the Anthropic SDK. The key goes to the SDK and nowhere else. */
export async function createAnthropicClient(options: AnthropicClientOptions): Promise<LlmClient> {
  const apiKey = options.apiKey.trim();
  if (apiKey === '') throw new LlmError('auth', 'No API key was given.');
  const model = options.model ?? DEFAULT_MODEL;
  const sdk = await load(options);
  const client = new sdk.default({
    apiKey,
    ...(options.baseURL === undefined ? {} : { baseURL: options.baseURL }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.browser === true ? { dangerouslyAllowBrowser: true } : {}),
  });

  /** An error message with the key removed and a bounded length. */
  const clean = (m: string): string => m.split(apiKey).join('[key]').replace(/\s+/g, ' ').slice(0, 300);
  const fail = (error: unknown, signal?: AbortSignal): LlmError => {
    if (error instanceof LlmError) return error;
    const message = clean(error instanceof Error ? error.message : String(error));
    if (signal?.aborted === true) return new LlmError('aborted', 'The run was cancelled.');
    const status = typeof (error as { status?: unknown } | null)?.status === 'number' ? ((error as { status: number }).status) : undefined;
    if (status === 401 || status === 403) return new LlmError('auth', `The API key was not accepted (${status}).`);
    if (status === 404) return new LlmError('unavailable', `The model or endpoint was not found: ${message}`);
    return new LlmError('network', message === '' ? 'The request failed.' : message);
  };

  return {
    model,
    async countTokens(req) {
      try {
        const r = await client.messages.countTokens(
          { model, system: req.system, messages: [{ role: 'user', content: req.user }] },
          req.signal === undefined ? undefined : { signal: req.signal },
        );
        return r.input_tokens;
      } catch (error) {
        throw fail(error, req.signal);
      }
    },
    async complete(req: LlmRequest) {
      let message: SdkMessage;
      try {
        const stream = client.messages.stream(
          {
            model,
            max_tokens: req.maxTokens,
            // The fixed instructions come first and are marked cacheable; the document follows.
            system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
            messages: [{ role: 'user', content: req.user }],
            // Extraction is reading, not reasoning: low effort keeps thinking (billed as output) small.
            output_config: { effort: 'low', format: { type: 'json_schema', schema: REPLY_SCHEMA } },
          },
          req.signal === undefined ? undefined : { signal: req.signal },
        );
        message = await stream.finalMessage();
      } catch (error) {
        throw fail(error, req.signal);
      }
      if (message.stop_reason === 'refusal') throw new LlmError('refusal', 'The model declined to read this part.');
      if (message.stop_reason === 'max_tokens') throw new LlmError('truncated', 'The reply was cut off before it finished.');
      const text = (message.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
      if (text.trim() === '') throw new LlmError('invalid', 'The reply had no text.');
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new LlmError('invalid', 'The reply was not valid JSON.');
      }
    },
  };
}
