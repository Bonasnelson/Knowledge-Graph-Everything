import { describe, it, expect } from 'vitest';
import { estimateRun, formatEstimate, DEFAULT_PRICE } from '../src/core/llm/estimate.js';
import { planRun } from '../src/core/llm/run.js';
import { SYSTEM_PROMPT, userMessage } from '../src/core/llm/prompt.js';
import type { LlmClient } from '../src/core/llm/client.js';

function counting(tokensFor: (system: string, user: string) => number): LlmClient & { calls: number } {
  const c = {
    calls: 0,
    model: 'fake',
    async countTokens(req: { system: string; user: string }) {
      c.calls++;
      return tokensFor(req.system, req.user);
    },
    async complete() {
      throw new Error('the estimate must not run the model');
    },
  };
  return c;
}

describe('estimateRun', () => {
  it('counts every chunk of a small plan and gives a dollar range', async () => {
    const plan = planRun([{ path: 'a.txt', content: 'Ada.\n\nBob.' }], { maxChunkChars: 6 });
    expect(plan.chunkCount).toBe(2);
    const client = counting(() => 1000);
    const e = await estimateRun(plan, client, {});
    expect(client.calls).toBe(2);
    expect(e).toMatchObject({ documents: 1, chunks: 2, inputTokens: 2000, outputTokensLow: 100, outputTokensHigh: 700, sampled: false });
    // 2000 input at $4/MTok = 0.008; output 100..700 at $20/MTok = 0.002..0.014
    expect(e.costLow).toBeCloseTo(0.01, 6);
    expect(e.costHigh).toBeCloseTo(0.022, 6);
  });

  it('samples a big plan and scales by characters', async () => {
    const content = Array.from({ length: 10 }, (_, i) => `Paragraph number ${i} about Ada.`).join('\n\n');
    const plan = planRun([{ path: 'big.txt', content }], { maxChunkChars: 40 });
    expect(plan.chunkCount).toBe(10);
    // The fake model uses exactly one token per two characters of the whole request.
    const client = counting((s, u) => (s.length + u.length) / 2);
    const e = await estimateRun(plan, client, { sample: 3 });
    expect(client.calls).toBe(3);
    expect(e.sampled).toBe(true);
    let chars = 0;
    for (const d of plan.documents) for (const c of d.chunks) chars += SYSTEM_PROMPT.length + userMessage(d.path, c.startLine, c.text).length;
    expect(e.inputTokens).toBe(Math.round(chars / 2));
  });

  it('applies a price override', async () => {
    const plan = planRun([{ path: 'a.txt', content: 'Ada.' }], {});
    const e = await estimateRun(plan, counting(() => 1_000_000), { price: { inputPerMTok: 1, outputPerMTok: 2 } });
    expect(e.costLow).toBeCloseTo(1 + 0.032, 6); // 1M in at $1; output is capped at 16,000 tokens per part, at $2
    expect(DEFAULT_PRICE).toEqual({ inputPerMTok: 4, outputPerMTok: 20 });
  });

  it('is zero and silent for nothing to send', async () => {
    const client = counting(() => 5);
    const e = await estimateRun(planRun([{ path: 'a.txt', content: '  ' }], {}), client, {});
    expect(client.calls).toBe(0);
    expect(e).toMatchObject({ documents: 0, chunks: 0, inputTokens: 0, costLow: 0, costHigh: 0 });
  });

  it('says it in plain words', async () => {
    const plan = planRun([{ path: 'a.txt', content: 'Ada.' }], {});
    const e = await estimateRun(plan, counting(() => 10_000), {});
    expect(formatEstimate(e, 'claude-opus-5-5')).toBe(
      '1 document in 1 part, about 10,000 input tokens on claude-opus-5-5. Estimated cost: $0.05 to $0.11 (an estimate; the real cost may differ).',
    );
  });
});
