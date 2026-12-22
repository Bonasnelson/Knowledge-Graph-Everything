import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../src/cli.js';
import { LlmError, type LlmClient } from '../src/core/llm/client.js';

let base: string;
const TEXT = 'Ada Lovelace met Charles Babbage in London.\n\nAda Lovelace wrote about the Analytical Engine.\n';

/** A client that answers every part with the same two entities, and counts what it was asked. */
function fakeClient(calls: { count: number; complete: number; seenUser: string[] }, opts: { fail?: LlmError } = {}): LlmClient {
  return {
    model: 'fake-model',
    countTokens: async () => {
      calls.count++;
      return 10_000;
    },
    complete: async (req) => {
      calls.complete++;
      calls.seenUser.push(req.user);
      if (opts.fail !== undefined) throw opts.fail;
      return {
        entities: [
          { name: 'Ada Lovelace', type: 'person', aliases: [], description: 'Mathematician', quotes: ['Ada Lovelace met'] },
          { name: 'Analytical Engine', type: 'concept', aliases: [], description: 'A machine', quotes: ['the Analytical Engine'] },
        ],
        relations: [{ source: 'Ada Lovelace', target: 'Analytical Engine', predicate: 'wrote about', quote: 'wrote about the Analytical Engine' }],
      };
    },
  };
}

async function kg(args: string[], extra: { env?: Record<string, string>; client?: LlmClient; made?: { n: number }; stdin?: string } = {}) {
  let out = '';
  let err = '';
  const code = await runCli(args, {
    out: (s) => (out += s),
    err: (s) => (err += s),
    cwd: base,
    env: extra.env ?? {},
    llmClient: async () => {
      if (extra.made) extra.made.n++;
      return extra.client!;
    },
    ...(extra.stdin === undefined ? {} : { stdin: async function* () { yield new TextEncoder().encode(extra.stdin!); } }),
  });
  return { code, out, err };
}
const KEY = ['sk', 'ant', 'fake', '0123456789abcdef'].join('-');

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'kg-cli-llm-'));
  await mkdir(join(base, 'demo'), { recursive: true });
  await writeFile(join(base, 'demo', 'notes.txt'), TEXT);
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});
const dbExists = () => access(join(base, 'demo', '.kg', 'graph.db')).then(() => true, () => false);

describe('kg build --llm', () => {
  it('needs documents to read', async () => {
    const r = await kg(['build', 'demo', '--llm'], { env: { ANTHROPIC_API_KEY: KEY } });
    expect(r.code).toBe(1);
    expect(r.err).toContain('--llm needs --documents or --text');
  });

  it('needs the key in the environment, and never takes it from an option', async () => {
    const r = await kg(['build', 'demo', '--documents', '--llm']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('ANTHROPIC_API_KEY');
    const bad = await kg(['build', 'demo', '--documents', '--llm', '--api-key', KEY], { env: { ANTHROPIC_API_KEY: KEY } });
    expect(bad.code).toBe(1);
    expect(bad.err).not.toContain(KEY);
  });

  it('only builds with --llm, not update', async () => {
    const r = await kg(['update', 'demo', '--documents', '--llm'], { env: { ANTHROPIC_API_KEY: KEY } });
    expect(r.code).toBe(1);
    expect(r.err).toContain('kg build');
  });

  it('without --yes prints the estimate, asks the model nothing and builds nothing', async () => {
    const calls = { count: 0, complete: 0, seenUser: [] as string[] };
    const r = await kg(['build', 'demo', '--documents', '--llm'], { env: { ANTHROPIC_API_KEY: KEY }, client: fakeClient(calls) });
    expect(r.code).toBe(0);
    expect(r.out).toContain('Estimated cost: $');
    expect(r.out).toContain('1 document in 1 part');
    expect(r.out).toContain('--yes');
    expect(calls.complete).toBe(0);
    expect(calls.count).toBeGreaterThan(0);
    expect(await dbExists()).toBe(false);
  });

  it('with --yes extracts, and the graph holds the model entities and the directed relation', async () => {
    const calls = { count: 0, complete: 0, seenUser: [] as string[] };
    const r = await kg(['build', 'demo', '--documents', '--llm', '--yes', '--json'], { env: { ANTHROPIC_API_KEY: KEY }, client: fakeClient(calls) });
    expect(r.code).toBe(0);
    expect(calls.complete).toBe(1);
    expect(calls.seenUser[0]).toContain('Ada Lovelace met');
    const out = await kg(['export', 'json', '--root', 'demo', '--out', 'out'], {});
    expect(out.code).toBe(0);
    const graph = JSON.parse(await readFile(join(base, 'out', 'graph.json'), 'utf8'));
    const ada = graph.entities.find((e: { name: string }) => e.name === 'Ada Lovelace');
    expect(ada.kind).toBe('person');
    const rel = graph.relationships.find((x: { relationship_type: string }) => x.relationship_type === 'relates-to');
    expect(rel.metadata.predicate).toBe('wrote about');
    expect(rel.source_entity_id).toBe(ada.id);
  });

  it('sends pasted text too, and masks a secret before it leaves', async () => {
    const calls = { count: 0, complete: 0, seenUser: [] as string[] };
    const secret = ['sk', 'ant', 'api03', 'abcdefghijklmnopqrstuvwx'].join('-');
    const r = await kg(['build', 'demo', '--text', '--llm', '--yes'], { env: { ANTHROPIC_API_KEY: KEY }, client: fakeClient(calls), stdin: `Ada Lovelace met Bob. token=${secret}\n` });
    expect(r.code).toBe(0);
    expect(calls.seenUser.join('\n')).not.toContain(secret);
    expect(calls.seenUser.join('\n')).toContain('Ada Lovelace met Bob');
  });

  it('falls back to the local extractor for a document whose every part failed, and says so', async () => {
    const calls = { count: 0, complete: 0, seenUser: [] as string[] };
    const r = await kg(['build', 'demo', '--documents', '--llm', '--yes', '--json'], { env: { ANTHROPIC_API_KEY: KEY }, client: fakeClient(calls, { fail: new LlmError('refusal', 'declined') }) });
    expect(r.code).toBe(0);
    expect(r.err).toContain('notes.txt');
    expect(r.err).toContain('local');
    expect(await dbExists()).toBe(true);
  });

  it('stops with a clear message and builds nothing when the key is rejected', async () => {
    const calls = { count: 0, complete: 0, seenUser: [] as string[] };
    const r = await kg(['build', 'demo', '--documents', '--llm', '--yes'], { env: { ANTHROPIC_API_KEY: KEY }, client: fakeClient(calls, { fail: new LlmError('auth', 'The API key was not accepted (401).') }) });
    expect(r.code).toBe(1);
    expect(r.err).toContain('not accepted');
    expect(r.err).not.toContain(KEY);
    expect(await dbExists()).toBe(false);
  });

  it('with no documents to read says so and sends nothing', async () => {
    await rm(join(base, 'demo', 'notes.txt'));
    await writeFile(join(base, 'demo', 'a.ts'), 'export const a = 1;\n');
    const calls = { count: 0, complete: 0, seenUser: [] as string[] };
    const r = await kg(['build', 'demo', '--documents', '--llm', '--yes'], { env: { ANTHROPIC_API_KEY: KEY }, client: fakeClient(calls) });
    expect(r.code).toBe(0);
    expect(r.out + r.err).toContain('No documents');
    expect(calls.complete).toBe(0);
  });
});
