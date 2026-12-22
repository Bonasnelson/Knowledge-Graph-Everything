import { describe, expect, it } from 'vitest';
// Only the browser-safe entry, as a web worker would use it.
import { buildFromFiles, DocumentError, exportGraph, FORMATS, MemorySink, pastedTextFile, readDocumentFile, type PdfJs, type ScanFile } from '../src/core/index.js';
import { makeDocx } from './support/zip.js';

const body = (...paras: string[]) => paras.map((t) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`).join('');
const TEXT = 'Ada Lovelace met Charles Babbage.\n\nAda Lovelace wrote to Charles Babbage.\n';

function fakePdf(text: string): PdfJs {
  return {
    getDocument: () => ({
      promise: Promise.resolve({
        numPages: 1,
        getPage: async () => ({ getTextContent: async () => ({ items: [{ str: text, width: 50, height: 12, transform: [12, 0, 0, 12, 72, 700] }] }) }),
      }),
      destroy: () => undefined,
    }),
  };
}

async function files(): Promise<ScanFile[]> {
  const enc = new TextEncoder();
  return [
    await readDocumentFile('notes.txt', enc.encode(TEXT)),
    await readDocumentFile('report.docx', makeDocx(body('Ada Lovelace met Charles Babbage.', 'Ada Lovelace wrote to Charles Babbage.'))),
    await readDocumentFile('paper.pdf', new Uint8Array([0x25, 0x50, 0x44, 0x46]), { pdfjs: fakePdf('Ada Lovelace and Charles Babbage') }),
    await pastedTextFile('Grace Hopper wrote the first compiler. Grace Hopper again.\n'),
  ];
}

describe('documents through the core entry', () => {
  it('turns txt, docx, pdf and pasted text into one graph with shared terms', async () => {
    const r = buildFromFiles(await files(), { projectName: 'docs', documents: true });
    expect(r.problems.filter((p) => p.severity === 'error')).toEqual([]);
    const names = r.graph.entities.filter((e) => e.kind === 'term').map((e) => e.name);
    expect(names).toEqual(expect.arrayContaining(['Ada Lovelace', 'Charles Babbage', 'Grace Hopper']));
    // One entity per name, though three documents mention it.
    expect(names.filter((n) => n === 'Ada Lovelace')).toHaveLength(1);
    const ada = r.graph.entities.find((e) => e.name === 'Ada Lovelace')!;
    const from = r.graph.relationships.filter((x) => x.relationship_type === 'mentions' && x.target_entity_id === ada.id).map((x) => x.source_entity_id);
    expect(from).toEqual(['file:notes.txt', 'file:paper.pdf', 'file:report.docx']);
    expect(r.graph.entities.some((e) => e.id === 'file:pasted-text.txt')).toBe(true);
  });

  it('exports the same bytes for every build, to memory, in every format', async () => {
    const a = buildFromFiles(await files(), { projectName: 'docs', documents: true }).graph;
    const b = buildFromFiles((await files()).reverse(), { projectName: 'docs', documents: true }).graph;
    for (const format of FORMATS) {
      const x = new MemorySink();
      const y = new MemorySink();
      await exportGraph(a, format, x);
      await exportGraph(b, format, y);
      expect([...x.files.keys()].length).toBeGreaterThan(0);
      expect([...x.files.entries()]).toEqual([...y.files.entries()]);
    }
  });

  it('reports a bad document with a code the app can show', async () => {
    await expect(readDocumentFile('bad.docx', new Uint8Array([1, 2, 3, 4]))).rejects.toBeInstanceOf(DocumentError);
  });
});
