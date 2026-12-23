import type { Node as TsNode, Parser as TsParser } from '@vscode/tree-sitter-wasm';
import { evidenceSnippet } from '../redact.js';
import type { Extraction, RawRef } from '../contracts.js';
import type { ScanFile } from '../scan.js';
import { makeFileEntity, cmp } from './common.js';
import { byLine, countSyntaxErrors, createDeclarer, usedNames, named, row } from './tree-common.js';

let parser: TsParser | undefined;

/** Hand the extractor a ready tree-sitter parser with the C# grammar loaded (see grammars-node.ts). */
export function setCSharpParser(p: TsParser | undefined): void {
  parser = p;
}

const TYPE_DECLARATIONS: Record<string, 'class' | 'interface'> = {
  class_declaration: 'class',
  struct_declaration: 'class',
  record_declaration: 'class',
  record_struct_declaration: 'class',
  enum_declaration: 'class',
  interface_declaration: 'interface',
};

type Visibility = 'public' | 'private' | 'protected' | 'internal';

function visibilityOf(node: TsNode, fallback: Visibility): Visibility {
  const mods = named(node).filter((c) => c.type === 'modifier').map((c) => c.text);
  if (mods.includes('public')) return 'public';
  if (mods.includes('private')) return 'private';
  if (mods.includes('protected')) return 'protected';
  if (mods.includes('internal')) return 'internal';
  return fallback;
}

/** A type as written in a base list, without type arguments: `Base<T>` gives `Base`, `A.B.C` stays `A.B.C`. */
function typeName(n: TsNode): string | undefined {
  if (n.type === 'identifier') return n.text;
  if (n.type === 'qualified_name') return n.text.replace(/\s+/g, '');
  if (n.type === 'generic_name') {
    const inner = named(n).find((c) => c.type === 'identifier');
    return inner?.text;
  }
  if (n.type === 'alias_qualified_name') return n.childForFieldName('name') ? typeName(n.childForFieldName('name')!) : undefined;
  return undefined;
}

export function extractCSharp(file: ScanFile): Extraction {
  const fileEntity = makeFileEntity(file, { syntaxErrors: 0 });
  if (!parser) return { entities: [fileEntity], refs: [], error: 'c# parser not initialised' };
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
    // One namespace per file: the one the first type is declared in, or else the first one written.
    let typeNamespace: string | undefined;
    let firstNamespace: string | undefined;

    function usingDirective(imp: TsNode): void {
      const names = named(imp).filter((c) => c.type === 'identifier' || c.type === 'qualified_name');
      const target = names[names.length - 1];
      if (!target) return;
      const text = target.text.replace(/\s+/g, '');
      const isStatic = imp.children.some((c) => c?.type === 'static');
      const isAlias = imp.children.some((c) => c?.type === '=');
      // `using A.B;` imports a namespace; `using static A.B.C;` and `using X = A.B.C;` name one type.
      const wildcard = !isStatic && !isAlias;
      refs.push({
        type: 'imports',
        sourceId: fileEntity.id,
        targetText: text,
        line: row(imp),
        evidence: lineText(imp),
        metadata: { form: 'import', name: text.slice(text.lastIndexOf('.') + 1), ...(wildcard ? { wildcard: true } : {}), ...(isStatic ? { static: true } : {}), ...(isAlias ? { alias: true } : {}) },
      });
    }

    function heritage(sourceId: string, node: TsNode, kind: 'class' | 'interface', hasBaseClass: boolean): void {
      const list = named(node).find((c) => c.type === 'base_list');
      if (!list) return;
      named(list).forEach((t, i) => {
        const name = typeName(t);
        if (name === undefined) return;
        // A base list mixes the base class and the interfaces. The base class comes first, and by convention interface names start with `I`.
        const base = hasBaseClass && i === 0 && !/^I[A-Z]/.test(name.slice(name.lastIndexOf('.') + 1));
        const type = kind === 'interface' || base ? 'extends' : 'implements';
        refs.push({ type, sourceId, targetText: name, line: row(t), evidence: lineText(t), metadata: {} });
      });
    }

    function declareType(node: TsNode, parentId: string, prefix: string, namespace: string, nested: boolean, inInterface: boolean): void {
      const name = node.childForFieldName('name')?.text;
      if (!name) return;
      typeNamespace ??= namespace;
      const kind = TYPE_DECLARATIONS[node.type]!;
      const qualified = prefix === '' ? name : `${prefix}.${name}`;
      const visibility = visibilityOf(node, inInterface ? 'public' : nested ? 'private' : 'internal');
      const id = d.declare(kind, qualified, node, parentId, { visibility, ...(nested ? {} : { exportNames: [name] }), extra: node.type === 'enum_declaration' ? { enum: true } : {} });
      // A struct has no base class. (An enum's base list is its underlying type, a keyword, so it adds no ref.)
      heritage(id, node, kind, node.type === 'class_declaration' || node.type === 'record_declaration');
      const body = named(node).find((c) => c.type === 'declaration_list');
      if (!body) return;
      for (const m of named(body)) {
        if (m.type === 'method_declaration') {
          const mn = m.childForFieldName('name')?.text;
          if (mn) d.declare('method', `${qualified}.${mn}`, m, id, { visibility: visibilityOf(m, kind === 'interface' ? 'public' : 'private') });
        } else if (TYPE_DECLARATIONS[m.type] !== undefined) declareType(m, id, qualified, namespace, true, kind === 'interface');
      }
    }

    function walk(container: TsNode, namespace: string): void {
      for (const n of named(container)) {
        if (n.type === 'using_directive') usingDirective(n);
        else if (TYPE_DECLARATIONS[n.type] !== undefined) declareType(n, fileEntity.id, '', namespace, false, false);
        else if (n.type === 'namespace_declaration') {
          const nm = n.childForFieldName('name')?.text.replace(/\s+/g, '') ?? '';
          const full = namespace === '' ? nm : `${namespace}.${nm}`;
          firstNamespace ??= full;
          const body = named(n).find((c) => c.type === 'declaration_list');
          if (body) walk(body, full);
        } else if (n.type === 'file_scoped_namespace_declaration') {
          const nm = n.childForFieldName('name')?.text.replace(/\s+/g, '') ?? '';
          firstNamespace ??= nm;
          // Everything after the declaration, at the top level, belongs to it.
          namespace = nm;
        }
      }
    }
    walk(root, '');

    const ns = typeNamespace ?? firstNamespace;
    if (ns !== undefined && ns !== '') fileEntity.metadata.namespace = ns;
    fileEntity.metadata.usedNames = usedNames(root, new Set(['using_directive']));

    refs.sort((x, y) => (x.line ?? 0) - (y.line ?? 0) || cmp(x.type, y.type) || cmp(x.sourceId, y.sourceId) || cmp(x.targetText, y.targetText));
    d.entities.sort(byLine);
    return { entities: [fileEntity, ...d.entities], refs };
  } finally {
    tree.delete(); // WebAssembly memory is not garbage collected
  }
}
