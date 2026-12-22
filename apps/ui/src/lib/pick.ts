import type { PickedFile } from '../backend/types.js';

// From the browser's file inputs and drag-and-drop to the list the engine reads. A dropped folder has to be
// walked entry by entry; the cap stops a huge drop from freezing the page before the engine's own limits apply.

const WALK_CAP = 5000;

export function filesFromList(list: FileList | File[]): PickedFile[] {
  return [...list].map((f) => ({ path: f.webkitRelativePath !== '' ? f.webkitRelativePath : f.name, size: f.size, blob: f }));
}

interface Entry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath: string;
  file?(ok: (f: File) => void, fail: (e: unknown) => void): void;
  createReader?(): { readEntries(ok: (e: Entry[]) => void, fail: (e: unknown) => void): void };
}

async function walk(entry: Entry, out: PickedFile[]): Promise<void> {
  if (out.length >= WALK_CAP) return;
  if (entry.isFile && entry.file !== undefined) {
    const file = await new Promise<File>((ok, fail) => entry.file!(ok, fail));
    out.push({ path: entry.fullPath.replace(/^\/+/, ''), size: file.size, blob: file });
  } else if (entry.isDirectory && entry.createReader !== undefined) {
    const reader = entry.createReader();
    // readEntries returns the folder in batches; an empty batch means the end.
    for (;;) {
      const batch = await new Promise<Entry[]>((ok, fail) => reader.readEntries(ok, fail));
      if (batch.length === 0) break;
      for (const child of batch) await walk(child, out);
    }
  }
}

export async function filesFromDrop(transfer: DataTransfer): Promise<PickedFile[]> {
  const entries: Entry[] = [];
  for (const item of [...transfer.items]) {
    const entry = (item as unknown as { webkitGetAsEntry?: () => Entry | null }).webkitGetAsEntry?.();
    if (entry) entries.push(entry);
  }
  if (entries.length === 0) return filesFromList(transfer.files);
  const out: PickedFile[] = [];
  for (const entry of entries) await walk(entry, out);
  return out;
}

/** A name for the graph: the picked folder, else the one file's name, else the fallback. */
export function projectNameFrom(files: readonly PickedFile[], fallback: string): string {
  const roots = new Set(files.map((f) => f.path.replace(/\\/g, '/').split('/')[0]!));
  const parts = files[0]?.path.replace(/\\/g, '/').split('/') ?? [];
  if (files.length > 0 && roots.size === 1 && parts.length > 1) return parts[0]!;
  if (files.length === 1) return parts[parts.length - 1]!.replace(/\.[^.]+$/, '');
  return fallback;
}
