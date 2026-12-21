/**
 * `list` command pipeline.
 *
 *   parse args  →  preflight (token, git, redactor)
 *               →  enumerate repos via SCM
 *               →  classify default `included=` per decision D-B
 *               →  writeListCsv to stdout
 *
 * No clones, no tree fetches, no contents — cheap and fast even on 5k repos.
 */

import { preflight } from '../preflight.js';
import { resolveCredentials } from '../scm/credentials.js';
import {
  assertSizingSupported,
  createSession,
  defaultScopeNotice,
  resolveScopeForProvider,
} from '../scm/factory.js';
import { defaultIncluded, type RepoListing } from '../scm/types.js';
import { writeListCsv, type RepoListRow } from '../reporting/csv.js';
import { parseIgnoredRepos, parseRepoList, selectListRows } from '../filtering/repos.js';

export interface ListCommandOptions {
  scope?: string;
  token?: string;
  provider?: string;
  /** Comma-separated owner/repo allow-list. */
  repos?: string;
  /** Comma-separated owner/repo names to omit from the list. */
  ignoreRepos?: string;
  /** When true, archived repos are still ENUMERATED but `included=false` by default. */
  includeArchived?: boolean;
  /** When true, fork repos are still ENUMERATED but `included=false` by default. */
  includeForks?: boolean;
  quiet?: boolean;
}

export interface ListCommandResult {
  rows: RepoListRow[];
  csv: string;
}

export function listingToRow(repo: RepoListing): RepoListRow {
  return {
    full_name: repo.fullName,
    default_branch: repo.defaultBranch,
    size_kb: repo.sizeKb,
    pushed_at: repo.pushedAt,
    is_archived: repo.isArchived,
    is_fork: repo.isFork,
    is_empty: repo.isEmpty,
    included: defaultIncluded(repo),
    note: '',
  };
}

export async function runListCommand(
  options: ListCommandOptions
): Promise<ListCommandResult> {
  await preflight({ tokenFlag: options.token });
  const credentials = resolveCredentials({
    providerFlag: options.provider,
    tokenFlag: options.token,
    env: process.env,
  });
  assertSizingSupported(credentials.provider);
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
    // Default to enumerating everything; the CSV's `included=` column
    // is how archived/fork get communicated to the buyer.
    includeArchived: true,
    includeForks: true,
  });

  const rows = repos.map(listingToRow);

  // Drop archived/fork when asked, and apply --repos / --ignore-repos so
  // the preview matches what size and authors will measure.
  const filtered = selectListRows(
    rows,
    parseRepoList(options.repos, '--repos'),
    parseIgnoredRepos(options.ignoreRepos),
    {
      includeArchived: options.includeArchived ?? true,
      includeForks: options.includeForks ?? true,
    }
  );

  const csv = writeListCsv(filtered);

  process.stdout.write(csv);
  if (!csv.endsWith('\n')) process.stdout.write('\n');

  return { rows: filtered, csv };
}
