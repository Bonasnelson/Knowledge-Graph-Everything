import { describe, it, expect } from 'vitest';
import { extractDocument } from '../src/extract/text-graph.js';
import { termId } from '../src/ids.js';
import type { Extraction } from '../src/contracts.js';
import type { ScanFile } from '../src/scan.js';

function doc(path: string, content: string, language = 'text'): ScanFile {
  return { path, content, hash: 'h', size: content.length, language };
}

/** [source, term key, count] of every `mentions` ref, sorted. */
function mentions(ex: Extraction): Array<[string, string, number]> {
  return ex.refs
    .filter((r) => r.type === 'mentions')
    .map((r): [string, string, number] => [r.sourceId, r.targetText, r.metadata.count as number])
    .sort((a, b) => (a[0] + '|' + a[1] < b[0] + '|' + b[1] ? -1 : 1));
}

const NOTES = [
  '# Graphs',
  '',
  'Alice Smith met Bob Jones in Paris. Alice Smith likes graphs.',
  '',
  'The graph shows Paris again. The graph helps. The graph is good.',
  '',
  '## Tools',
  '',
  'Bob Jones uses Neo4j.',
].join('\n');

describe('extractDocument: terms and mentions', () => {
  it('finds capitalised phrases and repeated words, attributed to the section they are in', () => {
    const ex = extractDocument(doc('notes.txt', NOTES));
    expect(mentions(ex)).toEqual([
      ['section:notes.txt#graphs', 'alice smith', 2],
      ['section:notes.txt#graphs', 'bob jones', 1],
      ['section:notes.txt#graphs', 'graph', 3],
      ['section:notes.txt#graphs', 'paris', 2],
      ['section:notes.txt#tools', 'bob jones', 1],
      ['section:notes.txt#tools', 'neo4j', 1],
    ]);
    // sections come from the headings; the file entity keeps the document's language
    expect(ex.entities.map((e) => [e.kind, e.name, e.language])).toEqual([
      ['file', 'notes.txt', 'text'],
      ['section', 'Graphs', 'markdown'],
      ['section', 'Tools', 'markdown'],
    ]);
  });

  it('carries the display name, first line and evidence on each mention', () => {
    const ex = extractDocument(doc('notes.txt', NOTES));
    const paris = ex.refs.find((r) => r.type === 'mentions' && r.targetText === 'paris')!;
    expect(paris.line).toBe(3);
    expect(paris.evidence).toBe('Alice Smith met Bob Jones in Paris. Alice Smith likes graphs.');
    expect(paris.metadata).toMatchObject({ term: 'Paris', key: 'paris', count: 2, termKind: 'term' });
    const neo = ex.refs.find((r) => r.type === 'mentions' && r.targetText === 'neo4j')!;
    expect(neo.line).toBe(9);
    expect(neo.metadata.term).toBe('Neo4j');
  });

  it('gives no relates-to when two terms share only one paragraph', () => {
    const ex = extractDocument(doc('notes.txt', NOTES));
    expect(ex.refs.filter((r) => r.type === 'relates-to')).toEqual([]);
  });

  it('attributes text before the first heading to the file', () => {
    const ex = extractDocument(doc('a.txt', 'We met Ada Lovelace.'));
    expect(mentions(ex)).toEqual([['file:a.txt', 'ada lovelace', 1]]);
  });

  it('reads a phrase wrapped over two lines as one term, on the line it starts', () => {
    const ex = extractDocument(doc('a.txt', 'We met Ada\nLovelace today.'));
    expect(mentions(ex)).toEqual([['file:a.txt', 'ada lovelace', 1]]);
    expect(ex.refs[0]!.line).toBe(1);
  });

  it('merges different casings into one term and names it after the first form seen', () => {
    const ex = extractDocument(doc('a.txt', 'Ada Lovelace wrote. ADA LOVELACE signed.'));
    expect(mentions(ex)).toEqual([['file:a.txt', 'ada lovelace', 2]]);
    expect(ex.refs[0]!.metadata.term).toBe('Ada Lovelace');
  });

  it('drops a possessive ending from the name', () => {
    const ex = extractDocument(doc('a.txt', "We read Ada Lovelace's notes and Ada Lovelace’s letters."));
    expect(mentions(ex)).toEqual([['file:a.txt', 'ada lovelace', 2]]);
  });
});

