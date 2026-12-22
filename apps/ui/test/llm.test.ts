import { describe, expect, it } from 'vitest';
import { LlmError, type LlmClient, type ScanFile } from '../../../src/core/index.js';
import { documentsOf, estimateOnDevice, planModel, runModel } from '../src/lib/llm.js';

const doc = (path: string, content: string, language = 'text'): ScanFile => ({ path, language, content, size: content.length, hash: 'h' + path });
const TEXT = 'Ada Lovelace met Charles Babbage in London.\n\nAda Lovelace wrote about the Analytical Engine.\n';
const KEY = ['sk', 'ant', 'fake', '0123456789abcdef'].join('-');

function client(opts: { fail?: LlmError; seen?: string[] } = {}): LlmClient {
  return {
    model: 'fake-model',
    countTokens: async () => {
      throw new Error('the page must count on the device, not by asking the service');
    },
    complete: async (req) => {
      opts.seen?.push(req.user);
      if (opts.fail) throw opts.fail;
      return {
        entities: [{ name: 'Ada Lovelace', type: 'person', aliases: [], description: 'Mathematician', quotes: ['Ada Lovelace met'] }],
        relations: [],
      };
    },
  };
}

describe('model step', () => {
  it('picks documents only: text, markdown, word and pdf, not code', () => {
    const files = [doc('a.txt', 'x'), doc('b.md', 'x', 'markdown'), doc('c.docx', 'x', 'docx'), doc('d.pdf', 'x', 'pdf'), doc('e.ts', 'x', 'typescript'), doc('f.json', 'x', 'json')];
    expect(documentsOf(files).map((f) => f.path)).toEqual(['a.txt', 'b.md', 'c.docx', 'd.pdf']);
  });

  it("estimates on the device: no client, no network, a range that grows with the text", async () => {
    const small = await estimateOnDevice(planModel([doc('a.txt', TEXT)]));
    const big = await estimateOnDevice(planModel([doc('a.txt', TEXT.repeat(50))]));
    expect(small.chunks).toBe(1);
    expect(small.inputTokens).toBeGreaterThan(0);
    expect(small.costLow).toBeGreaterThan(0);
    expect(small.costHigh).toBeGreaterThan(small.costLow);
    // The fixed instructions dominate a short text, so compare the growth: 49 more copies at about 3 characters per token.
    expect(big.inputTokens - small.inputTokens).toBeGreaterThan(Math.floor((49 * TEXT.length) / 3) - 5);
    expect(small.text).toMatch(/Estimated cost: \$/);
    expect(small.text).toMatch(/on this device|approximate/i);
  });

  it('plans nothing for a folder without documents', () => {
    expect(planModel([doc('e.ts', 'export {}', 'typescript')]).chunkCount).toBe(0);
  });

  it('attaches the checked answer to the document and leaves the other files and the input list alone', async () => {
    const files = [doc('a.txt', TEXT), doc('e.ts', 'export const a = 1;\n', 'typescript')];
    const before = JSON.stringify(files);
    const seen: string[] = [];
    const r = await runModel(files, planModel(files), client({ seen }));
    expect(JSON.stringify(files)).toBe(before);
    expect(r.failed).toEqual([]);
    expect(r.files.map((f) => f.path)).toEqual(['a.txt', 'e.ts']);
    expect(r.files[0]!.llm!.entities.map((e) => e.name)).toEqual(['Ada Lovelace']);
    expect(r.files[1]!.llm).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toContain('export const a');
    expect(JSON.stringify(r)).not.toContain(KEY);
  });

  it('keeps the local result for a document the model could not read, and lists it', async () => {
    const files = [doc('a.txt', TEXT)];
    const r = await runModel(files, planModel(files), client({ fail: new LlmError('refusal', 'declined') }));
    expect(r.files[0]!.llm).toBeUndefined();
    expect(r.failed.map((f) => f.path)).toEqual(['a.txt']);
  });

  it('throws a rejected key, so the page can keep what it already has', async () => {
    const files = [doc('a.txt', TEXT)];
    await expect(runModel(files, planModel(files), client({ fail: new LlmError('auth', 'The API key was not accepted (401).') }))).rejects.toMatchObject({ code: 'auth' });
  });

  it('reports progress and stops when cancelled', async () => {
    const files = [doc('a.txt', TEXT), doc('b.txt', TEXT)];
    const seen: string[] = [];
    await runModel(files, planModel(files), client(), { onProgress: (d, t) => seen.push(`${d}/${t}`) });
    expect(seen.at(-1)).toBe('2/2');
    const ctl = new AbortController();
    ctl.abort();
    const r = await runModel(files, planModel(files), client(), { signal: ctl.signal });
    expect(r.aborted).toBe(true);
    expect(r.files.every((f) => f.llm === undefined)).toBe(true);
  });
});
