import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { UserConfig } from './config.js';

export const CONFIG_FILE = 'kg.config.json';
const MAX_CONFIG_BYTES = 64 * 1024;

/**
 * Read `<root>/kg.config.json` if it exists. The file comes from the scanned repository, so it is untrusted:
 * it must be a plain file, small, and a JSON object. `resolveConfig` then bounds every value.
 */
export async function loadConfigFile(root: string): Promise<UserConfig> {
  const path = join(root, CONFIG_FILE);
  let info;
  try {
    info = await lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  if (!info.isFile()) throw new Error(`${CONFIG_FILE} must be a regular file.`);
  if (info.size > MAX_CONFIG_BYTES) throw new Error(`${CONFIG_FILE} is larger than ${MAX_CONFIG_BYTES} bytes.`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new Error(`${CONFIG_FILE} is not valid JSON.`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${CONFIG_FILE} must contain a JSON object.`);
  }
  const { exclude, limits, layers } = parsed as Record<string, unknown>;
  const lim = limits !== null && typeof limits === 'object' && !Array.isArray(limits) ? (limits as Record<string, unknown>) : {};
  return { exclude, limits: { maxFileBytes: lim.maxFileBytes, maxFiles: lim.maxFiles }, layers };
}
