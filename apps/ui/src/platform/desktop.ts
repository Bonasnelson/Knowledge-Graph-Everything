import { invoke } from '@tauri-apps/api/core';
import type { Platform } from './types.js';

interface Listing {
  root_name: string;
  files: { path: string; size: number }[];
  truncated: boolean;
  ignored_folders: number;
}
const say = (e: unknown): never => {
  throw new Error(typeof e === 'string' ? e : e instanceof Error ? e.message : 'The app could not do that.');
};

export const desktopPlatform: Platform = {
  kind: 'desktop',
  async pickFolder() {
    const listing = await invoke<Listing | null>('pick_folder').catch(say);
    if (listing === null) return null;
    return { files: listing.files.map((f) => ({ path: f.path, size: f.size })), truncated: listing.truncated, ignoredFolders: listing.ignored_folders };
  },
  keychain: {
    has: () => invoke<boolean>('key_status').catch(say),
    save: (key) => invoke<void>('key_save', { key }).catch(say),
    clear: () => invoke<void>('key_clear').catch(say),
  },
  saveExport: (file, mode) =>
    // The zip goes as the raw body; the name and mode ride in headers (the name percent-encoded).
    invoke<string | null>('save_export', file.bytes, { headers: { 'x-name': encodeURIComponent(mode === 'folder' ? file.name.replace(/\.zip$/i, '') : file.name), 'x-mode': mode } }).catch(say),
};
