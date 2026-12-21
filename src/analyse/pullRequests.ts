/**
 * Pull-request sizing facts derived from GitHub PR metadata.
 *
 * Aggregation is pure so unit tests can pin window math without Octokit.
 * Fetching lives on {@link GitHubEnumerator.fetchPullRequestStats}.
 *
 * Window semantics: a PR counts in a window when its `createdAt` is on or
 * after (now - window). Month windows use 30-day months (90 / 365 / 730 days
 * for 3m / 12m / 24m).
 */

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type PullRequestState = 'OPEN' | 'CLOSED' | 'MERGED';

/** Minimal PR node shape from the GitHub GraphQL `pullRequests` connection. */
export interface PullRequestNode {
  number: number;
  state: PullRequestState;
  createdAt: string;
  authorLogin: string | null;
  additions: number;
  deletions: number;
}

export interface PullRequestStats {
  /** ISO timestamp of the most recently created PR, or empty. */
  lastPrAt: string;
  prsLast1w: number;
  prsLast4w: number;
  prsLast3m: number;
  prsLast12m: number;
  prsLast24m: number;
  prAuthorsLast1w: number;
  prAuthorsLast4w: number;
  prAuthorsLast3m: number;
  prAuthorsLast12m: number;
  prAuthorsLast24m: number;
  /**
   * Mean (additions + deletions) of PRs created in the last 4 weeks.
   * Deletions are not subtracted: 1000 added and 1000 removed is a 2000-line PR.
   * 0 when the repo has no PRs in that window.
   */
  avgPrSizeLast4w: number;
  /**
   * Median (additions + deletions) of PRs created in the last 4 weeks.
   * Even counts use the mean of the two middle sizes, rounded.
   * 0 when the repo has no PRs in that window.
   */
  medianPrSizeLast4w: number;
}

/** Placeholder for errored rows that never reached a successful PR fetch. */
export const UNAVAILABLE_PR_STATS: PullRequestStats = Object.freeze({
  lastPrAt: '',
  prsLast1w: -1,
  prsLast4w: -1,
  prsLast3m: -1,
  prsLast12m: -1,
  prsLast24m: -1,
  prAuthorsLast1w: -1,
  prAuthorsLast4w: -1,
  prAuthorsLast3m: -1,
  prAuthorsLast12m: -1,
  prAuthorsLast24m: -1,
  avgPrSizeLast4w: -1,
  medianPrSizeLast4w: -1,
});

export const EMPTY_PR_STATS: PullRequestStats = Object.freeze({
  lastPrAt: '',
  prsLast1w: 0,
  prsLast4w: 0,
  prsLast3m: 0,
  prsLast12m: 0,
  prsLast24m: 0,
  prAuthorsLast1w: 0,
  prAuthorsLast4w: 0,
  prAuthorsLast3m: 0,
  prAuthorsLast12m: 0,
  prAuthorsLast24m: 0,
  avgPrSizeLast4w: 0,
  medianPrSizeLast4w: 0,
});

export interface AggregatePullRequestsOptions {
  now?: Date;
  /**
   * When false, count windows still compute but size fields are `-1`.
   * Azure DevOps does not provide additions/deletions on pull requests.
   */
  sizeAvailable?: boolean;
}

/**
 * Thrown when PR metadata cannot be loaded. Callers should surface this as a
 * hard failure — missing Pull requests: Read (or equivalent) must not soft-fail.
 */
export class PullRequestFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PullRequestFetchError';
  }
}

