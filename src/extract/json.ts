import ts from 'typescript';
import { entityId } from '../ids.js';
import { evidenceSnippet, redact } from '../redact.js';
import type { Entity } from '../schema.js';
import type { Extraction, RawRef } from '../contracts.js';
import type { ScanFile } from '../scan.js';
import { baseName, makeFileEntity } from './common.js';

const MAX_KEYS = 200;
const MAX_DEPTH = 3;
const DEP_GROUPS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock']);

export function isLockfile(path: string): boolean {
  return LOCKFILES.has(baseName(path));
}

function keyName(p: ts.ObjectLiteralElementLike): string | undefined {
  if (!ts.isPropertyAssignment(p)) return undefined;
  const n = p.name;
  return ts.isStringLiteral(n) || ts.isIdentifier(n) || ts.isNumericLiteral(n) ? n.text : undefined;
}

function strings(node: ts.Expression | undefined, cap: number): string[] {
  if (!node || !ts.isArrayLiteralExpression(node)) return [];
  return node.elements
    .filter((e): e is ts.StringLiteral => ts.isStringLiteral(e))
    .slice(0, cap)
    .map((e) => e.text.slice(0, 200));
}

/**
 * package.json and tsconfig*.json give key names and dependencies; other JSON gives only a file entity.
 * Values are never stored. Keys are held in arrays and Maps, never as object properties, so `__proto__` is just a name.
 */
export function extractJson(file: ScanFile): Extraction {
  const fileEntity = makeFileEntity(file, { syntaxErrors: 0 });
  if (isLockfile(file.path)) {
    fileEntity.metadata.skippedContent = 'lockfile';
    return { entities: [fileEntity], refs: [] };
  }
  const name = baseName(file.path);
  const isPkg = name === 'package.json';
  const isTsconfig = /^(tsconfig[^/]*|jsconfig)\.json$/.test(name);

  let sf: ts.JsonSourceFile;
  try {
    sf = ts.parseJsonText(file.path, file.content);
  } catch {
    return { entities: [fileEntity], refs: [], error: 'parse failed' };
  }
  fileEntity.metadata.syntaxErrors = (sf as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics?.length ?? 0;
  if (!isPkg && !isTsconfig) return { entities: [fileEntity], refs: [] };

  const root = sf.statements[0]?.expression;
  if (!root || !ts.isObjectLiteralExpression(root)) return { entities: [fileEntity], refs: [] };

  const lineOf = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const entities: Entity[] = [fileEntity];
  const refs: RawRef[] = [];
  const depSeen = new Map<string, Entity>();
  const used = new Map<string, number>();

  // Iterative walk over object properties down to MAX_DEPTH.
  type Item = { obj: ts.ObjectLiteralExpression; path: string[]; parentId: string };
  const stack: Item[] = [{ obj: root, path: [], parentId: fileEntity.id }];
  let keyCount = 0;
  while (stack.length > 0) {
    const { obj, path, parentId } = stack.pop()!;
    for (const p of obj.properties) {
      const key = keyName(p);
      if (key === undefined || !ts.isPropertyAssignment(p)) continue;
      const here = [...path, key];
      const line = lineOf(p.getStart(sf));

      if (isPkg && path.length === 0) {
        if (key === 'name' && ts.isStringLiteral(p.initializer)) fileEntity.metadata.packageName = p.initializer.text.slice(0, 214);
        if (key === 'workspaces') {
          const wp = ts.isObjectLiteralExpression(p.initializer)
            ? p.initializer.properties.find((q) => keyName(q) === 'packages')
            : undefined;
          fileEntity.metadata.workspaces = strings(
            ts.isArrayLiteralExpression(p.initializer) ? p.initializer : wp && ts.isPropertyAssignment(wp) ? wp.initializer : undefined,
            50,
          );
        }
        if (DEP_GROUPS.includes(key) && ts.isObjectLiteralExpression(p.initializer)) {
          for (const d of p.initializer.properties) {
            const dep = keyName(d);
            if (dep === undefined || !ts.isPropertyAssignment(d)) continue;
            const dline = lineOf(d.getStart(sf));
            let ent = depSeen.get(dep);
            if (!ent) {
              ent = {
                id: entityId('dependency', file.path, dep),
                name: dep,
                kind: 'dependency',
                file_path: file.path,
                line_start: dline,
                line_end: dline,
                language: 'json',
                metadata: {
                  parentId: fileEntity.id,
                  groups: [key],
                  range: ts.isStringLiteral(d.initializer) ? redact(d.initializer.text).slice(0, 100) : undefined,
                  evidence: evidenceSnippet(JSON.stringify(dep)),
                },
              };
              depSeen.set(dep, ent);
              entities.push(ent);
            } else if (!(ent.metadata.groups as string[]).includes(key)) (ent.metadata.groups as string[]).push(key);
            refs.push({
              type: 'depends-on',
              sourceId: fileEntity.id,
              targetText: dep,
              line: dline,
              evidence: evidenceSnippet(JSON.stringify(dep)),
              metadata: { group: key },
            });
          }
          // The group key itself is a config property; its members are dependencies, not properties.
          if (keyCount < MAX_KEYS) addProperty(here, line, parentId);
          continue;
        }
      }

      if (keyCount < MAX_KEYS) {
        const id = addProperty(here, line, parentId);
        if (id && here.length < MAX_DEPTH && ts.isObjectLiteralExpression(p.initializer)) stack.push({ obj: p.initializer, path: here, parentId: id });
      }
    }
  }

  function addProperty(here: string[], line: number, parentId: string): string | undefined {
    if (keyCount >= MAX_KEYS) return undefined;
    keyCount++;
    const qualified = here.join('.');
    const n = (used.get(qualified) ?? 0) + 1;
    used.set(qualified, n);
    const id = entityId('config-property', file.path, n === 1 ? qualified : `${qualified}~${n}`);
    const last = here[here.length - 1]!;
    entities.push({
      id,
      name: last,
      kind: 'config-property',
      file_path: file.path,
      line_start: line,
      line_end: line,
      language: 'json',
      metadata: { parentId, depth: here.length, evidence: evidenceSnippet(JSON.stringify(last)) },
    });
    return id;
  }

  return { entities, refs };
}
