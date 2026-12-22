import { createRequire } from 'node:module';
import type { Node as TsNode, Parser as TsParser } from '@vscode/tree-sitter-wasm';
import { entityId } from '../ids.js';
import { evidenceSnippet } from '../redact.js';
import type { Entity, EntityKind } from '../schema.js';
import type { Extraction, RawRef } from '../contracts.js';
import type { ScanFile } from '../scan.js';
import { makeFileEntity } from './common.js';

// The package is CommonJS and its typings are an ES module, so load it through require and keep the types.
const require = createRequire(import.meta.url);
const tsw = require('@vscode/tree-sitter-wasm') as typeof import('@vscode/tree-sitter-wasm');

let parser: TsParser | undefined;
let initializing: Promise<void> | undefined;

/** Load the WebAssembly runtime and the Python grammar once. The extractor itself is synchronous. */
export function initPython(): Promise<void> {
  initializing ??= (async () => {
    await tsw.Parser.init();
    const language = await tsw.Language.load(require.resolve('@vscode/tree-sitter-wasm/wasm/tree-sitter-python.wasm'));
    const p = new tsw.Parser();
    p.setLanguage(language);
    parser = p;
  })().catch((err: unknown) => {
    initializing = undefined; // allow a retry after a failed load
    throw err;
  });
  return initializing;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const row = (n: TsNode): number => n.startPosition.row + 1;
const firstLine = (n: TsNode): string => evidenceSnippet(n.text.split('\n')[0] ?? '');
const named = (n: TsNode): TsNode[] => n.namedChildren.filter((c): c is TsNode => c !== null);

const BLOCK_CLAUSES = new Set(['block', 'elif_clause', 'else_clause', 'except_clause', 'except_group_clause', 'finally_clause']);
const COMPOUND = new Set(['if_statement', 'try_statement', 'with_statement', 'for_statement', 'while_statement', 'match_statement']);
const OVERLOAD = /^@\s*(?:\w+\.)?overload\b/;
const ACCESSOR = /^@\s*(\w+)\.(?:setter|getter|deleter)\b/;

function isTypeChecking(cond: TsNode | null): boolean {
  if (!cond) return false;
  if (cond.type === 'identifier') return cond.text === 'TYPE_CHECKING';
  if (cond.type === 'attribute') return cond.childForFieldName('attribute')?.text === 'TYPE_CHECKING';
  return false;
}

function stringLiteral(n: TsNode | null | undefined): string | undefined {
  if (!n || n.type !== 'string') return undefined;
  const parts = named(n);
  if (parts.some((p) => p.type === 'interpolation')) return undefined;
  return parts.filter((p) => p.type === 'string_content').map((p) => p.text).join('');
}

interface Binding {
  local: string;
  imported: string;
}

function countSyntaxErrors(root: TsNode): number {
  if (!root.hasError) return 0;
  let count = 0;
  const stack: TsNode[] = [root];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (n.isError || n.isMissing) count++;
    for (const c of named(n)) if (c.hasError || c.isError || c.isMissing) stack.push(c);
  }
  return count;
}

