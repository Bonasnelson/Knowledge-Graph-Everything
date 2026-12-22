<script lang="ts">
  import { EXPORT_FORMATS } from '../lib/formats.js';
  import type { Backend } from '../backend/types.js';
  import { download } from '../lib/download.js';

  interface Props {
    backend: Backend;
    open: boolean;
    onclose: () => void;
  }
  let { backend, open, onclose }: Props = $props();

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
  };

  let dialog: HTMLDialogElement;
  let format = $state('json');
  let working = $state(false);
  let error = $state('');

  $effect(() => {
    if (open && !dialog.open) {
      error = '';
      dialog.showModal();
    }
    if (!open && dialog.open) dialog.close();
  });

  async function save() {
    working = true;
    error = '';
    try {
      const z = await backend.exportZip(format);
      download(z.name, z.bytes);
      onclose();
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
    <p class="muted">You get one zip with the files for the format you pick. The whole graph is exported, not only what is drawn.</p>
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
    <div class="foot">
      <button class="btn" type="button" onclick={onclose}>Cancel</button>
      <button class="btn primary" type="button" disabled={working} onclick={save}>{working ? 'Preparing…' : 'Download zip'}</button>
    </div>
  </div>
</dialog>
