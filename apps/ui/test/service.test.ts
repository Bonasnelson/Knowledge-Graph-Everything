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
