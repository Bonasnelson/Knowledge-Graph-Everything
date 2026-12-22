import type { Node as TsNode, Parser as TsParser } from '@vscode/tree-sitter-wasm';
import { entityId } from '../ids.js';
import { evidenceSnippet } from '../redact.js';
import type { Entity, EntityKind } from '../schema.js';
import type { Extraction, RawRef } from '../contracts.js';
import type { ScanFile } from '../scan.js';
import { makeFileEntity } from './common.js';

let parser: TsParser | undefined;

/**
 * Hand the extractor a ready tree-sitter parser with the Python grammar loaded. How the WebAssembly files are
 * found differs between Node (python-node.ts) and a browser, so the loader lives outside this module.
 */
export function setPythonParser(p: TsParser | undefined): void {
  parser = p;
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

const MAX_LINES_KEPT = 20;
/** `self.m` and `cls.m` inside a method, which the resolver reads as a member of the same class. */
const SELF_CALL = /^(?:self|cls)\.\w+$/;

/** Names a parameter list binds. Default values and annotations are left out: they are evaluated outside the body. */
function parameterNames(params: TsNode | null, into: Set<string>): void {
  if (!params) return;
  for (const p of named(params)) {
    if (p.type === 'identifier') into.add(p.text);
    else if (p.type === 'default_parameter' || p.type === 'typed_default_parameter') {
      const n = p.childForFieldName('name');
      if (n) identifiers(n, into);
    } else identifiers(p, into);
  }
}

/** Every identifier under a binding target (`a`, `a, (b, *c)`, `x.y` over-approximates, which only hides calls). */
function identifiers(node: TsNode, into: Set<string>): void {
  const stack = [node];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (n.type === 'identifier') into.add(n.text);
    else if (n.type === 'type' || n.type === 'attribute' || n.type === 'subscript') continue; // annotations; `x.y = ...` binds no name
    else stack.push(...named(n));
  }
}

/** `a`, `a.b` or `a.b.c` as written, or undefined when the callee is anything else (a call result, a subscript). */
function dottedName(n: TsNode | null): string | undefined {
  const parts: string[] = [];
  let cur = n;
  while (cur && cur.type === 'attribute') {
    const attr = cur.childForFieldName('attribute');
    if (!attr) return undefined;
    parts.push(attr.text);
    cur = cur.childForFieldName('object');
  }
  if (!cur || cur.type !== 'identifier') return undefined;
  parts.push(cur.text);
  return parts.reverse().join('.');
}

/**
 * Calls inside one function body whose callee is a name or a dotted name. Resolution happens later, against the
 * file's own names and imports; anything that is not found there is dropped, never invented. A name the body
 * rebinds anywhere (parameter, assignment, loop, `with`, `except`, import, inner definition) is skipped for the
 * whole body, which can only lose a call, never add a wrong one.
 */
function extractCalls(def: TsNode, sourceId: string, isMethod: boolean, lines: readonly string[]): RawRef[] {
  const body = def.childForFieldName('body');
  if (!body) return [];
  const shadows = new Set<string>();
  parameterNames(def.childForFieldName('parameters'), shadows);
  const found: { target: string; line: number }[] = [];
  const stack: TsNode[] = [body];
  while (stack.length > 0) {
    const n = stack.pop()!;
    switch (n.type) {
      case 'assignment':
      case 'augmented_assignment':
      case 'for_statement':
      case 'for_in_clause': {
        const left = n.childForFieldName('left');
        if (left) identifiers(left, shadows);
        break;
      }
      case 'named_expression': {
        const nm = n.childForFieldName('name');
        if (nm) identifiers(nm, shadows);
        break;
      }
      case 'as_pattern': {
        const alias = n.childForFieldName('alias') ?? named(n).at(-1);
        if (alias && alias !== named(n)[0]) identifiers(alias, shadows);
        break;
      }
      case 'import_statement':
      case 'import_from_statement':
        identifiers(n, shadows);
        break;
      case 'function_definition':
      case 'class_definition': {
        const nm = n.childForFieldName('name');
        if (nm) shadows.add(nm.text);
        if (n.type === 'function_definition') parameterNames(n.childForFieldName('parameters'), shadows);
        break;
      }
      case 'lambda':
        parameterNames(n.childForFieldName('parameters'), shadows);
        break;
      case 'call': {
        const target = dottedName(n.childForFieldName('function'));
        if (target !== undefined) found.push({ target: isMethod && SELF_CALL.test(target) ? `this.${target.slice(target.indexOf('.') + 1)}` : target, line: row(n) });
        break;
      }
    }
    stack.push(...named(n));
  }
  const merged = new Map<string, number[]>();
  for (const f of found) {
    if (shadows.has(f.target.split('.')[0]!)) continue;
    const l = merged.get(f.target) ?? [];
    l.push(f.line);
    merged.set(f.target, l);
  }
  const out: RawRef[] = [];
  for (const [target, ls] of merged) {
    const sorted = [...new Set(ls)].sort((a, b) => a - b);
    out.push({
      type: 'calls',
      sourceId,
      targetText: target,
      line: sorted[0],
      evidence: evidenceSnippet((lines[sorted[0]! - 1] ?? '').trim()),
      metadata: { lines: sorted.slice(0, MAX_LINES_KEPT) },
    });
  }
  return out;
}

interface Pending {
  entity: Entity;
}

/** Entities declared at module level or in class bodies, plus `extends` refs. Function bodies are never entered. */
function extractEntities(file: ScanFile, root: TsNode, fileEntity: Entity): { entities: Entity[]; refs: RawRef[] } {
  const fileId = fileEntity.id;
  const lines = file.content.split('\n');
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
        const id = declare(w.inClass ? 'method' : 'function', q(nameOf), stmt, w.parentId, topLevel, decorators, firstLine(def));
        refs.push(...extractCalls(def, id, w.inClass, lines));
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
