/**
 * `size` command pipeline.
 *
 *   parse args                           →  preflight (token, git, redactor)
 *                                         →  enumerate repos via SCM
 *   apply default included + ignored repos + optional interactive deselect
 *                                         →  one-PR access probe (no history walk)
 *                                         →  pLimit(5) per repo:
 *                                              fetchPullRequestStats (GitHub GraphQL)
 *                                              partialClone, overlapping the PR fetch
 *                                              analyseFiles
 *                                              analyseActivity (skipped if --no-activity)
 *                                              releaseRepo (always)
 *   render to --format (csv | table; default csv)
 *
 * Concurrency default = 5 (decision D5). Per-repo `try/finally` cleanup. The
 * workspace is destroyed on success, on error, and on SIGINT/SIGTERM.
 */

import { writeFile } from 'node:fs/promises';
import pLimit from 'p-limit';
import { simpleGit } from 'simple-git';
import {
  PullRequestFetchError,
  UNAVAILABLE_PR_STATS,
  type PullRequestStats,
} from '../analyse/pullRequests.js';
import { preflight } from '../preflight.js';
import { resolveCredentials } from '../scm/credentials.js';
import {
  assertSizingSupported,
  createSession,
  defaultScopeNotice,
  resolveScopeForProvider,
} from '../scm/factory.js';
import {
  isPullRequestCapable,
  type RepoListing,
  type ScmEnumerator,
} from '../scm/types.js';
import { listingToRow } from './list.js';
import { writeSizedCsv, type RepoListRow, type RepoSizedRow } from '../reporting/csv.js';
import { renderSizedTable } from '../reporting/table.js';
import { partialClone } from '../clone/partialClone.js';
import {
  createWorkspace,
  registerProcessCleanup,
  type WorkspaceHandle,
} from '../clone/workspace.js';
import { analyseFiles } from '../analyse/files.js';
import { analyseActivity } from '../analyse/activity.js';
import {
  QUIET_REPORTER,
  createStderrReporter,
  type ProgressReporter,
} from '../progress.js';
import { interactiveDeselect } from '../filtering/interactive.js';
import {
  normaliseRepoName,
  parseIgnoredRepos,
  parseRepoList,
  selectListRows,
} from '../filtering/repos.js';

const DEFAULT_CONCURRENCY = 5;

export type SizeOutputFormat = 'csv' | 'table';

export interface SizeCommandOptions {
  /** Scope to enumerate before sizing. */
  scope?: string;

  token?: string;
  provider?: string;
  output?: string;
  format?: SizeOutputFormat;
  concurrency?: number;
  noActivity?: boolean;
  interactive?: boolean;
  /**
   * Comma-separated exact full names to size, e.g. "acme/a,acme/b".
   * When set, only these repos are included (archived, fork, and empty
   * repos named here are sized too).
   */
  repos?: string;
  /** Comma-separated exact full names to skip before cloning, e.g. "acme/a,acme/b". */
  ignoreRepos?: string;

  /** Forwarded to enumerator when --scope is used. */
  includeArchived?: boolean;
  includeForks?: boolean;

  /**
   * When true, suppress the per-repo progress lines on stderr. Default
   * `false` — silent CLIs are a UX trap on a 30-second run.
   */
  quiet?: boolean;

  /** Test override — replaces the live timer for activity windows. */
  now?: Date;

}

export interface SizeCommandResult {
  rows: RepoSizedRow[];
  /** Rendered output (CSV/JSON/table) — what was written to --output or stdout. */
  output: string;
}

