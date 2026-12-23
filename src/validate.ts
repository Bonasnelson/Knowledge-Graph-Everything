import type { Graph, Problem } from './contracts.js';
import { ENTITY_KINDS, GLOBAL_KINDS, REL_TYPES, REL_WEIGHTS, type EntityKind, type RelType } from './schema.js';

type Kinds = readonly EntityKind[];

const CODE_TYPES: Kinds = ['class', 'interface', 'type', 'enum'];
const CALLABLE: Kinds = ['function', 'method'];

/** Allowed source and target kinds per relationship type. */
const ENDPOINTS: Record<RelType, { source: Kinds; target: Kinds }> = {
  imports: { source: ['file'], target: ['file', 'external-module'] },
  'type-depends-on': { source: ['file'], target: ['file', 'external-module'] },
  extends: { source: ['class', 'interface'], target: ['class', 'interface', 'type'] },
  implements: { source: ['class'], target: ['interface', 'class', 'type'] },
  'depends-on': { source: ['project', 'file'], target: ['dependency'] },
  calls: { source: CALLABLE, target: CALLABLE },
  references: {
    source: ['file', 'section'],
    target: ['file', 'section', ...CODE_TYPES, ...CALLABLE, 'variable'],
  },
  contains: {
    source: ['project', 'directory', 'file', 'class', 'interface', 'enum', 'section', 'config-property'],
    target: ENTITY_KINDS.filter((k) => k !== 'project' && k !== 'external-module' && !GLOBAL_KINDS.includes(k)),
  },
  mentions: { source: ['file', 'section'], target: GLOBAL_KINDS },
  'relates-to': { source: GLOBAL_KINDS, target: GLOBAL_KINDS },
};

/** Whether the graph's rules allow a relationship of this type between entities of these kinds. */
export function endpointAllowed(type: RelType, sourceKind: EntityKind, targetKind: EntityKind): boolean {
  const rule = ENDPOINTS[type];
  return rule.source.includes(sourceKind) && rule.target.includes(targetKind);
}

/** Entities that legitimately have no container. */
const ROOTS: Kinds = ['project', 'external-module', ...GLOBAL_KINDS];

/**
 * Check a built graph. Nothing is fixed or dropped here: every finding is returned so the caller can decide.
 * `error` means the graph is not safe to export; `warning` means it is exportable but suspicious.
 */
export function validateGraph(graph: Graph): Problem[] {
  const problems: Problem[] = [];
  const add = (severity: Problem['severity'], code: string, message: string, path?: string): void => {
    problems.push({ severity, code, message, ...(path !== undefined ? { path } : {}) });
  };

  const kinds = new Map<string, string>();
  for (const e of graph.entities) {
    if (kinds.has(e.id)) add('error', 'duplicate-entity-id', `Entity id appears more than once: ${e.id}`, e.id);
    else kinds.set(e.id, e.kind);
    if (!(ENTITY_KINDS as readonly string[]).includes(e.kind)) add('error', 'invalid-kind', `Unknown entity kind "${e.kind}"`, e.id);
  }

  const relIds = new Set<string>();
  const parents = new Map<string, string>();
  for (const r of graph.relationships) {
    if (relIds.has(r.id)) add('error', 'duplicate-relationship-id', `Relationship id appears more than once: ${r.id}`, r.id);
    relIds.add(r.id);

    const type = r.relationship_type;
    if (!(REL_TYPES as readonly string[]).includes(type)) {
      add('error', 'invalid-type', `Unknown relationship type "${type}"`, r.id);
      continue;
    }
    if (r.weight !== REL_WEIGHTS[type]) add('error', 'weight-mismatch', `Weight ${r.weight} does not match ${type} (${REL_WEIGHTS[type]})`, r.id);
    if (!(r.confidence > 0 && r.confidence <= 1)) add('error', 'invalid-confidence', `Confidence ${r.confidence} is outside (0, 1]`, r.id);

    const sk = kinds.get(r.source_entity_id);
    const tk = kinds.get(r.target_entity_id);
    if (sk === undefined || tk === undefined) {
      add('error', 'dangling-edge', `${type} edge points at a missing entity (${sk === undefined ? r.source_entity_id : r.target_entity_id})`, r.id);
      continue;
    }

    const rule = ENDPOINTS[type];
    if (!(rule.source as readonly string[]).includes(sk) || !(rule.target as readonly string[]).includes(tk)) {
      add('error', 'endpoint-kind', `${type} cannot go from ${sk} to ${tk}`, r.id);
    }

    if (type === 'contains') {
      if (r.source_entity_id === r.target_entity_id) add('error', 'self-contains', `Entity contains itself: ${r.source_entity_id}`, r.id);
      else if (parents.has(r.target_entity_id)) add('error', 'multiple-parents', `Entity has more than one container: ${r.target_entity_id}`, r.id);
      else parents.set(r.target_entity_id, r.source_entity_id);
    } else if (r.source_file === undefined || r.evidence === undefined) {
      add('error', 'missing-provenance', `${type} edge lacks a source file or evidence`, r.id);
    }
  }

  for (const e of graph.entities) {
    if (!(ROOTS as readonly string[]).includes(e.kind) && !parents.has(e.id)) {
      add('warning', 'orphan', `Entity has no container: ${e.id}`, e.id);
    }
  }
  return problems;
}