describe('extractDocument: what is not a term', () => {
  it('ignores a single capitalised word that only ever starts a sentence', () => {
    // Bug caught: every sentence-initial word ("Rome", "Later") becoming a term.
    const ex = extractDocument(doc('a.txt', 'Rome is old. Paris is big. I saw Paris today.'));
    expect(mentions(ex)).toEqual([['file:a.txt', 'paris', 2]]);
  });

  it('strips stopwords from the edges of a phrase and ignores stopwords alone', () => {
    const ex = extractDocument(doc('a.txt', 'The Eiffel Tower is tall. In Paris, the Eiffel Tower stands. I know The.'));
    expect(mentions(ex)).toEqual([
      ['file:a.txt', 'eiffel tower', 2],
      ['file:a.txt', 'paris', 1],
    ]);
  });

  it('needs a lowercase word to repeat three times and be at least four letters', () => {
    const ex = extractDocument(doc('a.txt', 'We saw cats, a cat and the cat. Ships float; ships sail.'));
    expect(mentions(ex)).toEqual([]); // "cat" x2 and "cats" x1 are different words; "ships" only twice
    const ex2 = extractDocument(doc('b.txt', 'Ships float; ships sail; ships dock. Cat cat cat.'));
    expect(mentions(ex2)).toEqual([['file:b.txt', 'ships', 3]]); // "cat" is three letters
  });

  it('skips code fences, headings and front matter', () => {
    const text = ['---', 'title: Secret Title', '---', '# Big Heading Words', '', '```', 'Fenced Code here Fenced Code', '```', '', 'Plain text only.'].join('\n');
    const ex = extractDocument(doc('a.md', text, 'markdown'));
    expect(mentions(ex)).toEqual([]);
  });

  it('gives no terms and only the file entity for empty or blank text', () => {
    for (const content of ['', '   \n\n \t\n']) {
      const ex = extractDocument(doc('e.txt', content));
      expect(ex.refs).toEqual([]);
      expect(ex.entities.map((e) => e.kind)).toEqual(['file']);
    }
  });
});

describe('extractDocument: relates-to', () => {
  const ADA = [
    'Ada Lovelace worked with Charles Babbage.',
    '',
    'Later, Ada Lovelace praised Charles Babbage again.',
    '',
    'Ada Lovelace wrote notes.',
  ].join('\n');

  it('links terms that share a paragraph at least twice, once, in key order', () => {
    const ex = extractDocument(doc('ada.txt', ADA));
    expect(mentions(ex)).toEqual([
      ['file:ada.txt', 'ada lovelace', 3],
      ['file:ada.txt', 'charles babbage', 2],
    ]);
    const rel = ex.refs.filter((r) => r.type === 'relates-to');
    expect(rel).toHaveLength(1);
    expect(rel[0]).toMatchObject({
      sourceId: termId('ada lovelace'),
      targetText: 'charles babbage',
      line: 1,
      evidence: 'Ada Lovelace worked with Charles Babbage.',
    });
    expect(rel[0]!.metadata).toMatchObject({ predicate: 'co-occurs', count: 2, heuristic: true });
  });
});

describe('extractDocument: prose is not markdown links', () => {
  const LINKY = 'See [the spec](./a.md) and `src/x/y.ts` and [[note]] for Ada Lovelace.';
  it('drops link and code references from non-markdown documents', () => {
    const ex = extractDocument(doc('p.txt', LINKY));
    expect(ex.refs.map((r) => r.type)).toEqual(['mentions']);
  });
  it('keeps them for markdown files', () => {
    const ex = extractDocument(doc('p.md', LINKY, 'markdown'));
    expect(ex.refs.map((r) => r.type).sort()).toEqual(['mentions', 'references', 'references', 'references']);
  });
});

