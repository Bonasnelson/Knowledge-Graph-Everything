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

  // Colours are literals because Sigma draws them in WebGL; they match the tokens in styles/tokens.css.
  const LIME = '#c6f432';
  const INK = '#ecece9';
  const LABEL = '#a1a3a7';
  const EDGE = 'rgba(255,255,255,0.10)';
  const FADED = '#1c1d21';
  const FADED_EDGE = 'rgba(255,255,255,0.04)';
  const LABEL_FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

  function rgb(hex: string): [number, number, number] {
    const h = /^#([0-9a-f]{6})$/i.exec(hex)?.[1] ?? '808080';
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const rgba = (hex: string, a: number) => `rgba(${rgb(hex).join(',')},${a})`;
  /** The kind colour pulled a little towards the accent, for neighbours of the selection. */
  function tint(hex: string): string {
    const a = rgb(hex);
    const b = rgb(LIME);
    return `rgb(${a.map((v, i) => Math.round(v * 0.5 + b[i]! * 0.5)).join(',')})`;
  }

  // Start positions on a spiral, so the same graph always lays out the same way.
  function build(v: View): Graph {
    const g = new Graph({ multi: true, type: 'directed' });
    // Halos are drawn in pixels, so a small canvas (a phone) gets smaller ones.
    const k = Math.min(1, Math.max(0.7, Math.min(container.clientWidth, container.clientHeight) / 600));
    // Hubs get a label: the best connected few, so the picture stays readable at any size.
    const hubs = new Set([...v.nodes].sort((a, b) => b.degree - a.degree).slice(0, Math.min(24, Math.max(5, Math.round(v.nodes.length * 0.08)))).filter((n) => n.degree > 0).map((n) => n.id));
    v.nodes.forEach((n, i) => {
      const angle = i * 2.399963;
      const radius = Math.sqrt(i + 1) * 2;
      g.addNode(n.id, {
        x: Math.cos(angle) * radius, y: Math.sin(angle) * radius, size: n.size, label: n.label, color: n.color,
        labelFont: LABEL_FONT, labelSize: 12, labelColor: LABEL, hub: hubs.has(n.id), tinted: tint(n.color),
        // A soft halo in the kind colour; the blur grows with the degree.
        backdropVisibility: 'visible', backdropArea: 'node', backdropPadding: 2, backdropCornerRadius: 24,
        backdropColor: rgba(n.color, 0.1), backdropShadowColor: rgba(n.color, 0.55), backdropShadowBlur: (6 + Math.min(14, Math.sqrt(n.degree) * 3)) * k,
      });
    });
    for (const e of v.edges) {
      if (e.source === e.target || !g.hasNode(e.source) || !g.hasNode(e.target)) continue;
      g.addEdgeWithKey(e.id, e.source, e.target, { size: 1, color: EDGE });
    }
    if (g.order > 1) {
      forceAtlas2.assign(g, { iterations: g.order > 1500 ? 80 : 200, settings: { ...forceAtlas2.inferSettings(g), barnesHutOptimize: g.order > 500, slowDown: 2 } });
    }
    return g;
  }

  // What the reducers below look at. Sigma reads them at draw time, so changing them and refreshing is enough.
  const look: { selected?: string; dim: boolean; highlight: ReadonlySet<string>; near: ReadonlySet<string> } = { dim: false, highlight: new Set(), near: new Set() };

  $effect(() => {
    const g = build(view);
    // Halos are drawn in pixels: on a phone-sized canvas or with hundreds of nodes they merge into blobs, so they are off there.
    const halos = g.order <= 300 && Math.min(container.clientWidth, container.clientHeight) >= 420;
    const s = new Sigma(g, container, {
      settings: { renderEdgeLabels: false, labelDensity: 0.6, labelRenderedSizeThreshold: 0, minCameraRatio: 0.05, maxCameraRatio: 20 },
      // Sigma 4 reads the label and halo fields from the display data, so the per-node attributes are passed on here.
      nodeReducer: (node, _data, a, st) => {
        const font = { labelFont: a.labelFont as string, labelSize: a.labelSize as number };
        const faded = { ...font, color: FADED, labelVisibility: 'hidden' as const, backdropVisibility: 'hidden' as const };
        const base = {
          ...font, labelColor: a.labelColor as string, labelVisibility: a.hub || st.isHovered ? ('visible' as const) : ('hidden' as const),
          backdropVisibility: halos ? ('visible' as const) : ('hidden' as const), backdropArea: 'node' as const, backdropPadding: a.backdropPadding as number, backdropCornerRadius: a.backdropCornerRadius as number,
          backdropColor: a.backdropColor as string, backdropShadowColor: a.backdropShadowColor as string, backdropShadowBlur: a.backdropShadowBlur as number,
        };
        if (node === look.selected) {
          return { ...base, zIndex: 2, backdropVisibility: 'visible', labelVisibility: 'visible', labelColor: INK, backdropColor: rgba(LIME, 0.08), backdropShadowColor: rgba(LIME, 0.6), backdropShadowBlur: 18, backdropPadding: 4, backdropBorderColor: LIME, backdropBorderWidth: 1.5 };
        }
        if (look.dim) return look.highlight.has(node) ? { ...base, zIndex: 1, labelVisibility: 'visible' } : faded;
        if (look.selected !== undefined) return look.near.has(node) ? { ...base, zIndex: 1, color: a.tinted as string } : faded;
        return base;
      },
      edgeReducer: (edge) => {
        if (look.selected === undefined && !look.dim) return {};
        const [a, b] = g.extremities(edge);
        const on = look.dim ? look.highlight.has(a) && look.highlight.has(b) : a === look.selected || b === look.selected;
        return on ? { color: look.dim ? 'rgba(255,255,255,0.35)' : rgba(LIME, 0.6), size: 1.5 } : { color: FADED_EDGE };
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