export async function runSizeCommand(
  options: SizeCommandOptions
): Promise<SizeCommandResult> {
  const includeRepos = parseRepoList(options.repos, '--repos');
  const ignoredRepos = parseIgnoredRepos(options.ignoreRepos);
  await preflight({ tokenFlag: options.token });
  const credentials = resolveCredentials({
    providerFlag: options.provider,
    tokenFlag: options.token,
    env: process.env,
  });
  assertSizingSupported(credentials.provider);

  // 1. Enumerate and resolve list rows.
  const { scope, usedDefault } = resolveScopeForProvider(
    options.scope,
    credentials
  );
  if (usedDefault && !options.quiet) {
    process.stderr.write(defaultScopeNotice(credentials.provider));
  }
  if (!options.quiet) {
    process.stderr.write('[sizer] enumerating repositories...\n');
  }
  const { enumerator } = createSession(credentials);
  const repos = await enumerator.enumerate(scope, {
    includeArchived: options.includeArchived ?? true,
    includeForks: options.includeForks ?? true,
  });
  const listingsByName = new Map(repos.map((r) => [r.fullName, r]));
  const enumeratedNames = new Set(repos.map((r) => normaliseRepoName(r.fullName)));

  warnForUnknownIgnoredRepos(ignoredRepos, enumeratedNames, options.quiet ?? false);

  let listRows = selectListRows(repos.map(listingToRow), includeRepos, ignoredRepos, {
    includeArchived: options.includeArchived ?? true,
    includeForks: options.includeForks ?? true,
  });

  if (options.interactive) {
    listRows = await interactiveDeselect(listRows);
  }

  const included = listRows.filter((r) => r.included);
  if (included.length === 0) {
    return await finalise(
      [],
      options.format ?? 'csv',
      options
    );
  }

  // Fail fast on PR access before cloning anything. Missing Pull requests: Read
  // must be a loud error, not an empty PR column. This is a one-PR probe on
  // GitHub; the history walk happens once per repo, overlapping the clone.
  await assertPullRequestAccess(enumerator, included[0].full_name, options.now);

  // 2. Workspace + cleanup wiring.
  const workspace = await createWorkspace();
  registerProcessCleanup(workspace);

  const reporter: ProgressReporter = options.quiet
    ? QUIET_REPORTER
    : createStderrReporter();
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  reporter.start(workspace.rootDir, included.length, concurrency);

  const startedAt = Date.now();
  // Atomic counter incremented as each repo enters/leaves the work pool —
  // matches the "[ 1/N]" / "[ 2/N]" sequence the user sees on stderr. We
  // hand out indices as repos START, so a fast-clone-but-slow-analyse
  // repo doesn't appear out of order.
  let nextIndex = 0;

  try {
    const limiter = pLimit(concurrency);

    const results = await Promise.all(
      included.map((row) =>
        limiter(() =>
          sizeOneRepo(row, listingsByName, enumerator, workspace, options, {
            reporter,
            takeIndex: () => ++nextIndex,
            total: included.length,
          })
        )
      )
    );

    const erroredCount = results.filter((r) => r.error.length > 0).length;
    reporter.end(Date.now() - startedAt, results.length, erroredCount);

    const format = options.format ?? 'csv';
    return await finalise(results, format, options);
  } finally {
    await workspace.destroy();
  }
}

interface ProgressContext {
  reporter: ProgressReporter;
  takeIndex: () => number;
  total: number;
}

interface FinalOptions {
  output?: string;
  now?: Date;
}

async function finalise(
  rows: RepoSizedRow[],
  format: SizeOutputFormat,
  options: FinalOptions
): Promise<SizeCommandResult> {
  let output: string;
  switch (format) {
    case 'csv':
      output = writeSizedCsv(rows);
      break;
    case 'table':
      output = renderSizedTable(rows);
      break;
  }

  if (options.output) {
    await writeFile(options.output, output, 'utf8');
  } else {
    process.stdout.write(output);
    if (!output.endsWith('\n')) process.stdout.write('\n');
  }
  return { rows, output };
}

function warnForUnknownIgnoredRepos(
  ignoredRepos: Set<string>,
  enumeratedNames: Set<string>,
  quiet: boolean
): void {
  if (quiet || ignoredRepos.size === 0) return;
  const unknown = [...ignoredRepos].filter((repo) => !enumeratedNames.has(repo));
  if (unknown.length === 0) return;
  process.stderr.write(
    `[sizer] warning: ignored repo${unknown.length === 1 ? '' : 's'} not found in enumeration: ${unknown.join(', ')}\n`
  );
}

