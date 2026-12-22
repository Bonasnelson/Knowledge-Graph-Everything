import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DOMParser } from '@xmldom/xmldom';
import { graphmlAdapter } from '../src/export/graphml.js';
import { gexfAdapter } from '../src/export/gexf.js';
import { ExportError } from '../src/export/writer.js';
import { sample, HOSTILE_NAME, HOSTILE_ID, ent, rel } from './support/sample-graph.js';

let base: string;
let out: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-xml-'));
  out = join(base, 'out');
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

// xmldom warns about U+FFFD, which the exporter writes on purpose for characters XML cannot hold. That one
// message is allowed; the replacement test below checks where it appears. Every other message fails the test.
const EXPECTED_WARNING = 'warning: Unicode replacement character detected, source encoding issues?';

/** A real XML parser that fails the test on any warning, error or fatal error. */
function parse(xml: string): Document {
  const problems: string[] = [];
  const doc = new DOMParser({ onError: (level, msg) => problems.push(`${level}: ${msg}`) }).parseFromString(xml, 'text/xml');
  expect(problems.filter((p) => p !== EXPECTED_WARNING)).toEqual([]);
  return doc as unknown as Document;
}
const kids = (el: Element, tag: string): Element[] => Array.from(el.childNodes).filter((n): n is Element => n.nodeType === 1 && (n as Element).tagName === tag);
const all = (doc: Document, tag: string): Element[] => Array.from(doc.getElementsByTagName(tag));

describe('graphml', () => {
  it('writes well-formed XML with every node and edge, and no injected elements', async () => {
    const report = await graphmlAdapter.export(sample(), out);
    expect(report.files).toEqual(['graph.graphml']);
    const doc = parse(await readFile(join(out, 'graph.graphml'), 'utf8'));
    expect(doc.documentElement.tagName).toBe('graphml');
    // The hostile name contains a literal <node id="evil"/>; it must stay text.
    expect(all(doc, 'node')).toHaveLength(4);
    expect(all(doc, 'edge')).toHaveLength(3);
    expect(all(doc, 'node').some((n) => n.getAttribute('id') === 'evil')).toBe(false);
    expect(all(doc, 'graph')[0]!.getAttribute('edgedefault')).toBe('directed');
  });

  it('gives every node a valid opaque id, every edge existing endpoints, and declares every key it uses', async () => {
    await graphmlAdapter.export(sample(), out);
    const doc = parse(await readFile(join(out, 'graph.graphml'), 'utf8'));
    const nodeIds = new Set(all(doc, 'node').map((n) => n.getAttribute('id')));
    expect(nodeIds.size).toBe(4);
    for (const id of nodeIds) expect(id).toMatch(/^n_[0-9a-f]{16}$/);
    for (const e of all(doc, 'edge')) {
      expect(nodeIds.has(e.getAttribute('source'))).toBe(true);
      expect(nodeIds.has(e.getAttribute('target'))).toBe(true);
    }
    const keys = new Map(all(doc, 'key').map((k) => [k.getAttribute('id'), k]));
    for (const d of all(doc, 'data')) expect(keys.has(d.getAttribute('key'))).toBe(true);
    expect(keys.get('e_weight')!.getAttribute('attr.type')).toBe('double');
    expect(keys.get('n_line_start')!.getAttribute('attr.type')).toBe('int');
  });

  it('keeps the original ids, names, weights and provenance as data', async () => {
    await graphmlAdapter.export(sample(), out);
    const doc = parse(await readFile(join(out, 'graph.graphml'), 'utf8'));
    const data = (el: Element) => Object.fromEntries(kids(el, 'data').map((d) => [d.getAttribute('key')!, d.textContent]));
    const nodes = all(doc, 'node').map(data);
    const evil = nodes.find((n) => n.n_kg_id === HOSTILE_ID)!;
    expect(evil.n_name).toBe(HOSTILE_NAME);
    expect(nodes.find((n) => n.n_kg_id === 'class:a.ts#Foo')).toMatchObject({ n_kind: 'class', n_line_start: '4', n_line_end: '9', n_visibility: 'public' });
    const edges = all(doc, 'edge').map(data);
    const typed = edges.find((e) => e.e_kg_id === 'r2')!;
    expect(typed).toMatchObject({ e_type: 'type-depends-on', e_weight: '0.1', e_confidence: '1', e_source_file: 'a.ts', e_line_number: '3', e_evidence: 'import x' });
    expect(edges.find((e) => e.e_kg_id === 'r3')).toMatchObject({ e_type: 'contains', e_weight: '1' });
  });

  it('replaces characters XML cannot hold, keeps the rest (including CR), and says how many', async () => {
    const report = await graphmlAdapter.export(sample(), out);
    const doc = parse(await readFile(join(out, 'graph.graphml'), 'utf8'));
    const desc = all(doc, 'node').map((n) => kids(n, 'data').find((d) => d.getAttribute('key') === 'n_description')).find(Boolean)!;
    // NUL and the lone surrogate became U+FFFD; the CRLF, tab and U+2028 survived.
    expect(desc.textContent).toBe('line1\nline2\r\n\ttab \\ back "dq" \u2028 end \ufffd nul \ufffd lone');
    // evidence of r1 holds U+0001
    expect(report.losses.join('\n')).toMatch(/3 characters/);
  });

  it('is byte-identical across runs and input orders', async () => {
    const g = sample();
    await graphmlAdapter.export(g, out);
    const first = await readFile(join(out, 'graph.graphml'), 'utf8');
    const reversed = { entities: [...g.entities].reverse(), relationships: [...g.relationships].reverse(), unresolved: g.unresolved };
    const out2 = join(base, 'out2');
    await graphmlAdapter.export(reversed, out2);
    expect(await readFile(join(out2, 'graph.graphml'), 'utf8')).toBe(first);
  });

  it('refuses dangling edges, duplicate ids and unknown kinds before writing anything', async () => {
    const dangling = { ...sample(), relationships: [rel('x', 'file:a.ts', 'file:nope')] };
    expect(graphmlAdapter.validate(dangling).map((p) => p.code)).toContain('dangling-edge');
    await expect(graphmlAdapter.export(dangling, out)).rejects.toBeInstanceOf(ExportError);
    const dup = { ...sample(), entities: [ent('file:a.ts'), ent('file:a.ts')], relationships: [] };
    expect(graphmlAdapter.validate(dup).map((p) => p.code)).toContain('duplicate-id');
    const kind = { ...sample(), entities: [ent('weird:x', { kind: 'weird' as never })], relationships: [] };
    expect(graphmlAdapter.validate(kind).map((p) => p.code)).toContain('bad-kind');
  });

  it('reports what it cannot represent and describes itself', () => {
    expect(graphmlAdapter.getFormatMetadata()).toEqual({ name: 'graphml', extension: 'graphml', mediaType: 'application/graphml+xml' });
    expect(graphmlAdapter.getSupportedFeatures()).toEqual(['directed', 'weights', 'properties', 'multi-edges', 'provenance']);
  });

  it('lists unresolved references as not exported', async () => {
    const report = await graphmlAdapter.export(sample(), out);
    expect(report.losses.join('\n')).toContain('1 unresolved references are not exported');
  });
});

