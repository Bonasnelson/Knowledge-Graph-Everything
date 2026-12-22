<script lang="ts">
  import Graph from 'graphology';
  import forceAtlas2 from 'graphology-layout-forceatlas2';
  import Sigma from 'sigma';
  import type { View } from '../lib/view.js';

  interface Props {
    view: View;
    selected?: string;
    /** Items to bring forward; everything else is dimmed. Empty means no highlighting. */
    highlight?: ReadonlySet<string>;
    onselect: (id: string) => void;
  }
  let { view, selected, highlight, onselect }: Props = $props();

  let container: HTMLDivElement;
  // Raw state: the drawing objects are replaced whole when the view changes, and the effects below follow that.
  let sigma = $state.raw<Sigma | undefined>(undefined);
  let graph = $state.raw<Graph | undefined>(undefined);

  // Start positions on a spiral, so the same graph always lays out the same way.
  function build(v: View): Graph {
    const g = new Graph({ multi: true, type: 'directed' });
    v.nodes.forEach((n, i) => {
      const angle = i * 2.399963;
      const radius = Math.sqrt(i + 1) * 2;
      g.addNode(n.id, { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius, size: n.size, label: n.label, color: n.color });
    });
    for (const e of v.edges) {
      if (e.source === e.target || !g.hasNode(e.source) || !g.hasNode(e.target)) continue;
      g.addEdgeWithKey(e.id, e.source, e.target, { size: 1, color: '#c9c7bf' });
    }
    if (g.order > 1) {
      forceAtlas2.assign(g, { iterations: g.order > 1500 ? 80 : 200, settings: { ...forceAtlas2.inferSettings(g), barnesHutOptimize: g.order > 500, slowDown: 2 } });
    }
    return g;
  }

  // What the reducers below look at. Sigma reads them at draw time, so changing them and refreshing is enough.
  const look: { selected?: string; dim: boolean; highlight: ReadonlySet<string>; near: ReadonlySet<string> } = { dim: false, highlight: new Set(), near: new Set() };
  const FADED = '#e3e1da';

  $effect(() => {
    const g = build(view);
    const s = new Sigma(g, container, {
      settings: { renderEdgeLabels: false, labelDensity: 0.6, labelRenderedSizeThreshold: 6, minCameraRatio: 0.05, maxCameraRatio: 20 },
      nodeReducer: (node) => {
        if (node === look.selected) return { highlighted: true, zIndex: 2, labelVisibility: 'visible' };
        if (look.dim) return look.highlight.has(node) ? { zIndex: 1, labelVisibility: 'visible' } : { color: FADED, labelVisibility: 'hidden' };
        if (look.selected !== undefined && !look.near.has(node)) return { color: FADED, labelVisibility: 'hidden' };
        return {};
      },
      edgeReducer: (edge) => {
        if (look.selected === undefined && !look.dim) return {};
        const [a, b] = g.extremities(edge);
        const on = look.dim ? look.highlight.has(a) && look.highlight.has(b) : a === look.selected || b === look.selected;
        return on ? { color: '#6b6a64', size: 2 } : { visibility: 'hidden' };
      },
    });
    s.on('clickNode', ({ node }) => onselect(node));
    graph = g;
    sigma = s;
    return () => s.kill();
  });

  $effect(() => {
    if (sigma === undefined || graph === undefined) return;
    const g = graph;
    look.selected = selected;
    look.highlight = highlight ?? new Set();
    look.dim = look.highlight.size > 0;
    const near = new Set<string>();
    if (selected !== undefined && g.hasNode(selected)) {
      near.add(selected);
      g.forEachNeighbor(selected, (n) => near.add(n));
    }
    look.near = near;
    sigma.refresh();
  });

  // Bring a picked item to the middle of the picture, when it is drawn.
  $effect(() => {
    if (sigma === undefined || graph === undefined || selected === undefined || !graph.hasNode(selected)) return;
    const { x, y } = sigma.getNodeDisplayData(selected) ?? {};
    if (x !== undefined && y !== undefined) void sigma.getCamera().animate({ x, y, ratio: Math.min(sigma.getCamera().ratio, 0.6) }, { duration: 250 });
  });
</script>

<div class="canvas" bind:this={container} role="img" aria-label="Graph of {view.total} items. Use the search and details panels for a text view."></div>
