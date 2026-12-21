import ts from 'typescript';
import { evidenceSnippet } from '../redact.js';
import type { RawRef } from '../contracts.js';
import type { Scope } from './ts-entities.js';

const MAX_LINES_KEPT = 20;

function lineOf(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

/** The whole source line containing `pos`, redacted and bounded. */
function lineEvidence(sf: ts.SourceFile, pos: number): string {
  const starts = sf.getLineStarts();
  const idx = sf.getLineAndCharacterOfPosition(pos).line;
  const end = idx + 1 < starts.length ? starts[idx + 1]! : sf.text.length;
  return evidenceSnippet(sf.text.slice(starts[idx]!, end).split('\n')[0] ?? '');
}

/** The first line of a node's own text, from its start. */
function nodeEvidence(sf: ts.SourceFile, node: ts.Node): string {
  return evidenceSnippet(sf.text.slice(node.getStart(sf), node.getEnd()).split('\n')[0] ?? '');
}

function stringArg(node: ts.Expression | undefined): string | undefined {
  return node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;
}

export interface Binding {
  local: string;
  imported: string;
}

type Form = 'import' | 'side-effect' | 'export-from' | 'require' | 'dynamic' | 'import-type';

function emit(
  out: RawRef[],
  sf: ts.SourceFile,
  fileId: string,
  node: ts.Node,
  target: string,
  value: string[] | undefined,
  type: string[] | undefined,
  form: Form,
  evidence: string,
  extra: Record<string, unknown> = {},
  bindings: { value: Binding[]; type: Binding[] } = { value: [], type: [] },
): void {
  const line = lineOf(sf, node.getStart(sf));
  const base = { sourceId: fileId, targetText: target, line, evidence };
  if (value) out.push({ ...base, type: 'imports', metadata: { specifiers: value, bindings: bindings.value, form, ...extra } });
  if (type) out.push({ ...base, type: 'type-depends-on', metadata: { specifiers: type, bindings: bindings.type, form, ...extra } });
}

/** Split named import/export specifiers into value and type-only lists. */
function splitNamed(
  elements: readonly (ts.ImportSpecifier | ts.ExportSpecifier)[],
  allType: boolean,
): { value: string[]; type: string[]; vb: Binding[]; tb: Binding[] } {
  const value: string[] = [];
  const type: string[] = [];
  const vb: Binding[] = [];
  const tb: Binding[] = [];
  for (const el of elements) {
    const name = (el.propertyName ?? el.name).text;
    const isType = allType || el.isTypeOnly;
    (isType ? type : value).push(name);
    (isType ? tb : vb).push({ local: el.name.text, imported: name });
  }
  return { value, type, vb, tb };
}

/** Imports, re-exports, require, dynamic import and import types. One iterative walk; no recursion on depth. */
export function extractTsImports(sf: ts.SourceFile, fileId: string): RawRef[] {
  const out: RawRef[] = [];
  const stack: ts.Node[] = [sf];
  while (stack.length > 0) {
    const node = stack.pop()!;

    if (ts.isImportDeclaration(node)) {
      const target = stringArg(node.moduleSpecifier);
      if (target !== undefined) {
        const ev = nodeEvidence(sf, node);
        const clause = node.importClause;
        const value: string[] = [];
        const type: string[] = [];
        const vb: Binding[] = [];
        const tb: Binding[] = [];
        if (clause) {
          const allType = clause.isTypeOnly;
          if (clause.name) {
            (allType ? type : value).push('default');
            (allType ? tb : vb).push({ local: clause.name.text, imported: 'default' });
          }
          const nb = clause.namedBindings;
          if (nb && ts.isNamespaceImport(nb)) {
            (allType ? type : value).push('*');
            (allType ? tb : vb).push({ local: nb.name.text, imported: '*' });
          }
          if (nb && ts.isNamedImports(nb)) {
            const s = splitNamed(nb.elements, allType);
            value.push(...s.value);
            type.push(...s.type);
            vb.push(...s.vb);
            tb.push(...s.tb);
          }
        }
        if (value.length === 0 && type.length === 0) emit(out, sf, fileId, node, target, [], undefined, 'side-effect', ev);
        else emit(out, sf, fileId, node, target, value.length ? value : undefined, type.length ? type : undefined, 'import', ev, {}, { value: vb, type: tb });
      }
      continue;
    }

    if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const target = stringArg(node.moduleSpecifier);
      if (target !== undefined) {
        const ev = nodeEvidence(sf, node);
        const c = node.exportClause;
        let value: string[] = [];
        let type: string[] = [];
        let vb: Binding[] = [];
        let tb: Binding[] = [];
        if (!c || ts.isNamespaceExport(c)) {
          (node.isTypeOnly ? type : value).push('*');
          // `export * as ns` binds a name; a bare `export *` binds none (a barrel).
          if (c) (node.isTypeOnly ? tb : vb).push({ local: c.name.text, imported: '*' });
        } else ({ value, type, vb, tb } = splitNamed(c.elements, node.isTypeOnly));
        emit(out, sf, fileId, node, target, value.length ? value : undefined, type.length ? type : undefined, 'export-from', ev, {}, { value: vb, type: tb });
      }
      continue;
    }

    if (ts.isImportEqualsDeclaration(node)) {
      if (ts.isExternalModuleReference(node.moduleReference)) {
        const target = stringArg(node.moduleReference.expression);
        if (target !== undefined) {
          const ev = nodeEvidence(sf, node);
          if (node.isTypeOnly) emit(out, sf, fileId, node, target, undefined, [], 'require', ev);
          else emit(out, sf, fileId, node, target, [], undefined, 'require', ev);
        }
      }
      continue;
    }

    if (ts.isCallExpression(node)) {
      const target = stringArg(node.arguments[0]);
      if (target !== undefined && node.arguments.length >= 1) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          emit(out, sf, fileId, node, target, [], undefined, 'dynamic', lineEvidence(sf, node.getStart(sf)), { dynamic: true });
        } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
          emit(out, sf, fileId, node, target, [], undefined, 'require', lineEvidence(sf, node.getStart(sf)));
        }
      }
    } else if (ts.isImportTypeNode(node)) {
      const lit = ts.isLiteralTypeNode(node.argument) ? stringArg(node.argument.literal as ts.Expression) : undefined;
      if (lit !== undefined) emit(out, sf, fileId, node, lit, undefined, [], 'import-type', lineEvidence(sf, node.getStart(sf)));
    }

    // Push children in reverse so they pop in source order.
    const kids: ts.Node[] = [];
    ts.forEachChild(node, (c) => {
      kids.push(c);
    });
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
  }
  return out;
}

