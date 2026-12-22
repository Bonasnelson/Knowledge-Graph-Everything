import {
  analyze,
  searchGraph,
  type Graph,
  type LlmClient,
  type LlmPlan,
  type PdfJs,
  type ScanFile,
} from '../../../../src/core/index.js';
import { buildFromScanFiles, collectFiles } from '../lib/build.js';
import { exportZip } from '../lib/export.js';
import type { InputFile, SkippedInput } from '../lib/input.js';
import { documentsOf, estimateOnDevice, planModel, runModel } from '../lib/llm.js';
import { buildView } from '../lib/view.js';
import type { Backend, EntityDetail, ExportFile, Handlers, LoadRequest, LoadResult, ModelOffer, ModelOutcome } from './types.js';

// The engine: holds the current graph and answers the screens. It has no knowledge of workers, so the tests run
// it directly and the worker is a thin message adapter around it.

export interface ServiceDeps {
  pdfjs: () => Promise<PdfJs>;
  /** Makes the model client. Replaced in tests and by the desktop app. */
  makeClient?: (options: { apiKey?: string; model?: string }) => Promise<LlmClient>;
  /** Reads a file the desktop app listed; the page's own files come with their bytes. */
  readNative?: (path: string) => Promise<Uint8Array>;
}

const MAX_NEIGHBOURS = 60;
const MAX_LIST = 100;

async function defaultClient(options: { apiKey?: string; model?: string }): Promise<LlmClient> {
  const { createAnthropicClient } = await import('../../../../src/llm/anthropic.js');
  return createAnthropicClient({ apiKey: options.apiKey ?? '', model: options.model, browser: true });
}

export class Service implements Backend {
  private files: ScanFile[] = [];
  private graph: Graph = { entities: [], relationships: [], unresolved: [] };
  private project = 'graph';
  private skipped: SkippedInput[] = [];
  private notes: string[] = [];
  private plan: LlmPlan | undefined;
  private byId = new Map<string, Graph['entities'][number]>();

  constructor(private readonly deps: ServiceDeps) {}

  private result(): LoadResult {
    return {
      summary: { project: this.project, entities: this.graph.entities.length, relationships: this.graph.relationships.length, unresolved: this.graph.unresolved.length },
      view: buildView(this.graph),
      skipped: this.skipped,
      notes: this.notes,
    };
  }

  private rebuild(): void {
    this.graph = buildFromScanFiles(this.files, this.project).graph;
    this.byId = new Map(this.graph.entities.map((e) => [e.id, e]));
  }

  async load(request: LoadRequest, handlers: Handlers = {}): Promise<LoadResult> {
    const inputs: InputFile[] = request.files.map((f) => ({
      path: f.path,
      size: f.size,
      read: async () => {
        if (f.blob !== undefined) return new Uint8Array(await f.blob.arrayBuffer());
        if (this.deps.readNative === undefined) throw new Error('No way to read this file.');
        return this.deps.readNative(f.path);
      },
    }));
    const read = await collectFiles(inputs, request.pasted, {
      pdfjs: this.deps.pdfjs,
      signal: handlers.signal,
      onProgress: (done, total, path) => handlers.onProgress?.({ stage: 'reading', done, total, path }),
    });
    handlers.onProgress?.({ stage: 'building', done: 0, total: 1 });
    this.project = request.project.trim() === '' ? 'graph' : request.project.trim();
    this.files = read.files;
    this.skipped = read.skipped;
    this.notes = read.notes;
    this.plan = undefined;
    this.rebuild();
    handlers.onProgress?.({ stage: 'building', done: 1, total: 1 });
    return this.result();
  }

  async modelOffer(): Promise<ModelOffer> {
    this.plan = planModel(this.files);
    const documents = documentsOf(this.files).length;
    if (this.plan.chunkCount === 0) return { documents, chunks: 0, text: 'There are no documents with text for the model to read.' };
    const estimate = await estimateOnDevice(this.plan);
    return { documents: estimate.documents, chunks: estimate.chunks, text: estimate.text };
  }

  async runModel(options: { apiKey?: string; model?: string }, handlers: Handlers = {}): Promise<ModelOutcome> {
    const plan = this.plan ?? planModel(this.files);
    const client = await (this.deps.makeClient ?? defaultClient)(options);
    const run = await runModel(this.files, plan, client, {
      signal: handlers.signal,
      onProgress: (done, total, path) => handlers.onProgress?.({ stage: 'model', done, total, path }),
    });
    this.files = run.files;
    this.rebuild();
    return { ...this.result(), failed: run.failed, aborted: run.aborted };
  }

  async search(query: string) {
    return searchGraph(this.graph, query, { limit: 20 });
  }

  async detail(id: string): Promise<EntityDetail> {
    const e = this.byId.get(id);
    if (e === undefined) throw new Error('That item is not in the graph.');
    const all = [];
    for (const r of this.graph.relationships) {
      const out = r.source_entity_id === id;
      if (!out && r.target_entity_id !== id) continue;
      const other = this.byId.get(out ? r.target_entity_id : r.source_entity_id);
      if (other === undefined) continue;
      all.push({
        id: other.id,
        name: other.name,
        kind: other.kind,
        type: r.relationship_type,
        direction: out ? ('out' as const) : ('in' as const),
        ...(r.evidence !== undefined ? { evidence: r.evidence } : {}),
        ...(r.line_number !== undefined ? { line: r.line_number } : {}),
      });
    }
    return {
      id: e.id,
      name: e.name,
      kind: e.kind,
      ...(e.description !== undefined ? { description: e.description } : {}),
      ...(e.file_path !== undefined ? { file: e.file_path } : {}),
      ...(e.line_start !== undefined ? { line: e.line_start } : {}),
      neighbours: all.slice(0, MAX_NEIGHBOURS),
      more: all.length > MAX_NEIGHBOURS,
    };
  }

  private nameOf(id: string): string {
    return this.byId.get(id)?.name ?? id;
  }

  async hubs() {
    // Every link type but containment, so a graph of documents (mentions, relates-to) has hubs too, not only code.
    const types = [...new Set(this.graph.relationships.map((r) => r.relationship_type))].filter((t) => t !== 'contains');
    return analyze.hubs(this.graph, { top: 15, types }).map((h) => ({ id: h.id, name: this.nameOf(h.id), kind: h.kind, fanIn: h.fanIn, fanOut: h.fanOut }));
  }

  async cycles() {
    return analyze.cycles(this.graph).slice(0, MAX_LIST).map((c) => ({ ids: c.path, names: c.path.map((id) => this.nameOf(id)) }));
  }

  async impact(id: string) {
    return analyze.impact(this.graph, id).slice(0, MAX_LIST).map((h) => ({ id: h.id, name: this.nameOf(h.id), kind: h.kind, depth: h.depth }));
  }

  async exportZip(format: string): Promise<ExportFile> {
    return exportZip(this.graph, format, this.project);
  }
}
