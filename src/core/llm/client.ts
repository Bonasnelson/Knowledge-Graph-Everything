// What the extractor needs from a model. The real client (src/llm/anthropic.ts) sits behind this, so the
// extractor, the cost estimate and the tests never import an SDK, and a browser, a worker and the CLI can
// all supply their own.

export type LlmErrorCode = 'refusal' | 'truncated' | 'invalid' | 'network' | 'aborted' | 'auth' | 'unavailable';

export class LlmError extends Error {
  constructor(
    readonly code: LlmErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'LlmError';
  }
}

export interface LlmRequest {
  /** Fixed instructions; the same for every chunk, so a client may cache it. */
  system: string;
  /** The document chunk, wrapped as data. */
  user: string;
  /** The most the model may write for this chunk. */
  maxTokens: number;
  signal?: AbortSignal;
}

export interface LlmClient {
  /** The model id, recorded on every extraction. */
  readonly model: string;
  /** Input tokens for a request (the API counts them without running the model). */
  countTokens(req: { system: string; user: string; signal?: AbortSignal }): Promise<number>;
  /** Run one request and return the parsed JSON reply. Throws `LlmError`. */
  complete(req: LlmRequest): Promise<unknown>;
}
