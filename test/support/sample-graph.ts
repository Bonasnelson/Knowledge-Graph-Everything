import type { Graph } from '../../src/contracts.js';
import type { Entity, Relationship } from '../../src/schema.js';

export const ent = (id: string, extra: Partial<Entity> = {}): Entity => ({ id, name: id, kind: 'file', file_path: 'a.ts', line_start: 1, metadata: {}, ...extra });
export const rel = (id: string, s: string, t: string, extra: Partial<Relationship> = {}): Relationship => ({
  id, source_entity_id: s, target_entity_id: t, relationship_type: 'imports', weight: 0.9, confidence: 1,
  source_file: 'a.ts', line_number: 3, evidence: 'import x', metadata: {}, ...extra,
});

/** Text that would break most formats if it were pasted in unescaped. Hand-written, not generated. */
export const HOSTILE_NAME = '</data><node id="evil"/> &amp; <![CDATA[x]]> --> <!-- "q" \'s\' }) DETACH DELETE n // ] ]] ';
export const HOSTILE_DESC = 'line1\nline2\r\n\ttab \\ back "dq" \u2028 end \u0000 nul \ud800 lone';
export const HOSTILE_ID = "file:evil'\\\"<&>.ts";

export function sample(): Graph {
  return {
    entities: [
      ent('file:a.ts', { name: 'a.ts', language: 'typescript' }),
      ent(HOSTILE_ID, { name: HOSTILE_NAME, description: HOSTILE_DESC, metadata: { k: ["it's", { n: 1 }] } }),
      ent('external-module:zod', { name: 'zod', kind: 'external-module', file_path: undefined, line_start: undefined }),
      ent('class:a.ts#Foo', { name: 'Foo', kind: 'class', line_start: 4, line_end: 9, visibility: 'public' }),
    ],
    relationships: [
      rel('r1', 'file:a.ts', HOSTILE_ID, { evidence: 'import "</data>" // \u0001', metadata: { dynamic: true } }),
      rel('r2', 'file:a.ts', 'external-module:zod', { relationship_type: 'type-depends-on', weight: 0.1 }),
      rel('r3', 'file:a.ts', 'class:a.ts#Foo', { relationship_type: 'contains', weight: 1, evidence: undefined, source_file: undefined, line_number: undefined }),
    ],
    unresolved: [{ id: 'u1', source_entity_id: 'file:a.ts', relationship_type: 'imports', target_text: './x', reason: 'module-not-found' }],
  };
}
