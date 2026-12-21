/** Resolve auth and install the process-wide token redactor before work starts. */

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const ENV_TOKEN = 'GHPAT';
export const ENV_AZURE_PAT = 'AZURE_DEVOPS_PAT';
export const ENV_AZURE_ORG = 'AZURE_DEVOPS_ORG';
/** Gitignored file in the working directory. Docker reads it with --env-file. */
export const SIZER_ENV_FILENAME = '.sizer.env';

const SIZER_ENV_KEYS = [ENV_TOKEN, ENV_AZURE_PAT, ENV_AZURE_ORG] as const;

export class PreflightError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PreflightError';
  }
}

export interface PreflightResult {
  /** GitHub PAT when one was resolved. Azure credentials stay in the environment. */
  token?: string;
}

export interface PreflightOptions {
  /** PAT supplied via `--token` flag (highest precedence). */
  tokenFlag?: string;
  /** Test override — replaces process.env. */
  env?: NodeJS.ProcessEnv;
  /**
   * Where to read `GHPAT` from when the environment does not already have it.
   * Production uses `.sizer.env` in the working directory. Tests pass a path
   * or `null` to skip the lookup. Docker does not use this; it injects
   * `GHPAT` via `--env-file`.
   */
  envFile?: string | null;
  /** Test override — invoked instead of `git --version`. */
  checkGit?: () => Promise<void>;
}

export async function preflight(
  options: PreflightOptions = {}
): Promise<PreflightResult> {
  const env = options.env ?? process.env;
  // A caller that supplies `env` owns that object (tests). Only the real
  // process environment picks up `.sizer.env` from the working directory.
  const envFile =
    options.envFile !== undefined
      ? options.envFile
      : options.env
        ? null
        : join(process.cwd(), SIZER_ENV_FILENAME);
  await loadSizerEnv(env, envFile);

  installLogRedactor();
  await ensureGitAvailable(options.checkGit);

  const token = options.tokenFlag || env[ENV_TOKEN] || undefined;
  return token ? { token } : {};
}

/**
 * Fill known sizer keys from `.sizer.env` when they are not already set.
 * `--token` and an existing environment variable both win.
 * A missing file is ignored.
 */
