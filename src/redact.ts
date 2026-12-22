// One redactor applied at the store boundary so no extractor can bypass it.

const PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*-----/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g,
];
// A whole key block, header to footer. `redact` hides the header only; text sent to a third party must lose the body too.
const PEM_BLOCK = /-----BEGIN [A-Z ]*-----[\s\S]{0,20000}?-----END [A-Z ]*-----/g;
// scheme://user:password@host  -> keep the scheme and host, drop the credentials
const URL_USERINFO = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi;
// password = "value", api_key: 'value', token=value
const ASSIGNMENT = /\b((?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)\w*\s*[:=]\s*)(["']?)[^\s"',;]{4,}\2/gi;

export function redact(text: string): string {
  let out = text;
  for (const p of PATTERNS) out = out.replace(p, '[redacted]');
  out = out.replace(URL_USERINFO, '$1[redacted]@');
  out = out.replace(ASSIGNMENT, '$1[redacted]');
  return out;
}

/** Blank out anything `redact` would hide, keeping the length and every line break (line numbers must not move), so text mining never sees a secret. */
export function maskSecrets(text: string): string {
  const blank = (m: string): string => m.replace(/[^\r\n]/g, ' ');
  let out = text.replace(PEM_BLOCK, blank);
  for (const p of PATTERNS) out = out.replace(p, blank);
  return out.replace(URL_USERINFO, blank).replace(ASSIGNMENT, blank);
}

export const MAX_EVIDENCE = 200;

/** Bounded, redacted source text kept as evidence on entities and relationships. */
export function evidenceSnippet(line: string): string {
  const clean = redact(line.trim());
  return clean.length > MAX_EVIDENCE ? clean.slice(0, MAX_EVIDENCE - 1) + '…' : clean;
}

/** Strip control characters from untrusted text before printing it to a terminal. */
export function safePrint(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}
