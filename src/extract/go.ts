import type { Node as TsNode, Parser as TsParser } from '@vscode/tree-sitter-wasm';
import { entityId } from '../ids.js';
import { evidenceSnippet } from '../redact.js';
import type { Entity, EntityKind } from '../schema.js';
import type { Extraction, RawRef } from '../contracts.js';
import type { ScanFile } from '../scan.js';
import { makeFileEntity } from './common.js';

let parser: TsParser | undefined;

/**
 * Hand the extractor a ready tree-sitter parser with the Go grammar loaded. How the WebAssembly files are
 * found differs between Node (go-node.ts) and a browser, so the loader lives outside this module.
 */
export function setGoParser(p: TsParser | undefined): void {
  parser = p;
}

const MAX_LINES_KEPT = 20;
const MAX_USES = 200;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const row = (n: TsNode): number => n.startPosition.row + 1;
const firstLine = (n: TsNode): string => evidenceSnippet(n.text.split('\n')[0] ?? '');
const named = (n: TsNode): TsNode[] => n.namedChildren.filter((c): c is TsNode => c !== null);
const isExported = (name: string): boolean => /^\p{Lu}/u.test(name);

function countSyntaxErrors(root: TsNode): number {
  let n = 0;
  const stack: TsNode[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.type === 'ERROR' || cur.isMissing) n++;
    else if (cur.hasError) stack.push(...named(cur));
  }
  return n;
}

/** `T`, `*T`, `T[int]` and `pkg.T` reduced to the type name as written; undefined for anything else. */
function baseTypeName(n: TsNode | null): string | undefined {
  let cur = n;
  while (cur) {
    if (cur.type === 'type_identifier' || cur.type === 'qualified_type') return cur.text;
    if (cur.type === 'pointer_type' || cur.type === 'parenthesized_type') cur = named(cur)[0] ?? null;
    else if (cur.type === 'generic_type') cur = cur.childForFieldName('type');
    else return undefined;
  }
  return undefined;
}

/** What a package is most likely called in code: the last path element, without a version or a go- decoration. */
function guessPackageName(path: string): string {
  const parts = path.split('/');
  let last = parts[parts.length - 1] ?? path;
  if (/^v\d+$/.test(last) && parts.length > 1) last = parts[parts.length - 2]!;
  last = last.replace(/\.v\d+$/, '').replace(/^go-/, '').replace(/[-.]go$/, '');
  return last.replace(/[^\p{L}\p{N}_]/gu, '_');
}

/** Every identifier a declaration or parameter list binds. Types and values on the right are not names. */
function bindNames(node: TsNode | null, into: Set<string>): void {
  if (!node) return;
  const stack = [node];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (n.type === 'identifier') into.add(n.text);
    else if (n.type === 'parameter_declaration' || n.type === 'variadic_parameter_declaration') {
      for (const c of named(n)) if (c.type === 'identifier') into.add(c.text);
    } else if (n.type === 'parameter_list' || n.type === 'expression_list' || n.type === 'identifier_list') stack.push(...named(n));
  }
}

/** `a`, `a.b` or `a.b.c` as written, or undefined when the callee is anything else (a call result, an index). */
function dottedName(n: TsNode | null): string | undefined {
  const parts: string[] = [];
  let cur = n;
  while (cur && cur.type === 'selector_expression') {
    const field = cur.childForFieldName('field');
    if (!field) return undefined;
    parts.push(field.text);
    cur = cur.childForFieldName('operand');
  }
  if (!cur || cur.type !== 'identifier') return undefined;
  parts.push(cur.text);
  return parts.reverse().join('.');
}

interface Imp {
  node: TsNode;
  path: string;
  alias?: string;
  blank: boolean;
  dot: boolean;
  name: string;
}

function readImports(root: TsNode): Imp[] {
  const out: Imp[] = [];
  for (const decl of named(root)) {
    if (decl.type !== 'import_declaration') continue;
    const specs = named(decl).flatMap((c) => (c.type === 'import_spec_list' ? named(c) : [c]));
    for (const spec of specs) {
      if (spec.type !== 'import_spec') continue;
      const lit = named(spec).find((c) => c.type === 'interpreted_string_literal' || c.type === 'raw_string_literal');
      if (!lit) continue;
      const path = lit.text.slice(1, -1);
      const label = named(spec).find((c) => c.type === 'package_identifier' || c.type === 'blank_identifier' || c.type === 'dot');
      const alias = label?.type === 'package_identifier' ? label.text : undefined;
      out.push({ node: spec, path, ...(alias !== undefined ? { alias } : {}), blank: label?.type === 'blank_identifier', dot: label?.type === 'dot', name: alias ?? guessPackageName(path) });
    }
  }
  return out;
}

