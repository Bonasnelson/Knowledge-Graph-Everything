import type { ExportAdapter, Feature, Graph } from '../contracts.js';
import { sha256Hex } from '../core/sha256.js';
import { NOTICE, structuralProblems, writeFiles } from './common.js';
import { fileView, viewLosses, LabelText, type FileView } from './view.js';
import { VIEWER_SCRIPT, VIEWER_STYLE } from './html-viewer.js';

/** The most nodes the page draws. Past this the layout is slow and the picture is unreadable; the best connected stay. */
export const HTML_MAX_NODES = 2500;

interface PageData {
  version: 1;
  nodes: { id: string; label: string; external: boolean; inCycle: boolean }[];
  /** [index of the file that depends, index of what it depends on, 1 when every dependency is type-only]. */
  edges: [number, number, 0 | 1][];
  /** Nodes left out because the graph is bigger than the page can draw. */
  omitted: number;
}

/** Keep the best connected nodes (ties by id, so the result is stable) and the edges between them. */
function pageData(view: FileView): PageData {
  const degree = new Map<string, number>();
  for (const e of view.edges) {
    degree.set(e.from, (degree.get(e.from) ?? 0) + 1);
    degree.set(e.to, (degree.get(e.to) ?? 0) + 1);
  }
  const keep = new Set(
    [...view.nodes]
      .sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, HTML_MAX_NODES)
      .map((n) => n.id),
  );
  const nodes = view.nodes.filter((n) => keep.has(n.id));
  const index = new Map(nodes.map((n, i) => [n.id, i]));
  return {
    version: 1,
    omitted: view.nodes.length - nodes.length,
    nodes: nodes.map((n) => ({ id: n.id, label: n.label, external: n.external, inCycle: n.inCycle })),
    edges: view.edges.filter((e) => index.has(e.from) && index.has(e.to)).map((e) => [index.get(e.from)!, index.get(e.to)!, e.typeOnly ? 1 : 0]),
  };
}

/** JSON that cannot end its script block or open a comment, and cannot break a line in older script parsers. */
function embeddable(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

const cspHash = (text: string): string => {
  const hex = sha256Hex(text);
  let bytes = '';
  for (let i = 0; i < hex.length; i += 2) bytes += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return `'sha256-${btoa(bytes)}'`;
};

function page(data: PageData): string {
  const csp = `default-src 'none'; script-src ${cspHash(VIEWER_SCRIPT)}; style-src ${cspHash(VIEWER_STYLE)}`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Knowledge graph</title>
<style>${VIEWER_STYLE}</style>
</head>
<body>
<!-- ${NOTICE} -->
<header>
<h1>Knowledge graph</h1>
<span id="status"></span>
<input id="q" type="search" placeholder="Find a file or module" aria-label="Find a file or module" autocomplete="off">
<label><input id="hide-ext" type="checkbox"> Hide external modules</label>
<label><input id="hide-types" type="checkbox"> Hide type-only</label>
<span class="legend"><span><i class="sw file"></i>file</span><span><i class="sw ext"></i>external</span><span><i class="sw cyc"></i>in a cycle</span></span>
</header>
<main>
<canvas id="c" tabindex="0" role="img" aria-label="Dependency graph. Use the search box and the lists beside it to read it as text."></canvas>
<aside>
<h2>Search results</h2>
<ul id="results"></ul>
<h2>Selected</h2>
<div id="detail"></div>
<noscript>This page needs JavaScript to draw the graph.</noscript>
</aside>
</main>
<script id="kg-data" type="application/json">${embeddable(data)}</script>
<script>${VIEWER_SCRIPT}</script>
</body>
</html>
`;
}

export const htmlAdapter: ExportAdapter = {
  async export(graph, out, options) {
    const problems = structuralProblems(graph);
    const failed = problems.some((p) => p.severity === 'error');
    const view = failed ? { nodes: [], edges: [], hiddenEntities: 0, hiddenRelationships: 0 } : fileView(graph);
    const data = pageData(view);
    const losses = failed ? [] : htmlLosses(graph, view, data);
    return writeFiles(problems, out, options, [['graph.html', failed ? '' : page(data)]], losses);
  },
  validate: structuralProblems,
  getSupportedFeatures: () => ['directed'] as Feature[],
  getFormatMetadata: () => ({ name: 'html', extension: 'html', mediaType: 'text/html' }),
};

function htmlLosses(graph: Graph, view: FileView, data: PageData): string[] {
  // Labels go into the page as data, so line breaks and control characters survive; the shared text only counts what it would change.
  const losses = viewLosses(graph, view, new LabelText(), 'The HTML page').filter((l) => !l.startsWith('Line breaks'));
  losses.push('Weights, confidence, evidence and metadata are not included. The page makes no network request and loads nothing.');
  if (data.omitted > 0) {
    losses.push(`Only ${data.nodes.length} of ${view.nodes.length} nodes are in the page: the ${data.omitted} least connected are left out, and so are their edges.`);
  }
  return losses;
}
