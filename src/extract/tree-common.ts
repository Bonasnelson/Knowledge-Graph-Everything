import type { Node as TsNode } from '@vscode/tree-sitter-wasm';
import { entityId } from '../ids.js';
import { evidenceSnippet } from '../redact.js';
import type { Entity, EntityKind } from '../schema.js';
import type { ScanFile } from '../scan.js';

/** Helpers the tree-sitter extractors share: reading nodes, and recording declarations with the same shape as every other language. */

export const row = (n: TsNode): number => n.startPosition.row + 1;
export const firstLine = (n: TsNode): string => evidenceSnippet(n.text.split('\n')[0] ?? '');
export const named = (n: TsNode): TsNode[] => n.namedChildren.filter((c): c is TsNode => c !== null);

export function countSyntaxErrors(root: TsNode): number {
  let n = 0;
  const stack: TsNode[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.type === 'ERROR' || cur.isMissing) n++;
    else if (cur.hasError) stack.push(...named(cur));
  }
  return n;
}

/**
 * The capitalised names a file uses, outside its import and namespace lines, sorted. Java, C# and PHP link a namespace
 * import to the files whose types the importer actually names, and this is the list to compare with.
 */
export function usedNames(root: TsNode, skip: ReadonlySet<string>): string[] {
  const names = new Set<string>();
  const stack: TsNode[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (skip.has(cur.type)) continue;
    const parent = cur.parent;
    // The name of a namespace is not a use of a type: `namespace Acme.Core` uses neither Acme nor Core.
    if (parent && (parent.type === 'namespace_declaration' || parent.type === 'file_scoped_namespace_declaration') && parent.childForFieldName('name')?.id === cur.id) continue;
    if ((cur.type === 'identifier' || cur.type === 'type_identifier' || cur.type === 'name') && /^[A-Z]/.test(cur.text)) names.add(cur.text);
    for (const c of cur.children) if (c) stack.push(c);
  }
  return [...names].sort();
}

export interface DeclareOptions {
  visibility: NonNullable<Entity['visibility']>;
  /** Names an importer can ask for. Only top-level declarations carry them. */
  exportNames?: string[];
  extra?: Record<string, unknown>;
}

/** Records declarations of one file. A name declared twice in one scope gets `~2`, `~3`, so ids stay unique. */
export function createDeclarer(file: ScanFile, fileId: string) {
  const entities: Entity[] = [];
  const seen = new Map<string, number>();
  function declare(kind: EntityKind, qualified: string, node: TsNode, parentId: string, opts: DeclareOptions): string {
    const key = `${kind}|${qualified}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    const id = entityId(kind, file.path, n === 1 ? qualified : `${qualified}~${n}`);
    const exported = opts.visibility === 'public';
    entities.push({
      id,
      name: qualified.slice(qualified.lastIndexOf('.') + 1),
      kind,
      file_path: file.path,
      line_start: row(node),
      line_end: node.endPosition.row + 1,
      language: file.language,
      visibility: opts.visibility,
      metadata: {
        exported,
        parentId,
        evidence: firstLine(node),
        ...(opts.exportNames && opts.exportNames.length > 0 ? { exportNames: opts.exportNames } : {}),
        ...(opts.extra ?? {}),
      },
    });
    return id;
  }
  return { entities, declare, fileId };
}

/** Sort like the other extractors, so a run gives the same output every time. */
export const byLine = (a: { line_start?: number; id: string }, b: { line_start?: number; id: string }): number =>
  (a.line_start ?? 0) - (b.line_start ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