/** Names reached through `head.Name` anywhere in the file, by selector or by qualified type. */
function qualifiedUses(root: TsNode): Map<string, Set<string>> {
  const uses = new Map<string, Set<string>>();
  const add = (head: string, name: string): void => {
    const set = uses.get(head) ?? new Set<string>();
    set.add(name);
    uses.set(head, set);
  };
  const stack: TsNode[] = [root];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (n.type === 'selector_expression') {
      const op = n.childForFieldName('operand');
      const field = n.childForFieldName('field');
      if (op?.type === 'identifier' && field) add(op.text, field.text);
    } else if (n.type === 'qualified_type') {
      const pkg = n.childForFieldName('package');
      const nm = n.childForFieldName('name');
      if (pkg && nm) add(pkg.text, nm.text);
    }
    stack.push(...named(n));
  }
  return uses;
}

/**
 * Calls inside one body whose callee is a name or a dotted name. Resolution happens later. A name the body
 * rebinds anywhere (parameter, result, declaration, loop, closure, type switch) is skipped for the whole body,
 * which can only lose a call, never add a wrong one.
 */
function extractCalls(decl: TsNode, sourceId: string, receiverName: string | undefined, lines: readonly string[]): RawRef[] {
  const body = decl.childForFieldName('body');
  if (!body) return [];
  const shadows = new Set<string>();
  bindNames(decl.childForFieldName('receiver'), shadows);
  bindNames(decl.childForFieldName('parameters'), shadows);
  const result = decl.childForFieldName('result');
  if (result?.type === 'parameter_list') bindNames(result, shadows);
  const found: { target: string; line: number }[] = [];
  const stack: TsNode[] = [body];
  while (stack.length > 0) {
    const n = stack.pop()!;
    switch (n.type) {
      case 'short_var_declaration':
      case 'range_clause':
        bindNames(n.childForFieldName('left'), shadows);
        break;
      case 'var_spec':
      case 'const_spec':
        for (const c of named(n)) {
          if (c.type !== 'identifier') break;
          shadows.add(c.text);
        }
        break;
      case 'func_literal':
        bindNames(n.childForFieldName('parameters'), shadows);
        bindNames(n.childForFieldName('result'), shadows);
        break;
      case 'type_switch_statement': {
        const alias = n.childForFieldName('alias');
        if (alias) bindNames(alias, shadows);
        break;
      }
      case 'call_expression': {
        const target = dottedName(n.childForFieldName('function'));
        if (target !== undefined) {
          const dot = target.indexOf('.');
          const isReceiverCall = receiverName !== undefined && dot > 0 && target.slice(0, dot) === receiverName && target.indexOf('.', dot + 1) < 0;
          found.push({ target: isReceiverCall ? `this.${target.slice(dot + 1)}` : target, line: row(n) });
        }
        break;
      }
    }
    stack.push(...named(n));
  }
  const merged = new Map<string, number[]>();
  for (const f of found) {
    if (shadows.has(f.target.split('.')[0]!) && !f.target.startsWith('this.')) continue;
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

function extractDeclarations(file: ScanFile, root: TsNode, fileEntity: Entity): { entities: Entity[]; refs: RawRef[] } {
  const fileId = fileEntity.id;
  const lines = file.content.split('\n');
  const refs: RawRef[] = [];
  const entities: Entity[] = [];
  const seen = new Map<string, number>(); // kind|qualified -> count so far, for repeated names such as init
  const typeIds = new Map<string, string>(); // type name -> entity id, for the methods declared in this file

  function declare(kind: EntityKind, qualified: string, node: TsNode, parentId: string, evidence: string, extra: Record<string, unknown> = {}): string {
    const key = `${kind}|${qualified}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    const name = qualified.slice(qualified.lastIndexOf('.') + 1);
    const exported = isExported(name);
    const id = entityId(kind, file.path, n === 1 ? qualified : `${qualified}~${n}`);
    entities.push({
      id,
      name,
      kind,
      file_path: file.path,
      line_start: row(node),
      line_end: node.endPosition.row + 1,
      language: file.language,
      visibility: exported ? 'public' : 'private',
      metadata: { exported, parentId, evidence, ...(exported ? { exportNames: [name] } : {}), ...extra },
    });
    return id;
  }

  const decls = named(root);
  // Types first, so a method can name its type as its container when both are in this file.
  for (const d of decls) {
    if (d.type !== 'type_declaration') continue;
    for (const spec of named(d)) {
      if (spec.type !== 'type_spec' && spec.type !== 'type_alias') continue;
      const nm = spec.childForFieldName('name')?.text;
      if (!nm) continue;
      const type = spec.childForFieldName('type');
      const kind: EntityKind = spec.type === 'type_spec' && type?.type === 'struct_type' ? 'class' : spec.type === 'type_spec' && type?.type === 'interface_type' ? 'interface' : 'type';
      const id = declare(kind, nm, spec, fileId, firstLine(spec));
      // Only a class or interface may contain members in the graph; other named types leave their methods on the file.
      if (kind !== 'type' && !typeIds.has(nm)) typeIds.set(nm, id);
      if (type?.type === 'struct_type') {
        for (const field of named(type).flatMap((l) => named(l))) {
          if (field.type !== 'field_declaration' || field.childForFieldName('name')) continue;
          const t = baseTypeName(field.childForFieldName('type'));
          if (t) refs.push({ type: 'extends', sourceId: id, targetText: t, line: row(field), evidence: evidenceSnippet(field.text.split('\n')[0] ?? ''), metadata: { embedded: true } });
        }
      } else if (type?.type === 'interface_type') {
        for (const el of named(type)) {
          if (el.type !== 'type_elem') continue;
          const parts = named(el);
          const only = parts.length === 1 ? parts[0]! : undefined;
          if (!only || (only.type !== 'type_identifier' && only.type !== 'qualified_type')) continue;
          refs.push({ type: 'extends', sourceId: id, targetText: only.text, line: row(el), evidence: evidenceSnippet(el.text.split('\n')[0] ?? ''), metadata: { embedded: true } });
        }
      }
    }
  }

  for (const d of decls) {
    if (d.type === 'function_declaration') {
      const nm = d.childForFieldName('name')?.text;
      if (!nm) continue;
      const id = declare('function', nm, d, fileId, firstLine(d));
      refs.push(...extractCalls(d, id, undefined, lines));
    } else if (d.type === 'method_declaration') {
      const nm = d.childForFieldName('name')?.text;
      const recv = named(d.childForFieldName('receiver') ?? d).find((c) => c.type === 'parameter_declaration');
      const recvType = baseTypeName(recv?.childForFieldName('type') ?? null);
      if (!nm || !recvType || recvType.includes('.')) continue;
      const recvName = recv?.childForFieldName('name')?.text;
      const id = declare('method', `${recvType}.${nm}`, d, typeIds.get(recvType) ?? fileId, firstLine(d), { receiver: recvType });
      refs.push(...extractCalls(d, id, recvName, lines));
    } else if (d.type === 'const_declaration' || d.type === 'var_declaration') {
      const specs = named(d).flatMap((c) => (c.type === 'var_spec_list' ? named(c) : [c]));
      for (const spec of specs) {
        if (spec.type !== 'const_spec' && spec.type !== 'var_spec') continue;
        for (const c of named(spec)) {
          if (c.type !== 'identifier') break;
          // Only exported names are kept, and the evidence stops at the name: a value is never stored.
          if (isExported(c.text)) declare('variable', c.text, spec, fileId, evidenceSnippet(c.text));
        }
      }
    }
  }
  return { entities, refs };
}

/** The `//go:build` expression, which Go only honours among the blank and line-comment lines before `package`. */
function buildConstraint(content: string): string | undefined {
  for (const raw of content.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    if (!line.startsWith('//')) return undefined;
    const m = /^\/\/go:build\s+(\S.*)$/.exec(line);
    if (m) return m[1]!.trim().slice(0, 200);
  }
  return undefined;
}

export function extractGo(file: ScanFile): Extraction {
  const fileEntity = makeFileEntity(file, { syntaxErrors: 0 });
  if (!parser) return { entities: [fileEntity], refs: [], error: 'go parser not initialised' };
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
    const pkg = named(root).find((c) => c.type === 'package_clause');
    const pkgName = pkg ? named(pkg)[0]?.text : undefined;
    if (pkgName) fileEntity.metadata.package = pkgName;
    const constraint = buildConstraint(file.content);
    if (constraint !== undefined) fileEntity.metadata.buildConstraint = constraint;
    const { entities, refs } = extractDeclarations(file, root, fileEntity);
    const uses = qualifiedUses(root);
    const lines = file.content.split('\n');
    for (const imp of readImports(root)) {
      const used = imp.blank || imp.dot ? [] : [...(uses.get(imp.name) ?? [])].sort(cmp).slice(0, MAX_USES);
      refs.push({
        type: 'imports',
        sourceId: fileEntity.id,
        targetText: imp.path,
        line: row(imp.node),
        evidence: evidenceSnippet((lines[row(imp.node) - 1] ?? '').trim()),
        metadata: { form: 'import', name: imp.name, uses: used, ...(imp.alias !== undefined ? { alias: imp.alias } : {}), ...(imp.blank ? { blank: true } : {}), ...(imp.dot ? { dot: true } : {}) },
      });
    }
    refs.sort((x, y) => (x.line ?? 0) - (y.line ?? 0) || cmp(x.type, y.type) || cmp(x.sourceId, y.sourceId) || cmp(x.targetText, y.targetText));
    entities.sort((a, b) => (a.line_start ?? 0) - (b.line_start ?? 0) || cmp(a.id, b.id));
    return { entities: [fileEntity, ...entities], refs };
  } finally {
    tree.delete(); // WebAssembly memory is not garbage collected
  }
}
