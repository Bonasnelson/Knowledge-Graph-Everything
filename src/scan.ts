import { createHash } from 'node:crypto';
import { open, readdir, lstat, realpath, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, parse, resolve, sep } from 'node:path';
import picomatch from 'picomatch';
import ignore, { type Ignore } from 'ignore';
import { SECRET_DENY_GLOBS, type KgConfig } from './config.js';
import { DocumentError } from './core/documents/errors.js';
import { documentKindOf, readDocumentFile } from './core/documents/index.js';
import type { PdfJs } from './core/documents/pdf.js';
import { loadPdfJs } from './core/documents/pdf-node.js';
import type { LlmExtraction } from './core/llm/types.js';

export type SkipReason =
  | 'secret-deny-list'
  | 'symlink'
  | 'outside-root'
  | 'too-large'
  | 'binary'
  | 'long-line'
  | 'unsupported'
  | 'unreadable'
  // Documents only (`documents: true`):
  | 'corrupt'
  | 'encrypted'
  | 'reader-missing';

export interface ScanFile {
  path: string;
  hash: string;
  size: number;
  language: string;
  content: string;
  /** Things worth telling the user about a document, such as "no text found". Absent for code. */
  notes?: string[];
  /** A checked LLM extraction for this document. When present it replaces the local term heuristics. */
  llm?: LlmExtraction;
}
export interface Skipped {
  path: string;
  reason: SkipReason;
}
export interface ScanResult {
  files: ScanFile[];
  skipped: Skipped[];
  /** True when the maxFiles limit stopped the scan early. */
  truncated: boolean;
  /** With `listOnly`: the paths a full scan would open, in walk order. Nothing is opened or read. */
  listed?: string[];
}
export interface ScanOptions {
  /** Allow a filesystem root or home directory as the scan root. */
  allowBroadRoot?: boolean;
  /** Called with the relative path just before a source file is opened. Lets tests prove what was never read. */
  onOpen?: (path: string) => void;
  /** Also read `.txt`, `.pdf` and `.docx` files, as text. Off by default: they are skipped as unsupported. */
  documents?: boolean;
  /** The pdf.js runtime, or a function that loads it. Default: the optional `pdfjs-dist` package, loaded on first use. */
  pdfjs?: PdfJs | (() => Promise<PdfJs>);
  /** Largest document file read, in bytes. */
  maxDocumentBytes?: number;
  /** Only list the files a scan would read, in `listed`, without opening any. For a quick check of what is new. */
  listOnly?: boolean;
}

export const DEFAULT_MAX_DOCUMENT_BYTES = 25 * 1024 * 1024;

const DOCUMENT_SKIP: Record<DocumentError['code'], SkipReason> = {
  corrupt: 'corrupt',
  encrypted: 'encrypted',
  'too-large': 'too-large',
  unsupported: 'unreadable',
  unavailable: 'reader-missing',
};

const LANGUAGES: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  md: 'markdown', markdown: 'markdown',
  json: 'json',
  yaml: 'yaml', yml: 'yaml',
  py: 'python', pyi: 'python',
  go: 'go',
  java: 'java',
  cs: 'csharp',
  php: 'php',
  rs: 'rust',
};

const MATCH_OPTS = { dot: true } as const;
const SNIFF_BYTES = 8000;
const MAX_GITIGNORE_BYTES = 1_000_000;

function languageOf(name: string): string | undefined {
  if (name === 'go.mod') return 'gomod';
  if (name === 'Cargo.toml') return 'cargo';
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? undefined : LANGUAGES[name.slice(dot + 1).toLowerCase()];
}