export function aggregatePullRequests(
  nodes: readonly PullRequestNode[],
  options: AggregatePullRequestsOptions = {}
): PullRequestStats {
  const sizeAvailable = options.sizeAvailable !== false;

  if (nodes.length === 0) {
    return sizeAvailable
      ? { ...EMPTY_PR_STATS }
      : { ...EMPTY_PR_STATS, avgPrSizeLast4w: -1, medianPrSizeLast4w: -1 };
  }

  const nowMs = (options.now ?? new Date()).getTime();
  const cutoff1w = nowMs - 7 * MS_PER_DAY;
  const cutoff4w = nowMs - 28 * MS_PER_DAY;
  const cutoff3m = nowMs - 90 * MS_PER_DAY;
  const cutoff12m = nowMs - 365 * MS_PER_DAY;
  const cutoff24m = nowMs - 730 * MS_PER_DAY;

  let lastPrAt = '';
  let lastPrMs = Number.NEGATIVE_INFINITY;

  let prsLast1w = 0;
  let prsLast4w = 0;
  let prsLast3m = 0;
  let prsLast12m = 0;
  let prsLast24m = 0;
  let churnLast4w = 0;
  const sizesLast4w: number[] = [];
  const authors1w = new Set<string>();
  const authors4w = new Set<string>();
  const authors3m = new Set<string>();
  const authors12m = new Set<string>();
  const authors24m = new Set<string>();

  for (const pr of nodes) {
    const createdMs = Date.parse(pr.createdAt);
    if (!Number.isNaN(createdMs) && createdMs >= lastPrMs) {
      lastPrMs = createdMs;
      lastPrAt = pr.createdAt;
    }

    if (Number.isNaN(createdMs)) continue;

    if (createdMs >= cutoff24m) {
      prsLast24m += 1;
      if (pr.authorLogin) authors24m.add(pr.authorLogin);
    }
    if (createdMs >= cutoff12m) {
      prsLast12m += 1;
      if (pr.authorLogin) authors12m.add(pr.authorLogin);
    }
    if (createdMs >= cutoff3m) {
      prsLast3m += 1;
      if (pr.authorLogin) authors3m.add(pr.authorLogin);
    }
    if (createdMs >= cutoff4w) {
      prsLast4w += 1;
      const size = pr.additions + pr.deletions;
      churnLast4w += size;
      sizesLast4w.push(size);
      if (pr.authorLogin) authors4w.add(pr.authorLogin);
    }
    if (createdMs >= cutoff1w) {
      prsLast1w += 1;
      if (pr.authorLogin) authors1w.add(pr.authorLogin);
    }
  }

  return {
    lastPrAt,
    prsLast1w,
    prsLast4w,
    prsLast3m,
    prsLast12m,
    prsLast24m,
    prAuthorsLast1w: authors1w.size,
    prAuthorsLast4w: authors4w.size,
    prAuthorsLast3m: authors3m.size,
    prAuthorsLast12m: authors12m.size,
    prAuthorsLast24m: authors24m.size,
    avgPrSizeLast4w: sizeAvailable
      ? prsLast4w === 0
        ? 0
        : Math.round(churnLast4w / prsLast4w)
      : -1,
    medianPrSizeLast4w: sizeAvailable ? median(sizesLast4w) : -1,
  };
}

/** Median of a non-empty set. Even counts average the two middle values. */
function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/** Per-author PR activity over 1w / 1m / 3m / 6m (30-day months). */
export interface AuthorPullRequestStats {
  author: string;
  prsLast1w: number;
  prsLast1m: number;
  prsLast3m: number;
  prsLast6m: number;
  /** Mean additions per PR in the 6m window. */
  avgPrAdditions: number;
  /** Mean deletions per PR in the 6m window. */
  avgPrDeletions: number;
  /** Mean (additions + deletions) per PR in the 6m window. */
  avgPrSize: number;
  totalAdditions: number;
  totalDeletions: number;
  /** Net lines over the 6m window: totalAdditions − totalDeletions. */
  totalLines: number;
  /**
   * Line churn in that window: mean (additions + deletions) of PRs in the
   * same window × PR count (= sum of additions + deletions).
   */
  volume1w: number;
  volume1m: number;
  volume3m: number;
  volume6m: number;
}

