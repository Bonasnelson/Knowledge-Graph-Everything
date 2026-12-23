import type { Node as TsNode, Parser as TsParser } from '@vscode/tree-sitter-wasm';
import { evidenceSnippet } from '../redact.js';
import type { Extraction, RawRef } from '../contracts.js';
import type { ScanFile } from '../scan.js';
import { makeFileEntity, cmp } from './common.js';
import { byLine, countSyntaxErrors, createDeclarer, named, row } from './tree-common.js';

let parser: TsParser | undefined;

/** Hand the extractor a ready tree-sitter parser with the PHP grammar loaded (see grammars-node.ts). */
export function setPhpParser(p: TsParser | undefined): void {
  parser = p;
}

const TYPE_DECLARATIONS: Record<string, 'class' | 'interface'> = {
  class_declaration: 'class',
  trait_declaration: 'class',
  enum_declaration: 'class',
  interface_declaration: 'interface',
};

/** PHP separates namespaces with a backslash; the resolver reads dots. */
const dotted = (s: string): string => s.replace(/\s+/g, '').replace(/^\\/, '').replace(/\\/g, '.');

export function extractPhp(file: ScanFile): Extraction {
  const fileEntity = makeFileEntity(file, { syntaxErrors: 0 });
  if (!parser) return { entities: [fileEntity], refs: [], error: 'php parser not initialised' };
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
    // One namespace per file: the one the first declaration is in, or else the first one written.
    let declNamespace: string | undefined;
    let firstNamespace: string | undefined;

    function useDeclaration(decl: TsNode): void {
      const clauses = (n: TsNode): TsNode[] => named(n).filter((c) => c.type === 'namespace_use_clause');
      const group = decl.childForFieldName('body');
      const prefix = group ? named(decl).find((c) => c.type === 'namespace_name') : undefined;
      const items = group ? clauses(group) : clauses(decl);
      for (const clause of items) {
        const nameNode = named(clause).find((c) => c.type === 'qualified_name' || c.type === 'name');
        if (!nameNode) continue;
        const alias = clause.childForFieldName('alias')?.text;
        const text = dotted((prefix ? `${prefix.text}\\` : '') + nameNode.text);
        refs.push({
          type: 'imports',
          sourceId: fileEntity.id,
          targetText: text,
          line: row(clause),
          evidence: lineText(clause),
          metadata: { form: 'import', name: text.slice(text.lastIndexOf('.') + 1), ...(alias !== undefined ? { alias: true } : {}) },
        });
      }
    }

    /** A name as written in `extends` or `implements`. A name with a leading backslash is already absolute; any other qualified name is relative to the file's namespace. */
    function typeName(n: TsNode, namespace: string): string | undefined {
      if (n.type === 'name') return n.text;
      if (n.type !== 'qualified_name') return undefined;
      const text = dotted(n.text);
      return n.text.trim().startsWith('\\') || namespace === '' ? text : `${namespace}.${text}`;
    }

    function heritage(sourceId: string, list: TsNode | undefined, type: 'extends' | 'implements', namespace: string): void {
      if (!list) return;
      for (const t of named(list)) {
        const name = typeName(t, namespace);
        if (name !== undefined) refs.push({ type, sourceId, targetText: name, line: row(t), evidence: lineText(t), metadata: {} });
      }
    }

    function declareType(node: TsNode, namespace: string): void {
      const name = node.childForFieldName('name')?.text;
      if (!name) return;
      declNamespace ??= namespace;
      const kind = TYPE_DECLARATIONS[node.type]!;
      const id = d.declare(kind, name, node, fileEntity.id, { visibility: 'public', exportNames: [name], extra: { ...(node.type === 'enum_declaration' ? { enum: true } : {}), ...(node.type === 'trait_declaration' ? { trait: true } : {}) } });
      const base = named(node).find((c) => c.type === 'base_clause');
      heritage(id, base, 'extends', namespace);
      heritage(id, named(node).find((c) => c.type === 'class_interface_clause'), 'implements', namespace);
      const body = node.childForFieldName('body');
      if (!body) return;
      for (const m of named(body)) {
        if (m.type === 'method_declaration') {
          const mn = m.childForFieldName('name')?.text;
          const vis = named(m).find((c) => c.type === 'visibility_modifier')?.text;
          if (mn) d.declare('method', `${name}.${mn}`, m, id, { visibility: vis === 'private' || vis === 'protected' ? vis : 'public' });
        } else if (m.type === 'use_declaration') {
          // `use Loggable;` inside a class mixes a trait in, which inherits its members.
          for (const t of named(m)) {
            const tn = typeName(t, namespace);
            if (tn !== undefined) refs.push({ type: 'extends', sourceId: id, targetText: tn, line: row(t), evidence: lineText(t), metadata: { trait: true } });
          }
        }
      }
    }

    function walk(container: TsNode, namespace: string): void {
      for (const n of named(container)) {
        if (n.type === 'namespace_use_declaration') useDeclaration(n);
        else if (TYPE_DECLARATIONS[n.type] !== undefined) declareType(n, namespace);
        else if (n.type === 'function_definition') {
          const fn = n.childForFieldName('name')?.text;
          if (fn) {
            declNamespace ??= namespace;
            d.declare('function', fn, n, fileEntity.id, { visibility: 'public', exportNames: [fn] });
          }
        } else if (n.type === 'namespace_definition') {
          const nm = dotted(n.childForFieldName('name')?.text ?? '');
          firstNamespace ??= nm;
          const body = n.childForFieldName('body');
          if (body) walk(body, nm); // `namespace A { ... }`
          else namespace = nm; // `namespace A;` covers what follows it
        }
      }
    }
    walk(root, '');

    const ns = declNamespace ?? firstNamespace;
    if (ns !== undefined && ns !== '') fileEntity.metadata.namespace = ns;

    refs.sort((x, y) => (x.line ?? 0) - (y.line ?? 0) || cmp(x.type, y.type) || cmp(x.sourceId, y.sourceId) || cmp(x.targetText, y.targetText));
    d.entities.sort(byLine);
    return { entities: [fileEntity, ...d.entities], refs };
  } finally {
    tree.delete(); // WebAssembly memory is not garbage collected
  }
}
