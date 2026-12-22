<script lang="ts">
  import { onDestroy } from 'svelte';
  import type { Platform } from './platform/types.js';
  import type { Backend, GroupsResult, LoadResult, ModelOutcome, PickedFile, Progress } from './backend/types.js';
  import ExportDialog from './components/ExportDialog.svelte';
  import GraphView from './components/GraphView.svelte';
  import ModelDialog from './components/ModelDialog.svelte';
  import SidePanel from './components/SidePanel.svelte';
  import Start from './components/Start.svelte';
  import { projectNameFrom } from './lib/pick.js';
  import { groupColor } from './lib/view.js';

  interface Props {
    backend: Backend & { terminate(): void };
    platform: Platform;
  }
  let { backend, platform }: Props = $props();
  onDestroy(() => backend.terminate());

  let loaded = $state.raw<LoadResult | undefined>(undefined);
  let busy = $state(false);
  let progress = $state.raw<Progress | undefined>(undefined);
  let error = $state('');
  let controller: AbortController | undefined;

  let selected = $state<string | undefined>(undefined);
  let highlight = $state.raw<ReadonlySet<string>>(new Set());
  /** Set while the picture is coloured by group. */
  let grouping = $state.raw<GroupsResult | undefined>(undefined);
  const LEGEND_GROUPS = 8;
  let tab = $state<'search' | 'details' | 'analysis' | 'files'>('search');
  let showExport = $state(false);
  let showModel = $state(false);
  let modelNote = $state('');
  let starting = $state(true);

  const say = (e: unknown) => (e instanceof Error ? e.message : String(e));

  async function build(files: PickedFile[], pasted: string) {
    controller = new AbortController();
    busy = true;
    error = '';
    progress = undefined;
    try {
      const result = await backend.load({ files, pasted, project: projectNameFrom(files, pasted.trim() !== '' && files.length === 0 ? 'pasted text' : 'documents') }, { signal: controller.signal, onProgress: (p) => (progress = p) });
      loaded = result;
      selected = undefined;
      highlight = new Set();
      grouping = undefined;
      modelNote = '';
      tab = 'search';
      starting = false;
    } catch (e) {
      error = (e as { code?: string }).code === 'aborted' ? 'Cancelled.' : say(e);
    } finally {
      busy = false;
      controller = undefined;
    }
  }

  function select(id: string) {
    selected = id;
    tab = 'details';
  }
  function setHighlight(ids: string[] | undefined) {
    highlight = new Set(ids ?? []);
  }
  function modelDone(out: ModelOutcome) {
    loaded = out;
    showModel = false;
    selected = undefined;
    highlight = new Set();
    grouping = undefined;
    const parts = [`The model read the documents. The graph now has ${out.summary.entities.toLocaleString('en-US')} items.`];
    if (out.failed.length > 0) parts.push(`${out.failed.length} document${out.failed.length === 1 ? '' : 's'} could not be read by the model and keep the local result.`);
    if (out.aborted) parts.push('You stopped it before the end, so some documents keep the local result.');
    modelNote = parts.join(' ');
  }
</script>

{#if loaded === undefined || starting}
  <Start {platform} {busy} {progress} {error} onbuild={build} oncancel={() => controller?.abort()} />
{:else}
  <div class="work">
    <header class="bar">
      <span class="title">{loaded.summary.project}</span>
      <span class="counts">{loaded.summary.entities.toLocaleString('en-US')} items · {loaded.summary.relationships.toLocaleString('en-US')} links</span>
      <span class="spacer"></span>
      <button class="btn" onclick={() => (showModel = true)}>Improve with a model</button>
      <button class="btn primary" onclick={() => (showExport = true)}>Export</button>
      <button class="btn" onclick={() => (starting = true)}>New graph</button>
    </header>
    <div class="main">
      <div class="stage">
        <div class="view">
          {#if loaded.view.nodes.length === 0}
            <div class="empty">The graph is empty.</div>
          {:else}
            <GraphView view={loaded.view} {selected} {highlight} groupOf={grouping?.assign} onselect={select} />
            {#if loaded.view.notice || modelNote}
              <div class="notice" role="status">{modelNote}{modelNote && loaded.view.notice ? ' ' : ''}{loaded.view.notice ?? ''}</div>
            {/if}
            <div class="legend" aria-label="Legend">
              {#if grouping}
                {#each grouping.groups.slice(0, LEGEND_GROUPS) as g (g.index)}<span><span class="dot" style:background={groupColor(g.index)}></span>{g.name} {g.size}</span>{/each}
                {#if grouping.groups.length > LEGEND_GROUPS}<span>and {grouping.groups.length - LEGEND_GROUPS} more groups</span>{/if}
              {:else}
                {#each loaded.view.kinds as k (k.kind)}<span><span class="dot" style:background={k.color}></span>{k.kind} {k.count}</span>{/each}
              {/if}
            </div>
          {/if}
        </div>
        <dl class="stats">
          <div class="stat"><dt class="label">Items</dt><dd class="num">{loaded.summary.entities.toLocaleString('en-US')}</dd></div>
          <div class="stat"><dt class="label">Links</dt><dd class="num">{loaded.summary.relationships.toLocaleString('en-US')}</dd></div>
          {#if loaded.view.nodes.length !== loaded.summary.entities}
            <div class="stat"><dt class="label">Drawn</dt><dd class="num">{loaded.view.nodes.length.toLocaleString('en-US')}</dd></div>
          {/if}
          <div class="stat"><dt class="label">Kinds</dt><dd class="num">{loaded.view.kinds.length.toLocaleString('en-US')}</dd></div>
          <div class="stat"><dt class="label">Skipped files</dt><dd class="num">{loaded.skipped.length.toLocaleString('en-US')}</dd></div>
        </dl>
      </div>
      <SidePanel {backend} {loaded} {selected} {grouping} bind:tab onselect={select} onhighlight={setHighlight} oncolour={(g) => (grouping = g)} />
    </div>
  </div>
  <ExportDialog {backend} {platform} open={showExport} onclose={() => (showExport = false)} />
  <ModelDialog {backend} {platform} open={showModel} onclose={() => (showModel = false)} ondone={modelDone} />
{/if}
