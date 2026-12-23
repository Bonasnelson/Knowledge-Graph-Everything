import { describe, expect, it } from 'vitest';
import { unzipSync, strFromU8 } from 'fflate';
import { LlmError, type LlmClient } from '../../../src/core/index.js';
import { Service } from '../src/backend/service.js';
import type { PickedFile } from '../src/backend/types.js';
import { InputError } from '../src/lib/input.js';

const NOTES = 'Ada Lovelace met Charles Babbage in London.\n\nAda Lovelace wrote about the Analytical Engine.\n\nCharles Babbage built the Analytical Engine.\n';
const picked = (path: string, text: string): PickedFile => ({ path, size: text.length, blob: new Blob([text]) });
const KEY = ['sk', 'ant', 'fake', '0123456789abcdef'].join('-');

const noPdf = async () => {
  throw new Error('no pdf in this test');
};
const fakeClient = (fail?: LlmError): LlmClient => ({
  model: 'fake-model',
  countTokens: async () => 1,
  complete: async () => {
    if (fail) throw fail;
    return { entities: [{ name: 'Ada Lovelace', type: 'person', aliases: [], description: 'Mathematician', quotes: ['Ada Lovelace met'] }], relations: [] };
  },
});

function service(client?: LlmClient) {
  return new Service({ pdfjs: noPdf, makeClient: async () => client ?? fakeClient() });
}
const load = (s: Service) => s.load({ files: [picked('notes.txt', NOTES)], project: 'Study' });

describe('Service', () => {
  it('builds a graph from picked files and reports progress', async () => {
    const seen: string[] = [];
    const s = service();
    const r = await s.load({ files: [picked('notes.txt', NOTES)], project: 'Study' }, { onProgress: (p) => seen.push(p.stage) });
    expect(r.summary.project).toBe('Study');
    expect(r.summary.entities).toBeGreaterThan(5);
    expect(r.view.nodes.length).toBe(r.summary.entities);
    expect(r.view.nodes.map((n) => n.label)).toContain('Ada Lovelace');
    expect(seen).toContain('reading');
    expect(seen).toContain('building');
  });

  it('builds from pasted text alone', async () => {
    const r = await service().load({ files: [], pasted: NOTES, project: 'Pasted' });
    expect(r.view.nodes.map((n) => n.label)).toContain('Charles Babbage');
  });

  it('refuses an empty request with a message for the person', async () => {
    await expect(service().load({ files: [], project: 'x' })).rejects.toBeInstanceOf(InputError);
  });

  it('finds items by search and describes one with its links and the supporting quote', async () => {
    const s = service();
    await load(s);
    const hits = await s.search('Babbage');
    expect(hits[0]!.name).toBe('Charles Babbage');
    const d = await s.detail(hits[0]!.id);
    expect(d.kind).toBe('term');
    expect(d.neighbours.length).toBeGreaterThan(0);
    expect(d.neighbours.some((n) => n.evidence !== undefined && n.evidence.includes('Babbage'))).toBe(true);
  });

  it('says so when an item is not in the graph', async () => {
    const s = service();
    await load(s);
    await expect(s.detail('nope')).rejects.toThrow(/not in the graph/);
  });

  it('lists hubs by name', async () => {
    const s = service();
    await load(s);
    const hubs = await s.hubs();
    expect(hubs.length).toBeGreaterThan(0);
    expect(hubs.every((h) => !h.name.startsWith('kg:'))).toBe(true);
  });

  it('exports a zip a person can open', async () => {
    const s = service();
    await load(s);
    const z = await s.exportZip('graphml');
    expect(z.name).toBe('study-graphml.zip');
    const files = unzipSync(z.bytes);
    expect(Object.keys(files)).toEqual(z.files);
    expect(strFromU8(Object.values(files)[0]!)).toContain('Ada Lovelace');
  });

  it('offers the model step with a cost estimate, and none for a folder without documents', async () => {
    const s = service();
    await load(s);
    const offer = await s.modelOffer();
    expect(offer.chunks).toBe(1);
    expect(offer.text).toMatch(/Estimated cost: \$/);

    const code = service();
    await code.load({ files: [picked('a.ts', 'export const a = 1;\n')], project: 'code' });
    expect((await code.modelOffer()).chunks).toBe(0);
  });

  it('applies the model answers, and keeps the key out of everything it returns', async () => {
    const s = service();
    await load(s);
    await s.modelOffer();
    const out = await s.runModel({ apiKey: KEY });
    expect(out.failed).toEqual([]);
    expect(out.aborted).toBe(false);
    const ada = out.view.nodes.find((n) => n.label === 'Ada Lovelace')!;
    expect(ada.kind).toBe('person');
    expect(JSON.stringify(out)).not.toContain(KEY);
  });

  it('keeps the local graph when the key is rejected', async () => {
    const s = service(fakeClient(new LlmError('auth', 'The key was not accepted.')));
    const first = await load(s);
    await s.modelOffer();
    await expect(s.runModel({ apiKey: KEY })).rejects.toMatchObject({ code: 'auth' });
    const hits = await s.search('Ada');
    expect(hits.length).toBeGreaterThan(0);
    expect(first.summary.entities).toBeGreaterThan(0);
  });
});

