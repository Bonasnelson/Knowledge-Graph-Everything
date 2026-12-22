// Defaults and limits. Repo config may only ADD excludes; it can never remove the secret deny-list.

export const SECRET_DENY_GLOBS: readonly string[] = [
  '**/.env',
  '**/.env.*',
  '**/*.pem',
  '**/*.key',
  '**/*.p12',
  '**/*.pfx',
  '**/id_rsa*',
  '**/id_ed25519*',
  '**/secrets/**',
  '**/.npmrc',
  '**/.netrc',
  '**/credentials*',
];

export const DEFAULT_EXCLUDES: readonly string[] = [
  '**/node_modules/**',
  '**/.git/**',
  '**/dist/**',
  '**/build/**',
  '**/coverage/**',
  '**/.kg/**',
];

export const DEFAULT_LIMITS = {
  maxFileBytes: 1_000_000,
  maxLineLength: 10_000,
  maxFiles: 20_000,
  maxEvidenceChars: 200,
} as const;

export interface Limits {
  maxFileBytes: number;
  maxLineLength: number;
  maxFiles: number;
  maxEvidenceChars: number;
}

export interface KgConfig {
  root: string;
  /** Extra exclude globs from repo config; merged on top of the defaults and deny-list. */
  exclude: string[];
  limits: Limits;
}

export interface UserConfig {
  exclude?: unknown;
  limits?: { maxFileBytes?: unknown; maxFiles?: unknown };
  /** Architecture layer rules. Not used by the build; `kg analyze layers` parses and checks them. */
  layers?: unknown;
}

function positiveInt(v: unknown, fallback: number, ceiling: number): number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? Math.min(v, ceiling) : fallback;
}

/** Merge untrusted user config into defaults. Limits may be lowered but never raised past the defaults. */
export function resolveConfig(root: string, user: UserConfig = {}): KgConfig {
  const extra = Array.isArray(user.exclude) ? user.exclude.filter((g): g is string => typeof g === 'string') : [];
  return {
    root,
    exclude: [...new Set([...SECRET_DENY_GLOBS, ...DEFAULT_EXCLUDES, ...extra])],
    limits: {
      maxFileBytes: positiveInt(user.limits?.maxFileBytes, DEFAULT_LIMITS.maxFileBytes, DEFAULT_LIMITS.maxFileBytes),
      maxLineLength: DEFAULT_LIMITS.maxLineLength,
      maxFiles: positiveInt(user.limits?.maxFiles, DEFAULT_LIMITS.maxFiles, DEFAULT_LIMITS.maxFiles),
      maxEvidenceChars: DEFAULT_LIMITS.maxEvidenceChars,
    },
  };
}
