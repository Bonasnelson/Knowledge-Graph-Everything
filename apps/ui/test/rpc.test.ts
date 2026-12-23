import { describe, expect, it } from 'vitest';
import { LlmError } from '../../../src/core/index.js';
import { connect, serve, RemoteError } from '../src/backend/rpc.js';
import { Service } from '../src/backend/service.js';

const NOTES = 'Ada Lovelace met Charles Babbage in London.\n\nAda Lovelace wrote about the Analytical Engine.\n';
const noPdf = async () => {
  throw new Error('no pdf');
};

function pair(makeClient?: ConstructorParameters<typeof Service>[0]['makeClient']) {
  const { port1, port2 } = new MessageChannel();
  serve(new Service({ pdfjs: noPdf, makeClient }), port1);
  const backend = connect(port2);
  return { backend, close: () => (port1.close(), port2.close()) };
}
const files = [{ path: 'notes.txt', size: NOTES.length, blob: new Blob([NOTES]) }];

describe('worker messages', () => {
  it('runs a build and a query across the port, with progress', async () => {
    const { backend, close } = pair();
    const stages: string[] = [];
    const r = await backend.load({ files, project: 'Study' }, { onProgress: (p) => stages.push(p.stage) });
    expect(r.view.nodes.map((n) => n.label)).toContain('Ada Lovelace');
    expect(stages).toContain('reading');
    const hits = await backend.search('Lovelace');
    expect(hits[0]!.name).toBe('Ada Lovelace');
    close();
  });

  it('answers the group, unused and path questions across the port', async () => {
    const { backend, close } = pair();
    const code = (path: string, text: string) => ({ path, size: text.length, blob: new Blob([text]) });
    await backend.load({
      files: [
        code('a.ts', "import { b } from './b';\nexport const a = () => b();\n"),
        code('b.ts', "import { c } from './c';\nexport const b = () => c();\nexport const unusedB = 1;\n"),
        code('c.ts', 'export const c = () => 1;\n'),
      ],
      project: 'code',
    });
    const groups = await backend.groups();
    expect(Array.isArray(groups.groups)).toBe(true);
    expect(typeof groups.assign).toBe('object');
    expect((await backend.unused()).symbols.map((s) => s.name)).toContain('unusedB');
    const from = (await backend.search('a.ts'))[0]!.id;
    const to = (await backend.search('c.ts'))[0]!.id;
    const path = await backend.path(from, to);
    expect(path.found && path.steps.map((s) => s.toName)).toEqual(['b.ts', 'c.ts']);
    await expect(backend.path(from, from)).rejects.toThrow(/two different/);
    close();
  });

  it('opens a saved graph and compares it with another across the port', async () => {
    const { backend, close } = pair();
    const code = (path: string, text: string) => ({ path, size: text.length, blob: new Blob([text]) });
    await backend.load({ files: [code('a.ts', "import { b } from './b';\nexport const a = () => b();\n"), code('b.ts', 'export const b = () => 1;\n')], project: 'code' });
    const z = await backend.exportZip('json');
    const saved = { path: z.name, size: z.bytes.length, blob: new Blob([new Uint8Array(z.bytes)]) };
    await backend.load({ files: [code('a.ts', 'export const a = 1;\n')], project: 'code' });
    const changes = await backend.compare(saved);
    expect(changes.entities.filter((e) => e.kind === 'file').map((e) => `${e.change} ${e.name}`)).toEqual(['removed b.ts']);
    expect(changes.view.nodes.some((n) => n.change === 'removed')).toBe(true);
    const opened = await backend.openGraph(saved);
    expect(opened.summary.saved).toBe(true);
    await expect(backend.openGraph({ path: 'x.json', size: 2, blob: new Blob(['{}']) })).rejects.toThrow(/kg export json/);
    close();
  });

  it('hands over export bytes as a zip', async () => {
    const { backend, close } = pair();
    await backend.load({ files, project: 'Study' });
    const z = await backend.exportZip('json');
    expect(z.name).toBe('study-json.zip');
    expect(z.bytes[0]).toBe(0x50); // "PK"
    expect(z.bytes[1]).toBe(0x4b);
    close();
  });

  it('carries an error across with its message and code', async () => {
    const { backend, close } = pair(async () => ({
      model: 'm',
      countTokens: async () => 1,
      complete: async () => {
        throw new LlmError('auth', 'The key was not accepted.');
      },
    }));
    await backend.load({ files, project: 'Study' });
    await backend.modelOffer();
    const err = await backend.runModel({ apiKey: 'x' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RemoteError);
    expect((err as RemoteError).code).toBe('auth');
    expect((err as RemoteError).message).toBe('The key was not accepted.');
    close();
  });

  it('stops the work when the caller cancels', async () => {
    const { backend, close } = pair();
    const controller = new AbortController();
    controller.abort();
    await expect(backend.load({ files, project: 'Study' }, { signal: controller.signal })).rejects.toMatchObject({ code: 'aborted' });
    close();
  });
});
