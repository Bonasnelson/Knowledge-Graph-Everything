import type { ExportAdapter, Feature, Graph } from '../contracts.js';
import { byId, duplicateIds, FEATURES, NOTICE, stable, writeFiles } from './common.js';

const SCHEMA_VERSION = 1;

/** U+2028 and U+2029 are legal inside a JSON string but break line-based readers, so they are written as escapes. */
const escapeSeparators = (s: string): string => s.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

function header(graph: Graph, format: string) {
  return {
    format,
    schemaVersion: SCHEMA_VERSION,
    notice: NOTICE,
    counts: { entities: graph.entities.length, relationships: graph.relationships.length, unresolved: graph.unresolved.length },
  };
}

const lines = (items: readonly unknown[]): string => items.map((i) => escapeSeparators(JSON.stringify(stable(i))) + '\n').join('');
const pretty = (value: unknown): string => JSON.stringify(stable(value), null, 2) + '\n';

const jsonFiles = (g: Graph): [string, string][] => [
  ['graph.json', pretty({ ...header(g, 'kg-json'), entities: byId(g.entities), relationships: byId(g.relationships), unresolved: byId(g.unresolved) })],
];

const jsonlFiles = (g: Graph): [string, string][] => [
  ['entities.jsonl', lines(byId(g.entities))],
  ['meta.json', pretty(header(g, 'kg-jsonl'))],
  ['relationships.jsonl', lines(byId(g.relationships))],
  ['unresolved.jsonl', lines(byId(g.unresolved))],
];

export const jsonAdapter: ExportAdapter = {
  export: (graph, out, options) => writeFiles(duplicateIds(graph), out, options, jsonFiles(graph)),
  validate: duplicateIds,
  getSupportedFeatures: () => [...FEATURES] as Feature[],
  getFormatMetadata: () => ({ name: 'json', extension: 'json', mediaType: 'application/json' }),
};

export const jsonlAdapter: ExportAdapter = {
  export: (graph, out, options) => writeFiles(duplicateIds(graph), out, options, jsonlFiles(graph)),
  validate: duplicateIds,
  getSupportedFeatures: () => [...FEATURES] as Feature[],
  getFormatMetadata: () => ({ name: 'jsonl', extension: 'jsonl', mediaType: 'application/x-ndjson' }),
};
