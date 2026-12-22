import type { LlmClient } from './client.js';
import { SYSTEM_PROMPT, userMessage } from './prompt.js';
import { MAX_OUTPUT_TOKENS, type LlmPlan } from './run.js';

export interface Price {
  /** Dollars per million input tokens. */
  inputPerMTok: number;
  /** Dollars per million output tokens (thinking counts as output). */
  outputPerMTok: number;
}
/** claude-opus-5-5, as listed when this was written. Prices change: callers may pass their own. */
export const DEFAULT_PRICE: Price = { inputPerMTok: 4, outputPerMTok: 20 };

// What a part writes back, as a share of what it reads. Entity lists are short next to the text, but the model
// also thinks, and that is billed as output, so the range is wide on purpose.
const OUTPUT_SHARE_LOW = 0.05;
const OUTPUT_SHARE_HIGH = 0.35;
const EXACT_UP_TO = 6;

export interface Estimate {
  documents: number;
  chunks: number;
  inputTokens: number;
  outputTokensLow: number;
  outputTokensHigh: number;
  costLow: number;
  costHigh: number;
  /** True when only some parts were counted and the rest scaled by characters. */
  sampled: boolean;
}

export interface EstimateOptions {
  price?: Price;
  /** How many parts to count when there are more than six. Default 3. */
  sample?: number;
  signal?: AbortSignal;
}

/** Count the input tokens of a plan through the client and turn them into a cost range. Sends nothing to the model. */
export async function estimateRun(plan: LlmPlan, client: LlmClient, options: EstimateOptions = {}): Promise<Estimate> {
  const price = options.price ?? DEFAULT_PRICE;
  const requests = plan.documents.flatMap((d) => d.chunks.map((c) => ({ system: SYSTEM_PROMPT, user: userMessage(d.path, c.startLine, c.text) })));
  if (requests.length === 0) {
    return { documents: 0, chunks: 0, inputTokens: 0, outputTokensLow: 0, outputTokensHigh: 0, costLow: 0, costHigh: 0, sampled: false };
  }
  const sampled = requests.length > EXACT_UP_TO;
  const counted = sampled ? requests.slice(0, Math.max(1, options.sample ?? 3)) : requests;
  const tokens: number[] = [];
  for (const r of counted) tokens.push(await client.countTokens({ ...r, signal: options.signal }));
  const length = (r: { system: string; user: string }): number => r.system.length + r.user.length;

  let perChunk: number[];
  let inputTokens: number;
  if (!sampled) {
    perChunk = tokens;
    inputTokens = tokens.reduce((a, b) => a + b, 0);
  } else {
    const ratio = tokens.reduce((a, b) => a + b, 0) / counted.reduce((a, r) => a + length(r), 0);
    perChunk = requests.map((r) => length(r) * ratio);
    inputTokens = Math.round(perChunk.reduce((a, b) => a + b, 0));
  }
  let low = 0;
  let high = 0;
  for (const t of perChunk) {
    low += Math.min(MAX_OUTPUT_TOKENS, Math.round(t * OUTPUT_SHARE_LOW));
    high += Math.min(MAX_OUTPUT_TOKENS, Math.round(t * OUTPUT_SHARE_HIGH));
  }
  const cost = (out: number): number => (inputTokens * price.inputPerMTok + out * price.outputPerMTok) / 1_000_000;
  return {
    documents: plan.documents.length,
    chunks: plan.chunkCount,
    inputTokens,
    outputTokensLow: low,
    outputTokensHigh: high,
    costLow: cost(low),
    costHigh: cost(high),
    sampled,
  };
}

const money = (n: number): string => `$${n.toFixed(2)}`;
const plural = (n: number, word: string): string => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

/** One plain sentence for a person to read before agreeing to spend money. */
export function formatEstimate(e: Estimate, model: string): string {
  if (e.chunks === 0) return 'Nothing to send: no document has any text.';
  return (
    `${plural(e.documents, 'document')} in ${plural(e.chunks, 'part')}, about ${e.inputTokens.toLocaleString('en-US')} input tokens on ${model}. ` +
    `Estimated cost: ${money(e.costLow)} to ${money(e.costHigh)} (an estimate; the real cost may differ).`
  );
}
