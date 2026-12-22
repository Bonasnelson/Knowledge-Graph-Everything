import { resolveConfig, type UserConfig } from '../config.js';
import { estimateRun, formatEstimate } from '../core/llm/estimate.js';
import type { LlmClient } from '../core/llm/client.js';
import { planRun, runPlan } from '../core/llm/run.js';
import { scan, type ScanFile } from '../scan.js';
import { safePrint } from '../redact.js';

// The network step of `kg build --documents --llm`: find the documents, show what it would cost, and (only with
// the user's yes) ask the model about each one. The result is the same files with the checked answer attached.
// The build itself then runs offline as usual.

const DOCUMENT_LANGUAGES = new Set(['text', 'pdf', 'docx', 'markdown']);

export interface PrepareOptions {
  root: string;
  user?: UserConfig;
  allowBroadRoot?: boolean;
  /** Files that do not come from the folder, such as pasted text. */
  extraFiles?: ScanFile[];
  client: LlmClient;
  /** Without it the run stops after the estimate and the model reads nothing. */
  confirmed: boolean;
  out(text: string): void;
  err(text: string): void;
}

/** `files` are the documents with their model result attached, ready for BuildOptions.extraFiles. Absent when the run stops here. */
export interface Prepared {
  files?: ScanFile[];
}

export async function prepareLlmFiles(opts: PrepareOptions): Promise<Prepared> {
  const scanned = await scan(resolveConfig(opts.root, opts.user), { allowBroadRoot: opts.allowBroadRoot, documents: true });
  const byPath = new Map(scanned.files.filter((f) => DOCUMENT_LANGUAGES.has(f.language)).map((f) => [f.path, f]));
  for (const f of opts.extraFiles ?? []) byPath.set(f.path, f);
  const documents = [...byPath.values()];

  const plan = planRun(documents);
  if (plan.chunkCount === 0) {
    opts.out('No documents with text to send. Building without the model.\n');
    return { files: opts.extraFiles };
  }

  const estimate = await estimateRun(plan, opts.client);
  opts.out(formatEstimate(estimate, opts.client.model) + '\n');
  if (!opts.confirmed) {
    opts.out('Nothing was sent for extraction and no graph was built. Run the same command with --yes to go ahead.\n');
    return {};
  }

  const run = await runPlan(plan, opts.client, {
    onProgress: (p) => opts.err(`model: ${p.done} of ${p.total} parts (${safePrint(p.path)})\n`),
  });
  for (const f of run.failed) opts.err(`${safePrint(f.path)}: the model gave no usable answer (${safePrint(f.reason)}); using the local extractor for it.\n`);
  const files = documents.filter((d) => run.results.has(d.path)).map((d) => ({ ...d, llm: run.results.get(d.path) }));
  return { files };
}
