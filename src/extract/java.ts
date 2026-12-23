import type { Node as TsNode, Parser as TsParser } from '@vscode/tree-sitter-wasm';
import { evidenceSnippet } from '../redact.js';
import type { Extraction, RawRef } from '../contracts.js';
import type { ScanFile } from '../scan.js';
import { makeFileEntity, cmp } from './common.js';
import { byLine, countSyntaxErrors, createDeclarer, usedNames, named, row } from './tree-common.js';

let parser: TsParser | undefined;

/** Hand the extractor a ready tree-sitter parser with the Java grammar loaded (see grammars-node.ts). */
export function setJavaParser(p: TsParser | undefined): void {
  parser = p;
}

const TYPE_DECLARATIONS: Record<string, 'class' | 'interface'> = {
  class_declaration: 'class',
  record_declaration: 'class',
  enum_declaration: 'class',
  interface_declaration: 'interface',
  annotation_type_declaration: 'interface',
};

function visibilityOf(node: TsNode, inInterface: boolean): 'public' | 'private' | 'protected' | 'internal' {
  const mods = named(node).find((c) => c.type === 'modifiers')?.text ?? '';
  if (/\bpublic\b/.test(mods) || inInterface) return 'public';
  if (/\bprivate\b/.test(mods)) return 'private';
  if (/\bprotected\b/.test(mods)) return 'protected';
  return 'internal'; // no modifier: visible inside the package
}

/** A type as written in `extends` or `implements`, without type arguments: `Base<T>` gives `Base`, `a.b.C` stays `a.b.C`. */
function typeName(n: TsNode): string | undefined {
  if (n.type === 'type_identifier') return n.text;
  if (n.type === 'scoped_type_identifier') return n.text.replace(/\s+/g, '');
  if (n.type === 'generic_type') {
    const inner = named(n)[0];
    return inner ? typeName(inner) : undefined;
  }
  return undefined;
}

export function extractJava(file: ScanFile): Extraction {
  const fileEntity = makeFileEntity(file, { syntaxErrors: 0 });
  if (!parser) return { entities: [fileEntity], refs: [], error: 'java parser not initialised' };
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

    const pkg = named(root).find((c) => c.type === 'package_declaration');
    const namespace = pkg ? named(pkg).find((c) => c.type === 'scoped_identifier' || c.type === 'identifier')?.text : undefined;
    if (namespace !== undefined) fileEntity.metadata.namespace = namespace;
    fileEntity.metadata.usedNames = usedNames(root, new Set(['package_declaration', 'import_declaration']));

    for (const imp of named(root).filter((c) => c.type === 'import_declaration')) {
      const target = named(imp).find((c) => c.type === 'scoped_identifier' || c.type === 'identifier');
      if (!target) continue;
      const wildcard = named(imp).some((c) => c.type === 'asterisk');
      const isStatic = imp.children.some((c) => c?.type === 'static');
      const path = target.text.replace(/\s+/g, '');
      refs.push({
        type: 'imports',
        sourceId: fileEntity.id,
        targetText: path,
        line: row(imp),
        evidence: lineText(imp),
        metadata: { form: 'import', name: path.slice(path.lastIndexOf('.') + 1), ...(wildcard ? { wildcard: true } : {}), ...(isStatic ? { static: true } : {}) },
      });
    }

    function heritage(sourceId: string, list: TsNode | undefined, type: 'extends' | 'implements'): void {
      if (!list) return;
      const types = named(list).flatMap((c) => (c.type === 'type_list' ? named(c) : [c]));
      for (const t of types) {
        const name = typeName(t);
        if (name !== undefined) refs.push({ type, sourceId, targetText: name, line: row(t), evidence: lineText(t), metadata: {} });
      }
    }

    function declareType(node: TsNode, parentId: string, prefix: string, topLevel: boolean, inInterface: boolean): void {
      const name = node.childForFieldName('name')?.text;
      if (!name) return;
      const kind = TYPE_DECLARATIONS[node.type]!;
      const qualified = prefix === '' ? name : `${prefix}.${name}`;
      const visibility = visibilityOf(node, inInterface);
      const id = d.declare(kind, qualified, node, parentId, { visibility, ...(topLevel ? { exportNames: [name] } : {}), extra: { ...(node.type === 'enum_declaration' ? { enum: true } : {}) } });
      if (node.type === 'class_declaration') heritage(id, node.childForFieldName('superclass') ?? undefined, 'extends');
      if (node.type === 'class_declaration' || node.type === 'record_declaration' || node.type === 'enum_declaration') heritage(id, node.childForFieldName('interfaces') ?? undefined, 'implements');
      if (node.type === 'interface_declaration') heritage(id, named(node).find((c) => c.type === 'extends_interfaces'), 'extends');
      const body = node.childForFieldName('body');
      if (!body) return;
      const members = body.type === 'enum_body' ? named(body).flatMap((c) => (c.type === 'enum_body_declarations' ? named(c) : [])) : named(body);
      for (const m of members) {
        if (m.type === 'method_declaration') {
          const mn = m.childForFieldName('name')?.text;
          if (mn) d.declare('method', `${qualified}.${mn}`, m, id, { visibility: visibilityOf(m, kind === 'interface') });
        } else if (TYPE_DECLARATIONS[m.type] !== undefined) declareType(m, id, qualified, false, kind === 'interface');
      }
    }

    for (const n of named(root)) if (TYPE_DECLARATIONS[n.type] !== undefined) declareType(n, fileEntity.id, '', true, false);

    refs.sort((x, y) => (x.line ?? 0) - (y.line ?? 0) || cmp(x.type, y.type) || cmp(x.sourceId, y.sourceId) || cmp(x.targetText, y.targetText));
    d.entities.sort(byLine);
    return { entities: [fileEntity, ...d.entities], refs };
  } finally {
    tree.delete(); // WebAssembly memory is not garbage collected
  }
}
