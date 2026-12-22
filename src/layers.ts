import picomatch from 'picomatch';
import { AnalysisError } from './analysis.js';
import type { Graph } from './contracts.js';
import { RUNTIME_TYPES, type RelType } from './schema.js';

export interface LayerRule {
  name: string;
  /** Globs, relative to the project root. A file belongs to the first layer whose globs match it. */
  paths: string[];
  /** Other layers this one may depend on. A layer may always depend on itself. */
  allow: string[];
}

export interface LayerViolation {
  fromLayer: string;
  toLayer: string;
  /** File ids; a dependency between symbols is reported on the files that hold them. */
  from: string;
  to: string;
  type: RelType;
  relationshipId: string;
  sourceFile?: string;
  line?: number;
}

const MAX_LAYERS = 50;
const MAX_GLOBS = 50;
const MAX_TEXT = 200;
/** Every dependency-like type except prose `references`: those say nothing about structure. */
const COUNTED = new Set<string>([...RUNTIME_TYPES, 'type-depends-on']);

const bad = (message: string): never => {
  throw new AnalysisError(`kg.config.json layers: ${message}`);
};

/** Read the `layers` setting. The config file is untrusted, so every part is checked and bounded. */
export function parseLayers(raw: unknown): LayerRule[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return bad('"layers" must be a list.');
  if (raw.length > MAX_LAYERS) return bad(`at most ${MAX_LAYERS} layers are allowed.`);
  const rules: LayerRule[] = [];
  raw.forEach((item: unknown, i) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return bad(`layer ${i + 1} must be an object.`);
    const o = item as Record<string, unknown>;
    const name = o.name;
    if (typeof name !== 'string' || !/^[\w .-]{1,64}$/.test(name)) return bad(`layer ${i + 1} needs a "name" of 1 to 64 letters, digits, spaces, dots, dashes or underscores.`);
    if (rules.some((r) => r.name === name)) return bad(`the name "${name}" is used twice.`);
    const paths = o.paths;
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_GLOBS || !paths.every((p) => typeof p === 'string' && p.length > 0 && p.length <= MAX_TEXT)) {
      return bad(`layer "${name}" needs "paths": a list of 1 to ${MAX_GLOBS} globs.`);
    }
    if ((paths as string[]).some((p) => p.startsWith('/') || /^[a-zA-Z]:/.test(p) || p.split(/[\\/]/).includes('..'))) return bad(`layer "${name}": paths must stay inside the project.`);
    const allow = o.allow ?? [];
    if (!Array.isArray(allow) || allow.length > MAX_LAYERS || !allow.every((a) => typeof a === 'string')) return bad(`layer "${name}": "allow" must be a list of layer names.`);
    rules.push({ name, paths: paths as string[], allow: allow as string[] });
  });
  for (const r of rules) {
    for (const a of r.allow) if (!rules.some((x) => x.name === a)) bad(`layer "${r.name}" allows unknown layer "${a}".`);
  }
  return rules;
}

/**
 * Dependencies between files in different layers where the source layer does not allow the target layer.
 * Symbol-level edges are lifted onto their files. Files outside every layer, external modules and `contains` are ignored.
 */
export function checkLayers(graph: Graph, rules: readonly LayerRule[]): LayerViolation[] {
  if (rules.length === 0) return [];
  const matchers = rules.map((r) => ({ rule: r, test: picomatch(r.paths, { dot: true }) }));
  const layerOfPath = (path: string): LayerRule | undefined => matchers.find((m) => m.test(path))?.rule;

  const entities = new Map(graph.entities.map((e) => [e.id, e]));
  const fileIdOf = new Map<string, string>();
  for (const e of graph.entities) if (e.kind === 'file' && e.file_path !== undefined) fileIdOf.set(e.file_path, e.id);
  const place = (id: string): { file: string; layer: LayerRule } | undefined => {
    const e = entities.get(id);
    if (e === undefined || e.kind === 'external-module' || e.file_path === undefined) return undefined;
    const layer = layerOfPath(e.file_path);
    const file = fileIdOf.get(e.file_path);
    return layer === undefined || file === undefined ? undefined : { file, layer };
  };

  const out: LayerViolation[] = [];
  for (const r of graph.relationships) {
    if (!COUNTED.has(r.relationship_type)) continue;
    const from = place(r.source_entity_id);
    const to = place(r.target_entity_id);
    if (from === undefined || to === undefined || from.layer === to.layer || from.layer.allow.includes(to.layer.name)) continue;
    out.push({
      fromLayer: from.layer.name,
      toLayer: to.layer.name,
      from: from.file,
      to: to.file,
      type: r.relationship_type,
      relationshipId: r.id,
      sourceFile: r.source_file,
      line: r.line_number,
    });
  }
  const key = (v: LayerViolation) => `${v.fromLayer}\u0000${v.toLayer}\u0000${v.from}\u0000${v.to}\u0000${v.relationshipId}`;
  return out.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}
