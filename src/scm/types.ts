/**
 * Provider-agnostic types for the repo-enumeration layer.
 *
 * Provider differences live ENTIRELY in this layer; everything downstream
 * (clone, analyse, CSV) consumes `RepoListing[]` and is identical across
 * GitHub / GitLab / Bitbucket / Azure.
 */

import type {
  PullRequestNode,
  PullRequestStats,
} from '../analyse/pullRequests.js';

/**
 * The minimal per-repo metadata the rest of the pipeline depends on. Anything
 * provider-specific (e.g., GitHub's `pushed_at` granularity, GitLab's `default_branch`
 * shape) is normalised by the enumerator before this struct is returned.
 */
export interface RepoListing {
  /** Canonical name used as display + CSV identity, e.g. `"acme/api"`. */
  fullName: string;
  /**
   * HTTPS clone URL with PAT credentials already injected, ready for
   * `git clone`. Format: `https://x-access-token:<token>@<host>/<path>.git`.
   *
   * **MUST NEVER BE LOGGED.** The preflight log redactor scrubs the token,
   * but defence in depth: callers should treat this as a secret.
   */
  cloneUrl: string;
  /** Default branch name (e.g. `"main"`). Empty string for empty repos. */
  defaultBranch: string;
  /** Provider-reported size in KB (informational; used for the list CSV). */
  sizeKb: number;
  /** ISO 8601 of last push to default branch (empty for empty repos). */
  pushedAt: string;
  isArchived: boolean;
  isFork: boolean;
  /** True when the provider reports no default branch / zero commits. */
  isEmpty: boolean;
}

/**
 * Scope to enumerate. v1 only implements GitHub; the other variants are
 * placeholders so the interface is part of the codebase from day 1 (and
 * callers don't have to be retro-fitted when GitLab/Bitbucket/Azure land).
 */
export type ScmProviderId = 'github' | 'gitlab' | 'bitbucket' | 'azure';

export type ScmScope =
  | { provider: 'github'; type: 'all' }
  | { provider: 'github'; type: 'owner'; owner: string }
  | { provider: 'gitlab'; group: string }
  | { provider: 'bitbucket'; workspace: string }
  | { provider: 'azure'; organization: string; project?: string };

export interface GitHubCredentials {
  provider: 'github';
  token: string;
}

export interface AzureCredentials {
  provider: 'azure';
  token: string;
  organization: string;
}

export interface GitLabCredentials {
  provider: 'gitlab';
  token: string;
}

export interface BitbucketCredentials {
  provider: 'bitbucket';
  token: string;
}

export type ScmCredentials =
  | GitHubCredentials
  | AzureCredentials
  | GitLabCredentials
  | BitbucketCredentials;

export interface ScmAuthCheckResult {
  provider: ScmProviderId;
  /** GitHub login, when the provider can report one. */
  login?: string;
  /** Azure DevOps organization, when the provider uses one. */
  organization?: string;
  /** Azure DevOps project names visible to the token. */
  projects?: string[];
  /** Repo count in the first Azure project, when Code Read succeeds. */
  sampleRepositoryCount?: number;
}

export interface ScmSession {
  credentials: ScmCredentials;
  enumerator: ScmEnumerator;
}

export interface EnumerateOptions {
  /**
   * When true, archived repos are still enumerated; the `included=` column
   * default is the caller's concern (see {@link defaultIncluded}).
   */
  includeArchived: boolean;
  /** When true, fork repos are still enumerated. */
  includeForks: boolean;
}

export interface ScmEnumerator {
  /**
   * List all repos in the given scope, applying provider-specific pagination.
   * Implementations MUST throw a friendly Error on auth/scope failures (the
   * CLI maps those to user-facing messages in `commands/list.ts`).
   */
  enumerate(scope: ScmScope, opts: EnumerateOptions): Promise<RepoListing[]>;

  /**
   * Optional: fetch aggregated pull-request sizing facts for one repo.
   * GitHub implements this; other providers leave it undefined in v1.
   */
  fetchPullRequestStats?(
    fullName: string,
    opts?: { now?: Date }
  ): Promise<PullRequestStats>;

  /**
   * Optional: prove pull-request read access with a single PR, before cloning.
   * GitHub implements this so sizing does not download PR history twice.
   */
  probePullRequestAccess?(fullName: string): Promise<void>;

  /**
   * Optional: list PRs in the author-report window (last 6 months).
   * GitHub implements this; other providers leave it undefined in v1.
   */
  listPullRequests?(
    fullName: string,
    opts?: { now?: Date }
  ): Promise<PullRequestNode[]>;

  /**
   * Optional: prove the credentials can reach the provider.
   * Phase 1 uses this for `--check-auth`.
   */
  checkAuth?(): Promise<ScmAuthCheckResult>;
}

export function isPullRequestCapable(
  enumerator: ScmEnumerator
): enumerator is ScmEnumerator & {
  fetchPullRequestStats: NonNullable<ScmEnumerator['fetchPullRequestStats']>;
} {
  return typeof enumerator.fetchPullRequestStats === 'function';
}

export function isPullRequestListCapable(
  enumerator: ScmEnumerator
): enumerator is ScmEnumerator & {
  listPullRequests: NonNullable<ScmEnumerator['listPullRequests']>;
} {
  return typeof enumerator.listPullRequests === 'function';
}

/**
 * Decision D-B (locked in the plan): `included=true` for active non-archived
 * non-fork non-empty repos; `false` for archived/fork/empty by default.
 *
 * `--list-only` exposes this default in the inspection CSV; the sizing path
 * uses it directly before optional interactive deselection.
 */
export function defaultIncluded(repo: RepoListing): boolean {
  if (repo.isArchived) return false;
  if (repo.isFork) return false;
  if (repo.isEmpty) return false;
  return true;
}
