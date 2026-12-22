// Files that usually hold credentials. The same list as SECRET_DENY_GLOBS in config.ts (a test keeps them in
// step), written without a glob library so the page can use it. Names are compared ignoring case, because
// Windows and macOS treat `.ENV` and `.env` as one file.

const SECRET_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx'];
const SECRET_NAMES = ['.env', '.npmrc', '.netrc'];
const SECRET_NAME_PREFIXES = ['.env.', 'id_rsa', 'id_ed25519', 'credentials'];

/** True when a path (with `/` or `\` separators) names a file that should never be read into a graph. */
export function isSecretPath(path: string): boolean {
  const parts = path.toLowerCase().split(/[\\/]+/).filter((p) => p !== '');
  const name = parts[parts.length - 1] ?? '';
  if (parts.slice(0, -1).includes('secrets')) return true;
  return SECRET_NAMES.includes(name) || SECRET_NAME_PREFIXES.some((p) => name.startsWith(p)) || SECRET_EXTENSIONS.some((e) => name.endsWith(e));
}
