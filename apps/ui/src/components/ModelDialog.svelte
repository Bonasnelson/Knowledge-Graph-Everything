<script lang="ts">
  import type { Backend, ModelOffer, ModelOutcome, Progress } from '../backend/types.js';
  import type { Platform } from '../platform/types.js';

  interface Props {
    backend: Backend;
    platform: Platform;
    open: boolean;
    onclose: () => void;
    ondone: (outcome: ModelOutcome) => void;
  }
  let { backend, platform, open, onclose, ondone }: Props = $props();

  let dialog: HTMLDialogElement;
  let offer = $state.raw<ModelOffer | undefined>(undefined);
  let key = $state('');
  // On the desktop the key lives in the Windows credential store: the page only learns whether one is saved.
  const keychain = $derived(platform.keychain);
  let saved = $state(false);
  const needsKey = $derived(keychain === undefined ? key.trim() === '' : !saved && key.trim() === '');
  let working = $state(false);
  let progress = $state.raw<Progress | undefined>(undefined);
  let error = $state('');
  let controller: AbortController | undefined;

  $effect(() => {
    if (open && !dialog.open) {
      error = '';
      offer = undefined;
      dialog.showModal();
      keychain?.has().then(
        (v) => (saved = v),
        (e) => (error = e instanceof Error ? e.message : String(e)),
      );
      backend.modelOffer().then(
        (o) => (offer = o),
        (e) => (error = e instanceof Error ? e.message : String(e)),
      );
    }
    if (!open && dialog.open) dialog.close();
  });

  function finish() {
    // The key lives only in this field and in the one request; it is cleared whatever happens.
    key = '';
    working = false;
    progress = undefined;
    controller = undefined;
  }

  async function forget() {
    try {
      await keychain?.clear();
      saved = false;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }

  async function run() {
    controller = new AbortController();
    working = true;
    error = '';
    try {
      if (keychain !== undefined && key.trim() !== '') {
        await keychain.save(key.trim());
        saved = true;
      }
      const out = await backend.runModel(keychain === undefined ? { apiKey: key.trim() } : {}, { signal: controller.signal, onProgress: (p) => (progress = p) });
      finish();
      ondone(out);
    } catch (e) {
      finish();
      error = e instanceof Error ? e.message : String(e);
    }
  }
</script>

<dialog bind:this={dialog} onclose={() => { controller?.abort(); onclose(); }} aria-labelledby="model-title">
  <div class="body">
    <h2 id="model-title">Improve the graph with a model</h2>
    <p class="muted">The model reads your documents and names the people, places, organisations and ideas, and how they relate. Each fact comes with a quote from your text. The text of the documents is sent to the model service; nothing else is.</p>
    {#if offer === undefined && !error}<p class="muted">Counting…</p>{/if}
    {#if offer}<p class="offer">{offer.text}</p>{/if}
    {#if offer && offer.chunks > 0}
      {#if keychain !== undefined && saved}
        <p class="field">
          <span>A key is saved in the Windows credential store.</span>
          <button class="link" type="button" onclick={forget} disabled={working}>Remove the key</button>
        </p>
      {:else}
        <label class="field">
          <span>Your API key</span>
          <input type="password" autocomplete="off" spellcheck="false" bind:value={key} disabled={working} />
          <span class="muted">{keychain === undefined ? 'Kept in memory for this run only. It is never saved or exported.' : 'Saved in the Windows credential store, not in this page or in any export.'}</span>
        </label>
      {/if}
    {/if}
    {#if working}
      <div role="status">
        {#if progress && progress.total > 0}<progress value={progress.done} max={progress.total}></progress>{:else}<progress></progress>{/if}
        {#if progress}<span class="muted">Part {progress.done} of {progress.total}</span>{/if}
      </div>
    {/if}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    <div class="foot">
      <button class="btn" type="button" onclick={() => (working ? controller?.abort() : onclose())}>{working ? 'Stop' : 'Close'}</button>
      <button class="btn primary" type="button" disabled={working || needsKey || !offer || offer.chunks === 0} onclick={run}>Run with the model</button>
    </div>
  </div>
</dialog>
