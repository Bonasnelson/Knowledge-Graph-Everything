import type { Node as TsNode, Parser as TsParser } from '@vscode/tree-sitter-wasm';
import { evidenceSnippet } from '../redact.js';
import type { Extraction, RawRef } from '../contracts.js';
import type { ScanFile } from '../scan.js';
import { makeFileEntity, cmp } from './common.js';
import { byLine, countSyntaxErrors, createDeclarer, named, row } from './tree-common.js';

let parser: TsParser | undefined;

/** Hand the extractor a ready tree-sitter parser with the Rust grammar loaded (see grammars-node.ts). */
export function setRustParser(p: TsParser | undefined): void {
  parser = p;
}

const TYPE_ITEMS = new Set(['struct_item', 'enum_item', 'union_item']);

type Visibility = 'public' | 'private' | 'internal';

/** `pub` is public, `pub(crate)` and its kin are visible inside the crate, nothing is private. */
function visibilityOf(n: TsNode): Visibility {
  const v = named(n).find((c) => c.type === 'visibility_modifier');
  if (!v) return 'private';
  return named(v).length > 0 ? 'internal' : 'public';
}

/** The segments of a path such as `crate::a::b`. */
function segments(n: TsNode): string[] {
  if (n.type === 'scoped_identifier') {
    const path = n.childForFieldName('path');
    return [...(path ? segments(path) : []), n.childForFieldName('name')?.text ?? ''];
  }
  return [n.text];
}

/** A type or trait name as written in a bound or an impl, with dots between segments; undefined for anything that is not a plain path. */
function typePath(n: TsNode | null): string | undefined {
  if (!n) return undefined;
  if (n.type === 'type_identifier') return n.text;
  if (n.type === 'generic_type') return typePath(n.childForFieldName('type'));
  if (n.type === 'scoped_type_identifier') {
    const path = n.childForFieldName('path');
    const name = n.childForFieldName('name')?.text;
    if (!name) return undefined;
    return [...(path ? segments(path) : []), name].join('.');
  }
  return undefined;
}

