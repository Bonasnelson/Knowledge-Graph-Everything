import { termId } from '../ids.js';
import { evidenceSnippet, maskSecrets, safePrint } from '../redact.js';
import type { Extraction, RawRef } from '../contracts.js';
import type { ScanFile } from '../scan.js';
import { LLM_ENTITY_TYPES, type LlmExtraction } from '../core/llm/types.js';
import { cmp } from './common.js';
import { extractMarkdown } from './markdown.js';

/**
 * Local, offline text-to-graph extraction for documents (text, Markdown, and PDF/Word text that was
 * first turned into Markdown-style text).
 *
 * The extractor only emits refs. A `mentions` ref goes from the section (or the file) to a term;
 * its `targetText` is the term key and `metadata.term` its display name. A `relates-to` ref goes from
 * `termId(a)` to the key `b` (a < b) for terms that share a paragraph. The resolver creates the
 * `term` entities (they are global, one per key across all documents) and sums the counts.
 */

const MAX_TERMS = 200;
const MAX_KEYS = 100_000; // distinct candidates tracked; stops a hostile file from using all memory
const MAX_PAIRS = 500;
const MAX_TERMS_PER_PARAGRAPH = 20; // bounds the pairs one paragraph can make
const MIN_PAIR_COUNT = 2;
const MIN_REPEAT = 3;
const MIN_REPEAT_LENGTH = 4;
const MAX_KEY_LENGTH = 100;
const MAX_LINES_PER_REF = 20;

