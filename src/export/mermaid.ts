import type { ExportAdapter, Feature, Graph } from '../contracts.js';
import { NOTICE, opaqueIds, structuralProblems, writeFiles } from './common.js';
import { fileView, LabelText, viewLosses } from './view.js';

/** Mermaid has no backslash escape. Its own entity codes are the only safe way to write these characters inside a quoted label. */
const esc = (s: string): string =>
  s.replace(/`/g, '').replace(/#/g, '#35;').replace(/"/g, '#quot;').replace(/</g, '#lt;').replace(/>/g, '#gt;');

/** Mermaid refuses to draw more edges than this unless the page raises `maxEdges`. */
const DEFAULT_MAX_EDGES = 500;

function mermaid(g: Graph, text: LabelText): { body: string; losses: string[] } {
  const view = fileView(g);
  const ids = opaqueIds('n_', view.nodes.map((n) => n.id));
  const out = [`%% ${NOTICE}`, 'flowchart LR', '  classDef cycle stroke:#c00,stroke-width:3px'];
  for (const n of view.nodes) {
    const label = esc(text.flat(n.label));
    out.push(`  ${ids.get(n.id)}${n.external ? `(["${label}"])` : `["${label}"]`}`);
  }
  for (const e of view.edges) out.push(`  ${ids.get(e.from)} ${e.typeOnly ? '-.->' : '-->'} ${ids.get(e.to)}`);
  const cyc = view.nodes.filter((n) => n.inCycle).map((n) => ids.get(n.id));
  if (cyc.length > 0) out.push(`  class ${cyc.join(',')} cycle`);
  out.push('');
  const losses = viewLosses(g, view, text, 'Mermaid');
  if (view.edges.length > DEFAULT_MAX_EDGES) {
    losses.push(`The diagram has ${view.edges.length} edges. Mermaid draws at most ${DEFAULT_MAX_EDGES} by default; raise maxEdges in mermaid.initialize to render it.`);
  }
  return { body: out.join('\n'), losses };
}

export const mermaidAdapter: ExportAdapter = {
  async export(graph, out, options) {
    const problems = structuralProblems(graph);
    const text = new LabelText();
    const failed = problems.some((p) => p.severity === 'error');
    const { body, losses } = failed ? { body: '', losses: [] } : mermaid(graph, text);
    return writeFiles(problems, out, options, [['graph.mmd', body]], losses);
  },
  validate: structuralProblems,
  getSupportedFeatures: () => ['directed'] as Feature[],
  getFormatMetadata: () => ({ name: 'mermaid', extension: 'mmd', mediaType: 'text/vnd.mermaid' }),
};