export async function loadSizerEnv(
  env: NodeJS.ProcessEnv,
  envFile?: string | null
): Promise<void> {
  const path =
    envFile === undefined ? join(process.cwd(), SIZER_ENV_FILENAME) : envFile;
  if (!path) return;

  let content: string;
  try {
    content = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new PreflightError(
      `Could not read ${path}.\n` +
        `Underlying error: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const parsed = parseSizerEnvVars(content);
  for (const key of SIZER_ENV_KEYS) {
    if (env[key]) continue;
    const value = parsed[key];
    if (value) env[key] = value;
  }
}

/**
 * Pull known keys out of a small env file. Other lines are ignored.
 * `GHPAT=...` is the form Docker's `--env-file` accepts. `export GHPAT=...`
 * is accepted here for a local run, but Docker rejects that line.
 */
export function parseSizerEnvVars(
  content: string
): Partial<Record<(typeof SIZER_ENV_KEYS)[number], string>> {
  const parsed: Partial<Record<(typeof SIZER_ENV_KEYS)[number], string>> = {};
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(
      /^(?:export\s+)?(GHPAT|AZURE_DEVOPS_PAT|AZURE_DEVOPS_ORG)\s*=\s*(.*)$/
    );
    if (!match) continue;
    const key = match[1] as (typeof SIZER_ENV_KEYS)[number];
    const value = unquoteEnvValue(match[2].trim());
    if (value.length > 0) parsed[key] = value;
  }
  return parsed;
}

/**
 * Pull `GHPAT` out of a small env file. Other lines are ignored.
 * Kept for callers that only need the GitHub token.
 */
export function parseSizerEnv(content: string): string | undefined {
  return parseSizerEnvVars(content)[ENV_TOKEN];
}

function unquoteEnvValue(value: string): string {
  if (value.length >= 2) {
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.endsWith(quote)) {
      return value.slice(1, -1);
    }
  }
  return value;
}

export function resolveToken(
  tokenFlag: string | undefined,
  env: NodeJS.ProcessEnv
): string {
  if (tokenFlag && tokenFlag.length > 0) return tokenFlag;
  const fromEnv = env[ENV_TOKEN];
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  throw new PreflightError(
    `Missing GitHub PAT. Pass --token <pat>, set ${ENV_TOKEN}, or add ${ENV_TOKEN}=<pat> to ${SIZER_ENV_FILENAME}.\n` +
      `Docker: docker run --env-file ${SIZER_ENV_FILENAME} ...  (do not prefix the line with export).\n` +
      `\n` +
      `To create a fine-grained PAT:\n` +
      `  1. https://github.com/settings/personal-access-tokens/new\n` +
      `  2. Repository access: All repositories (or select the target org's repos)\n` +
      `  3. Permissions ▸ Repository ▸ Metadata: Read-only (auto-included)\n` +
      `  4. Permissions ▸ Repository ▸ Contents: Read-only\n` +
      `  5. Permissions ▸ Repository ▸ Pull requests: Read-only\n` +
      `  6. Generate, copy, and put ${ENV_TOKEN}=<pat> in ${SIZER_ENV_FILENAME}.`
  );
}

async function ensureGitAvailable(
  override: PreflightOptions['checkGit']
): Promise<void> {
  if (override) return override();
  try {
    await execFileAsync('git', ['--version']);
  } catch (err) {
    throw new PreflightError(
      `Could not run "git --version". The Docker image should include git.\n` +
        `Underlying error: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

// ---------------------------------------------------------------------------
// Log redactor
// ---------------------------------------------------------------------------

let redactorInstalled = false;

/**
 * Pattern that matches the credential portion of an HTTPS clone URL we
 * inject — i.e., `x-access-token:<token>@`. Replacing this with
 * `x-access-token:***@` neutralises any leak.
 *
 * Exported so the SCM tests can pin the format the redactor relies on.
 */
export const REDACT_PATTERN = /x-access-token:[^@\s'"`]+@/g;

/**
 * Azure DevOps clone URLs carry the PAT as the HTTP password:
 * `https://:<pat>@dev.azure.com/...` or `https://pat:<pat>@dev.azure.com/...`.
 */
export const AZURE_REDACT_PATTERN =
  /(https:\/\/[^\/:@\s'"`]*:)[^@\s'"`]+@(dev\.azure\.com)/gi;

export function redactString(input: string): string {
  return input
    .replace(REDACT_PATTERN, 'x-access-token:***@')
    .replace(AZURE_REDACT_PATTERN, '$1***@$2');
}

/**
 * Wrap `process.stdout.write` and `process.stderr.write` so any string passing
 * through is scrubbed. Idempotent: subsequent calls are no-ops. Tests can
 * call `__resetRedactor()` to undo the wrapping.
 */
export function installLogRedactor(): void {
  if (redactorInstalled) return;
  redactorInstalled = true;

  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write.bind(stream) as typeof stream.write;
    // We cast through `unknown` because the union type of write's overloads
    // is awkward to express here; runtime semantics are unchanged.
    (stream.write as unknown as (chunk: unknown, ...args: unknown[]) => boolean) = (
      chunk: unknown,
      ...args: unknown[]
    ): boolean => {
      let scrubbed: unknown = chunk;
      if (typeof chunk === 'string') {
        scrubbed = redactString(chunk);
      } else if (Buffer.isBuffer(chunk)) {
        const asStr = chunk.toString('utf8');
        const replaced = redactString(asStr);
        scrubbed = replaced === asStr ? chunk : Buffer.from(replaced, 'utf8');
      }
      return (original as (...a: unknown[]) => boolean)(scrubbed, ...args);
    };
  }
}

/** Test-only: undo the redactor wrapping. Not exported from index. */
export function __resetRedactor(): void {
  redactorInstalled = false;
}