const STOPWORDS = new Set(
  (
    'a about above after again against all also am an and any are as at be because been before being below between both but by ' +
    'can could did do does doing down during each either else even ever every few for from further had has have having he her here ' +
    'hers herself him himself his how however i if in into is it its itself just later let like many may me might more most much ' +
    'must my myself neither no nor not now of off often on once one only or other others otherwise our ours ourselves out over own ' +
    'per perhaps rather same shall she should since so some still such than that the their theirs them themselves then there these ' +
    'they this those though through thus to too under until up upon us very was we well were what when where whether which while ' +
    'who whom whose why will with within without would yet you your yours yourself yourselves'
  ).split(' '),
);

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}#{1,6}[ \t]+/;
const MARKER = /^[ \t]*(?:>[ \t]*)*(?:[-*+]|\d{1,9}[.)])[ \t]+/;
const CAPS = /\p{Lu}[\p{L}\p{N}'’-]*(?:[ \t]+\p{Lu}[\p{L}\p{N}'’-]*)*/gu;
const LOWER = /(?<![\p{L}\p{N}'’-])\p{Ll}[\p{L}\p{N}'’-]*/gu;
const WORD = /[\p{L}\p{N}'’-]+/gu;
const MASK = [/`+[^`\n]*`+/g, /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, /\]\([^)\n]*\)/g];

interface Paragraph {
  text: string; // lines joined by one space, markup masked
  starts: number[]; // offset in `text` where each source line begins
  lines: number[]; // 1-based line number of each source line
  raw: string[]; // the original lines, for evidence
  sourceIndex: number; // index into the section list, -1 for the file
}

interface Occurrence {
  key: string;
  surface: string;
  words: number;
  /** A single capitalised word at the start of a sentence: not evidence of a name by itself. */
  start: boolean;
  lowercase: boolean;
  line: number;
}

/** Redaction runs many patterns, so bound its input: a pasted text can be one 5 MB line. */
function evidenceOf(line: string): string {
  return evidenceSnippet(line.slice(0, 1000));
}

function stripPossessive(word: string): string {
  return word.replace(/['’]s$/i, '').replace(/^[-'’]+|[-'’]+$/g, '');
}

function isStopword(word: string): boolean {
  return STOPWORDS.has(word.toLowerCase());
}

/** Split into paragraphs, skipping front matter, code fences and headings (which become sections). */
function paragraphsOf(content: string, sectionLines: number[]): Paragraph[] {
  const lines = content.split(/\r?\n/);
  let from = 0;
  if (lines[0]?.trim() === '---') {
    const close = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
    if (close > 0) from = close + 1;
  }
  const out: Paragraph[] = [];
  let cur: { lines: number[]; raw: string[]; texts: string[]; source: number } | undefined;
  let fence: { ch: string; len: number } | undefined;
  let section = -1;
  let nextSection = 0;

  const flush = (): void => {
    if (!cur) return;
    const starts: number[] = [];
    let offset = 0;
    for (const t of cur.texts) {
      starts.push(offset);
      offset += t.length + 1;
    }
    out.push({ text: cur.texts.join(' '), starts, lines: cur.lines, raw: cur.raw, sourceIndex: cur.source });
    cur = undefined;
  };

  for (let i = from; i < lines.length; i++) {
    const line = lines[i]!;
    const f = FENCE.exec(line);
    if (fence) {
      if (f && f[1]![0] === fence.ch && f[1]!.length >= fence.len && line.trim() === f[1]) fence = undefined;
      continue;
    }
    if (f) {
      flush();
      fence = { ch: f[1]![0]!, len: f[1]!.length };
      continue;
    }
    while (nextSection < sectionLines.length && sectionLines[nextSection]! <= i + 1) section = nextSection++;
    if (HEADING.test(line) || line.trim() === '') {
      flush();
      continue;
    }
    let text = maskSecrets(line).replace(MARKER, '');
    for (const re of MASK) text = text.replace(re, (m) => ' '.repeat(m.length));
    text = text.trim();
    if (text === '') continue;
    cur ??= { lines: [], raw: [], texts: [], source: section };
    cur.lines.push(i + 1);
    cur.raw.push(line);
    cur.texts.push(text);
  }
  flush();
  return out;
}

function lineAt(p: Paragraph, offset: number): number {
  let lo = 0;
  let hi = p.starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (p.starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return p.lines[lo]!;
}

function atSentenceStart(text: string, index: number): boolean {
  let i = index - 1;
  while (i >= 0 && /[\s"'“”‘’()[\]]/.test(text[i]!)) i--;
  return i < 0 || /[.!?…]/.test(text[i]!);
}

/** Every candidate term occurrence in one paragraph, in text order. */
function* occurrences(p: Paragraph): Generator<Occurrence> {
  const { text } = p;
  for (const m of text.matchAll(CAPS)) {
    const words = m[0].split(/[ \t]+/).map(stripPossessive).filter((w) => w !== '');
    let lo = 0;
    let hi = words.length;
    while (lo < hi && isStopword(words[lo]!)) lo++;
    while (hi > lo && isStopword(words[hi - 1]!)) hi--;
    const kept = words.slice(lo, hi);
    if (kept.length === 0) continue;
    const surface = kept.join(' ');
    if (surface.length > MAX_KEY_LENGTH || (kept.length === 1 && kept[0]!.length < 2)) continue;
    yield {
      key: surface.toLowerCase(),
      surface,
      words: kept.length,
      start: kept.length === 1 && lo === 0 && atSentenceStart(text, m.index!),
      lowercase: false,
      line: lineAt(p, m.index!),
    };
  }
  for (const m of text.matchAll(LOWER)) {
    const word = stripPossessive(m[0]);
    if (word.length < MIN_REPEAT_LENGTH || word.length > MAX_KEY_LENGTH || isStopword(word)) continue;
    yield { key: word, surface: word, words: 1, start: false, lowercase: true, line: lineAt(p, m.index!) };
  }
}

interface Tally {
  count: number;
  nonStart: number;
  multi: boolean;
  /** Display forms of capitalised occurrences, first seen first. */
  forms: Map<string, number>;
  firstLowercase: string;
}

function qualifies(t: Tally, key: string): boolean {
  if (t.multi || t.nonStart > 0) return true;
  return key.length >= MIN_REPEAT_LENGTH && t.count >= MIN_REPEAT;
}

function displayName(t: Tally): string {
  let best = t.firstLowercase;
  let bestCount = 0;
  for (const [form, n] of t.forms) {
    if (n > bestCount) {
      best = form;
      bestCount = n;
    }
  }
  return safePrint(best);
}

const MAX_LLM_ENTITIES = 500;
const MAX_LLM_RELATIONS = 1000;
const MAX_LLM_MENTIONS = 50;
const MAX_ALIASES = 10;

/** The key of a name: how two spellings of one entity meet. Same shape as the keys the local extractor makes. */
export function termKeyOf(name: string): string {
  return safePrint(name).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, MAX_KEY_LENGTH);
}

/**
 * Refs for a document whose terms came from the model. The same ref shapes as the local extractor, plus the
 * kind, description and aliases, and a predicate on `relates-to`. Names and quotes were checked against the
 * text before they got here; they are still treated as untrusted (the resolver and exporters sanitise them).
 */
function refsFromLlm(llm: LlmExtraction, sections: { id: string; line: number }[], fileId: string, filePath: string): RawRef[] {
  const sourceFor = (line: number): string => {
    let id = fileId;
    for (const s of sections) if (s.line <= line) id = s.id;
    return id;
  };
  const refs: RawRef[] = [];
  const byKey = new Map<string, string>(); // any spelling (name or alias) -> the entity's key
  const entities = llm.entities.slice(0, MAX_LLM_ENTITIES);
  for (const e of entities) {
    const key = termKeyOf(e.name);
    if (key !== '' && !byKey.has(key)) byKey.set(key, key);
  }
  for (const e of entities) {
    const key = termKeyOf(e.name);
    if (key === '') continue;
    for (const a of e.aliases.slice(0, MAX_ALIASES)) {
      const ak = termKeyOf(a);
      if (ak !== '' && !byKey.has(ak)) byKey.set(ak, key);
    }
  }
  const aliasList = (e: LlmExtraction['entities'][number], key: string): string[] =>
    [...new Set(e.aliases.slice(0, MAX_ALIASES).map((a) => safePrint(a).slice(0, MAX_KEY_LENGTH)).filter((a) => a !== '' && termKeyOf(a) !== key))].sort(cmp);
  for (const e of entities) {
    const key = termKeyOf(e.name);
    if (key === '' || e.mentions.length === 0) continue;
    const kind = LLM_ENTITY_TYPES.includes(e.type) ? e.type : 'term';
    const per = new Map<string, { count: number; lines: number[]; line: number; evidence: string }>();
    for (const m of e.mentions.slice(0, MAX_LLM_MENTIONS)) {
      const source = sourceFor(m.line);
      const hit = per.get(source);
      if (!hit) per.set(source, { count: 1, lines: [m.line], line: m.line, evidence: evidenceOf(m.evidence) });
      else {
        hit.count++;
        if (!hit.lines.includes(m.line)) hit.lines.push(m.line);
        if (m.line < hit.line) {
          hit.line = m.line;
          hit.evidence = evidenceOf(m.evidence);
        }
      }
    }
    for (const [source, h] of [...per.entries()].sort((a, b) => a[1].line - b[1].line || cmp(a[0], b[0]))) {
      refs.push({
        type: 'mentions',
        sourceId: source,
        targetText: key,
        line: h.line,
        evidence: h.evidence,
        metadata: {
          term: safePrint(e.name).slice(0, 200),
          key,
          termKind: kind,
          count: h.count,
          lines: h.lines.sort((a, b) => a - b).slice(0, MAX_LINES_PER_REF),
          description: safePrint(e.description).slice(0, 300),
          aliases: aliasList(e, key),
          llm: true,
        },
      });
    }
  }
  const known = new Set(refs.map((r) => r.targetText));
  for (const r of llm.relations.slice(0, MAX_LLM_RELATIONS)) {
    const a = byKey.get(termKeyOf(r.source));
    const b = byKey.get(termKeyOf(r.target));
    const predicate = safePrint(r.predicate).slice(0, 100).trim();
    if (a === undefined || b === undefined || a === b || !known.has(a) || !known.has(b) || predicate === '') continue;
    refs.push({
      type: 'relates-to',
      sourceId: termId(a),
      targetText: b,
      line: r.line,
      evidence: evidenceOf(r.evidence),
      metadata: { predicate, count: 1, llm: true, file: filePath },
    });
  }
  return refs;
}

/**
 * Sections and terms for one document. For `language: 'markdown'` link and code references are kept
 * (they are real links); for plain text, PDF and Word text they are dropped, as prose has none.
 */
export function extractDocument(file: ScanFile): Extraction {
  const base = extractMarkdown(file);
  if (file.notes !== undefined && file.notes.length > 0) base.entities[0]!.metadata.notes = [...file.notes];
  const refs: RawRef[] = file.language === 'markdown' ? [...base.refs] : [];
  const sections = base.entities.filter((e) => e.kind === 'section');
  const fileId = base.entities[0]!.id;
  if (file.llm !== undefined) {
    if (file.llm.notes.length > 0) base.entities[0]!.metadata.llmNotes = file.llm.notes.map((n) => safePrint(n).slice(0, 300));
    const where = sections.map((s) => ({ id: s.id, line: s.line_start ?? 0 })).sort((a, b) => a.line - b.line);
    return { entities: base.entities, refs: [...refs, ...refsFromLlm(file.llm, where, fileId, file.path)] };
  }
  const sourceId = (index: number): string => (index < 0 ? fileId : sections[index]!.id);

  const paragraphs = paragraphsOf(file.content, sections.map((s) => s.line_start ?? 0));

  // Pass 1: count candidates over the whole document, then keep the top terms.
  const tallies = new Map<string, Tally>();
  for (const p of paragraphs) {
    for (const o of occurrences(p)) {
      let t = tallies.get(o.key);
      if (!t) {
        if (tallies.size >= MAX_KEYS) continue;
        t = { count: 0, nonStart: 0, multi: false, forms: new Map(), firstLowercase: o.surface };
        tallies.set(o.key, t);
      }
      t.count++;
      if (o.words > 1) t.multi = true;
      if (!o.lowercase) {
        t.forms.set(o.surface, (t.forms.get(o.surface) ?? 0) + 1);
        if (!o.start) t.nonStart++;
      }
    }
  }
  const chosen = [...tallies.entries()]
    .filter(([key, t]) => qualifies(t, key))
    .sort((a, b) => b[1].count - a[1].count || cmp(a[0], b[0]))
    .slice(0, MAX_TERMS);
  const names = new Map(chosen.map(([key, t]) => [key, displayName(t)]));
  if (names.size === 0) return { entities: base.entities, refs };

  // Pass 2: where the chosen terms occur, and which of them share a paragraph.
  interface Mention {
    source: string;
    key: string;
    count: number;
    lines: number[];
    evidenceLine: number;
  }
  const mentionMap = new Map<string, Mention>();
  const pairs = new Map<string, { a: string; b: string; count: number; line: number }>();
  const rawLine = new Map<number, string>();
  for (const p of paragraphs) {
    p.lines.forEach((n, i) => rawLine.set(n, p.raw[i]!));
    const source = sourceId(p.sourceIndex);
    const inParagraph: string[] = [];
    for (const o of occurrences(p)) {
      if (!names.has(o.key)) continue;
      const id = `${source}\u0000${o.key}`;
      let m = mentionMap.get(id);
      if (!m) {
        m = { source, key: o.key, count: 0, lines: [], evidenceLine: o.line };
        mentionMap.set(id, m);
      }
      m.count++;
      if (m.lines.length < MAX_LINES_PER_REF && !m.lines.includes(o.line)) m.lines.push(o.line);
      if (!inParagraph.includes(o.key) && inParagraph.length < MAX_TERMS_PER_PARAGRAPH) inParagraph.push(o.key);
    }
    const sorted = [...inParagraph].sort(cmp);
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const id = `${sorted[i]}\u0000${sorted[j]}`;
        const pair = pairs.get(id);
        if (pair) pair.count++;
        else pairs.set(id, { a: sorted[i]!, b: sorted[j]!, count: 1, line: p.lines[0]! });
      }
    }
  }

  const mentionRefs = [...mentionMap.values()].sort(
    (x, y) => (x.lines[0] ?? 0) - (y.lines[0] ?? 0) || cmp(x.key, y.key) || cmp(x.source, y.source),
  );
  for (const m of mentionRefs) {
    refs.push({
      type: 'mentions',
      sourceId: m.source,
      targetText: m.key,
      line: m.lines[0],
      evidence: evidenceOf(rawLine.get(m.evidenceLine) ?? ''),
      metadata: { term: names.get(m.key)!, key: m.key, termKind: 'term', count: m.count, lines: m.lines, heuristic: true },
    });
  }
  const related = [...pairs.values()]
    .filter((x) => x.count >= MIN_PAIR_COUNT)
    .sort((x, y) => y.count - x.count || cmp(x.a, y.a) || cmp(x.b, y.b))
    .slice(0, MAX_PAIRS);
  for (const r of related) {
    refs.push({
      type: 'relates-to',
      sourceId: termId(r.a),
      targetText: r.b,
      line: r.line,
      evidence: evidenceOf(rawLine.get(r.line) ?? ''),
      metadata: { predicate: 'co-occurs', count: r.count, heuristic: true, file: file.path },
    });
  }
  return { entities: base.entities, refs };
}
