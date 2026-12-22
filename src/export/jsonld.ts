import type { ExportAdapter, Feature, Graph } from '../contracts.js';
import { FEATURES, writeFiles } from './common.js';
import { bySubject, rdfLosses, rdfProblems, toTriples, VOCAB, XSD, type Term } from './rdf.js';

function value(o: Term): unknown {
  if ('iri' in o) return { '@id': o.iri };
  // Strings stay strings even for numbers: a JSON number would be re-typed by the processor, and the lexical form is the contract.
  return o.type === 'string' ? o.value : { '@value': o.value, '@type': `xsd:${o.type}` };
}

function jsonld(graph: Graph): { body: string; replaced: number } {
  const { triples, replaced } = toTriples(graph);
  const nodes: Record<string, unknown>[] = [];
  for (const [subject, list] of bySubject(triples)) {
    const node: Record<string, unknown> = { '@id': subject };
    for (const t of list) {
      if (t.p === 'rdf:type') {
        node['@type'] = `kg:${(t.o as { iri: string }).iri.slice(VOCAB.length)}`;
        continue;
      }
      const key = `kg:${t.p}`;
      const v = value(t.o);
      const have = node[key];
      node[key] = have === undefined ? v : Array.isArray(have) ? [...have, v] : [have, v];
    }
    nodes.push(node);
  }
  const doc = { '@context': { kg: VOCAB, xsd: XSD }, '@graph': nodes };
  return { body: `${JSON.stringify(doc, null, 2)}\n`, replaced };
}

export const jsonldAdapter: ExportAdapter = {
  async export(graph, out, options) {
    const problems = rdfProblems(graph);
    const failed = problems.some((p) => p.severity === 'error');
    const { body, replaced } = failed ? { body: '', replaced: 0 } : jsonld(graph);
    return writeFiles(problems, out, options, [['graph.jsonld', body]], rdfLosses(graph, replaced));
  },
  validate: rdfProblems,
  getSupportedFeatures: () => [...FEATURES] as Feature[],
  getFormatMetadata: () => ({ name: 'jsonld', extension: 'jsonld', mediaType: 'application/ld+json' }),
};
