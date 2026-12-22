<script lang="ts">
  import { EXPORT_FORMATS } from '../lib/formats.js';
  import type { Backend } from '../backend/types.js';
  import { download } from '../lib/download.js';
  import type { Platform } from '../platform/types.js';

  interface Props {
    backend: Backend;
    platform: Platform;
    open: boolean;
    onclose: () => void;
  }
  let { backend, platform, open, onclose }: Props = $props();

  const HINTS: Record<string, string> = {
    json: 'Whole graph, one file',
    jsonl: 'One record per line',
    'neo4j-cypher': 'Cypher script for Neo4j',
    'neo4j-csv': 'CSV files for Neo4j import',
    graphml: 'Gephi, yEd, Cytoscape',
    gexf: 'Gephi',
    dot: 'Graphviz',
    mermaid: 'Diagram for Markdown',
    turtle: 'RDF, Turtle syntax',
    jsonld: 'Linked data JSON',
    graphson: 'TinkerPop and Gremlin',
    obsidian: 'A vault of linked notes',
    html: 'One page to open in a browser',
  };

  let dialog: HTMLDialogElement;
  let format = $state('json');
  let working = $state(false);
  let error = $state('');
  let savedTo = $state('');

  $effect(() => {
    if (open && !dialog.open) {
      error = '';
      savedTo = '';
      dialog.showModal();
    }
    if (!open && dialog.open) dialog.close();
  });

  async function save(mode: 'download' | 'folder' | 'zip') {
    working = true;
    error = '';
    savedTo = '';
    try {
      const z = await backend.exportZip(format);
      if (mode === 'download' || platform.saveExport === undefined) {
        download(z.name, z.bytes);
        onclose();
        return;
      }
      const where = await platform.saveExport(z, mode);
      if (where !== null) savedTo = where; // null: the person cancelled the dialog, so stay open

    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      working = false;
    }
  }
</script>

<dialog bind:this={dialog} onclose={onclose} aria-labelledby="export-title">
  <div class="body">
    <h2 id="export-title">Export the graph</h2>
    <p class="muted">{platform.saveExport ? 'You get the files for the format you pick, in a new folder or as one zip.' : 'You get one zip with the files for the format you pick.'} The whole graph is exported, not only what is drawn.</p>
    <div class="formats" role="radiogroup" aria-label="Format">
      {#each EXPORT_FORMATS as f (f)}
        <label>
          <input type="radio" name="format" value={f} bind:group={format} />
          <strong>{f}</strong>
          <span class="hint">{HINTS[f] ?? ''}</span>
        </label>
      {/each}
    </div>
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    {#if savedTo}<p role="status">Saved to <strong class="path">{savedTo}</strong></p>{/if}
    <div class="foot">
      <button class="btn" type="button" onclick={onclose}>{savedTo ? 'Close' : 'Cancel'}</button>
      {#if platform.saveExport}
        <button class="btn" type="button" disabled={working} onclick={() => save('zip')}>Save as zip</button>
        <button class="btn primary" type="button" disabled={working} onclick={() => save('folder')}>{working ? 'Preparing…' : 'Save to folder'}</button>
      {:else}
        <button class="btn primary" type="button" disabled={working} onclick={() => save('download')}>{working ? 'Preparing…' : 'Download zip'}</button>
      {/if}
    </div>
  </div>
</dialog>