describe('gexf', () => {
  it('writes well-formed GEXF 1.3 with directed edges, labels and typed attributes', async () => {
    const report = await gexfAdapter.export(sample(), out);
    expect(report.files).toEqual(['graph.gexf']);
    const doc = parse(await readFile(join(out, 'graph.gexf'), 'utf8'));
    const root = doc.documentElement;
    expect(root.tagName).toBe('gexf');
    expect(root.getAttribute('version')).toBe('1.3');
    expect(root.getAttribute('xmlns')).toBe('http://gexf.net/1.3');
    expect(all(doc, 'graph')[0]!.getAttribute('defaultedgetype')).toBe('directed');
    expect(all(doc, 'node')).toHaveLength(4);
    expect(all(doc, 'edge')).toHaveLength(3);
    expect(all(doc, 'node').some((n) => n.getAttribute('id') === 'evil')).toBe(false);
  });

  it('uses native weight and label on edges, and only declared attributes', async () => {
    await gexfAdapter.export(sample(), out);
    const doc = parse(await readFile(join(out, 'graph.gexf'), 'utf8'));
    const edges = all(doc, 'edge');
    const byType = Object.fromEntries(edges.map((e) => [e.getAttribute('label'), e.getAttribute('weight')]));
    expect(byType).toEqual({ imports: '0.9', 'type-depends-on': '0.1', contains: '1' });
    const declared = new Set(all(doc, 'attribute').map((a) => `${(a.parentNode as Element).getAttribute('class')}:${a.getAttribute('id')}`));
    for (const v of all(doc, 'attvalue')) {
      const cls = (v.parentNode!.parentNode as Element).tagName;
      expect(declared.has(`${cls}:${v.getAttribute('for')}`)).toBe(true);
    }
    const nodeIds = new Set(all(doc, 'node').map((n) => n.getAttribute('id')));
    for (const e of edges) {
      expect(nodeIds.has(e.getAttribute('source'))).toBe(true);
      expect(nodeIds.has(e.getAttribute('target'))).toBe(true);
    }
  });

  it('keeps hostile names and multi-line text intact in attribute values', async () => {
    await gexfAdapter.export(sample(), out);
    const doc = parse(await readFile(join(out, 'graph.gexf'), 'utf8'));
    const evil = all(doc, 'node').find((n) => n.getAttribute('label') === HOSTILE_NAME)!;
    expect(evil).toBeDefined();
    const val = (k: string) => Array.from(evil.getElementsByTagName('attvalue')).find((a) => a.getAttribute('for') === k)!.getAttribute('value');
    expect(val('kg_id')).toBe(HOSTILE_ID);
    // Newlines in attributes would be normalised to spaces unless written as character references.
    expect(val('description')).toBe('line1\nline2\r\n\ttab \\ back "dq" \u2028 end \ufffd nul \ufffd lone');
  });

  it('is byte-identical across input orders and refuses invalid graphs', async () => {
    const g = sample();
    await gexfAdapter.export(g, out);
    const first = await readFile(join(out, 'graph.gexf'), 'utf8');
    const out2 = join(base, 'out2');
    await gexfAdapter.export({ entities: [...g.entities].reverse(), relationships: [...g.relationships].reverse(), unresolved: [] }, out2);
    expect(await readFile(join(out2, 'graph.gexf'), 'utf8')).toBe(first);
    await expect(gexfAdapter.export({ ...sample(), relationships: [rel('x', 'file:a.ts', 'file:nope')] }, join(base, 'o3'))).rejects.toBeInstanceOf(ExportError);
    expect(gexfAdapter.getFormatMetadata()).toEqual({ name: 'gexf', extension: 'gexf', mediaType: 'application/gexf+xml' });
  });
});
