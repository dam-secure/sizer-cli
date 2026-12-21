/**
 * Allow-list (`--repos`) and skip-list (`--ignore-repos`) applied after
 * enumeration. Names are exact `owner/repo` or `project/repo` strings,
 * compared case-insensitively. Azure project names may contain spaces.
 */

import type { RepoListRow } from '../reporting/csv.js';

const FULL_NAME_RE = /^[^,/]+\/[^,/]+$/;

export function parseIgnoredRepos(raw: string | undefined): Set<string> {
  return parseRepoList(raw, '--ignore-repos');
}

export function parseRepoList(
  raw: string | undefined,
  flag: '--repos' | '--ignore-repos'
): Set<string> {
  if (!raw || raw.trim() === '') return new Set();

  const parts = raw.split(',');
  const repos = new Set<string>();
  for (const part of parts) {
    const repo = part.trim();
    if (!repo) {
      throw new Error(
        `${flag} contains an empty entry. Use comma-separated repository names, e.g. "acme/api,acme/web".`
      );
    }
    if (!FULL_NAME_RE.test(repo)) {
      throw new Error(
        `${flag} entries must be full repository names like "owner/repo" or "project/repo" (got "${repo}").`
      );
    }
    repos.add(normaliseRepoName(repo));
  }
  return repos;
}

export function selectListRows(
  rows: readonly RepoListRow[],
  includeRepos: Set<string>,
  ignoreRepos: Set<string>,
  options: { includeArchived: boolean; includeForks: boolean }
): RepoListRow[] {
  const known = new Set(rows.map((row) => normaliseRepoName(row.full_name)));
  assertExplicitReposVisible(includeRepos, known);
  assertReposNotIgnored(includeRepos, ignoreRepos);

  const selected: RepoListRow[] = [];
  for (const row of rows) {
    const name = normaliseRepoName(row.full_name);
    if (ignoreRepos.has(name)) continue;
    if (includeRepos.size > 0) {
      if (!includeRepos.has(name)) continue;
      // The caller named this repo. Size it even when the default
      // rules would skip an archived, fork, or empty repository.
      selected.push(row.included ? row : { ...row, included: true });
      continue;
    }
    if (!options.includeArchived && row.is_archived) continue;
    if (!options.includeForks && row.is_fork) continue;
    selected.push(row);
  }
  return selected;
}

export function assertExplicitReposVisible(
  includeRepos: Set<string>,
  knownNames: Set<string>
): void {
  if (includeRepos.size === 0) return;
  const missing = [...includeRepos].filter((name) => !knownNames.has(name)).sort();
  if (missing.length === 0) return;
  throw new Error(
    `--repos not found: ${missing.join(', ')}. Check the repository name, --scope, and that the token can see the repository.`
  );
}

export function assertReposNotIgnored(
  includeRepos: Set<string>,
  ignoreRepos: Set<string>
): void {
  const overlap = [...includeRepos].filter((name) => ignoreRepos.has(name)).sort();
  if (overlap.length === 0) return;
  throw new Error(
    `--repos and --ignore-repos both list ${overlap.join(', ')}. Remove the name from one of them.`
  );
}

export function normaliseRepoName(name: string): string {
  return name.toLowerCase();
}
