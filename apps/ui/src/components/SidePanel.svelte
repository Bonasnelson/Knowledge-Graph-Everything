<script lang="ts">
  import type { SearchHit } from '../../../../src/search.js';
  import type { Backend, CycleRow, EntityDetail, HubRow, ImpactRow, LoadResult } from '../backend/types.js';

  type Tab = 'search' | 'details' | 'analysis' | 'files';
  interface Props {
    backend: Backend;
    loaded: LoadResult;
    selected?: string;
    tab: Tab;
    onselect: (id: string) => void;
    onhighlight: (ids: string[] | undefined) => void;
  }
  let { backend, loaded, selected, tab = $bindable(), onselect, onhighlight }: Props = $props();

  let query = $state('');
  let hits = $state.raw<SearchHit[]>([]);
  let searched = $state(false);
  let detail = $state.raw<EntityDetail | undefined>(undefined);
  let impact = $state.raw<ImpactRow[] | undefined>(undefined);
  let hubs = $state.raw<HubRow[] | undefined>(undefined);
  let cycles = $state.raw<CycleRow[] | undefined>(undefined);
  let problem = $state('');
  let timer: ReturnType<typeof setTimeout> | undefined;

  const tabs: [Tab, string][] = [['search', 'Search'], ['details', 'Details'], ['analysis', 'Analysis'], ['files', 'Files']];
  const say = (e: unknown) => (e instanceof Error ? e.message : String(e));

  function typed() {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      problem = '';
      if (query.trim() === '') {
        hits = [];
        searched = false;
        return;
      }
      try {
        hits = await backend.search(query);
        searched = true;
      } catch (e) {
        problem = say(e);
      }
    }, 200);
  }

  $effect(() => {
    const id = selected;
    impact = undefined;
    if (id === undefined) {
      detail = undefined;
      return;
    }
    let current = true;
    backend.detail(id).then(
      (d) => current && ((detail = d), (problem = '')),
      (e) => current && (problem = say(e)),
    );
    return () => {
      current = false;
    };
  });

  // The analysis is computed when the tab is first opened, and again for a new graph.
  $effect(() => {
    if (tab !== 'analysis') return;
    void loaded;
    let current = true;
    Promise.all([backend.hubs(), backend.cycles()]).then(
      ([h, c]) => current && ((hubs = h), (cycles = c)),
      (e) => current && (problem = say(e)),
    );
    return () => {
      current = false;
    };
  });

  async function showImpact() {
    if (detail === undefined) return;
    try {
      impact = await backend.impact(detail.id);
      onhighlight([detail.id, ...impact.map((r) => r.id)]);
    } catch (e) {
      problem = say(e);
    }
  }
  const where = (file?: string, line?: number) => (file === undefined ? '' : line === undefined ? file : `${file}:${line}`);
</script>

<aside class="side">
  <div class="tabs" role="tablist">
    {#each tabs as [id, label] (id)}
      <button role="tab" aria-selected={tab === id} onclick={() => (tab = id)}>{label}</button>
    {/each}
  </div>
  <div class="pane" role="tabpanel">
    {#if problem}<p class="error" role="alert">{problem}</p>{/if}

    {#if tab === 'search'}
      <input type="search" placeholder="Search names and descriptions" aria-label="Search the graph" bind:value={query} oninput={typed} />
      {#if searched && hits.length === 0}<p class="muted">Nothing matches “{query}”.</p>{/if}
      <ul class="plain rows">
        {#each hits as h (h.id)}
          <li>
            <button class="link" onclick={() => onselect(h.id)}>{h.name}</button>
            <span class="sub"><span class="chip">{h.kind}</span> {where(h.file_path, h.line_start)}</span>
          </li>
        {/each}
      </ul>
    {:else if tab === 'details'}
      {#if detail === undefined}
        <p class="muted">Click an item in the graph, or pick one from the search, to see what it links to.</p>
      {:else}
        <div>
          <h3>{detail.name}</h3>
          <span class="chip">{detail.kind}</span>
          {#if detail.file}<span class="muted"> {where(detail.file, detail.line)}</span>{/if}
        </div>
        {#if detail.description}<p>{detail.description}</p>{/if}
        <div><button class="btn" onclick={showImpact}>What depends on this?</button> {#if impact}<button class="link" onclick={() => { impact = undefined; onhighlight(undefined); }}>Clear</button>{/if}</div>
        {#if impact}
          {#if impact.length === 0}<p class="muted">Nothing depends on this through imports or calls.</p>{/if}
          <ul class="plain rows">
            {#each impact as r (r.id)}
              <li><button class="link" onclick={() => onselect(r.id)}>{r.name}</button><span class="sub"><span class="chip">{r.kind}</span> {r.depth} step{r.depth === 1 ? '' : 's'} away</span></li>
            {/each}
          </ul>
        {/if}
        <h3>Links ({detail.neighbours.length}{detail.more ? '+' : ''})</h3>
        <ul class="plain rows">
          {#each detail.neighbours as n, i (i)}
            <li>
              <span>{n.direction === 'out' ? '→' : '←'} <span class="muted">{n.type}</span> <button class="link" onclick={() => onselect(n.id)}>{n.name}</button> <span class="chip">{n.kind}</span></span>
              {#if n.evidence}<blockquote>“{n.evidence}”{n.line ? ` (line ${n.line})` : ''}</blockquote>{/if}
            </li>
          {/each}
        </ul>
        {#if detail.more}<p class="muted">Only the first links are listed. Export the graph to see all of them.</p>{/if}
      {/if}
    {:else if tab === 'analysis'}
      <h3>Most connected</h3>
      {#if hubs === undefined}<p class="muted">Working…</p>{:else if hubs.length === 0}<p class="muted">No links to rank.</p>{/if}
      <ul class="plain rows">
        {#each hubs ?? [] as h (h.id)}
          <li><button class="link" onclick={() => onselect(h.id)}>{h.name}</button><span class="sub"><span class="chip">{h.kind}</span> {h.fanIn} in, {h.fanOut} out</span></li>
        {/each}
      </ul>
      <h3>Circular dependencies</h3>
      {#if cycles === undefined}<p class="muted">Working…</p>{:else if cycles.length === 0}<p class="muted">None found between files.</p>{/if}
      <ul class="plain rows">
        {#each cycles ?? [] as c, i (i)}
          <li><button class="link" onclick={() => { onhighlight(c.ids); }}>{c.names.join(' → ')}</button></li>
        {/each}
      </ul>
      {#if cycles && cycles.length > 0}<button class="link" onclick={() => onhighlight(undefined)}>Clear highlight</button>{/if}
    {:else}
      <h3>{loaded.summary.entities.toLocaleString('en-US')} items, {loaded.summary.relationships.toLocaleString('en-US')} links</h3>
      {#each loaded.notes as note (note)}<p class="muted">{note}</p>{/each}
      <h3>Skipped files ({loaded.skipped.length})</h3>
      {#if loaded.skipped.length === 0}<p class="muted">Every picked file was read.</p>{/if}
      <ul class="plain rows">
        {#each loaded.skipped as s (s.path)}
          <li><span class="path">{s.path}</span><span class="sub">{s.reason}</span></li>
        {/each}
      </ul>
    {/if}
  </div>
</aside>
