import ts from 'typescript';
import { entityId } from '../ids.js';
import { evidenceSnippet } from '../redact.js';
import type { Entity, EntityKind } from '../schema.js';
import type { Extraction, RawRef } from '../contracts.js';
import type { ScanFile } from '../scan.js';
import { makeFileEntity } from './common.js';
export { isTestPath } from './common.js';
export type TsExtraction = Extraction;


export function scriptKindOf(path: string): ts.ScriptKind {
  if (/\.tsx$/i.test(path)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(path)) return ts.ScriptKind.JSX;
  if (/\.(js|mjs|cjs)$/i.test(path)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** Parse only: no program, no type checker, no file system access. */
export function parseSource(file: ScanFile): ts.SourceFile {
  return ts.createSourceFile(file.path, file.content, ts.ScriptTarget.Latest, /* setParentNodes */ true, scriptKindOf(file.path));
}


function lineOf(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === kind) ?? false);
}

interface Cand {
  entity: Entity;
  hasBody: boolean;
  qualified: string;
}

/** A declaration whose body can contain calls, tied to the entity it belongs to. */
export interface Scope {
  id: string;
  node: ts.Node;
  isMethod: boolean;
}

export interface TsAnalysis extends TsExtraction {
  sf?: ts.SourceFile;
  scopes: Scope[];
}

export function extractTsEntities(file: ScanFile): TsExtraction {
  const { entities, refs, error } = analyzeTs(file);
  return error === undefined ? { entities, refs } : { entities, refs, error };
}

