import { DocumentError, documentKindOf, isSecretPath, readDocumentFile, sha256HexBytes, type PdfJs, type ScanFile } from '../../../../src/core/index.js';

// From what the person picked (files, a folder) to the files the pipeline reads. Pure TypeScript: no DOM,
// so it runs the same in the worker and in the tests. Files are read lazily, so one that is skipped is never loaded.

export interface InputFile {
  /** Path inside the picked folder, with `/` or `\` separators. */
  path: string;
  size: number;
  read(): Promise<Uint8Array>;
}
export interface SkippedInput {
  path: string;
  reason: string;
}
export interface InputResult {
  files: ScanFile[];
  skipped: SkippedInput[];
  /** Things worth telling the person that are not about one skipped file. */
  notes: string[];
}
export interface InputLimits {
  maxFiles: number;
  maxTotalBytes: number;
  /** Code, json, yaml. */
  maxCodeBytes: number;
  maxDocumentBytes: number;
}
export const DEFAULT_INPUT_LIMITS: InputLimits = { maxFiles: 2000, maxTotalBytes: 200 * 1024 * 1024, maxCodeBytes: 1_000_000, maxDocumentBytes: 25 * 1024 * 1024 };

export interface ReadInputsOptions {
  limits?: Partial<InputLimits>;
  /** PDF reader for the page, or a function that loads it on first use. */
  pdfjs?: PdfJs | (() => Promise<PdfJs>);
  onProgress?: (done: number, total: number, path: string) => void;
  signal?: AbortSignal;
}

/** The whole selection is refused (too many files, too big, cancelled). The message is for the person. */
export class InputError extends Error {}

const IGNORED_FOLDERS = new Set(['node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', 'target', '.kg', '.next', '.svelte-kit', '.venv', 'venv', '__pycache__', 'coverage', '.cache']);

const CODE_LANGUAGES: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  md: 'markdown', markdown: 'markdown',
  json: 'json',
  yaml: 'yaml', yml: 'yaml',
};
// The Python and Go parsers are not bundled in the page yet.
const NOT_IN_BROWSER = new Set(['py', 'pyi', 'go']);

const SNIFF_BYTES = 8000;
const mb = (n: number): string => `${(n / (1024 * 1024)).toFixed(1)} MB`;

/** A clean relative path, or undefined when it climbs out of the folder. Names are kept as typed: they are shown as text only. */
function cleanPath(raw: string): string | undefined {
  const parts: string[] = [];
  for (const part of raw.replace(/\\/g, '/').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') return undefined;
    parts.push(part);
  }
  return parts.length === 0 ? undefined : parts.join('/');
}

function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase();
}

/** A folder picker puts the folder's own name in front of every path; drop it when every file shares it. */
export function stripCommonRoot<T extends { path: string }>(files: readonly T[]): T[] {
  const firsts = new Set<string>();
  for (const f of files) {
    const parts = f.path.replace(/\\/g, '/').split('/').filter((p) => p !== '' && p !== '.');
    if (parts.length < 2) return [...files];
    firsts.add(parts[0]!);
  }
  if (firsts.size !== 1) return [...files];
  return files.map((f) => ({ ...f, path: f.path.replace(/\\/g, '/').split('/').filter((p) => p !== '' && p !== '.').slice(1).join('/') }));
}

const DOCUMENT_REASON: Record<DocumentError['code'], string> = {
  corrupt: 'corrupt file',
  encrypted: 'encrypted file',
  'too-large': 'too large once unpacked',
  unsupported: 'unreadable',
  unavailable: 'no PDF reader is available',
};

interface Planned {
  path: string;
  size: number;
  read(): Promise<Uint8Array>;
  language: string;
  isDocument: boolean;
}

export async function readInputs(inputs: readonly InputFile[], options: ReadInputsOptions = {}): Promise<InputResult> {
  const limits = { ...DEFAULT_INPUT_LIMITS, ...options.limits };
  const skipped: SkippedInput[] = [];
  const notes: string[] = [];
  const planned: Planned[] = [];
  const seen = new Set<string>();
  const check = (): void => {
    if (options.signal?.aborted === true) throw new InputError('Cancelled.');
  };
  check();

  // 1. Decide from the names and sizes alone, so nothing is read before the limits are known.
  for (const input of inputs) {
    const path = cleanPath(input.path);
    if (path === undefined) {
      skipped.push({ path: input.path, reason: 'unsafe path' });
      continue;
    }
    if (seen.has(path)) {
      notes.push(`${path} was picked twice; the first one is used.`);
      continue;
    }
    seen.add(path);
    const folders = path.split('/').slice(0, -1);
    if (folders.some((p) => IGNORED_FOLDERS.has(p))) {
      skipped.push({ path, reason: 'ignored folder (dependencies, build output or version control)' });
      continue;
    }
    if (isSecretPath(path)) {
      skipped.push({ path, reason: 'looks like a secret (key, password or token file), so it was not read' });
      continue;
    }
    const ext = extensionOf(path);
    const kind = documentKindOf(path);
    const language = kind ?? CODE_LANGUAGES[ext];
    if (language === undefined) {
      skipped.push({ path, reason: NOT_IN_BROWSER.has(ext) || path.endsWith('/go.mod') || path === 'go.mod' ? 'code in this language is not supported in the browser yet' : 'not a supported file type' });
      continue;
    }
    const cap = kind === undefined ? limits.maxCodeBytes : limits.maxDocumentBytes;
    if (input.size > cap) {
      skipped.push({ path, reason: `too large (${mb(input.size)}; the limit is ${mb(cap)})` });
      continue;
    }
    planned.push({ path, size: input.size, read: input.read, language, isDocument: kind !== undefined });
  }

  if (planned.length > limits.maxFiles) {
    throw new InputError(`There are ${planned.length.toLocaleString('en-US')} files to read; the limit is ${limits.maxFiles.toLocaleString('en-US')}. Pick a smaller folder.`);
  }
  const total = planned.reduce((n, p) => n + p.size, 0);
  if (total > limits.maxTotalBytes) {
    throw new InputError(`The files add up to ${mb(total)}; the total limit is ${mb(limits.maxTotalBytes)}. Pick a smaller folder.`);
  }

  // 2. Read them one at a time.
  const files: ScanFile[] = [];
  let done = 0;
  for (const p of planned) {
    check();
    try {
      const bytes = await p.read();
      if (p.isDocument) {
        files.push(await readDocumentFile(p.path, bytes, { pdfjs: options.pdfjs }));
      } else if (bytes.subarray(0, SNIFF_BYTES).includes(0)) {
        skipped.push({ path: p.path, reason: 'binary file' });
      } else {
        files.push({ path: p.path, language: p.language, size: bytes.length, hash: sha256HexBytes(bytes), content: new TextDecoder('utf-8').decode(bytes) });
      }
    } catch (error) {
      skipped.push({ path: p.path, reason: error instanceof DocumentError ? DOCUMENT_REASON[error.code] : 'could not be read' });
    }
    done += 1;
    options.onProgress?.(done, planned.length, p.path);
  }
  return { files, skipped, notes };
}
