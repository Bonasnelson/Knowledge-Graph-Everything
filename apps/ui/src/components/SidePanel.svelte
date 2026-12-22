<script lang="ts">
  import type { SearchHit } from '../../../../src/search.js';
  import type { Backend, CycleRow, EntityDetail, GroupsResult, HubRow, ImpactRow, LoadResult, PathResult, UnusedResult, UnusedRow } from '../backend/types.js';
  import { groupColor } from '../lib/view.js';

  type Tab = 'search' | 'details' | 'analysis' | 'files';
  interface Props {
    backend: Backend;
    loaded: LoadResult;
    selected?: string;
    tab: Tab;
    /** Set while the picture is coloured by group. */
    grouping?: GroupsResult;
    onselect: (id: string) => void;
    onhighlight: (ids: string[] | undefined) => void;
    oncolour: (groups: GroupsResult | undefined) => void;
  }
  let { backend, loaded, selected, tab = $bindable(), grouping, onselect, onhighlight, oncolour }: Props = $props();

  let query = $state('');
  let hits = $state.raw<SearchHit[]>([]);
  let searched = $state(false);
  let detail = $state.raw<EntityDetail | undefined>(undefined);
  let impact = $state.raw<ImpactRow[] | undefined>(undefined);
  let hubs = $state.raw<HubRow[] | undefined>(undefined);
  let cycles = $state.raw<CycleRow[] | undefined>(undefined);
  let groups = $state.raw<GroupsResult | undefined>(undefined);
  let unused = $state.raw<UnusedResult | undefined>(undefined);
  // The two ends of a path question, taken from the item that is selected when the button is pressed.
  let pathFrom = $state.raw<{ id: string; name: string } | undefined>(undefined);
  let pathTo = $state.raw<{ id: string; name: string } | undefined>(undefined);
  let pathResult = $state.raw<PathResult | undefined>(undefined);
  let pathProblem = $state('');
  let problem = $state('');
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** Arrow keys, Home and End move between tabs, as in a tab list. */
  function moveTab(e: KeyboardEvent) {
    const i = tabs.findIndex(([id]) => id === tab);
    const next = e.key === 'ArrowRight' ? (i + 1) % tabs.length : e.key === 'ArrowLeft' ? (i + tabs.length - 1) % tabs.length : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1;
    if (next < 0) return;
    e.preventDefault();
    tab = tabs[next]![0];
    document.getElementById('tab-' + tab)?.focus();
  }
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

  // A new graph clears the path question that belonged to the old one.
  $effect(() => {
    void loaded;
    pathFrom = pathTo = pathResult = undefined;
    pathProblem = '';
  });

  // The analysis is computed when the tab is first opened, and again for a new graph.
  $effect(() => {
    if (tab !== 'analysis') return;
    void loaded;
    let current = true;
    Promise.all([backend.hubs(), backend.cycles(), backend.groups(), backend.unused()]).then(
      ([h, c, g, u]) => current && ((hubs = h), (cycles = c), (groups = g), (unused = u)),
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
  async function findPath() {
    pathResult = undefined;
    if (pathFrom === undefined || pathTo === undefined) return;
    pathProblem = '';
    try {
      pathResult = await backend.path(pathFrom.id, pathTo.id);
      onhighlight(pathResult.found ? pathResult.ids : undefined);
    } catch (e) {
      pathResult = undefined;
      pathProblem = say(e);
    }
  }
  /** Takes the open item as one end of the path question; with both ends set, goes to the analysis and answers it. */
  function setEnd(end: 'from' | 'to') {
    if (detail === undefined) return;
    const pick = { id: detail.id, name: detail.name };
    if (end === 'from') pathFrom = pick;
    else pathTo = pick;
    pathResult = undefined;
    pathProblem = '';
    if (pathFrom !== undefined && pathTo !== undefined) {
      tab = 'analysis';
      void findPath();
    }
  }
  function clearPath() {
    pathFrom = pathTo = pathResult = undefined;
    pathProblem = '';
    onhighlight(undefined);
  }
  // Cohesion bars: width is the share of links that stay inside the group.
  const place = (r: UnusedRow) => (r.line !== undefined ? `${r.file}:${r.line}` : r.file);
  // Hub bars: width is the value over the largest fan-in or fan-out in the list.
  const maxFan = $derived(Math.max(1, ...(hubs ?? []).flatMap((h) => [h.fanIn, h.fanOut])));
  const pct = (n: number) => (n / maxFan) * 100;

  // "/" focuses the search field when no text field has the focus.
  let searchEl = $state<HTMLInputElement | null>(null);
  function slash(e: KeyboardEvent) {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || searchEl == null) return;
    const t = e.target;
    if (t instanceof HTMLElement && (t.isContentEditable || t.closest('input, textarea, select'))) return;
    e.preventDefault();
    searchEl.focus();
  }
  const where = (file?: string, line?: number) => (file === undefined ? '' : line === undefined ? file : `${file}:${line}`);
</script>

<svelte:window onkeydown={slash} />

{#snippet unusedList(title: string, rows: UnusedRow[])}
  {#if rows.length > 0}
    <h3>{title}</h3>
    <ul class="plain rows pick">
      {#each rows as r (r.id)}
        <li class={[r.id === selected && 'sel']}>
          <button class="link" onclick={() => onselect(r.id)}>{r.name}</button>
          <span class="sub"><span class="chip">{r.kind}</span> <span class="meta">{place(r)}</span>{#if r.reason === 'tests-only'} <span class="meta">only tests use it</span>{/if}{#if r.documented} <span class="meta">in the docs</span>{/if}</span>
        </li>
      {/each}
    </ul>
  {/if}
{/snippet}

{#snippet pathEnd(label: string, end: { id: string; name: string } | undefined)}
  <div class="end">
    <span class="label">{label}</span>
    <span class="endname">{end?.name ?? 'nothing yet'}</span>
  </div>
{/snippet}

<aside class="side">
  <div class="tabs" role="tablist" tabindex="-1" onkeydown={moveTab}>
    {#each tabs as [id, label] (id)}
      <button role="tab" id="tab-{id}" aria-controls="pane" tabindex={tab === id ? 0 : -1} aria-selected={tab === id} onclick={() => (tab = id)}>{label}</button>
    {/each}
  </div>
  <div class="pane" id="pane" role="tabpanel" aria-labelledby="tab-{tab}">
    {#if problem}<p class="error" role="alert">{problem}</p>{/if}

    {#if tab === 'search'}
      <div class="search">
        <input type="search" placeholder="Search names and descriptions" aria-label="Search the graph" bind:this={searchEl} bind:value={query} oninput={typed} />
        {#if query === ''}<span class="key" aria-hidden="true">/</span>{/if}
      </div>
      {#if searched && hits.length === 0}<p class="muted empty">Nothing matches “{query}”.</p>{/if}
      <ul class="plain rows pick">
        {#each hits as h (h.id)}
          <li class={{ sel: h.id === selected }}>
            <button class="link" onclick={() => onselect(h.id)}>{h.name}</button>
            <span class="sub"><span class="chip">{h.kind}</span> <span class="meta">{where(h.file_path, h.line_start)}</span></span>
          </li>
        {/each}
      </ul>
    {:else if tab === 'details'}
      {#if detail === undefined}
        <p class="muted empty">Click an item in the graph, or pick one from the search, to see what it links to.</p>
      {:else}
        <div class="head">
          <h3 class="title">{detail.name}</h3>
          <span class="chip">{detail.kind}</span>
          {#if detail.file}<span class="muted meta"> {where(detail.file, detail.line)}</span>{/if}
        </div>
        {#if detail.description}<p>{detail.description}</p>{/if}
        <div class="actions"><button class="btn" onclick={showImpact}>What depends on this?</button> {#if impact}<button class="link" onclick={() => { impact = undefined; onhighlight(undefined); }}>Clear</button>{/if}</div>
        <div class="actions"><button class="link" onclick={() => setEnd('from')}>Path from here</button><button class="link" onclick={() => setEnd('to')}>Path to here</button>{#if pathFrom || pathTo}<span class="muted">{pathFrom ? pathFrom.name : 'start not set'} to {pathTo ? pathTo.name : 'end not set'}</span>{/if}</div>
        {#if impact}
          {#if impact.length === 0}<p class="muted">Nothing depends on this through imports or calls.</p>{/if}
          <ul class="plain rows pick">
            {#each impact as r (r.id)}
              <li class={{ sel: r.id === selected }}><button class="link" onclick={() => onselect(r.id)}>{r.name}</button><span class="sub"><span class="chip">{r.kind}</span> <span class="meta num">{r.depth} step{r.depth === 1 ? '' : 's'} away</span></span></li>
            {/each}
          </ul>
        {/if}
        <h3>Links ({detail.neighbours.length}{detail.more ? '+' : ''})</h3>
        <ul class="plain rows">
          {#each detail.neighbours as n, i (i)}
            <li>
              <span class="nb">{n.direction === 'out' ? '→' : '←'} <span class="muted">{n.type}</span> <button class="link" onclick={() => onselect(n.id)}>{n.name}</button> <span class="chip">{n.kind}</span></span>
              {#if n.evidence}<blockquote>“{n.evidence}”{n.line ? ` (line ${n.line})` : ''}</blockquote>{/if}
            </li>
          {/each}
        </ul>
        {#if detail.more}<p class="muted">Only the first links are listed. Export the graph to see all of them.</p>{/if}
      {/if}
    {:else if tab === 'analysis'}
      <div class="sec"><h3>Most connected</h3>{#if hubs}<span class="label num">{hubs.length}</span>{/if}</div>
      {#if hubs === undefined}<p class="muted">Working…</p>{:else if hubs.length === 0}<p class="muted">No links to rank.</p>{/if}
      <ul class="plain rows pick">
        {#each hubs ?? [] as h, i (h.id)}
          <li class={['hub', i === 0 && 'top', h.id === selected && 'sel']}>
            <button class="link" onclick={() => onselect(h.id)}>{h.name}</button><span class="sub"><span class="chip">{h.kind}</span> <span class="meta num">{h.fanIn} in, {h.fanOut} out</span></span>
            <span class="bars" aria-hidden="true"><span class="meter"><i style:width="{pct(h.fanIn)}%"></i></span><span class="meter"><i style:width="{pct(h.fanOut)}%"></i></span></span>
          </li>
        {/each}
      </ul>
      <div class="sec"><h3>Circular dependencies</h3>{#if cycles}<span class="label num">{cycles.length}</span>{/if}</div>
      {#if cycles === undefined}<p class="muted">Working…</p>{:else if cycles.length === 0}<p class="muted">None found between files.</p>{/if}
      <ul class="plain rows pick">
        {#each cycles ?? [] as c, i (i)}
          <li><button class="link" onclick={() => { onhighlight(c.ids); }}>{c.names.join(' → ')}</button></li>
        {/each}
      </ul>
      {#if cycles && cycles.length > 0}<button class="link" onclick={() => onhighlight(undefined)}>Clear highlight</button>{/if}

      <div class="sec"><h3>Groups of files</h3>{#if groups}<span class="label num">{groups.groups.length}</span>{/if}</div>
      {#if groups === undefined}<p class="muted">Working…</p>
      {:else if groups.groups.length === 0}<p class="muted">No groups: no files depend on each other enough to form one.</p>
      {:else}
        <p class="muted">Files that depend on each other more than on the rest. How well the groups hold: {groups.modularity.toFixed(2)} (above 0.3 is a real structure).</p>
        <div class="actions"><button class="btn" aria-pressed={grouping !== undefined} onclick={() => oncolour(grouping === undefined ? groups : undefined)}>{grouping === undefined ? 'Colour the graph by group' : 'Back to colours by kind'}</button></div>
        <ul class="plain rows pick">
          {#each groups.groups as g (g.index)}
            <li class="grp">
              <button class="link" onclick={() => onhighlight(g.files)}><span class="dot" style:background={groupColor(g.index)}></span>{g.name}</button>
              <span class="sub"><span class="meta num">{g.size} files, {Math.round(g.cohesion * 100)}% of links stay inside</span></span>
              <span class="bars" aria-hidden="true"><span class="meter"><i style:width="{g.cohesion * 100}%"></i></span></span>
            </li>
          {/each}
        </ul>
        <button class="link" onclick={() => onhighlight(undefined)}>Clear highlight</button>
      {/if}

      <div class="sec"><h3>Code nothing uses</h3>{#if unused}<span class="label num">{unused.symbols.length + unused.files.length}</span>{/if}</div>
      {#if unused === undefined}<p class="muted">Working…</p>
      {:else if unused.symbols.length + unused.files.length === 0}<p class="muted">Nothing found. Only code files and exported names are checked.</p>
      {:else}
        <p class="muted">Places to look at, not to delete: a dynamic import or a public API leaves no link.</p>
        {@render unusedList('Exported names', unused.symbols)}
        {@render unusedList('Files nothing imports', unused.files)}
      {/if}

      <div class="sec"><h3>How are two files linked?</h3></div>
      <p class="muted">Open an item, choose “Path from here”, then open another and choose “Path to here”. The shortest chain of imports and calls appears here.</p>
      <div class="ends">
        {@render pathEnd('From', pathFrom)}
        {@render pathEnd('To', pathTo)}
      </div>
      {#if pathFrom || pathTo}<div class="actions"><button class="link" onclick={clearPath}>Start again</button></div>{/if}
      {#if pathProblem}<p class="error" role="alert">{pathProblem}</p>{/if}
      {#if pathResult && !pathResult.found}<p class="muted">Nothing leads from {pathFrom?.name} to {pathTo?.name}. Links have a direction: try the other way round.</p>{/if}
      {#if pathResult && pathResult.found}
        <ol class="plain rows steps">
          {#each pathResult.steps as s, i (i)}
            <li><span class="nb"><button class="link" onclick={() => onselect(s.from)}>{s.fromName}</button> <span class="muted">{s.type}</span> <button class="link" onclick={() => onselect(s.to)}>{s.toName}</button></span>
              {#if s.evidence}<blockquote>“{s.evidence}”{s.line ? ` (line ${s.line})` : ''}</blockquote>{/if}</li>
          {/each}
        </ol>
        {#if pathResult.confidence < 1}<p class="muted">One or more of these links is a best guess, not a certain one.</p>{/if}
        <button class="link" onclick={() => onhighlight(undefined)}>Clear highlight</button>
      {/if}
    {:else}
      <h3>{loaded.summary.entities.toLocaleString('en-US')} items, {loaded.summary.relationships.toLocaleString('en-US')} links</h3>
      {#each loaded.notes as note (note)}<p class="muted">{note}</p>{/each}
      <h3>Skipped files ({loaded.skipped.length})</h3>
      {#if loaded.skipped.length === 0}<p class="muted">Every picked file was read.</p>{/if}
      <ul class="plain rows">
        {#each loaded.skipped as s (s.path)}
          <li class="skip"><span class="path">{s.path}</span><span class="sub">{s.reason}</span></li>
        {/each}
      </ul>
    {/if}
  </div>
</aside>
