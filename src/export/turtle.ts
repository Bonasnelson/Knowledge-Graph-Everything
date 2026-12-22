import type { ExportAdapter, Feature, Graph } from '../contracts.js';
import { FEATURES, NOTICE, writeFiles } from './common.js';
import { bySubject, rdfLosses, rdfProblems, toTriples, VOCAB, XSD, type Term } from './rdf.js';

/** Turtle string literal. Everything outside printable ASCII-safe text becomes \uXXXX or an echar, so nothing can end the literal. */
function literal(s: string): string {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029) out += `\\u${c.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return `"${out}"`;
}

function term(o: Term): string {
  if ('iri' in o) return o.iri.startsWith(VOCAB) ? `kg:${o.iri.slice(VOCAB.length)}` : `<${o.iri}>`;
  return o.type === 'string' ? literal(o.value) : `${literal(o.value)}^^xsd:${o.type}`;
}

function turtle(graph: Graph): { body: string; replaced: number } {
  const { triples, replaced } = toTriples(graph);
  const out = [`# ${NOTICE}`, `@prefix kg: <${VOCAB}> .`, `@prefix xsd: <${XSD}> .`, ''];
  for (const [subject, list] of bySubject(triples)) {
    out.push(`<${subject}>`);
    list.forEach((t, i) => {
      const p = t.p === 'rdf:type' ? 'a' : `kg:${t.p}`;
      out.push(`    ${p} ${term(t.o)}${i === list.length - 1 ? ' .' : ' ;'}`);
    });
    out.push('');
  }
  return { body: out.join('\n'), replaced };
}

export const turtleAdapter: ExportAdapter = {
  async export(graph, out, options) {
    const problems = rdfProblems(graph);
    const failed = problems.some((p) => p.severity === 'error');
    const { body, replaced } = failed ? { body: '', replaced: 0 } : turtle(graph);
    return writeFiles(problems, out, options, [['graph.ttl', body]], rdfLosses(graph, replaced));
  },
  validate: rdfProblems,
  getSupportedFeatures: () => [...FEATURES] as Feature[],
  getFormatMetadata: () => ({ name: 'turtle', extension: 'ttl', mediaType: 'text/turtle' }),
};
