import { describe, expect, it } from 'vitest';
import { evidenceSnippet, redact, safePrint } from '../src/redact.js';

// Secret-shaped values are built at run time so no secret literal sits in the repository.
const aws = 'AKIA' + 'IOSFODNN7EXAMPLE';
const gh = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
const sk = 'sk-' + 'x'.repeat(30);
const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTYifQ', 'abcDEF123_-xyz'].join('.');
const pem = '-----BEGIN ' + 'RSA PRIVATE KEY-----';

describe('redact', () => {
  it.each([
    ['aws key', `const k = "${aws}";`, aws],
    ['github token', `token=${gh}`, gh],
    ['sk key', `key: ${sk}`, sk],
    ['jwt', `Bearer ${jwt}`, jwt],
    ['pem header', pem, pem],
    ['url credentials', 'git+https://bob:hunter22@github.com/x/y.git', 'hunter22'],
    ['password assignment', 'password = "correct-horse-battery"', 'correct-horse-battery'],
  ])('removes %s', (_name, text, secret) => {
    const out = redact(text);
    expect(out).not.toContain(secret);
    expect(out).toContain('[redacted]');
  });

  it('leaves ordinary code alone', () => {
    const text = 'import { UserService } from "./user-service";';
    expect(redact(text)).toBe(text);
  });
});

describe('evidenceSnippet', () => {
  it('trims, redacts and limits to 200 characters', () => {
    const long = `  const a = "${aws}"; ` + 'x'.repeat(500);
    const out = evidenceSnippet(long);
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out).not.toContain(aws);
    expect(out.startsWith('const a')).toBe(true);
  });
});

describe('safePrint', () => {
  it('strips terminal control characters', () => {
    expect(safePrint('a\u001b[31mred\u001b]0;title\u0007b\u0000c')).toBe('a[31mred]0;titlebc');
  });
});
