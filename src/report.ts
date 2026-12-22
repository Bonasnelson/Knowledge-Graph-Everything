import type { Graph, RunRecord } from './contracts.js';
import type { BuildReport } from './build.js';
import { safePrint } from './redact.js';

export interface GraphSummary {
  entities: number;
  relationships: number;
  unresolved: number;
  entitiesByKind: Record<string, number>;
  relationshipsByType: Record<string, number>;
  unresolvedByReason: Record<string, number>;
  /** A few unresolved references, so the reader can see what was left out. */
  unresolvedSample: { source: string; type: string; target: string; reason: string }[];
  lastRun?: RunRecord;
}

const SAMPLE = 10;

function count<T>(items: readonly T[], key: (t: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const i of items) out[key(i)] = (out[key(i)] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function summarize(graph: Graph, lastRun?: RunRecord): GraphSummary {
  return {
    entities: graph.entities.length,
    relationships: graph.relationships.length,
    unresolved: graph.unresolved.length,
    entitiesByKind: count(graph.entities, (e) => e.kind),
    relationshipsByType: count(graph.relationships, (r) => r.relationship_type),
    unresolvedByReason: count(graph.unresolved, (u) => u.reason),
    unresolvedSample: [...graph.unresolved]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, SAMPLE)
      .map((u) => ({ source: u.source_entity_id, type: u.relationship_type, target: u.target_text, reason: u.reason })),
    lastRun,
  };
}

const table = (rows: Record<string, number>): string[] => Object.entries(rows).map(([k, v]) => `  ${safePrint(k)}: ${v}`);

/** Plain text for a terminal. Every string that came from the scanned repository passes through `safePrint`. */
export function formatSummary(s: GraphSummary): string {
  const lines = [`Entities: ${s.entities}`, ...table(s.entitiesByKind), `Relationships: ${s.relationships}`, ...table(s.relationshipsByType)];
  lines.push(`Unresolved references: ${s.unresolved}`);
  if (s.unresolved > 0) {
    lines.push(...table(s.unresolvedByReason));
    for (const u of s.unresolvedSample) {
      lines.push(`  ${safePrint(u.source)} ${safePrint(u.type)} "${safePrint(u.target)}" (${safePrint(u.reason)})`);
    }
    if (s.unresolved > s.unresolvedSample.length) lines.push(`  ... and ${s.unresolved - s.unresolvedSample.length} more`);
  }
  if (s.lastRun) lines.push(`Last run: ${s.lastRun.finishedAt}, ${s.lastRun.filesScanned} files scanned, ${s.lastRun.filesChanged} changed`);
  return lines.join('\n');
}

const LIST_CAP = 20;

export function formatBuild(mode: 'build' | 'update', r: BuildReport): string {
  const lines = [
    `${mode === 'build' ? 'Built' : 'Updated'} "${safePrint(r.projectName)}" (storage: ${r.engine})`,
    `Files: ${r.filesScanned} scanned, ${r.filesChanged} changed, ${r.filesDeleted} deleted, ${r.filesMoved} moved`,
    `Graph: ${r.entities} entities, ${r.relationships} relationships, ${r.unresolved} unresolved references`,
  ];
  if (r.truncated) lines.push('Warning: the file limit stopped the scan; files past the limit were not read or deleted.');
  if (r.skipped.length > 0) {
    lines.push(`Skipped ${r.skipped.length} files (content not read):`);
    for (const s of r.skipped.slice(0, LIST_CAP)) lines.push(`  ${safePrint(s.path)}: ${s.reason}`);
    if (r.skipped.length > LIST_CAP) lines.push(`  ... and ${r.skipped.length - LIST_CAP} more`);
  }
  if (r.warnings.length > 0) {
    lines.push(`Warnings: ${r.warnings.length}`);
    for (const w of r.warnings.slice(0, LIST_CAP)) lines.push(`  ${safePrint(w.code)}: ${safePrint(w.message)}`);
    if (r.warnings.length > LIST_CAP) lines.push(`  ... and ${r.warnings.length - LIST_CAP} more`);
  }
  return lines.join('\n');
}
