import type { ExportFile, PickedFile } from '../backend/types.js';

/** What the desktop app can do that a browser cannot. The web app has none of the optional parts. */
export interface FolderPick {
  files: PickedFile[];
  /** The folder held more files than the app lists. */
  truncated: boolean;
  /** How many folders (dependencies, build output, version control) were left out. */
  ignoredFolders: number;
}
export interface Platform {
  kind: 'web' | 'desktop';
  /** Choose a folder in a native dialog; null when the person cancels. */
  pickFolder?(): Promise<FolderPick | null>;
  /** The model key, kept by the app and never shown to the page again. */
  keychain?: { has(): Promise<boolean>; save(key: string): Promise<void>; clear(): Promise<void> };
  /** Save an export; the answer is where it went, or null when the person cancels. */
  saveExport?(file: ExportFile, mode: 'folder' | 'zip'): Promise<string | null>;
}