function collectBindingNames(root: ts.BindingName, into: Set<string>): void {
  const stack: ts.BindingName[] = [root];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (ts.isIdentifier(n)) into.add(n.text);
    else for (const el of n.elements) if (ts.isBindingElement(el)) stack.push(el.name);
  }
}

/** Calls whose target is a plain name, `ns.name`, `Class.name` or `this.name`. Resolution happens later. */
export function extractTsCalls(sf: ts.SourceFile, scopes: readonly Scope[]): RawRef[] {
  const out: RawRef[] = [];
  for (const scope of scopes) {
    const shadows = new Set<string>();
    const found: { target: string; line: number; evidence: string }[] = [];
    const stack: ts.Node[] = [scope.node];
    while (stack.length > 0) {
      const node = stack.pop()!;

      if (ts.isParameter(node) || ts.isVariableDeclaration(node)) collectBindingNames(node.name, shadows);
      else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node !== scope.node && node.name) shadows.add(node.name.text);
      else if (ts.isCallExpression(node)) {
        const callee = node.expression;
        let target: string | undefined;
        if (ts.isIdentifier(callee) && callee.text !== 'require') target = callee.text;
        else if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name)) {
          const obj = callee.expression;
          if (ts.isIdentifier(obj)) target = `${obj.text}.${callee.name.text}`;
          else if (obj.kind === ts.SyntaxKind.ThisKeyword && scope.isMethod) target = `this.${callee.name.text}`;
        }
        if (target !== undefined) {
          const pos = node.getStart(sf);
          found.push({ target, line: lineOf(sf, pos), evidence: lineEvidence(sf, pos) });
        }
      }

      const kids: ts.Node[] = [];
      ts.forEachChild(node, (c) => {
        kids.push(c);
      });
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
    }

    const merged = new Map<string, { lines: Set<number>; evidence: string; line: number }>();
    for (const f of found) {
      if (shadows.has(f.target.split('.')[0]!)) continue;
      const m = merged.get(f.target);
      if (!m) merged.set(f.target, { lines: new Set([f.line]), evidence: f.evidence, line: f.line });
      else {
        m.lines.add(f.line);
        if (f.line < m.line) {
          m.line = f.line;
          m.evidence = f.evidence;
        }
      }
    }
    for (const [target, m] of merged) {
      out.push({
        type: 'calls',
        sourceId: scope.id,
        targetText: target,
        line: m.line,
        evidence: m.evidence,
        metadata: { lines: [...m.lines].sort((a, b) => a - b).slice(0, MAX_LINES_KEPT) },
      });
    }
  }
  return out;
}