function sameDir(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

interface GitignoreLevel {
  base: string; // relative dir the .gitignore lives in, '' for the root
  ig: Ignore;
}

async function loadGitignore(abs: string): Promise<Ignore | undefined> {
  try {
    const st = await lstat(abs);
    if (!st.isFile() || st.size > MAX_GITIGNORE_BYTES) return undefined;
    return ignore().add(await readFile(abs, 'utf8'));
  } catch {
    return undefined;
  }
}

function isGitignored(levels: GitignoreLevel[], rel: string, isDir: boolean): boolean {
  for (const { base, ig } of levels) {
    const sub = base === '' ? rel : rel.startsWith(base + '/') ? rel.slice(base.length + 1) : undefined;
    if (sub === undefined || sub === '') continue;
    if (ig.ignores(isDir ? sub + '/' : sub)) return true;
  }
  return false;
}

export async function scan(config: KgConfig, opts: ScanOptions = {}): Promise<ScanResult> {
  const realRoot = await realpath(resolve(config.root));
  if (!opts.allowBroadRoot) {
    const broad = [parse(realRoot).root, await realpath(homedir()).catch(() => homedir())];
    if (broad.some((b) => sameDir(resolve(b), realRoot))) {
      throw new Error(`Refusing to scan ${realRoot}: it is a filesystem root or home directory. Pass --yes to allow it.`);
    }
  }

  // The deny-list is the fixed constant, not config.exclude: config can only add to the excludes.
  // Case-insensitive: on Windows and macOS `.ENV` is the same file as `.env`.
  const isDenied = picomatch([...SECRET_DENY_GLOBS], { ...MATCH_OPTS, nocase: true });
  const isExcluded = picomatch(config.exclude.filter((g) => !SECRET_DENY_GLOBS.includes(g)), MATCH_OPTS);
  const { limits } = config;

  const files: ScanFile[] = [];
  const skipped: Skipped[] = [];
  const listed: string[] = [];
  let truncated = false;

  async function readSource(rel: string, abs: string, language: string): Promise<void> {
    let real: string;
    try {
      real = await realpath(abs);
    } catch {
      skipped.push({ path: rel, reason: 'unreadable' });
      return;
    }
    if (!real.startsWith(realRoot + sep)) {
      skipped.push({ path: rel, reason: 'outside-root' });
      return;
    }
    opts.onOpen?.(rel);
    let handle;
    try {
      handle = await open(abs, 'r');
      const st = await handle.stat();
      if (!st.isFile()) {
        skipped.push({ path: rel, reason: 'unreadable' });
        return;
      }
      const isDocument = opts.documents === true && documentKindOf(rel) !== undefined;
      const maxBytes = isDocument ? (opts.maxDocumentBytes ?? DEFAULT_MAX_DOCUMENT_BYTES) : limits.maxFileBytes;
      if (st.size > maxBytes) {
        skipped.push({ path: rel, reason: 'too-large' });
        return;
      }
      // Enforce the limit on the bytes actually read, not only on the stat size.
      const buf = Buffer.alloc(isDocument ? Math.min(st.size, maxBytes) + 1 : maxBytes + 1);
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      if (bytesRead > maxBytes) {
        skipped.push({ path: rel, reason: 'too-large' });
        return;
      }
      const bytes = buf.subarray(0, bytesRead);
      if (isDocument) {
        try {
          files.push(await readDocumentFile(rel, bytes, { pdfjs: opts.pdfjs ?? loadPdfJs }));
        } catch (err) {
          skipped.push({ path: rel, reason: err instanceof DocumentError ? DOCUMENT_SKIP[err.code] : 'corrupt' });
        }
        return;
      }
      if (bytes.subarray(0, SNIFF_BYTES).includes(0)) {
        skipped.push({ path: rel, reason: 'binary' });
        return;
      }
      const text = bytes.toString('utf8').replace(/^\uFEFF/, '');
      if (text.split('\n').some((l) => l.length > limits.maxLineLength)) {
        skipped.push({ path: rel, reason: 'long-line' });
        return;
      }
      files.push({
        path: rel,
        hash: createHash('sha256').update(bytes).digest('hex'),
        size: bytesRead,
        language,
        content: text,
      });
    } catch {
      skipped.push({ path: rel, reason: 'unreadable' });
    } finally {
      await handle?.close();
    }
  }

  async function walk(relDir: string, levels: GitignoreLevel[], denied: boolean): Promise<void> {
    const absDir = relDir === '' ? realRoot : join(realRoot, relDir);
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      skipped.push({ path: relDir || '.', reason: 'unreadable' });
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    let here = levels;
    if (entries.some((e) => e.name === '.gitignore' && e.isFile())) {
      const ig = await loadGitignore(join(absDir, '.gitignore'));
      if (ig) here = [...levels, { base: relDir, ig }];
    }

    for (const e of entries) {
      if (truncated) return;
      const rel = relDir === '' ? e.name : `${relDir}/${e.name}`;

      if (e.isDirectory()) {
        const dirDenied = denied || isDenied(rel + '/_');
        // A denied directory is still listed so every file in it can be reported; it is never opened.
        if (!dirDenied && (isExcluded(rel + '/_') || isGitignored(here, rel, true))) continue;
        await walk(rel, here, dirDenied);
        continue;
      }

      if (denied || isDenied(rel)) {
        skipped.push({ path: rel, reason: 'secret-deny-list' });
        continue;
      }
      if (isExcluded(rel) || isGitignored(here, rel, false)) continue;
      if (e.isSymbolicLink()) {
        skipped.push({ path: rel, reason: 'symlink' });
        continue;
      }
      if (!e.isFile()) continue;

      const language = (opts.documents === true ? documentKindOf(e.name) : undefined) ?? languageOf(e.name);
      if (!language) {
        skipped.push({ path: rel, reason: 'unsupported' });
        continue;
      }
      if (files.length + listed.length >= limits.maxFiles) {
        truncated = true;
        return;
      }
      if (opts.listOnly) listed.push(rel);
      else await readSource(rel, join(absDir, e.name), language);
    }
  }

  await walk('', [], false);

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  skipped.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return opts.listOnly ? { files, skipped, truncated, listed } : { files, skipped, truncated };
}