export function extractRust(file: ScanFile): Extraction {
  const fileEntity = makeFileEntity(file, { syntaxErrors: 0 });
  if (!parser) return { entities: [fileEntity], refs: [], error: 'rust parser not initialised' };
  let tree;
  try {
    tree = parser.parse(file.content);
  } catch {
    return { entities: [fileEntity], refs: [], error: 'parse failed' };
  }
  if (!tree) return { entities: [fileEntity], refs: [], error: 'parse failed' };
  try {
    const root = tree.rootNode;
    fileEntity.metadata.syntaxErrors = countSyntaxErrors(root);
    const lines = file.content.split('\n');
    const lineText = (n: TsNode): string => evidenceSnippet((lines[row(n) - 1] ?? '').trim());
    const refs: RawRef[] = [];
    const d = createDeclarer(file, fileEntity.id);
    const declared = new Map<string, string>(); // type name to its id, for impl blocks
    const impls: { node: TsNode }[] = [];

    function importRef(path: string[], node: TsNode, local: string, extra: Record<string, unknown>, inline: string[]): void {
      refs.push({
        type: 'imports',
        sourceId: fileEntity.id,
        targetText: path.join('::'),
        line: row(node),
        evidence: lineText(node),
        metadata: { form: 'import', name: local, ...extra, ...(inline.length > 0 ? { inline } : {}) },
      });
    }

    function useTree(n: TsNode, prefix: string[], extra: Record<string, unknown>, inline: string[]): void {
      switch (n.type) {
        case 'identifier':
        case 'crate':
        case 'super':
        case 'scoped_identifier': {
          const path = [...prefix, ...segments(n)];
          importRef(path, n, path[path.length - 1]!, extra, inline);
          return;
        }
        case 'self': {
          // `use a::{self}` names `a` itself; a bare `use self;` is not a thing.
          if (prefix.length > 0) importRef(prefix, n, prefix[prefix.length - 1]!, extra, inline);
          return;
        }
        case 'use_as_clause': {
          const target = n.childForFieldName('path');
          const alias = n.childForFieldName('alias')?.text;
          if (!target || alias === undefined) return;
          const path = target.type === 'self' ? prefix : [...prefix, ...segments(target)];
          if (path.length > 0) importRef(path, n, alias, { ...extra, alias: true }, inline);
          return;
        }
        case 'scoped_use_list': {
          const head = n.childForFieldName('path');
          const list = n.childForFieldName('list');
          if (!list) return;
          const next = [...prefix, ...(head ? segments(head) : [])];
          for (const c of named(list)) useTree(c, next, extra, inline);
          return;
        }
        case 'use_list':
          for (const c of named(n)) useTree(c, prefix, extra, inline);
          return;
        case 'use_wildcard': {
          const head = named(n)[0];
          const path = [...prefix, ...(head ? segments(head) : [])];
          if (path.length > 0) importRef(path, n, '*', { ...extra, wildcard: true }, inline);
          return;
        }
        default:
      }
    }

    function declareFunction(n: TsNode, qualified: string, parentId: string, visibility: Visibility, kind: 'function' | 'method', exportNames?: string[]): void {
      d.declare(kind, qualified, n, parentId, { visibility, ...(exportNames ? { exportNames } : {}) });
    }

    function walk(container: TsNode, inline: string[], skip: boolean): void {
      let attrs: string[] = [];
      for (const n of named(container)) {
        if (n.type === 'attribute_item') {
          attrs.push(n.text);
          continue;
        }
        const own = attrs;
        attrs = [];
        const name = n.childForFieldName('name')?.text;
        const qualified = [...inline, name ?? ''].join('.');
        const top = inline.length === 0;
        if (n.type === 'use_declaration') {
          const arg = n.childForFieldName('argument');
          const reexport = named(n).some((c) => c.type === 'visibility_modifier');
          if (arg) useTree(arg, [], reexport ? { reexport: true } : {}, inline);
        } else if (n.type === 'mod_item' && name) {
          const body = n.childForFieldName('body');
          if (body) walk(body, [...inline, name], skip || own.some((t) => /#\[\s*cfg\s*\([^\]]*\btest\b/.test(t)));
          else if (!own.some((t) => /^#\[\s*path\b/.test(t))) {
            refs.push({ type: 'imports', sourceId: fileEntity.id, targetText: name, line: row(n), evidence: lineText(n), metadata: { form: 'mod', name, ...(inline.length > 0 ? { inline } : {}) } });
          }
        } else if (skip) {
          continue; // the items of a #[cfg(test)] module are not part of the program
        } else if (n.type === 'impl_item') {
          impls.push({ node: n });
        } else if (name && TYPE_ITEMS.has(n.type)) {
          const vis = visibilityOf(n);
          const id = d.declare('class', qualified, n, fileEntity.id, { visibility: vis, ...(top && vis === 'public' ? { exportNames: [name] } : {}), ...(n.type === 'enum_item' ? { extra: { enum: true } } : {}) });
          if (!declared.has(name)) declared.set(name, id);
        } else if (name && n.type === 'type_item') {
          const vis = visibilityOf(n);
          d.declare('type', qualified, n, fileEntity.id, { visibility: vis, ...(top && vis === 'public' ? { exportNames: [name] } : {}) });
        } else if (name && n.type === 'function_item') {
          const vis = visibilityOf(n);
          declareFunction(n, qualified, fileEntity.id, vis, 'function', top && vis === 'public' ? [name] : undefined);
        } else if (name && n.type === 'trait_item') {
          const vis = visibilityOf(n);
          const id = d.declare('interface', qualified, n, fileEntity.id, { visibility: vis, ...(top && vis === 'public' ? { exportNames: [name] } : {}) });
          if (!declared.has(name)) declared.set(name, id);
          const bounds = n.childForFieldName('bounds');
          for (const b of bounds ? named(bounds) : []) {
            const target = typePath(b);
            if (target !== undefined) refs.push({ type: 'extends', sourceId: id, targetText: target, line: row(b), evidence: lineText(b), metadata: {} });
          }
          const body = n.childForFieldName('body');
          for (const m of body ? named(body) : []) {
            const mn = m.childForFieldName('name')?.text;
            if ((m.type === 'function_signature_item' || m.type === 'function_item') && mn) declareFunction(m, `${name}.${mn}`, id, 'public', 'method');
          }
        }
      }
    }
    walk(root, [], false);

    // An impl can come before or after its type, or in another file, so they are read once every type is known.
    for (const { node } of impls) {
      const typeNode = node.childForFieldName('type');
      const selfName = typePath(typeNode)?.split('.').pop();
      const traitText = typePath(node.childForFieldName('trait'));
      const traitNode = node.childForFieldName('trait');
      const localId = selfName !== undefined ? declared.get(selfName) : undefined;
      // `implements` goes from a type, never from a file, so an impl on a type declared elsewhere has no edge here.
      if (traitNode && traitText !== undefined && localId !== undefined) {
        refs.push({ type: 'implements', sourceId: localId, targetText: traitText, line: row(traitNode), evidence: lineText(traitNode), metadata: {} });
      }
      // The methods of a trait impl on a type from elsewhere belong to that type's file, not ours.
      if (selfName === undefined || (traitNode && localId === undefined)) continue;
      const body = node.childForFieldName('body');
      for (const m of body ? named(body) : []) {
        const mn = m.childForFieldName('name')?.text;
        if (m.type !== 'function_item' || !mn) continue;
        declareFunction(m, `${selfName}.${mn}`, localId ?? fileEntity.id, traitNode ? 'public' : visibilityOf(m), 'method');
      }
    }

    refs.sort((x, y) => (x.line ?? 0) - (y.line ?? 0) || cmp(x.type, y.type) || cmp(x.sourceId, y.sourceId) || cmp(x.targetText, y.targetText));
    d.entities.sort(byLine);
    return { entities: [fileEntity, ...d.entities], refs };
  } finally {
    tree.delete(); // WebAssembly memory is not garbage collected
  }
}
