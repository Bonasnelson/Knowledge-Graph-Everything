import { sha256Hex } from './core/sha256.js';
import type { EntityKind, RelType } from './schema.js';

// Percent-encode the characters that structure an id, plus control characters, so ids cannot collide.
// eslint-disable-next-line no-control-regex
const NEEDS_ENCODING = /[%#:\u0000-\u001f\u007f]/g;

export function encodePart(part: string): string {
  return part
    .normalize('NFC')
    .replace(NEEDS_ENCODING, (c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0').toUpperCase());
}

export function decodePart(part: string): string {
  return part.replace(/%([0-9A-F]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

export function normalizePath(path: string): string {
  return path.normalize('NFC').replace(/\\/g, '/').replace(/^(\.\/)+/, '');
}

export function entityId(kind: EntityKind, path: string, qualified?: string): string {
  const base = `${kind}:${encodePart(normalizePath(path))}`;
  return qualified === undefined ? base : `${base}#${encodePart(qualified)}`;
}

export function parseEntityId(id: string): { kind: string; path: string; qualified: string | undefined } {
  const colon = id.indexOf(':');
  const kind = id.slice(0, colon);
  const rest = id.slice(colon + 1);
  const hash = rest.indexOf('#');
  return {
    kind,
    path: decodePart(hash === -1 ? rest : rest.slice(0, hash)),
    qualified: hash === -1 ? undefined : decodePart(rest.slice(hash + 1)),
  };
}

export function relationshipId(type: RelType, sourceId: string, targetId: string, sourceFile: string): string {
  return sha256Hex([type, sourceId, targetId, sourceFile].join('|')).slice(0, 16);
}

/** `project:<name>` */
export function projectId(name: string): string {
  return `project:${encodePart(name)}`;
}

/** `dir:<relpath>` (note the short prefix; the entity kind is still `directory`). */
export function dirId(path: string): string {
  return `dir:${encodePart(normalizePath(path))}`;
}

/** `external-module:<package or node:builtin>`. The colon of `node:fs` stays readable. */
export function externalId(name: string): string {
  return `external-module:${encodePart(name).replace(/%3A/g, ':')}`;
}

/** `term:<key>`. One id per normalised key, so the same term in two documents is one entity. */
export function termId(key: string): string {
  return `term:${encodePart(key)}`;
}
