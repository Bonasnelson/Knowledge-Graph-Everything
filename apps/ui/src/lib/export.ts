import { zipSync, strToU8 } from 'fflate';
import { exportGraph, MemorySink, type Graph } from '../../../../src/core/index.js';

// A graph in any export format, as one zip the page offers for download. The files come from the same adapters
// the CLI uses, written to memory, so the bytes match a `kg export` to a folder.

export class ExportEmptyError extends Error {}

export interface ZipResult {
  /** A safe file name for the download. */
  name: string;
  bytes: Uint8Array;
  /** The paths inside the zip. */
  files: string[];
}

function safeStem(project: string): string {
  const stem = project.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return stem === '' ? 'graph' : stem.slice(0, 60).replace(/-+$/, '');
}

export async function exportZip(graph: Graph, format: string, project: string): Promise<ZipResult> {
  if (graph.entities.length === 0) throw new ExportEmptyError('There is nothing to export: the graph has no items.');
  const sink = new MemorySink();
  // Names come from the documents, so a spreadsheet must not run a cell such as =HYPERLINK(...) in the CSV.
  await exportGraph(graph, format, sink, { safeCsv: true });
  const entries: Record<string, Uint8Array> = {};
  for (const [path, text] of sink.files) entries[path] = strToU8(text);
  return { name: `${safeStem(project)}-${format}.zip`, bytes: zipSync(entries, { level: 6 }), files: [...sink.files.keys()] };
}
