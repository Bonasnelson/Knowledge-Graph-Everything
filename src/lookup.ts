import type { Graph } from './contracts.js';
import { entityId } from './ids.js';

/** An entity id as written, an id that moved (from the store's aliases), or a file path relative to the project root. */
export function findEntityId(graph: Graph, aliases: Record<string, string>, arg: string): string | undefined {
  if (graph.entities.some((e) => e.id === arg)) return arg;
  const moved = Object.hasOwn(aliases, arg) ? aliases[arg] : undefined;
  if (moved !== undefined) return moved;
  const asFile = entityId('file', arg);
  return graph.entities.some((e) => e.id === asFile) ? asFile : undefined;
}
