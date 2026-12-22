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