/**
 * Aggregate PR nodes by author for the `--authors` report.
 * Only authors with ≥1 PR in the last 6 months are returned.
 * Avg size / totals are computed from that 6m set; each volume column uses
 * the average PR size from the same window as its PR count.
 *
 * Works from a dumped PR graph (`--input`) as well as a live fetch — windows
 * are derived from each PR's `createdAt`.
 */
export function aggregateAuthors(
  nodes: readonly PullRequestNode[],
  options: AggregatePullRequestsOptions = {}
): AuthorPullRequestStats[] {
  const nowMs = (options.now ?? new Date()).getTime();
  const cutoff1w = nowMs - 7 * MS_PER_DAY;
  const cutoff1m = nowMs - 30 * MS_PER_DAY;
  const cutoff3m = nowMs - 90 * MS_PER_DAY;
  const cutoff6m = nowMs - 180 * MS_PER_DAY;

  type Acc = {
    prs1w: number;
    prs1m: number;
    prs3m: number;
    prs6m: number;
    additions: number;
    deletions: number;
    churn1w: number;
    churn1m: number;
    churn3m: number;
    churn6m: number;
  };
  const byAuthor = new Map<string, Acc>();

  for (const pr of nodes) {
    const createdMs = Date.parse(pr.createdAt);
    if (Number.isNaN(createdMs) || createdMs < cutoff6m) continue;

    const author = pr.authorLogin?.trim() ? pr.authorLogin : '(unknown)';
    let acc = byAuthor.get(author);
    if (!acc) {
      acc = {
        prs1w: 0,
        prs1m: 0,
        prs3m: 0,
        prs6m: 0,
        additions: 0,
        deletions: 0,
        churn1w: 0,
        churn1m: 0,
        churn3m: 0,
        churn6m: 0,
      };
      byAuthor.set(author, acc);
    }

    const churn = pr.additions + pr.deletions;
    acc.prs6m += 1;
    acc.additions += pr.additions;
    acc.deletions += pr.deletions;
    acc.churn6m += churn;
    if (createdMs >= cutoff3m) {
      acc.prs3m += 1;
      acc.churn3m += churn;
    }
    if (createdMs >= cutoff1m) {
      acc.prs1m += 1;
      acc.churn1m += churn;
    }
    if (createdMs >= cutoff1w) {
      acc.prs1w += 1;
      acc.churn1w += churn;
    }
  }

  const sizeAvailable = options.sizeAvailable !== false;
  const rows: AuthorPullRequestStats[] = [];
  for (const [author, acc] of byAuthor) {
    const avgPrAdditions = sizeAvailable
      ? Math.round(acc.additions / acc.prs6m)
      : -1;
    const avgPrDeletions = sizeAvailable
      ? Math.round(acc.deletions / acc.prs6m)
      : -1;
    const avgPrSize = sizeAvailable
      ? Math.round((acc.additions + acc.deletions) / acc.prs6m)
      : -1;
    rows.push({
      author,
      prsLast1w: acc.prs1w,
      prsLast1m: acc.prs1m,
      prsLast3m: acc.prs3m,
      prsLast6m: acc.prs6m,
      avgPrAdditions,
      avgPrDeletions,
      avgPrSize,
      totalAdditions: sizeAvailable ? acc.additions : -1,
      totalDeletions: sizeAvailable ? acc.deletions : -1,
      totalLines: sizeAvailable ? acc.additions - acc.deletions : -1,
      volume1w: sizeAvailable ? acc.churn1w : -1,
      volume1m: sizeAvailable ? acc.churn1m : -1,
      volume3m: sizeAvailable ? acc.churn3m : -1,
      volume6m: sizeAvailable ? acc.churn6m : -1,
    });
  }

  rows.sort((a, b) => {
    if (sizeAvailable && a.volume6m !== b.volume6m) return b.volume6m - a.volume6m;
    if (a.prsLast6m !== b.prsLast6m) return b.prsLast6m - a.prsLast6m;
    return a.author.localeCompare(b.author);
  });
  return rows;
}