/** Imports, TYPE_CHECKING split and dynamic imports. One iterative walk. */
function extractImports(root: TsNode, fileId: string): RawRef[] {
  const out: RawRef[] = [];
  function emit(node: TsNode, typeOnly: boolean, inFunction: boolean, target: string, level: number, module: string, specifiers: string[], bindings: Binding[], form: string, extra: Record<string, unknown> = {}): void {
    out.push({
      type: typeOnly ? 'type-depends-on' : 'imports',
      sourceId: fileId,
      targetText: target,
      line: row(node),
      evidence: firstLine(node),
      metadata: { specifiers, bindings, form, level, module, ...(inFunction ? { dynamic: true, scope: 'function' } : {}), ...extra },
    });
  }

  const stack: { node: TsNode; typeOnly: boolean; inFunction: boolean }[] = [{ node: root, typeOnly: false, inFunction: false }];
  while (stack.length > 0) {
    const { node, typeOnly, inFunction } = stack.pop()!;
    const push = (n: TsNode, t = typeOnly, f = inFunction): void => void stack.push({ node: n, typeOnly: t, inFunction: f });

    switch (node.type) {
      case 'import_statement':
        for (const c of named(node)) {
          const dotted = c.type === 'aliased_import' ? c.childForFieldName('name') : c;
          if (!dotted || dotted.type !== 'dotted_name') continue;
          const alias = c.type === 'aliased_import' ? c.childForFieldName('alias')?.text : undefined;
          const target = dotted.text.replace(/\s+/g, '');
          emit(node, typeOnly, inFunction, target, 0, target, [], [{ local: alias ?? target.split('.')[0]!, imported: '*' }], 'import');
        }
        continue;
      case 'import_from_statement': {
        const mod = node.childForFieldName('module_name');
        if (!mod) continue;
        let level = 0;
        let module = '';
        if (mod.type === 'relative_import') {
          level = named(mod).find((c) => c.type === 'import_prefix')?.text.length ?? 0;
          module = (named(mod).find((c) => c.type === 'dotted_name')?.text ?? '').replace(/\s+/g, '');
        } else {
          module = mod.text.replace(/\s+/g, '');
        }
        const specifiers: string[] = [];
        const bindings: Binding[] = [];
        for (const c of named(node)) {
          if (c.equals(mod)) continue;
          if (c.type === 'wildcard_import') specifiers.push('*');
          else if (c.type === 'dotted_name') {
            specifiers.push(c.text);
            bindings.push({ local: c.text, imported: c.text });
          } else if (c.type === 'aliased_import') {
            const name = c.childForFieldName('name')?.text;
            const alias = c.childForFieldName('alias')?.text;
            if (name === undefined) continue;
            specifiers.push(name);
            bindings.push({ local: alias ?? name, imported: name });
          }
        }
        emit(node, typeOnly, inFunction, '.'.repeat(level) + module, level, module, specifiers, bindings, 'from');
        continue;
      }
      case 'future_import_statement':
        continue; // a compiler directive, not a dependency
      case 'call': {
        const fn = node.childForFieldName('function')?.text;
        if (fn === '__import__' || fn === 'importlib.import_module') {
          const arg = node.childForFieldName('arguments');
          const lit = stringLiteral(arg ? named(arg)[0] : undefined);
          // A relative name needs the `package` argument to mean anything; a name we cannot read is not guessed.
          if (lit !== undefined && lit !== '' && !lit.startsWith('.')) {
            const form = 'dynamic';
            out.push({
              type: typeOnly ? 'type-depends-on' : 'imports',
              sourceId: fileId,
              targetText: lit,
              line: row(node),
              evidence: firstLine(node),
              metadata: { specifiers: [], bindings: [], form, level: 0, module: lit, dynamic: true },
            });
          }
        }
        break;
      }
      case 'function_definition':
        for (const c of named(node).reverse()) push(c, typeOnly, true);
        continue;
      case 'if_statement': {
        const typeBlock = isTypeChecking(node.childForFieldName('condition'));
        const consequence = node.childForFieldName('consequence');
        const children = named(node);
        for (let i = children.length - 1; i >= 0; i--) {
          const c = children[i]!;
          push(c, c.equals(consequence ?? c) && consequence !== null && typeBlock ? true : typeOnly);
        }
        continue;
      }
    }
    const children = named(node);
    for (let i = children.length - 1; i >= 0; i--) push(children[i]!);
  }
  return out;
}

interface Pending {
  entity: Entity;
}

