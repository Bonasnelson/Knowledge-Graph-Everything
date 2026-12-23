import type { Cycle } from '../../../../src/analysis.js';
import type { SearchHit } from '../../../../src/search.js';
import type { View } from '../lib/view.js';
import type { SkippedInput } from '../lib/input.js';

// What the screens may ask of the engine behind them. The page implements it with a Web Worker; the desktop app
// implements the same interface with native commands, so the screens do not change.

export interface PickedFile {
  /** Path inside the picked folder (`webkitRelativePath`), or just the file name. */
  path: string;
  size: number;
  /** The file's bytes. Absent for a file the desktop app lists from a folder: the engine then asks the app for it. */
  blob?: Blob;
}
export interface LoadRequest {
  files: PickedFile[];
  pasted?: string;
  /** Name shown for the graph, usually the picked folder. */
  project: string;
}
export type Stage = 'reading' | 'building' | 'model';
export interface Progress {
  stage: Stage;
  done: number;
  total: number;
  path?: string;
}
export interface Handlers {
  onProgress?: (p: Progress) => void;
  signal?: AbortSignal;
}

export interface Summary {
  project: string;
  entities: number;
  relationships: number;
  unresolved: number;
  /** True when the graph was opened from a saved file, so there are no documents behind it. */
  saved?: boolean;
}
export interface LoadResult {
  summary: Summary;
  view: View;
  skipped: SkippedInput[];
  notes: string[];
}

export interface ModelOffer {
  documents: number;
  chunks: number;
  /** The cost range and a note that it was counted on the device. */
  text: string;
}
export interface ModelOutcome extends LoadResult {
  /** Documents the model could not read; they keep their local result. */
  failed: { path: string; reason: string }[];
  aborted: boolean;
}

export interface Neighbour {
  id: string;
  name: string;
  kind: string;
  type: string;
  direction: 'out' | 'in';
  /** The quote from the source that supports the link, when there is one. */
  evidence?: string;
  line?: number;
}
export interface EntityDetail {
  id: string;
  name: string;
  kind: string;
  description?: string;
  file?: string;
  line?: number;
  neighbours: Neighbour[];
  /** True when there are more links than the list shows. */
  more: boolean;
}
export interface HubRow {
  id: string;
  name: string;
  kind: string;
  fanIn: number;
  fanOut: number;
}
export interface CycleRow {
  /** Names along the cycle, first repeated at the end. */
  names: string[];
  ids: string[];
}
export interface ImpactRow {
  id: string;
  name: string;
  kind: string;
  depth: number;
}
export interface GroupRow {
  /** Position in the list; `GroupsResult.assign` refers to it. */
  index: number;
  /** The folder most of its files are in. */
  name: string;
  size: number;
  /** Share of its links that stay inside the group, 0 to 1. */
  cohesion: number;
  /** The files, by id, so a click can bring them forward. */
  files: string[];
}
export interface GroupsResult {
  groups: GroupRow[];
  /** How much more the groups keep to themselves than chance would; above 0.3 is a real structure. */
  modularity: number;
  /** Item id -> group index, for every item that sits in a grouped file. */
  assign: Record<string, number>;
}
export interface UnusedRow {
  id: string;
  name: string;
  kind: string;
  file: string;
  line?: number;
  /** `no-dependants`: nothing depends on it. `tests-only`: only test files do. */
  reason: 'no-dependants' | 'tests-only';
  /** Prose mentions it, which often means a public API. */
  documented: boolean;
}
export interface UnusedResult {
  symbols: UnusedRow[];
  files: UnusedRow[];
}
export interface PathStepRow {
  from: string;
  fromName: string;
  to: string;
  toName: string;
  type: string;
  line?: number;
  evidence?: string;
}
export type PathResult = { found: false } | { found: true; steps: PathStepRow[]; ids: string[]; confidence: number };
/** One item that is new or gone in a comparison. */
export interface ChangeRow {
  id: string;
  name: string;
  kind: string;
  change: 'added' | 'removed';
}
export interface LinkChangeRow {
  change: 'added' | 'removed';
  from: string;
  fromName: string;
  to: string;
  toName: string;
  type: string;
  line?: number;
}
export interface CycleChangeRow {
  change: 'added' | 'removed';
  /** Names along the cycle, first repeated at the end. */
  names: string[];
  ids: string[];
}
export interface ChangeCounts {
  entitiesAdded: number;
  entitiesRemoved: number;
  linksAdded: number;
  linksRemoved: number;
  cyclesAdded: number;
  cyclesRemoved: number;
}
export interface ChangesResult {
  /** Name of the earlier graph, from its file. */
  baseName: string;
  counts: ChangeCounts;
  /** True when nothing structural differs. */
  same: boolean;
  /** The lists are cut at a fixed length; `counts` always covers everything. */
  entities: ChangeRow[];
  links: LinkChangeRow[];
  cycles: CycleChangeRow[];
  /** The picture of the changed items only; it has its own ids, so it is not the open graph's view. */
  view: View;
}
export interface ExportFile {
  name: string;
  bytes: Uint8Array;
  files: string[];
}

export interface Backend {
  load(request: LoadRequest, handlers?: Handlers): Promise<LoadResult>;
  modelOffer(): Promise<ModelOffer>;
  /** The key is used for this call only. The desktop app holds the key itself, so it passes none. */
  runModel(options: { apiKey?: string; model?: string }, handlers?: Handlers): Promise<ModelOutcome>;
  search(query: string): Promise<SearchHit[]>;
  detail(id: string): Promise<EntityDetail>;
  hubs(): Promise<HubRow[]>;
  cycles(): Promise<CycleRow[]>;
  impact(id: string): Promise<ImpactRow[]>;
  groups(): Promise<GroupsResult>;
  unused(): Promise<UnusedResult>;
  path(from: string, to: string): Promise<PathResult>;
  /** Open a saved graph (`kg export json`, or the zip this app exports) as the current graph. */
  openGraph(file: PickedFile): Promise<LoadResult>;
  /** Compare the current graph with an earlier saved one. The current graph is not changed. */
  compare(file: PickedFile): Promise<ChangesResult>;
  exportZip(format: string): Promise<ExportFile>;
}

export type { Cycle };
