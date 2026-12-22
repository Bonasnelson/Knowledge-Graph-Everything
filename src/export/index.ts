import type { ExportAdapter, ExportOptions, ExportReport, Graph, MemorySink } from '../contracts.js';
import { jsonAdapter, jsonlAdapter } from './json.js';
import { neo4jCsvAdapter, neo4jCypherAdapter } from './neo4j.js';
import { dotAdapter } from './dot.js';
import { gexfAdapter } from './gexf.js';
import { graphmlAdapter } from './graphml.js';
import { graphsonAdapter } from './graphson.js';
import { htmlAdapter } from './html.js';
import { jsonldAdapter } from './jsonld.js';
import { mermaidAdapter } from './mermaid.js';
import { obsidianAdapter } from './obsidian.js';
import { turtleAdapter } from './turtle.js';

/** Every export format by the name used on the command line. Each adapter stands alone; none reads another's output. */
export const ADAPTERS: Readonly<Record<string, ExportAdapter>> = {
  json: jsonAdapter,
  jsonl: jsonlAdapter,
  'neo4j-cypher': neo4jCypherAdapter,
  'neo4j-csv': neo4jCsvAdapter,
  graphml: graphmlAdapter,
  gexf: gexfAdapter,
  dot: dotAdapter,
  mermaid: mermaidAdapter,
  turtle: turtleAdapter,
  jsonld: jsonldAdapter,
  graphson: graphsonAdapter,
  obsidian: obsidianAdapter,
  html: htmlAdapter,
};

export const FORMATS: readonly string[] = Object.keys(ADAPTERS);

export function exportGraph(graph: Graph, format: string, out: string | MemorySink, options: ExportOptions = {}): Promise<ExportReport> {
  const adapter = Object.hasOwn(ADAPTERS, format) ? ADAPTERS[format] : undefined;
  if (!adapter) throw new Error(`Unknown export format "${format}". Choose one of: ${FORMATS.join(', ')}.`);
  return adapter.export(graph, out, options);
}
