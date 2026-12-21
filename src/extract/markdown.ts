import { entityId } from '../ids.js';
import { evidenceSnippet, safePrint } from '../redact.js';
import type { Entity } from '../schema.js';
import type { Extraction, RawRef } from '../contracts.js';
import type { ScanFile } from '../scan.js';
import { makeFileEntity } from './common.js';

const MAX_REFS = 5000;
const MAX_NAME = 200;

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const LINK = /(!?)\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const WIKILINK = /\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]/g;
const CODE_SPAN = /`([^`\n]+)`/g;
const IDENT = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
const PATHLIKE = /^[\w@.-]+(?:\/[\w@.-]+)+\.[A-Za-z0-9]{1,6}$/;

function slugOf(text: string): string {
  const s = text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
  return s === '' ? 'section' : s;
}

interface Heading {
  line: number; // 1-based
  level: number;
  text: string;
  id: string;
  parentId: string;
  end: number;
}

export function extractMarkdown(file: ScanFile): Extraction {
  const fileEntity = makeFileEntity(file);
  const lines = file.content.split(/\r?\n/);

  // Front matter is YAML, where `#` starts a comment, so it must not be read as headings.
  let start = 0;
  if (lines[0]?.trim() === '---') {
    const close = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
    if (close > 0) start = close + 1;
  }

  const headings: Heading[] = [];
  const inCode: boolean[] = new Array<boolean>(lines.length).fill(false);
  const used = new Map<string, number>();
  const stack: Heading[] = [];
  let fence: { ch: string; len: number } | undefined;

  for (let i = start; i < lines.length; i++) {
    const line = lines[i]!;
    const f = FENCE.exec(line);
    if (fence) {
      inCode[i] = true;
      if (f && f[1]![0] === fence.ch && f[1]!.length >= fence.len && line.trim() === f[1]) fence = undefined;
      continue;
    }
    if (f) {
      fence = { ch: f[1]![0]!, len: f[1]!.length };
      inCode[i] = true;
      continue;
    }
    const h = HEADING.exec(line);
    if (!h || h[2] === '') continue;
    const level = h[1]!.length;
    const text = safePrint(h[2]!).slice(0, MAX_NAME);
    const slug = slugOf(text);
    const n = (used.get(slug) ?? 0) + 1;
    used.set(slug, n);
    while (stack.length > 0 && stack[stack.length - 1]!.level >= level) stack.pop();
    const heading: Heading = {
      line: i + 1,
      level,
      text,
      id: entityId('section', file.path, n === 1 ? slug : `${slug}~${n}`),
      parentId: stack[stack.length - 1]?.id ?? fileEntity.id,
      end: lines.length,
    };
    headings.push(heading);
    stack.push(heading);
  }

  // A section ends before the next heading of the same or a higher level.
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i]!;
    const next = headings.slice(i + 1).find((x) => x.level <= h.level);
    h.end = next ? next.line - 1 : Math.max(h.line, file.content.replace(/\n$/, '').split('\n').length);
  }

  const entities: Entity[] = [fileEntity];
  for (const h of headings) {
    entities.push({
      id: h.id,
      name: h.text,
      kind: 'section',
      file_path: file.path,
      line_start: h.line,
      line_end: h.end,
      language: 'markdown',
      metadata: { level: h.level, parentId: h.parentId, evidence: evidenceSnippet(lines[h.line - 1] ?? '') },
    });
  }

  const refs = new Map<string, RawRef>();
  let headingIdx = -1;
  const add = (sourceId: string, target: string, form: string, heuristic: boolean, lineNo: number, raw: string): void => {
    if (refs.size >= MAX_REFS) return;
    const key = `${sourceId}|${form}|${target}`;
    const existing = refs.get(key);
    if (existing) {
      (existing.metadata.lines as number[]).push(lineNo);
      return;
    }
    refs.set(key, {
      type: 'references',
      sourceId,
      targetText: target,
      line: lineNo,
      evidence: evidenceSnippet(raw),
      metadata: { form, heuristic, lines: [lineNo] },
    });
  };

  for (let i = start; i < lines.length; i++) {
    while (headingIdx + 1 < headings.length && headings[headingIdx + 1]!.line <= i + 1) headingIdx++;
    if (inCode[i]) continue;
    const raw = lines[i]!;
    const source = headingIdx >= 0 ? headings[headingIdx]!.id : fileEntity.id;
    // Links must not be read inside code spans, so blank those out first.
    const masked = raw.replace(/`+[^`]*`+/g, (m) => ' '.repeat(m.length));

    for (const m of masked.matchAll(LINK)) {
      if (m[1] === '!') continue;
      let dest = m[2]!;
      if (/^[a-z][a-z0-9+.-]*:/i.test(dest) || dest.startsWith('//') || dest.startsWith('#')) continue;
      dest = dest.replace(/[#?].*$/, '');
      try {
        dest = decodeURIComponent(dest);
      } catch {
        // keep the text as written
      }
      if (dest !== '') add(source, safePrint(dest), 'link', false, i + 1, raw);
    }
    for (const m of masked.matchAll(WIKILINK)) add(source, safePrint(m[1]!.trim()), 'wikilink', false, i + 1, raw);
    for (const m of raw.matchAll(CODE_SPAN)) {
      const name = m[1]!.trim();
      if (PATHLIKE.test(name)) add(source, name, 'code-path', false, i + 1, raw);
      else if (name.length >= 4 && IDENT.test(name)) add(source, name, 'code-name', true, i + 1, raw);
    }
  }

  const out = [...refs.values()];
  for (const r of out) r.metadata.lines = [...new Set(r.metadata.lines as number[])].slice(0, 20);
  return { entities, refs: out };
}
