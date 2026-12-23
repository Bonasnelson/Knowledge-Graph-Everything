import type { Graph, RunRecord } from './contracts.js';
import type { BuildReport } from './build.js';
import type { ScipImportResult } from './scip-import.js';
import { safePrint } from './redact.js';
import type { Staleness } from './stale.js';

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
  /** Present only when files differ from the build. Absent means up to date, or that the check could not be made. */
  stale?: StaleSummary;
}

export interface StaleSummary {
  changed: number;
  deleted: number;
  added: number;
  /** The first few paths of each kind. */
  sample: Staleness;
}

const STALE_SAMPLE = 5;

/** Counts and a few paths, or undefined when nothing differs. */
export function staleSummary(s: Staleness | undefined): StaleSummary | undefined {
  if (s === undefined || s.changed.length + s.deleted.length + s.added.length === 0) return undefined;
  return {
    changed: s.changed.length,
    deleted: s.deleted.length,
    added: s.added.length,
    sample: { changed: s.changed.slice(0, STALE_SAMPLE), deleted: s.deleted.slice(0, STALE_SAMPLE), added: s.added.slice(0, STALE_SAMPLE) },
  };
}

const SAMPLE = 10;

function count<T>(items: readonly T[], key: (t: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const i of items) out[key(i)] = (out[key(i)] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function summarize(graph: Graph, lastRun?: RunRecord, stale?: Staleness): GraphSummary {
  const staleInfo = staleSummary(stale);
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
    ...(staleInfo ? { stale: staleInfo } : {}),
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
  if (s.stale) {
    const n = s.stale.changed + s.stale.deleted + s.stale.added;
    lines.push(`Stale: ${n} ${n === 1 ? 'file differs' : 'files differ'} from the build (${s.stale.changed} changed, ${s.stale.deleted} deleted, ${s.stale.added} new). Run "kg update".`);
    for (const [label, count, paths] of [['changed', s.stale.changed, s.stale.sample.changed], ['deleted', s.stale.deleted, s.stale.sample.deleted], ['new', s.stale.added, s.stale.sample.added]] as const) {
      for (const p of paths) lines.push(`  ${label}: ${safePrint(p)}`);
      if (count > paths.length) lines.push(`  ... and ${count - paths.length} more ${label}`);
    }
  }
  return lines.join('\n');
}

const LIST_CAP = 20;

export function formatScipImport(r: ScipImportResult): string {
  const s = r.summary;
  const lines = [
    `Imported a SCIP index${r.tool === undefined ? '' : ` from ${safePrint(r.tool)}`}: ${s.matched} of ${s.documents} documents are files in this graph.`,
    `Edges in the index: ${s.edges.calls} calls, ${s.edges.references} references, ${s.edges.extends} extends, ${s.edges.implements} implements; ${s.confirmedPairs} file links confirmed.`,
    `Applied to the graph: ${r.report.scip?.added ?? 0} new edges, ${r.report.scip?.confirmed ?? 0} existing edges raised to confidence 1.0.`,
    `Left out: ${s.external} uses of names declared outside the indexed files; ${s.dropped} that the graph's edge rules do not allow.`,
  ];
  return lines.join('\n');
}

export function formatBuild(mode: 'build' | 'update', r: BuildReport): string {
  const lines = [
    `${mode === 'build' ? 'Built' : 'Updated'} "${safePrint(r.projectName)}" (storage: ${r.engine})`,
    `Files: ${r.filesScanned} scanned, ${r.filesChanged} changed, ${r.filesDeleted} deleted, ${r.filesMoved} moved`,
    `Graph: ${r.entities} entities, ${r.relationships} relationships, ${r.unresolved} unresolved references`,
  ];
  if (r.scip !== undefined) {
    lines.push(`SCIP: ${r.scip.added} edges added, ${r.scip.confirmed} confirmed${r.scip.stale > 0 ? `, ${r.scip.stale} dropped because their files changed (run "kg scip import" again)` : ''}`);
  }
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