export function analyzeTs(file: ScanFile): TsAnalysis {
  const fileEntity = makeFileEntity(file, { syntaxErrors: 0 });
  const fileId = fileEntity.id;

  let sf: ts.SourceFile;
  try {
    sf = parseSource(file);
  } catch (err) {
    // A RangeError from a pathological file must not stop the run: record it and move on.
    return { entities: [fileEntity], refs: [], scopes: [], error: err instanceof RangeError ? 'parser stack overflow' : 'parse failed' };
  }
  fileEntity.metadata.syntaxErrors = (sf as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics?.length ?? 0;

  const cands = new Map<string, Cand[]>(); // key: kind|qualified
  const order: Cand[] = [];
  const refs: RawRef[] = [];
  const scopes: Scope[] = [];
  // local name -> names it is exported under (`export { a as b }`, `export default a`)
  const exportAliases = new Map<string, string[]>();

  function evidenceFor(node: ts.Node, endAt?: number): string {
    const start = node.getStart(sf);
    const text = sf.text.slice(start, endAt ?? node.getEnd());
    return evidenceSnippet(text.split('\n')[0] ?? '');
  }

  function declare(
    kind: EntityKind,
    qualified: string,
    node: ts.Node,
    opts: { parentId: string; exported: boolean; hasBody?: boolean; merge: 'overload' | 'always' | 'never'; visibility?: Entity['visibility']; evidence?: string; extra?: Record<string, unknown> },
  ): string {
    const start = lineOf(sf, node.getStart(sf));
    const end = lineOf(sf, node.getEnd());
    const key = `${kind}|${qualified}`;
    const list = cands.get(key) ?? [];
    const hasBody = opts.hasBody ?? true;
    const last = list[list.length - 1];
    const mergeInto =
      last && (opts.merge === 'always' || (opts.merge === 'overload' && (!last.hasBody || !hasBody))) ? last : undefined;
    if (mergeInto) {
      const e = mergeInto.entity;
      e.line_start = Math.min(e.line_start ?? start, start);
      e.line_end = Math.max(e.line_end ?? end, end);
      mergeInto.hasBody = mergeInto.hasBody || hasBody;
      if (opts.exported) {
        e.metadata.exported = true;
        if (!['private', 'protected'].includes(e.visibility ?? '')) e.visibility = 'public';
      }
      return e.id;
    }
    const id = entityId(kind, file.path, list.length === 0 ? qualified : `${qualified}~${list.length + 1}`);
    const entity: Entity = {
      id,
      name: qualified.slice(qualified.lastIndexOf('.') + 1),
      kind,
      file_path: file.path,
      line_start: start,
      line_end: end,
      language: file.language,
      visibility: opts.visibility ?? (opts.exported ? 'public' : 'internal'),
      metadata: { exported: opts.exported, parentId: opts.parentId, evidence: opts.evidence ?? evidenceFor(node), ...opts.extra },
    };
    const cand: Cand = { entity, hasBody, qualified };
    list.push(cand);
    cands.set(key, list);
    order.push(cand);
    return id;
  }

  function heritage(sourceId: string, node: ts.ClassLikeDeclaration | ts.InterfaceDeclaration): void {
    for (const clause of node.heritageClauses ?? []) {
      const type = clause.token === ts.SyntaxKind.ImplementsKeyword ? 'implements' : 'extends';
      for (const t of clause.types) {
        refs.push({
          type,
          sourceId,
          targetText: t.expression.getText(sf),
          line: lineOf(sf, t.getStart(sf)),
          evidence: evidenceFor(node),
          metadata: {},
        });
      }
    }
  }

  function memberName(name: ts.PropertyName | undefined): string | undefined {
    if (!name) return undefined;
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isPrivateIdentifier(name)) return name.text;
    return undefined;
  }

  // Iterative: one work item per statement list or class body. Function bodies are never entered here.
  type Work = { kind: 'statements'; nodes: readonly ts.Node[]; prefix: string; parentId: string } | { kind: 'members'; node: ts.ClassLikeDeclaration; prefix: string; parentId: string };
  const work: Work[] = [{ kind: 'statements', nodes: sf.statements, prefix: '', parentId: fileId }];

  while (work.length > 0) {
    const w = work.shift()!;
    if (w.kind === 'members') {
      for (const m of w.node.members) {
        if (!ts.isMethodDeclaration(m)) continue;
        const name = memberName(m.name);
        if (name === undefined) continue;
        const visibility = ts.isPrivateIdentifier(m.name) || hasModifier(m, ts.SyntaxKind.PrivateKeyword)
          ? 'private'
          : hasModifier(m, ts.SyntaxKind.ProtectedKeyword) ? 'protected' : 'public';
        const methodId = declare('method', `${w.prefix}.${name}`, m, {
          parentId: w.parentId,
          exported: false,
          hasBody: m.body !== undefined,
          merge: 'overload',
          visibility,
          extra: { static: hasModifier(m, ts.SyntaxKind.StaticKeyword) },
        });
        if (m.body) scopes.push({ id: methodId, node: m, isMethod: true });
      }
      continue;
    }
    for (const node of w.nodes) {
      const q = (name: string): string => (w.prefix ? `${w.prefix}.${name}` : name);
      const exported = hasModifier(node, ts.SyntaxKind.ExportKeyword);
      const isDefault = hasModifier(node, ts.SyntaxKind.DefaultKeyword);

      if (ts.isFunctionDeclaration(node)) {
        const name = node.name?.text ?? (isDefault ? 'default' : undefined);
        if (name === undefined) continue;
        const fnId = declare('function', q(name), node, { parentId: w.parentId, exported, hasBody: node.body !== undefined, merge: 'overload', extra: isDefault ? { isDefault: true } : undefined });
        if (node.body) scopes.push({ id: fnId, node, isMethod: false });
      } else if (ts.isClassDeclaration(node)) {
        const name = node.name?.text ?? (isDefault ? 'default' : undefined);
        if (name === undefined) continue;
        const id = declare('class', q(name), node, { parentId: w.parentId, exported, merge: 'never', extra: isDefault ? { isDefault: true } : undefined });
        heritage(id, node);
        work.push({ kind: 'members', node, prefix: q(name), parentId: id });
      } else if (ts.isInterfaceDeclaration(node)) {
        const id = declare('interface', q(node.name.text), node, { parentId: w.parentId, exported, merge: 'always' });
        heritage(id, node);
      } else if (ts.isTypeAliasDeclaration(node)) {
        declare('type', q(node.name.text), node, { parentId: w.parentId, exported, merge: 'never' });
      } else if (ts.isEnumDeclaration(node)) {
        declare('enum', q(node.name.text), node, { parentId: w.parentId, exported, merge: 'always' });
      } else if (ts.isVariableStatement(node)) {
        for (const d of node.declarationList.declarations) {
          if (!ts.isIdentifier(d.name)) continue;
          const isFn = d.initializer !== undefined && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer));
          // Evidence stops at the name: a variable's value is never stored.
          const varId = declare(isFn ? 'function' : 'variable', q(d.name.text), node, {
            parentId: w.parentId,
            exported,
            merge: 'never',
            evidence: evidenceFor(node, d.name.getEnd()),
          });
          if (isFn && d.initializer) scopes.push({ id: varId, node: d.initializer, isMethod: false });
        }
      } else if (ts.isModuleDeclaration(node) && node.body) {
        const name = ts.isIdentifier(node.name) ? node.name.text : undefined;
        if (name === undefined) continue;
        const inner = ts.isModuleBlock(node.body) ? node.body.statements : [node.body];
        work.push({ kind: 'statements', nodes: inner, prefix: q(name), parentId: w.parentId });
      } else if (ts.isExportDeclaration(node) && !node.moduleSpecifier && node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) {
          const local = (el.propertyName ?? el.name).text;
          exportAliases.set(local, [...(exportAliases.get(local) ?? []), el.name.text]);
        }
      } else if (ts.isExportAssignment(node) && !node.isExportEquals && ts.isIdentifier(node.expression)) {
        exportAliases.set(node.expression.text, [...(exportAliases.get(node.expression.text) ?? []), 'default']);
      }
    }
  }

  for (const c of order) {
    const m = c.entity.metadata;
    if (m.parentId !== fileId) continue;
    // `exportNames` is what an importer can ask for: the declared name, `default`, or an alias from an export list.
    const names = new Set<string>(exportAliases.get(c.qualified) ?? []);
    if (m.exported === true) names.add(m.isDefault === true ? 'default' : c.qualified);
    if (names.size > 0) {
      m.exported = true;
      c.entity.visibility = 'public';
      m.exportNames = [...names].sort();
    }
    delete m.isDefault;
  }

  // Non-exported variables are skipped: they are implementation detail and may hold values we must not store.
  const kept = order.filter((c) => c.entity.kind !== 'variable' || c.entity.metadata.exported === true).map((c) => c.entity);
  kept.sort((a, b) => (a.line_start ?? 0) - (b.line_start ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { entities: [fileEntity, ...kept], refs, sf, scopes };
}
