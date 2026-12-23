<script lang="ts">
  import type { PickedFile, Progress } from '../backend/types.js';
  import type { Platform } from '../platform/types.js';
  import { filesFromDrop, filesFromList } from '../lib/pick.js';

  interface Props {
    platform: Platform;
    busy: boolean;
    progress?: Progress;
    error?: string;
    onbuild: (files: PickedFile[], pasted: string) => void;
    /** A saved graph file was picked; open it as the graph. */
    onopen: (file: PickedFile) => void;
    oncancel: () => void;
  }
  let { platform, busy, progress, error, onbuild, onopen, oncancel }: Props = $props();

  let files = $state.raw<PickedFile[]>([]);
  let pasted = $state('');
  let over = $state(false);
  let reading = $state(false);
  let nativeNote = $state('');
  let nativeError = $state('');
  let fileInput: HTMLInputElement;
  let folderInput: HTMLInputElement;
  let savedInput = $state<HTMLInputElement>();

  const totalSize = $derived(files.reduce((a, f) => a + f.size, 0));
  const size = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
  const canBuild = $derived(!busy && !reading && (files.length > 0 || pasted.trim() !== ''));
  const stageText = $derived(progress?.stage === 'building' ? 'Building the graph' : progress?.stage === 'model' ? 'Asking the model' : 'Reading files');

  async function drop(event: DragEvent) {
    event.preventDefault();
    over = false;
    if (event.dataTransfer === null) return;
    reading = true;
    try {
      files = await filesFromDrop(event.dataTransfer);
    } finally {
      reading = false;
    }
  }
  async function chooseNative() {
    nativeNote = '';
    nativeError = '';
    reading = true;
    try {
      const pick = await platform.pickFolder?.();
      if (pick === null || pick === undefined) return;
      files = pick.files;
      const notes: string[] = [];
      if (pick.truncated) notes.push(`The folder has more files than the ${pick.files.length.toLocaleString('en-US')} listed here; the rest are left out.`);
      if (pick.ignoredFolders > 0) notes.push(`${pick.ignoredFolders.toLocaleString('en-US')} folder${pick.ignoredFolders === 1 ? '' : 's'} of dependencies, build output or version control left out.`);
      nativeNote = notes.join(' ');
    } catch (e) {
      nativeError = e instanceof Error ? e.message : String(e);
    } finally {
      reading = false;
    }
  }
  function openSaved(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (file !== undefined) onopen({ path: file.name, size: file.size, blob: file });
  }
  function picked(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    if (input.files !== null) files = filesFromList(input.files);
    input.value = '';
  }
</script>

<div class="start">
  <header>
    <h1>Graph <em>Studio</em></h1>
    <p class="lede">Drop documents, code or a whole folder, or paste a long text. You get a graph you can explore, and you can export it in the format you need.</p>
  </header>

  <div class={["drop", over && "over"]} role="group" aria-label="Drop files or a folder here" ondragover={(e) => { e.preventDefault(); over = true; }} ondragleave={() => (over = false)} ondrop={drop}>
    <strong>{reading ? 'Reading the dropped items…' : 'Drop files or a folder here'}</strong>
    <span class="muted">Text, Markdown, PDF, Word (.docx) and source code</span>
    <div class="row">
      <button class="btn" type="button" onclick={() => fileInput.click()} disabled={busy}>Choose files</button>
      {#if platform.pickFolder}
        <button class="btn" type="button" onclick={chooseNative} disabled={busy || reading}>Choose a folder</button>
      {:else}
        <button class="btn" type="button" onclick={() => folderInput.click()} disabled={busy}>Choose a folder</button>
      {/if}
    </div>
    <input bind:this={fileInput} type="file" multiple hidden onchange={picked} />
    <input bind:this={folderInput} type="file" webkitdirectory hidden onchange={picked} />
  </div>

  {#if files.length > 0}
    <div class="picked">
      <span><strong>{files.length.toLocaleString('en-US')}</strong> file{files.length === 1 ? '' : 's'} picked, {size(totalSize)}</span>
      <button class="link" type="button" onclick={() => (files = [])} disabled={busy}>Clear</button>
    </div>
  {/if}

  {#if nativeNote}<p class="muted" role="note">{nativeNote}</p>{/if}
  {#if nativeError}<p class="error" role="alert">{nativeError}</p>{/if}

  <label class="paste">
    <span><strong>Or paste text</strong> <span class="muted">(an article, notes, a transcript)</span></span>
    <textarea bind:value={pasted} placeholder="Paste a long text here" disabled={busy}></textarea>
  </label>

  {#if error}<p class="error" role="alert">{error}</p>{/if}

  {#if busy}
    <div class="busy" role="status">
      <strong>{stageText}</strong>
      {#if progress && progress.total > 0}<progress value={progress.done} max={progress.total}></progress>{:else}<progress></progress>{/if}
      {#if progress?.path}<span class="muted path">{progress.path}</span>{/if}
      <div><button class="btn" type="button" onclick={oncancel}>Cancel</button></div>
    </div>
  {:else}
    <div class="actions">
      <button class="btn primary" type="button" disabled={!canBuild} onclick={() => onbuild(files, pasted)}>Build the graph</button>
      <button class="link" type="button" onclick={() => savedInput?.click()}>Open a saved graph</button>
      <input bind:this={savedInput} type="file" accept=".json,.zip,application/json,application/zip" hidden onchange={openSaved} />
      <span class="privacy">{platform.kind === 'desktop' ? 'Everything is read and built on this computer. Nothing is uploaded.' : 'Everything is read and built in this page. Nothing is uploaded.'}</span>
    </div>
  {/if}
</div>