/** Entities declared at module level or in class bodies, plus `extends` refs. Function bodies are never entered. */
function extractEntities(file: ScanFile, root: TsNode, fileEntity: Entity): { entities: Entity[]; refs: RawRef[] } {
  const fileId = fileEntity.id;
  const refs: RawRef[] = [];
  const order: Pending[] = [];
  const seen = new Map<string, Entity[]>(); // kind|qualified -> entities declared so far

  function declare(kind: EntityKind, qualified: string, node: TsNode, parentId: string, topLevel: boolean, decorators: string[], evidence: string): string {
    const start = row(node);
    const end = node.endPosition.row + 1;
    const key = `${kind}|${qualified}`;
    const list = seen.get(key) ?? [];
    const last = list[list.length - 1];
    const mergeable = last !== undefined && decorators.some((d) => OVERLOAD.test(d) || ACCESSOR.test(d) || (last.metadata.mergeNext === true));
    if (last && mergeable) {
      last.line_start = Math.min(last.line_start ?? start, start);
      last.line_end = Math.max(last.line_end ?? end, end);
      return last.id;
    }
    const name = qualified.slice(qualified.lastIndexOf('.') + 1);
    const isPrivate = name.startsWith('_') && !(name.startsWith('__') && name.endsWith('__'));
    const exported = topLevel && !isPrivate;
    const id = entityId(kind, file.path, list.length === 0 ? qualified : `${qualified}~${list.length + 1}`);
    const entity: Entity = {
      id,
      name,
      kind,
      file_path: file.path,
      line_start: start,
      line_end: end,
      language: file.language,
      visibility: isPrivate ? 'private' : 'public',
      metadata: { exported, parentId, evidence, ...(exported ? { exportNames: [name] } : {}) },
    };
    list.push(entity);
    seen.set(key, list);
    order.push({ entity });
    return id;
  }

  type Work = { node: TsNode; prefix: string; parentId: string; inClass: boolean };
  const work: Work[] = [{ node: root, prefix: '', parentId: fileId, inClass: false }];
  while (work.length > 0) {
    const w = work.shift()!;
    for (const stmt of named(w.node)) {
      const q = (name: string): string => (w.prefix ? `${w.prefix}.${name}` : name);
      const topLevel = w.parentId === fileId;
      let def: TsNode = stmt;
      let decorators: string[] = [];
      if (stmt.type === 'decorated_definition') {
        decorators = named(stmt).filter((c) => c.type === 'decorator').map((c) => c.text.trim());
        const inner = stmt.childForFieldName('definition');
        if (!inner) continue;
        def = inner;
      }
      const nameOf = def.childForFieldName('name')?.text;
      if (def.type === 'function_definition' && nameOf) {
        declare(w.inClass ? 'method' : 'function', q(nameOf), stmt, w.parentId, topLevel, decorators, firstLine(def));
      } else if (def.type === 'class_definition' && nameOf) {
        const id = declare('class', q(nameOf), stmt, w.parentId, topLevel, decorators, firstLine(def));
        const supers = def.childForFieldName('superclasses');
        for (const b of supers ? named(supers) : []) {
          const base = b.type === 'subscript' ? b.childForFieldName('value') : b;
          if (!base || (base.type !== 'identifier' && base.type !== 'attribute')) continue;
          refs.push({ type: 'extends', sourceId: id, targetText: base.text, line: row(b), evidence: firstLine(def), metadata: {} });
        }
        const body = def.childForFieldName('body');
        if (body) work.push({ node: body, prefix: q(nameOf), parentId: id, inClass: true });
      } else if (stmt.type === 'expression_statement' && !w.inClass) {
        const assign = named(stmt).find((c) => c.type === 'assignment');
        const left = assign?.childForFieldName('left');
        // Only UPPER_CASE names are kept, and the evidence stops at the name: a value is never stored.
        if (left?.type === 'identifier' && /^[A-Z][A-Z0-9_]*$/.test(left.text)) {
          declare('variable', q(left.text), stmt, w.parentId, topLevel, [], evidenceSnippet(left.text));
        }
      } else if (COMPOUND.has(stmt.type) && !w.inClass) {
        for (const c of named(stmt)) if (BLOCK_CLAUSES.has(c.type)) work.push({ ...w, node: c });
      } else if (BLOCK_CLAUSES.has(stmt.type)) {
        work.push({ ...w, node: stmt });
      } else if (COMPOUND.has(stmt.type)) {
        for (const c of named(stmt)) if (BLOCK_CLAUSES.has(c.type)) work.push({ ...w, node: c });
      }
    }
  }

  const entities = order.map((p) => p.entity);
  entities.sort((a, b) => (a.line_start ?? 0) - (b.line_start ?? 0) || cmp(a.id, b.id));
  return { entities, refs };
}

export function extractPython(file: ScanFile): Extraction {
  const fileEntity = makeFileEntity(file, { syntaxErrors: 0 });
  if (!parser) return { entities: [fileEntity], refs: [], error: 'python parser not initialised' };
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
    const { entities, refs: heritage } = extractEntities(file, root, fileEntity);
    const refs = [...heritage, ...extractImports(root, fileEntity.id)];
    refs.sort((x, y) => (x.line ?? 0) - (y.line ?? 0) || cmp(x.type, y.type) || cmp(x.sourceId, y.sourceId) || cmp(x.targetText, y.targetText));
    return { entities: [fileEntity, ...entities], refs };
  } finally {
    tree.delete(); // WebAssembly memory is not garbage collected
  }
}
