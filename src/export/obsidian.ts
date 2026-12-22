import { stringify } from 'yaml';
import type { ExportAdapter, Graph, Problem } from '../contracts.js';
import { ENTITY_KINDS, type Entity, type EntityKind, type Relationship } from '../schema.js';
import { byId, duplicateIds, NOTICE, writeFiles } from './common.js';
import { makeSlugger } from './writer.js';

/** Kinds that get a note of their own. Everything else is listed inside the note of the file that declares it. */
const NOTE_FOLDER: Partial<Record<EntityKind, string>> = {
  project: 'project',
  directory: 'directories',
  file: 'files',
  'external-module': 'modules',
};

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// ---- escaping untrusted text -----------------------------------------------------------------

/** One line, no control characters. */
const flat = (s: string): string => s.replace(/[\r\n\t\u2028\u2029]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '');

/** Inline text with every character Obsidian could read as a link, embed, tag, template, math, table or block id escaped. */
const esc = (s: string): string => flat(s).replace(/[\\`*_{}[\]<>#|~^%$!]/g, '\\$&');

/** Wikilink labels cannot hold escapes, so those characters are dropped instead. */
const label = (s: string): string => flat(s).replace(/[\\`[\]|#^<>{}%$!]/g, '_');

/** An inline code span whose delimiter is longer than any backtick run inside it. */
function codeSpan(s: string): string {
  const text = flat(s);
  const run = Math.max(0, ...(text.match(/`+/g) ?? []).map((m) => m.length));
  const d = '`'.repeat(run + 1);
  return `${d} ${text} ${d}`;
}

/** A fenced block whose fence is longer than any backtick run inside it. */
function fenced(s: string): string {
  const run = Math.max(0, ...(s.match(/`+/g) ?? []).map((m) => m.length));
  const f = '`'.repeat(Math.max(3, run + 1));
  return `${f}text\n${s.replace(/\r\n?/g, '\n').replace(/\n$/, '')}\n${f}`;
}

// ---- validation ------------------------------------------------------------------------------

function validate(graph: Graph): Problem[] {
  const problems = duplicateIds(graph);
  const ids = new Set(graph.entities.map((e) => e.id));
  for (const e of graph.entities) {
    if (!(ENTITY_KINDS as readonly string[]).includes(e.kind)) problems.push({ severity: 'error', code: 'bad-kind', message: 'unknown entity kind', path: e.id });
  }
  for (const r of graph.relationships) {
    if (!ids.has(r.source_entity_id) || !ids.has(r.target_entity_id)) problems.push({ severity: 'error', code: 'dangling-edge', message: 'relationship endpoint is not an entity', path: r.id });
  }
  return problems;
}

// ---- notes -----------------------------------------------------------------------------------

const doc = (front: Record<string, unknown>, body: string): string => `---\n${stringify(front, { lineWidth: 0 })}---\n\n${body.trimEnd()}\n`;

function render(g: Graph): { notes: [string, string][]; leftOut: number } {
  const entities = byId(g.entities);
  const slug = makeSlugger();
  const byEntity = new Map(entities.map((e) => [e.id, e]));
  const fileOfPath = new Map<string, Entity>();
  for (const e of entities) if (e.kind === 'file' && e.file_path !== undefined) fileOfPath.set(e.file_path, e);

  const hasNote = (e: Entity): boolean => NOTE_FOLDER[e.kind] !== undefined;
  const noteOf = (e: Entity): Entity | undefined => (hasNote(e) ? e : e.file_path !== undefined ? fileOfPath.get(e.file_path) : undefined);
  const stem = (e: Entity): string => slug(e.name, e.id);
  const pathOf = (e: Entity): string => `${NOTE_FOLDER[e.kind]}/${stem(e)}.md`;
  const link = (e: Entity): string => `[[${stem(e)}|${label(e.name)}]]`;

  const symbolsOf = new Map<string, Entity[]>();
  for (const e of entities) {
    if (hasNote(e)) continue;
    const owner = noteOf(e);
    if (owner) symbolsOf.set(owner.id, [...(symbolsOf.get(owner.id) ?? []), e]);
  }

  const rels = byId(g.relationships);
  const structural = rels.filter((r) => r.relationship_type === 'contains');
  const dependencies = rels.filter((r) => r.relationship_type !== 'contains');
  let leftOut = 0;

  const detail = (r: Relationship): string => {
    const bits = [r.line_number !== undefined ? `line ${r.line_number}` : '', r.confidence < 1 ? `confidence ${r.confidence}` : ''].filter(Boolean);
    return `${bits.length ? ` (${bits.join(', ')})` : ''}${r.evidence !== undefined ? ` ${codeSpan(r.evidence)}` : ''}`;
  };

  const notes: [string, string][] = [];
  for (const n of entities.filter(hasNote)) {
    const members = new Set([n.id, ...(symbolsOf.get(n.id) ?? []).map((s) => s.id)]);
    const front: Record<string, unknown> = { kg_id: n.id, kind: n.kind, name: n.name };
    if (n.file_path !== undefined) front.file_path = n.file_path;
    if (n.language !== undefined) front.language = n.language;
    front.aliases = [n.name];
    front.tags = ['kg', `kg/${n.kind}`];
    front.kg_generated = true;

    const out: string[] = [`# ${esc(n.name)}`, ''];
    const section = (title: string, lines: string[]) => {
      if (lines.length > 0) out.push(`## ${title}`, '', ...lines, '');
    };
    if (n.description) section('Description', [fenced(n.description)]);

    section(
      'Parent',
      structural
        .filter((r) => r.target_entity_id === n.id)
        .map((r) => byEntity.get(r.source_entity_id)!)
        .filter(hasNote)
        .map((p) => `- ${link(p)}`),
    );
    section(
      'Contains',
      structural
        .filter((r) => r.source_entity_id === n.id)
        .map((r) => byEntity.get(r.target_entity_id)!)
        .filter(hasNote)
        .map((c) => `- ${link(c)} (${c.kind})`),
    );
    section(
      'Declares',
      (symbolsOf.get(n.id) ?? [])
        .slice()
        .sort((a, b) => (a.line_start ?? 0) - (b.line_start ?? 0) || cmp(a.id, b.id))
        .map((s) => `- ${s.kind} **${esc(s.name)}**${s.line_start !== undefined ? ` (line ${s.line_start}${s.line_end !== undefined && s.line_end !== s.line_start ? `-${s.line_end}` : ''})` : ''}${s.visibility ? `, ${s.visibility}` : ''}`),
    );

    const outgoing: string[] = [], incoming: string[] = [];
    for (const r of dependencies) {
      const s = byEntity.get(r.source_entity_id)!, t = byEntity.get(r.target_entity_id)!;
      const fromHere = members.has(s.id), toHere = members.has(t.id);
      if (fromHere === toHere) continue; // unrelated, or an edge inside this file
      const other = noteOf(fromHere ? t : s);
      if (!other) {
        leftOut++;
        continue;
      }
      if (fromHere) {
        outgoing.push(`- ${s.id === n.id ? '' : `${esc(s.name)} `}\`${r.relationship_type}\` → ${link(other)}${t.id === other.id ? '' : ` ${esc(t.name)}`}${detail(r)}`);
      } else {
        incoming.push(`- ${link(other)}${s.id === other.id ? '' : ` ${esc(s.name)}`} \`${r.relationship_type}\`${t.id === n.id ? '' : ` ${esc(t.name)}`}${detail(r)}`);
      }
    }
    section('Depends on', outgoing);
    section('Depended on by', incoming);
    notes.push([pathOf(n), doc(front, out.join('\n'))]);
  }

  const counts = (kind: EntityKind) => entities.filter((e) => e.kind === kind).length;
  const project = entities.find((e) => e.kind === 'project');
  const top = project
    ? structural.filter((r) => r.source_entity_id === project.id).map((r) => byEntity.get(r.target_entity_id)!).filter(hasNote)
    : [];
  const index = [
    `# Knowledge graph${project ? `: ${esc(project.name)}` : ''}`,
    '',
    `> ${NOTICE}`,
    '',
    '## Summary',
    '',
    `- files: ${counts('file')}`,
    `- directories: ${counts('directory')}`,
    `- external modules: ${counts('external-module')}`,
    `- relationships: ${g.relationships.length}`,
    `- unresolved references: ${g.unresolved.length}`,
    '',
  ];
  if (top.length > 0) index.push('## Top-level folders', '', ...top.map((e) => `- ${link(e)}`), '');
  const mods = entities.filter((e) => e.kind === 'external-module');
  if (mods.length > 0) index.push('## External modules', '', ...mods.map((e) => `- ${link(e)}`), '');
  notes.push(['index.md', doc({ kind: 'index', tags: ['kg'], kg_generated: true }, index.join('\n'))]);
  return { notes, leftOut };
}

export const obsidianAdapter: ExportAdapter = {
  async export(graph, out, options) {
    const problems = validate(graph);
    const hasErrors = problems.some((p) => p.severity === 'error');
    const { notes, leftOut } = hasErrors ? { notes: [], leftOut: 0 } : render(graph);
    const losses = [
      'Symbols (classes, functions, methods, types and Markdown sections) are listed inside their file note, not as notes of their own, so the graph view shows links between files, directories and modules only.',
      'Edge weights are not written; type-only, value and heuristic edges are told apart by their type and confidence text.',
    ];
    if (graph.unresolved.length > 0) losses.push(`${graph.unresolved.length} unresolved references are not exported: they have no target note.`);
    if (leftOut > 0) losses.push(`${leftOut} relationships were left out because one end belongs to no note.`);
    return writeFiles(problems, out, options, notes, losses);
  },
  validate,
  getSupportedFeatures: () => ['directed', 'properties', 'provenance'],
  getFormatMetadata: () => ({ name: 'obsidian', extension: 'md', mediaType: 'text/markdown' }),
};
