// Canonical graph schema. Weights are per relationship type; confidence is separate (see docs/architecture).

export const ENTITY_KINDS = [
  'project',
  'directory',
  'file',
  'class',
  'interface',
  'function',
  'method',
  'type',
  'enum',
  'variable',
  'external-module',
  'dependency',
  'config-property',
  'section',
  // Document kinds (Phase 5.2). They are global: one entity per name, shared by every document that mentions it.
  'concept',
  'person',
  'organization',
  'place',
  'term',
] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];

export const REL_TYPES = [
  'imports',
  'type-depends-on',
  'extends',
  'implements',
  'depends-on',
  'calls',
  'references',
  'contains',
  // Document edges (Phase 5.2). The predicate of a relates-to edge goes in metadata.predicate.
  'mentions',
  'relates-to',
] as const;
export type RelType = (typeof REL_TYPES)[number];

export const REL_WEIGHTS: Record<RelType, number> = {
  imports: 0.9,
  'type-depends-on': 0.1,
  extends: 0.9,
  implements: 0.7,
  'depends-on': 0.8,
  calls: 0.7,
  references: 0.3,
  contains: 1.0,
  mentions: 0.5,
  'relates-to': 0.3,
};

/** Edges that exist at run time. Type-only and structural edges are never in this list. */
export const RUNTIME_TYPES: readonly RelType[] = ['imports', 'extends', 'implements', 'depends-on', 'calls'];
/** Every dependency-like edge, including compile-time ones, excluding structural `contains`. */
export const DEPENDENCY_TYPES: readonly RelType[] = [
  'imports',
  'type-depends-on',
  'extends',
  'implements',
  'depends-on',
  'calls',
  'references',
];

/** Kinds that name something in a text rather than something in a file tree. They have no container. */
export const GLOBAL_KINDS: readonly EntityKind[] = ['concept', 'person', 'organization', 'place', 'term'];

export const CONFIDENCE = { resolved: 1.0, heuristic: 0.6 } as const;

export interface Entity {
  id: string;
  name: string;
  kind: EntityKind;
  description?: string;
  file_path?: string;
  line_start?: number;
  line_end?: number;
  language?: string;
  module?: string;
  namespace?: string;
  visibility?: 'public' | 'private' | 'protected' | 'internal';
  source_hash?: string;
  metadata: Record<string, unknown>;
}

export interface Relationship {
  id: string;
  source_entity_id: string;
  target_entity_id: string;
  relationship_type: RelType;
  weight: number;
  confidence: number;
  source_file?: string;
  line_number?: number;
  evidence?: string;
  metadata: Record<string, unknown>;
}

export interface Unresolved {
  id: string;
  source_entity_id: string;
  relationship_type: RelType;
  target_text: string;
  reason: string;
  source_file?: string;
  line_number?: number;
  evidence?: string;
}
