import picomatch from 'picomatch';
import { describe, expect, it } from 'vitest';
import { SECRET_DENY_GLOBS } from '../src/config.js';
import { isSecretPath } from '../src/core/secret-paths.js';

describe('isSecretPath', () => {
  it('agrees with the CLI deny-list globs', () => {
    const globs = picomatch([...SECRET_DENY_GLOBS], { dot: true, nocase: true });
    const paths = [
      '.env', 'app/.env', '.env.local', 'a/b/.env.production', '.env.example', 'environment.md', 'envelope.txt',
      'key.pem', 'a/server.PEM', 'tls.key', 'keys.txt', 'cert.p12', 'cert.pfx', 'id_rsa', 'a/id_rsa.pub', 'id_ed25519', 'my_id_rsa',
      'secrets/a.txt', 'a/secrets/b/c.md', 'secrets.md', 'mysecrets/a.txt', '.npmrc', 'web/.netrc', 'credentials', 'aws/credentials.json', 'notes/credentials-guide.md',
      'README.md', 'src/a.ts', 'papers/a.pdf',
    ];
    for (const p of paths) expect(isSecretPath(p), p).toBe(globs(p));
  });
  it('ignores case and backslashes', () => {
    expect(isSecretPath('A\\.ENV')).toBe(true);
    expect(isSecretPath('A\\SECRETS\\x.txt')).toBe(true);
  });
});
