import type { ExportAdapter, Feature, Graph } from '../contracts.js';
import { NOTICE, opaqueIds, structuralProblems, writeFiles } from './common.js';
import { fileView, LabelText, viewLosses } from './view.js';

const esc = (s: string): string => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

function dot(g: Graph, text: LabelText): { body: string; losses: string[] } {
  const view = fileView(g);
  const ids = opaqueIds('n_', view.nodes.map((n) => n.id));
  const out = [`// ${NOTICE}`, 'digraph kg {', '  rankdir=LR;', '  node [shape=box];'];
  for (const n of view.nodes) {
    const attrs = [`label="${esc(text.flat(n.label))}"`];
    if (n.external) attrs.push('shape=ellipse');
    if (n.inCycle) attrs.push('color=red', 'penwidth=2');
    out.push(`  ${ids.get(n.id)} [${attrs.join(', ')}];`);
  }
  for (const e of view.edges) out.push(`  ${ids.get(e.from)} -> ${ids.get(e.to)}${e.typeOnly ? ' [style=dashed]' : ''};`);
  out.push('}', '');
  return { body: out.join('\n'), losses: viewLosses(g, view, text, 'DOT') };
}

export const dotAdapter: ExportAdapter = {
  async export(graph, out, options) {
    const problems = structuralProblems(graph);
    const text = new LabelText();
    const failed = problems.some((p) => p.severity === 'error');
    const { body, losses } = failed ? { body: '', losses: [] } : dot(graph, text);
    return writeFiles(problems, out, options, [['graph.dot', body]], losses);
  },
  validate: structuralProblems,
  getSupportedFeatures: () => ['directed'] as Feature[],
  getFormatMetadata: () => ({ name: 'dot', extension: 'dot', mediaType: 'text/vnd.graphviz' }),
};
