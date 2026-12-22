import { estimateRun, formatEstimate, planRun, runPlan, type Estimate, type LlmClient, type LlmPlan, type LlmRunResult, type ScanFile } from '../../../../src/core/index.js';

// The optional model step of the page. It runs after the local graph exists, so a wrong key, a refusal or a lost
// connection never costs the person their graph. The estimate is made on the device, so no text leaves the page
// until the person has seen the cost and said yes.

const DOCUMENT_LANGUAGES = new Set(['text', 'markdown', 'docx', 'pdf']);

export const documentsOf = (files: readonly ScanFile[]): ScanFile[] => files.filter((f) => DOCUMENT_LANGUAGES.has(f.language));

export const planModel = (files: readonly ScanFile[]): LlmPlan => planRun(documentsOf(files));

export interface DeviceEstimate extends Estimate {
  /** The sentence to show: range, model and a note that it was counted on the device. */
  text: string;
}

// English prose averages about four characters per token; code and other languages run closer to three.
// Three is the safe side: the estimate leans high rather than low.
const CHARS_PER_TOKEN = 3;

/** The cost range for a plan, counted with a rule of thumb instead of by the service, so nothing is sent. */
export async function estimateOnDevice(plan: LlmPlan, model = 'claude-opus-5-5'): Promise<DeviceEstimate> {
  const counter: LlmClient = {
    model,
    countTokens: async ({ system, user }) => Math.ceil((system.length + user.length) / CHARS_PER_TOKEN),
    complete: async () => {
      throw new Error('the estimate never asks the model anything');
    },
  };
  const estimate = await estimateRun(plan, counter);
  return { ...estimate, text: `${formatEstimate(estimate, model)} Tokens were counted on this device, so the numbers are approximate.` };
}

export interface ModelRunResult {
  /** Every file, with the checked answer attached to the documents the model read. The input list is not changed. */
  files: ScanFile[];
  failed: LlmRunResult['failed'];
  aborted: boolean;
}

/** Ask the model about each document. Throws a rejected key (`LlmError` with code `auth`); other failures leave that document local. */
export async function runModel(
  files: readonly ScanFile[],
  plan: LlmPlan,
  client: LlmClient,
  options: { signal?: AbortSignal; onProgress?: (done: number, total: number, path: string) => void } = {},
): Promise<ModelRunResult> {
  const run = await runPlan(plan, client, { signal: options.signal, onProgress: (p) => options.onProgress?.(p.done, p.total, p.path) });
  return { files: files.map((f) => (run.results.has(f.path) ? { ...f, llm: run.results.get(f.path) } : f)), failed: run.failed, aborted: run.aborted };
}