async function sizeOneRepo(
  row: RepoListRow,
  listingsByName: Map<string, RepoListing>,
  enumerator: ScmEnumerator,
  workspace: WorkspaceHandle,
  options: SizeCommandOptions,
  progress: ProgressContext
): Promise<RepoSizedRow> {
  const index = progress.takeIndex();
  const startedAt = Date.now();
  progress.reporter.repoStart(index, progress.total, row.full_name);

  const reportDone = (
    result: RepoSizedRow,
    summary: string
  ): RepoSizedRow => {
    progress.reporter.repoDone(
      index,
      progress.total,
      row.full_name,
      summary,
      Date.now() - startedAt
    );
    return result;
  };

  const listing = listingsByName.get(row.full_name);
  if (!listing) {
    return reportDone(
      errorRow(row, 'Could not resolve a clone URL for this repo (was it deleted between list and size?).'),
      'ERROR: clone URL not resolvable'
    );
  }
  if (!listing.defaultBranch) {
    return reportDone(
      errorRow(row, 'Repository has no default branch (empty repo).'),
      'ERROR: empty repo (no default branch)'
    );
  }

  // PR fetch runs in parallel with clone; failure aborts the whole run.
  const prStatsPromise = fetchPrStats(enumerator, row.full_name, options.now);

  const repoDir = await workspace.reserveRepo(row.full_name);
  try {
    const cloneRes = await partialClone(listing.cloneUrl, repoDir);
    void cloneRes; // usedFullCloneFallback isn't surfaced in v1 CSV output.

    const git = simpleGit(repoDir);
    const filesResult = await analyseFiles(git);

    const activity = options.noActivity
      ? null
      : await analyseActivity(git, options.now ? { now: options.now } : {});

    const prStats = await prStatsPromise;

    const result: RepoSizedRow = {
      full_name: row.full_name,
      size_kb: row.size_kb,

      ...prFields(prStats),

      total_files: filesResult.totalFiles,
      excluded_global: filesResult.excludedGlobal,
      excluded_repo: filesResult.excludedRepo,
      counted_files: filesResult.countedFiles,
      truncated: filesResult.truncated,
      has_damsecure_ignore: filesResult.hasDamsecureIgnore,
      damsecure_ignore_lines: filesResult.damsecureIgnoreLines,

      last_commit_at: activity?.lastCommitAt ?? '',
      commits_last_4w: activity?.commitsLast4w ?? -1,
      commits_last_13w: activity?.commitsLast13w ?? -1,
      commits_last_52w: activity?.commitsLast52w ?? -1,
      committers_last_4w: activity?.committersLast4w ?? -1,
      committers_last_13w: activity?.committersLast13w ?? -1,
      committers_last_52w: activity?.committersLast52w ?? -1,
      activity_unavailable: activity ? activity.activityUnavailable : false,

      error: '',
    };

    const summary = formatRepoSummary(result);
    return reportDone(result, summary);
  } catch (err) {
    if (err instanceof PullRequestFetchError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    let prStats: PullRequestStats = UNAVAILABLE_PR_STATS;
    try {
      prStats = await prStatsPromise;
    } catch (prErr) {
      if (prErr instanceof PullRequestFetchError) throw prErr;
      throw prErr;
    }
    if (isEmptyHeadError(message)) {
      return reportDone(emptyRepoRow(row, prStats), '0 files (empty repo)');
    }
    // Single-line variant for the progress sink so multi-line git fatals
    // don't blow out the terminal — the full message still lands in the
    // CSV's `error` column.
    const oneLine = message.split('\n')[0].slice(0, 120);
    return reportDone(errorRow(row, message, prStats), `ERROR: ${oneLine}`);
  } finally {
    await workspace.releaseRepo(repoDir);
  }
}

async function assertPullRequestAccess(
  enumerator: ScmEnumerator,
  fullName: string,
  now: Date | undefined
): Promise<void> {
  if (!isPullRequestCapable(enumerator)) {
    throw new PullRequestFetchError(
      `Pull-request sizing is not supported for this SCM provider. ` +
        `GitHub PATs require Repository permission "Pull requests: Read-only".`
    );
  }
  if (enumerator.probePullRequestAccess) {
    await enumerator.probePullRequestAccess(fullName);
    return;
  }
  await enumerator.fetchPullRequestStats(fullName, now ? { now } : {});
}

async function fetchPrStats(
  enumerator: ScmEnumerator,
  fullName: string,
  now: Date | undefined
): Promise<PullRequestStats> {
  if (!isPullRequestCapable(enumerator)) {
    throw new PullRequestFetchError(
      `Pull-request sizing is not supported for this SCM provider. ` +
        `GitHub PATs require Repository permission "Pull requests: Read-only".`
    );
  }
  return enumerator.fetchPullRequestStats(fullName, now ? { now } : {});
}

function prFields(stats: PullRequestStats): Pick<
  RepoSizedRow,
  | 'last_pr_at'
  | 'prs_last_1w'
  | 'prs_last_4w'
  | 'prs_last_3m'
  | 'prs_last_12m'
  | 'prs_last_24m'
  | 'pr_authors_last_1w'
  | 'pr_authors_last_4w'
  | 'pr_authors_last_3m'
  | 'pr_authors_last_12m'
  | 'pr_authors_last_24m'
  | 'avg_pr_size_last_4w'
  | 'median_pr_size_last_4w'
> {
  return {
    last_pr_at: stats.lastPrAt,
    prs_last_1w: stats.prsLast1w,
    prs_last_4w: stats.prsLast4w,
    prs_last_3m: stats.prsLast3m,
    prs_last_12m: stats.prsLast12m,
    prs_last_24m: stats.prsLast24m,
    pr_authors_last_1w: stats.prAuthorsLast1w,
    pr_authors_last_4w: stats.prAuthorsLast4w,
    pr_authors_last_3m: stats.prAuthorsLast3m,
    pr_authors_last_12m: stats.prAuthorsLast12m,
    pr_authors_last_24m: stats.prAuthorsLast24m,
    avg_pr_size_last_4w: stats.avgPrSizeLast4w,
    median_pr_size_last_4w: stats.medianPrSizeLast4w,
  };
}

function isEmptyHeadError(message: string): boolean {
  return (
    /ambiguous argument 'HEAD'/.test(message) ||
    /unknown revision or path in the working tree/.test(message) ||
    /not a valid object name HEAD/.test(message)
  );
}

function emptyRepoRow(
  row: RepoListRow,
  prStats: PullRequestStats = UNAVAILABLE_PR_STATS
): RepoSizedRow {
  return {
    full_name: row.full_name,
    size_kb: row.size_kb,
    ...prFields(prStats),
    total_files: 0,
    excluded_global: 0,
    excluded_repo: 0,
    counted_files: 0,
    truncated: false,
    has_damsecure_ignore: false,
    damsecure_ignore_lines: 0,
    last_commit_at: '',
    commits_last_4w: -1,
    commits_last_13w: -1,
    commits_last_52w: -1,
    committers_last_4w: -1,
    committers_last_13w: -1,
    committers_last_52w: -1,
    activity_unavailable: true,
    error: '',
  };
}

/**
 * One-line summary for the progress sink. Format:
 *   `12 PRs/4w, 97 files (87 counted), 0 commits/4w`
 */
function formatRepoSummary(row: RepoSizedRow): string {
  const parts: string[] = [];
  if (row.prs_last_4w >= 0) {
    parts.push(`${row.prs_last_4w.toLocaleString('en-US')} PRs/4w`);
  }
  parts.push(
    `${row.total_files.toLocaleString('en-US')} files (${row.excluded_global.toLocaleString('en-US')} excl_global, ${row.excluded_repo.toLocaleString('en-US')} excl_repo, ${row.counted_files.toLocaleString('en-US')} counted)`
  );
  if (!row.activity_unavailable && row.commits_last_4w >= 0) {
    parts.push(`${row.commits_last_4w.toLocaleString('en-US')} commits/4w`);
  }
  return parts.join(', ');
}

function errorRow(
  row: RepoListRow,
  message: string,
  prStats: PullRequestStats = UNAVAILABLE_PR_STATS
): RepoSizedRow {
  return {
    full_name: row.full_name,
    size_kb: row.size_kb,
    ...prFields(prStats),
    total_files: -1,
    excluded_global: -1,
    excluded_repo: -1,
    counted_files: -1,
    truncated: false,
    has_damsecure_ignore: false,
    damsecure_ignore_lines: 0,
    last_commit_at: '',
    commits_last_4w: -1,
    commits_last_13w: -1,
    commits_last_52w: -1,
    committers_last_4w: -1,
    committers_last_13w: -1,
    committers_last_52w: -1,
    activity_unavailable: true,
    error: message,
  };
}

/**
 * Convenience for cli.ts: write the rendered output to disk if `--output`
 * was supplied. Returns nothing; caller has the result already.
 */
export async function writeSizeOutput(
  options: { output?: string },
  rendered: string
): Promise<void> {
  if (!options.output) return;
  await writeFile(options.output, rendered, 'utf8');
}
