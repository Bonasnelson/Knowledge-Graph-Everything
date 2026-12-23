import type { Entity, Relationship, Unresolved, RelType } from './schema.js';

export interface FileRecord {
  path: string;
  hash: string;
  size: number;
  language?: string;
  mtimeMs?: number;
  /** Set when the file was seen but deliberately not read or parsed (e.g. `secret-deny-list`). Its content is never stored. */
  skipped?: string;
  /** Redacted reason the extractor could not parse the file. */
  error?: string;
}

/** A reference extracted from one file, before cross-file resolution. */
export interface RawRef {
  type: RelType;
  sourceId: string;
  /** Module specifier or symbol text as written in the source. */
  targetText: string;
  line?: number;
  evidence?: string;
  metadata: Record<string, unknown>;
}

export interface Graph {
  entities: Entity[];
  relationships: Relationship[];
  unresolved: Unresolved[];
}

export interface RunRecord {
  startedAt: string;
  finishedAt: string;
  filesScanned: number;
  filesChanged: number;
  entities: number;
  relationships: number;
  unresolved: number;
}

export interface EntityFilter {
  kind?: string;
  file?: string;
}
export interface RelationshipFilter {
  type?: RelType;
  source?: string;
  target?: string;
}

/** One stored vector. `textHash` says which text it was made from, so a changed entity is noticed. */
export interface EmbeddingRow {
  entityId: string;
  textHash: string;
  model: string;
  vector: Float32Array;
}

export interface GraphStore {
  open(path: string): Promise<void>;
  close(): Promise<void>;
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  getMeta(key: string): Promise<string | undefined>;
  setMeta(key: string, value: string): Promise<void>;
  listFiles(): Promise<FileRecord[]>;
  getFile(path: string): Promise<FileRecord | undefined>;
  putFile(rec: FileRecord, rawEntities: Entity[], rawRefs: RawRef[]): Promise<void>;
  deleteFile(path: string): Promise<void>;
  rawRecords(): Promise<{ entities: Entity[]; refs: RawRef[] }>;
  /** Ids of the raw entities stored for one file, used to detect moves. */
  rawEntityIds(path: string): Promise<string[]>;
  replaceDerived(g: Graph & { aliases?: Record<string, string> }): Promise<void>;
  entities(filter?: EntityFilter): Promise<Entity[]>;
  relationships(filter?: RelationshipFilter): Promise<Relationship[]>;
  unresolved(): Promise<Unresolved[]>;
  /** Old id -> new id for entities that moved; lets lookups by an old id still find the entity. */
  aliases(): Promise<Record<string, string>>;
  neighbors(id: string, opts: { direction: 'in' | 'out' | 'both'; types?: RelType[]; depth?: number }): Promise<Entity[]>;
  /** Vectors made with this model. */
  embeddings(model: string): Promise<EmbeddingRow[]>;
  putEmbeddings(rows: EmbeddingRow[]): Promise<void>;
  /** Delete vectors of other models and of entities that no longer exist; returns how many went. */
  pruneEmbeddings(model: string): Promise<number>;
  recordRun(run: RunRecord): Promise<void>;
  lastRun(): Promise<RunRecord | undefined>;
}

export interface Problem {
  severity: 'error' | 'warning';
  /** Stable machine-readable code, e.g. `dangling-edge`. */
  code: string;
  message: string;
  /** The entity, relationship or file the problem is about. */
  path?: string;
}
export type Feature = 'directed' | 'weights' | 'properties' | 'multi-edges' | 'provenance';
export interface FormatMeta {
  name: string;
  extension: string;
  mediaType: string;
}
export interface ExportReport {
  /** Files written or replaced, relative to the output folder. */
  files: string[];
  /** Files left alone because the user owns or has edited them. */
  skipped?: { path: string; reason: 'exists' | 'edited' }[];
  /** Stale generated files that were deleted. */
  removed?: string[];
  /** What the format could not represent. Never empty-by-omission. */
  losses: string[];
}
export interface ExportOptions {
  safeCsv?: boolean;
  /** Write into a non-empty folder that has no kg manifest. Files that are not ours are still never touched. */
  force?: boolean;
  /**
   * Commits to read hotspots from; only the HTML export uses it. Without it the page says nothing about change history.
   * Author names are only counted by the analysis and never written to the output.
   */
  history?: readonly { author: string; files: string[] }[];
}

/** Where an export goes when it is not a folder: files are collected here and the caller decides what to do with them. */
export interface MemorySink {
  readonly files: Map<string, string>;
  write(rel: string, content: string): Promise<void>;
}

export interface ExportAdapter {
  /** `out` is a folder path, or a {@link MemorySink} to keep the files in memory. */
  export(graph: Graph, out: string | MemorySink, options?: ExportOptions): Promise<ExportReport>;
  validate(graph: Graph, options?: ExportOptions): Problem[];
  getSupportedFeatures(): Feature[];
  getFormatMetadata(): FormatMeta;
}

/** What one extractor returns for one file. `error` is set only when the file could not be parsed at all. */
export interface Extraction {
  entities: Entity[];
  refs: RawRef[];
  error?: string;
}
