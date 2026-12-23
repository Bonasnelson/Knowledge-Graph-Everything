import {
  analyze,
  AnalysisError,
  communities,
  diffGraphs,
  searchGraph,
  shortestPath,
  unusedCandidates,
  type Graph,
  type LlmClient,
  type LlmPlan,
  type PdfJs,
  type ScanFile,
} from '../../../../src/core/index.js';
import { buildFromScanFiles, collectFiles } from '../lib/build.js';
import { buildDiffView } from '../lib/diffview.js';
import { exportZip } from '../lib/export.js';
import { parseGraphFile } from '../lib/graphfile.js';
import type { InputFile, SkippedInput } from '../lib/input.js';
import { documentsOf, estimateOnDevice, planModel, runModel } from '../lib/llm.js';
import { buildView } from '../lib/view.js';
import type {
  Backend,
  ChangeRow,
  ChangesResult,
  CycleChangeRow,
  EntityDetail,
  ExportFile,
  GroupsResult,
  Handlers,
  LoadRequest,
  LinkChangeRow,
  LoadResult,
  PickedFile,
  ModelOffer,
  ModelOutcome,
  PathResult,
  PathStepRow,
  UnusedResult,
  UnusedRow,
} from './types.js';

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
const MAX_CHANGES = 200;

/** A file's name without the extension of the export that made it, for naming a graph. */
const stemOf = (path: string): string => path.replace(/^.*[\\/]/, '').replace(/(-json)?\.(json|zip)$/i, '') || 'graph';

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
  private saved = false;
  private plan: LlmPlan | undefined;
  private byId = new Map<string, Graph['entities'][number]>();

  constructor(private readonly deps: ServiceDeps) {}

  private result(): LoadResult {
    return {
      summary: {
        project: this.project,
        entities: this.graph.entities.length,
        relationships: this.graph.relationships.length,
        unresolved: this.graph.unresolved.length,
        ...(this.saved ? { saved: true } : {}),
      },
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
    this.saved = false;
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
    // A rebuild starts from the documents; a graph opened from a file has none, so the model would empty it.
    if (this.saved) throw new Error('This graph was opened from a file, so there are no documents for a model to read.');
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

  async groups(): Promise<GroupsResult> {
    const report = communities(this.graph);
    const groups = report.communities.slice(0, MAX_LIST).map((c, index) => ({ index, name: c.name, size: c.size, cohesion: c.cohesion, files: c.files }));
    // A symbol takes the group of the file it sits in, so the whole picture can be coloured, not only the files.
    const ofFile = new Map<string, number>();
    for (const g of groups) for (const id of g.files) ofFile.set(this.byId.get(id)?.file_path ?? id, g.index);
    const assign: Record<string, number> = {};
    for (const e of this.graph.entities) {
      const index = e.file_path === undefined ? undefined : ofFile.get(e.file_path);
      if (index !== undefined) assign[e.id] = index;
    }
    return { groups, modularity: report.modularity, assign };
  }

  async unused(): Promise<UnusedResult> {
    const report = unusedCandidates(this.graph);
    const row = (c: (typeof report.symbols)[number]): UnusedRow => {
      const r: UnusedRow = { id: c.id, name: this.nameOf(c.id), kind: c.kind, file: c.file, reason: c.reason, documented: c.documented };
      if (c.line !== undefined) r.line = c.line;
      return r;
    };
    return { symbols: report.symbols.slice(0, MAX_LIST).map(row), files: report.files.slice(0, MAX_LIST).map(row) };
  }

  async path(from: string, to: string): Promise<PathResult> {
    for (const id of [from, to]) if (!this.byId.has(id)) throw new Error('That item is not in the graph.');
    let found;
    try {
      found = shortestPath(this.graph, from, to, { includeTypes: true });
    } catch (e) {
      if (e instanceof AnalysisError) throw new Error(e.message.startsWith('from and to') ? 'Pick two different files.' : e.message);
      throw e;
    }
    if (found === null) return { found: false };
    const ids = [found.steps[0]!.from, ...found.steps.map((s) => s.to)];
    const steps = found.steps.map((s) => {
      const r: PathStepRow = { from: s.from, fromName: this.nameOf(s.from), to: s.to, toName: this.nameOf(s.to), type: s.type };
      if (s.line !== undefined) r.line = s.line;
      if (s.evidence !== undefined) r.evidence = s.evidence;
      return r;
    });
    return { found: true, steps, ids, confidence: found.confidence };
  }

  private async bytesOf(file: PickedFile): Promise<Uint8Array> {
    if (file.blob !== undefined) return new Uint8Array(await file.blob.arrayBuffer());
    if (this.deps.readNative === undefined) throw new Error('No way to read this file.');
    return this.deps.readNative(file.path);
  }

  async openGraph(file: PickedFile): Promise<LoadResult> {
    // Parsed first, so a bad file leaves the graph that is open untouched.
    const graph = parseGraphFile(await this.bytesOf(file));
    this.graph = graph;
    this.byId = new Map(graph.entities.map((e) => [e.id, e]));
    this.project = graph.entities.find((e) => e.kind === 'project')?.name ?? stemOf(file.path);
    this.files = [];
    this.skipped = [];
    this.notes = [];
    this.plan = undefined;
    this.saved = true;
    return this.result();
  }

  async compare(file: PickedFile): Promise<ChangesResult> {
    if (this.graph.entities.length === 0) throw new Error('Open or build a graph first; the comparison is made against it.');
    const base = parseGraphFile(await this.bytesOf(file));
    const diff = diffGraphs(base, this.graph);
    const baseById = new Map(base.entities.map((e) => [e.id, e]));
    const name = (id: string) => this.byId.get(id)?.name ?? baseById.get(id)?.name ?? id;

    const entities: ChangeRow[] = [
      ...diff.entities.added.map((e) => ({ id: e.id, name: name(e.id), kind: e.kind, change: 'added' as const })),
      ...diff.entities.removed.map((e) => ({ id: e.id, name: name(e.id), kind: e.kind, change: 'removed' as const })),
    ];
    const link = (change: 'added' | 'removed') => (r: (typeof diff.relationships.added)[number]): LinkChangeRow => {
      const row: LinkChangeRow = { change, from: r.from, fromName: name(r.from), to: r.to, toName: name(r.to), type: r.type };
      if (r.line !== undefined) row.line = r.line;
      return row;
    };
    const links = [...diff.relationships.added.map(link('added')), ...diff.relationships.removed.map(link('removed'))];
    const cycle = (change: 'added' | 'removed') => (c: (typeof diff.cycles.added)[number]): CycleChangeRow => ({ change, ids: c.path, names: c.path.map(name) });
    const cycles = [...diff.cycles.added.map(cycle('added')), ...diff.cycles.removed.map(cycle('removed'))];

    const counts = {
      entitiesAdded: diff.entities.added.length,
      entitiesRemoved: diff.entities.removed.length,
      linksAdded: diff.relationships.added.length,
      linksRemoved: diff.relationships.removed.length,
      cyclesAdded: diff.cycles.added.length,
      cyclesRemoved: diff.cycles.removed.length,
    };
    return {
      baseName: base.entities.find((e) => e.kind === 'project')?.name ?? stemOf(file.path),
      counts,
      same: Object.values(counts).every((n) => n === 0),
      entities: entities.slice(0, MAX_CHANGES),
      links: links.slice(0, MAX_CHANGES),
      cycles: cycles.slice(0, MAX_CHANGES),
      view: buildDiffView(base, this.graph, diff),
    };
  }

  async exportZip(format: string): Promise<ExportFile> {
    return exportZip(this.graph, format, this.project);
  }
}