// Two folders whose files call each other, joined by one import: a.ts -> b.ts -> c.ts -> lib/x.ts.
const CODE = [
  ['app/a.ts', "import { b } from './b';\nexport const a = () => b();\n"],
  ['app/b.ts', "import { c } from './c';\nimport { a } from './a';\nexport const b = () => c() + String(a);\n"],
  ['app/c.ts', "import { x } from '../lib/x';\nimport { b } from './b';\nexport const c = () => x() + String(b);\n"],
  ['lib/x.ts', "import { y } from './y';\nimport { z } from './z';\nexport const x = () => y() + z();\nexport const dead = () => 1;\n"],
  ['lib/y.ts', "import { z } from './z';\nexport const y = () => z();\n"],
  ['lib/z.ts', "import { y } from './y';\nexport const z = () => String(y);\n"],
] as const;
const loadCode = async (s: Service) => {
  await s.load({ files: CODE.map(([p, t]) => picked(p, t)), project: 'code' });
  return s;
};
const idOf = async (s: Service, name: string) => (await s.search(name))[0]!.id;

describe('Service: groups, unused code and paths', () => {
  it('counts a type-only import as a link when asking how two files connect', async () => {
    const s = service();
    await s.load({
      files: [picked('t/a.ts', "import type { B } from './b';\nexport type A = B;\n"), picked('t/b.ts', 'export type B = string;\n')],
      project: 'types',
    });
    const r = await s.path(await idOf(s, 'a.ts'), await idOf(s, 'b.ts'));
    expect(r.found).toBe(true);
  });

  it('finds groups of files that depend on each other and says which group every item is in', async () => {
    const s = await loadCode(service());
    const g = await s.groups();
    expect(g.groups.length).toBe(2);
    expect(g.groups.map((r) => r.name).sort()).toEqual(['app', 'lib']);
    expect(g.groups.every((r) => r.size === 3 && r.cohesion > 0 && r.cohesion <= 1)).toBe(true);
    const a = await idOf(s, 'a.ts');
    const b = await idOf(s, 'b.ts');
    const x = await idOf(s, 'x.ts');
    expect(g.assign[a]).toBe(g.assign[b]);
    expect(g.assign[a]).not.toBe(g.assign[x]);
  });

  it('gives no groups for a graph of documents', async () => {
    const s = service();
    await load(s);
    const g = await s.groups();
    expect(g.groups).toEqual([]);
    expect(g.assign).toEqual({});
  });

  it('lists exported code nothing depends on, by name, with its file', async () => {
    const s = await loadCode(service());
    const u = await s.unused();
    const dead = u.symbols.find((r) => r.name === 'dead');
    expect(dead?.file).toBe('lib/x.ts');
    expect(dead?.reason).toBe('no-dependants');
    expect(u.symbols.some((r) => r.name === 'x')).toBe(false);
  });

  it('lists nothing unused for documents', async () => {
    const s = service();
    await load(s);
    expect(await s.unused()).toEqual({ symbols: [], files: [] });
  });

  it('finds how one file reaches another, and every item on the way', async () => {
    const s = await loadCode(service());
    const from = await idOf(s, 'a.ts');
    const to = await idOf(s, 'x.ts');
    const p = await s.path(from, to);
    expect(p.found).toBe(true);
    if (!p.found) return;
    expect(p.steps.map((st) => [st.fromName, st.toName])).toEqual([['a.ts', 'b.ts'], ['b.ts', 'c.ts'], ['c.ts', 'x.ts']]);
    expect(p.ids).toEqual(expect.arrayContaining([from, to]));
  });

  it('says there is no path when nothing leads there, and explains a bad pair', async () => {
    const s = await loadCode(service());
    const a = await idOf(s, 'a.ts');
    const x = await idOf(s, 'x.ts');
    expect(await s.path(x, a)).toEqual({ found: false });
    await expect(s.path(a, a)).rejects.toThrow(/two different/);
    await expect(s.path(a, 'nope')).rejects.toThrow(/not in the graph/);
  });
});

// A saved graph: open one, and compare it with the graph that is open.
const codeFile = (path: string, text: string): PickedFile => picked(path, text);
const V1 = [codeFile('a.ts', "import { b } from './b';\nexport const a = () => b();\n"), codeFile('b.ts', "import { c } from './c';\nexport const b = () => c();\n"), codeFile('c.ts', 'export const c = () => 1;\n')];
// c.ts is gone, d.ts is new, and b.ts now imports it.
const V2 = [V1[0]!, codeFile('b.ts', "import { d } from './d';\nexport const b = () => d();\n"), codeFile('d.ts', 'export const d = () => 2;\n')];
// a.ts and b.ts now import each other.
const V3 = [codeFile('a.ts', "import { b } from './b';\nexport const a = () => b();\n"), codeFile('b.ts', "import { a } from './a';\nexport const b = () => a();\n")];

