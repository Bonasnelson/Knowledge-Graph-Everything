<script lang="ts">
  import type { ChangesResult } from '../backend/types.js';

  interface Props {
    changes: ChangesResult;
    selected?: string;
    /** True while some items are brought forward, so the way back is offered. */
    highlighting?: boolean;
    onselect: (id: string) => void;
    /** Bring these items forward in the picture; undefined clears it. */
    onhighlight: (ids: string[] | undefined) => void;
  }
  let { changes, selected, highlighting = false, onselect, onhighlight }: Props = $props();

  const c = $derived(changes.counts);
  const added = $derived(changes.entities.filter((e) => e.change === 'added'));
  const removed = $derived(changes.entities.filter((e) => e.change === 'removed'));
  const linksAdded = $derived(changes.links.filter((l) => l.change === 'added'));
  const linksRemoved = $derived(changes.links.filter((l) => l.change === 'removed'));
  const newCycles = $derived(changes.cycles.filter((x) => x.change === 'added'));
  const goneCycles = $derived(changes.cycles.filter((x) => x.change === 'removed'));
  const more = (total: number, shown: number) => (total > shown ? total - shown : 0);
</script>

{#snippet rest(n: number)}
  {#if n > 0}<p class="muted">and {n.toLocaleString('en-US')} more, not listed. The counts above include them.</p>{/if}
{/snippet}

<aside class="side">
  <div class="pane" aria-label="What changed">
    <h3>Compared with {changes.baseName}</h3>
    {#if changes.same}
      <p class="muted empty">No structural change.</p>
    {:else}
      {#if newCycles.length > 0}
        <div class="sec"><h3>New circular dependencies</h3><span class="label num">{c.cyclesAdded}</span></div>
        <ul class="plain rows pick">
          {#each newCycles as x, i (i)}<li><button class="link" onclick={() => onhighlight(x.ids)}>{x.names.join(' → ')}</button></li>{/each}
        </ul>
        {@render rest(more(c.cyclesAdded, newCycles.length))}
        {#if highlighting}<button class="link" onclick={() => onhighlight(undefined)}>Clear highlight</button>{/if}
      {/if}

      {#if added.length > 0}
        <div class="sec"><h3>Items added</h3><span class="label num">{c.entitiesAdded}</span></div>
        <ul class="plain rows pick">
          {#each added as e (e.id)}
            <li class={{ sel: e.id === selected }}><button class="link" onclick={() => onselect(e.id)}>{e.name}</button><span class="sub"><span class="chip">{e.kind}</span></span></li>
          {/each}
        </ul>
        {@render rest(more(c.entitiesAdded + c.entitiesRemoved, changes.entities.length))}
      {/if}

      {#if removed.length > 0}
        <div class="sec"><h3>Items removed</h3><span class="label num">{c.entitiesRemoved}</span></div>
        <ul class="plain rows pick">
          {#each removed as e (e.id)}
            <li class={{ sel: e.id === selected }}><button class="link" onclick={() => onselect(e.id)}>{e.name}</button><span class="sub"><span class="chip">{e.kind}</span></span></li>
          {/each}
        </ul>
      {/if}

      {#if linksAdded.length > 0}
        <div class="sec"><h3>Links added</h3><span class="label num">{c.linksAdded}</span></div>
        <ul class="plain rows pick">
          {#each linksAdded as l, i (i)}
            <li><button class="link" onclick={() => onhighlight([l.from, l.to])}>{l.fromName} → {l.toName}</button><span class="sub"><span class="chip">{l.type}</span>{#if l.line !== undefined} <span class="meta">line {l.line}</span>{/if}</span></li>
          {/each}
        </ul>
      {/if}

      {#if linksRemoved.length > 0}
        <div class="sec"><h3>Links removed</h3><span class="label num">{c.linksRemoved}</span></div>
        <ul class="plain rows pick">
          {#each linksRemoved as l, i (i)}
            <li><button class="link" onclick={() => onhighlight([l.from, l.to])}>{l.fromName} → {l.toName}</button><span class="sub"><span class="chip">{l.type}</span></span></li>
          {/each}
        </ul>
        {@render rest(more(c.linksAdded + c.linksRemoved, changes.links.length))}
      {/if}

      {#if goneCycles.length > 0}
        <div class="sec"><h3>Circular dependencies resolved</h3><span class="label num">{c.cyclesRemoved}</span></div>
        <ul class="plain rows">
          {#each goneCycles as x, i (i)}<li class="muted">{x.names.join(' → ')}</li>{/each}
        </ul>
      {/if}
    {/if}
  </div>
</aside>