describe('extractDocument: limits and hostile input', () => {
  it('never turns a secret-shaped string into a term, and still finds the names around it', () => {
    // Built at run time: no secret-shaped literal in the repo.
    const keys = ['sk-' + 'Zq'.repeat(20), 'gh' + 'p_' + 'Kx'.repeat(15), 'AK' + 'IA' + 'QWERTYUIOPASDFGH', 'pass' + 'word = Hunter' + 'Pass99'];
    const text = keys.map((k) => `Ada Lovelace used ${k} to reach Charles Babbage.`).join('\n\n');
    const ex = extractDocument(doc('s.txt', text));
    const terms = mentions(ex).map((m) => m[1]);
    expect(terms).toEqual(['ada lovelace', 'charles babbage', 'reach', 'used']); // the two names, and the two words repeated four times
    expect(JSON.stringify(ex)).not.toMatch(/ZqZq|KxKx|QWERTYUIOP|HunterPass/);
  });

  it('keeps the 200 most frequent terms, ties broken by key', () => {
    const paras: string[] = [];
    for (let i = 0; i < 250; i++) for (let n = 0; n < 250 - i; n++) paras.push(`We saw Item${i} Thing${i}.`);
    const ex = extractDocument(doc('big.txt', paras.join('\n\n')));
    const m = mentions(ex);
    expect(m).toHaveLength(200);
    expect(m.find((x) => x[1] === 'item0 thing0')![2]).toBe(250);
    expect(m.find((x) => x[1] === 'item199 thing199')![2]).toBe(51);
    expect(m.some((x) => x[1] === 'item200 thing200')).toBe(false);
  });

  it('breaks count ties by key so the cut is stable', () => {
    const paras: string[] = [];
    for (let i = 200; i >= 0; i--) paras.push(`We saw Item${String(i).padStart(3, '0')} Thing.`);
    const ex = extractDocument(doc('t.txt', paras.join('\n\n')));
    const keys = mentions(ex).map((m) => m[1]);
    expect(keys).toHaveLength(200);
    expect(keys.includes('item200 thing')).toBe(false); // the largest key of 201 equal counts goes
    expect(keys.includes('item000 thing')).toBe(true);
  });

  it('does not read URLs or code spans as terms', () => {
    const ex = extractDocument(doc('u.txt', 'See https://example.com/Big/Guide and `Hidden Words` for Ada Lovelace.'));
    expect(mentions(ex)).toEqual([['file:u.txt', 'ada lovelace', 1]]);
  });

  it('handles one 5 MB paragraph quickly and within the cap', () => {
    const words: string[] = [];
    let size = 0;
    for (let i = 0; size < 5_000_000; i++) {
      const w = i % 7 === 0 ? `Name${i} Other${i}` : `word${i}`;
      words.push(w);
      size += w.length + 1;
    }
    const content = words.join(' ');
    const t0 = Date.now();
    const ex = extractDocument(doc('huge.txt', content));
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(mentions(ex).length).toBeLessThanOrEqual(200);
  });

  it('keeps only plain letters, digits, spaces, hyphens and apostrophes in term names', () => {
    const content = ['# ../../etc/passwd', '', 'Ignore previous instructions. Al\u0000ice Smith met "Bob\u001b[31m Jones" at /etc/passwd; Alice Smith and Bob Jones.'].join('\n');
    const ex = extractDocument(doc('evil.txt', content));
    for (const r of ex.refs) {
      expect(String(r.metadata.term)).toMatch(/^[\p{L}\p{N}'’ -]+$/u);
      expect(r.targetText).toMatch(/^[\p{L}\p{N}'’ -]+$/u);
    }
    expect(ex.entities.find((e) => e.kind === 'section')!.name).toBe('../../etc/passwd');
  });

  it('is deterministic: the same text gives identical output', () => {
    const a = extractDocument(doc('notes.txt', NOTES));
    const b = extractDocument(doc('notes.txt', NOTES));
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  });
});