const savedJson = async (files: PickedFile[], project: string): Promise<PickedFile> => {
  const s = service();
  await s.load({ files, project });
  const z = await s.exportZip('json');
  return { path: z.name, size: z.bytes.length, blob: new Blob([new Uint8Array(z.bytes)]) };
};
const bad = (text: string): PickedFile => picked('graph.json', text);

describe('Service saved graphs', () => {
  it('opens a graph the app exported, with the same counts, and can search and export it', async () => {
    const built = service();
    const first = await built.load({ files: V1, project: 'Code' });
    const s = service();
    const opened = await s.openGraph(await savedJson(V1, 'Code'));
    expect(opened.summary.entities).toBe(first.summary.entities);
    expect(opened.summary.relationships).toBe(first.summary.relationships);
    expect(opened.summary.saved).toBe(true);
    expect((await s.search('c.ts')).map((h) => h.name)).toContain('c.ts');
    expect((await s.exportZip('json')).bytes[0]).toBe(0x50);
  });

  it('keeps the open graph when a file cannot be opened, and says why', async () => {
    const s = service();
    const before = await s.load({ files: V1, project: 'Code' });
    await expect(s.openGraph(bad('not json'))).rejects.toThrow(/not valid JSON/);
    await expect(s.openGraph(bad('{"format":"kg-json","schemaVersion":9,"entities":[],"relationships":[],"unresolved":[]}'))).rejects.toThrow(/schema version 9/);
    expect((await s.search('c.ts')).length).toBeGreaterThan(0);
    expect((await s.exportZip('json')).bytes.length).toBeGreaterThan(0);
    expect(before.summary.entities).toBeGreaterThan(0);
  });

  it('will not hand a graph opened from a file to the model, which would empty it', async () => {
    const s = service();
    await s.openGraph(await savedJson(V1, 'Code'));
    await expect(s.runModel({ apiKey: KEY })).rejects.toThrow(/opened from a file/);
    expect((await s.search('c.ts')).length).toBeGreaterThan(0);
  });

  it('shows what changed between an earlier graph and the open one', async () => {
    const s = service();
    await s.load({ files: V2, project: 'Code' });
    const c = await s.compare(await savedJson(V1, 'Code'));
    expect(c.same).toBe(false);
    expect(c.entities.filter((e) => e.change === 'added' && e.kind === 'file').map((e) => e.name)).toEqual(['d.ts']);
    expect(c.entities.filter((e) => e.change === 'removed' && e.kind === 'file').map((e) => e.name)).toEqual(['c.ts']);
    expect(c.links.map((l) => `${l.change} ${l.fromName}>${l.toName}`)).toEqual(expect.arrayContaining(['added b.ts>d.ts', 'removed b.ts>c.ts']));
    expect(c.counts.entitiesAdded).toBe(c.entities.filter((e) => e.change === 'added').length);
    expect(c.counts.cyclesAdded).toBe(0);
    const removed = c.view.nodes.find((n) => n.label === 'c.ts');
    expect(removed?.change).toBe('removed');
  });

  it('names a cycle that appeared', async () => {
    const s = service();
    await s.load({ files: V3, project: 'Code' });
    const c = await s.compare(await savedJson(V1, 'Code'));
    expect(c.counts.cyclesAdded).toBe(1);
    expect(c.cycles[0]).toMatchObject({ change: 'added', names: ['a.ts', 'b.ts', 'a.ts'] });
  });

  it('names the earlier graph by its project, not by the generic file name', async () => {
    const s = service();
    await s.load({ files: V2, project: 'After' });
    const c = await s.compare(await savedJson(V1, 'Before'));
    expect(c.baseName).toBe('Before');
  });

  it('says there is no change when a graph is compared with itself', async () => {
    const s = service();
    await s.load({ files: V1, project: 'Code' });
    const c = await s.compare(await savedJson(V1, 'Code'));
    expect(c.same).toBe(true);
    expect(c.counts).toEqual({ entitiesAdded: 0, entitiesRemoved: 0, linksAdded: 0, linksRemoved: 0, cyclesAdded: 0, cyclesRemoved: 0 });
    expect(c.view.nodes).toEqual([]);
  });

  it('refuses to compare before there is a graph, and leaves the graph alone when the file is bad', async () => {
    await expect(service().compare(await savedJson(V1, 'Code'))).rejects.toThrow(/Open or build a graph first/);
    const s = service();
    const before = await s.load({ files: V1, project: 'Code' });
    await expect(s.compare(bad('{}'))).rejects.toThrow(/kg export json/);
    expect((await s.exportZip('json')).bytes.length).toBeGreaterThan(0);
    expect(before.summary.entities).toBeGreaterThan(0);
  });
});
