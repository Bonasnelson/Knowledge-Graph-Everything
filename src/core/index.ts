// The browser-safe surface: everything here runs without a disk, a database or any Node built-in.
// The web and desktop apps import from this file; test/core-portable.test.ts keeps it that way.
export { buildFromFiles, resolveAndValidate, projectNameOf } from './pipeline.js';
export type { BuildFromFilesOptions, BuildFromFilesResult } from './pipeline.js';
export { exportGraph, ADAPTERS, FORMATS } from '../export/index.js';
export { MemorySink } from '../export/sink.js';
export { ExportError } from '../export/names.js';
export { setGoParser } from '../extract/go.js';
export { setPythonParser } from '../extract/python.js';
export { searchGraph, tokenize, SearchError } from '../search.js';
export * as analyze from '../analysis.js';
export { sha256Hex, sha256HexBytes } from './sha256.js';
export { DOCUMENT_EXTENSIONS, MAX_DOCUMENT_CHARS, PASTED_TEXT_PATH, documentKindOf, pastedTextFile, readDocument, readDocumentFile } from './documents/index.js';
export type { DocumentKind, ReadDocumentOptions } from './documents/index.js';
export { isSecretPath } from './secret-paths.js';
export { DocumentError } from './documents/errors.js';
export type { PdfJs } from './documents/pdf.js';
export type { Graph, ExportAdapter, ExportOptions, ExportReport, MemorySink as MemorySinkShape, Problem } from '../contracts.js';
export type { Entity, Relationship, Unresolved, EntityKind, RelType } from '../schema.js';
export type { ScanFile } from '../scan.js';
export type { LlmClient, LlmRequest, LlmErrorCode } from './llm/client.js';
export { LlmError } from './llm/client.js';
export { planRun, runPlan, DEFAULT_CHUNK_CHARS, DEFAULT_CONCURRENCY } from './llm/run.js';
export type { LlmPlan, LlmRunResult } from './llm/run.js';
export { estimateRun, formatEstimate, DEFAULT_PRICE } from './llm/estimate.js';
export type { Estimate, Price } from './llm/estimate.js';
export type { LlmExtraction } from './llm/types.js';
