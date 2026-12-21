/**
 * `--authors` command: PR-only sizing aggregated by author (no git clone).
 *
 * For each included repo, list PRs via GraphQL, then roll up across repos by
 * author with 1w / 1m / 3m / 6m windows, avg PR line-change size, and
 * volume = avg_pr_size × PR count per window.
 *
 * Use `--dump <graph.json>` to cache the raw PR graph after a live fetch, and
 * `--input <graph.json>` to reload it and iterate on reporting offline (no PAT).
 */

import { writeFile } from 'node:fs/promises';
import pLimit from 'p-limit';
import {
  aggregateAuthors,
  PullRequestFetchError,
  type PullRequestNode,
} from '../analyse/pullRequests.js';
import { interactiveDeselect } from '../filtering/interactive.js';
import {
  assertExplicitReposVisible,
  assertReposNotIgnored,
  parseIgnoredRepos,
  parseRepoList,
  selectListRows,
} from '../filtering/repos.js';
import {
  flattenPullRequests,
  readPrGraph,
  writePrGraph,
  type PrGraph,
  type PrGraphRepo,
} from '../graph/prGraph.js';
import { preflight } from '../preflight.js';
import { resolveCredentials } from '../scm/credentials.js';
import {
  createStderrReporter,
  QUIET_REPORTER,
  type ProgressReporter,
} from '../progress.js';
import {
  renderAuthorsTable,
  toAuthorSizedRow,
  writeAuthorsCsv,
  type AuthorSizedRow,
} from '../reporting/authors.js';
import {
  assertSizingSupported,
  createSession,
  defaultScopeNotice,
  resolveScopeForProvider,
} from '../scm/factory.js';
import { isPullRequestListCapable, type ScmEnumerator } from '../scm/types.js';
import { listingToRow } from './list.js';
import { type SizeOutputFormat } from './size.js';

const DEFAULT_CONCURRENCY = 5;

export interface AuthorsCommandOptions {
  scope?: string;
  token?: string;
  provider?: string;
  /** Path to write the report (CSV/table). */
  output?: string;
  /** Path to write the raw PR knowledge graph JSON after a live fetch. */
  dump?: string;
  /** Path to load a previously dumped PR knowledge graph (skips GitHub). */
  input?: string;
  format?: SizeOutputFormat;
  concurrency?: number;
  interactive?: boolean;
  /** Comma-separated owner/repo allow-list. See SizeCommandOptions.repos. */
  repos?: string;
  ignoreRepos?: string;
  includeArchived?: boolean;
  includeForks?: boolean;
  quiet?: boolean;
  now?: Date;
}

export interface AuthorsCommandResult {
  rows: AuthorSizedRow[];
  output: string;
  graph?: PrGraph;
}

export async function runAuthorsCommand(
  options: AuthorsCommandOptions
): Promise<AuthorsCommandResult> {
  if (options.input) {
    return runFromGraph(options);
  }
  return runLiveFetch(options);
}

async function runFromGraph(
  options: AuthorsCommandOptions
): Promise<AuthorsCommandResult> {
  if (!options.quiet) {
    process.stderr.write(`[sizer] loading PR graph from ${options.input}\n`);
  }
  const loaded = await readPrGraph(options.input!);
  const graph = selectGraphRepos(
    loaded,
    parseRepoList(options.repos, '--repos'),
    parseIgnoredRepos(options.ignoreRepos)
  );
  const rows = aggregateAuthors(flattenPullRequests(graph), {
    now: options.now,
  }).map(toAuthorSizedRow);

  if (options.dump) {
    await writePrGraph(options.dump, graph);
    if (!options.quiet) {
      process.stderr.write(`[sizer] wrote PR graph → ${options.dump}\n`);
    }
  }

  const format = options.format ?? 'csv';
  const result = await finalise(rows, format, options);
  return { ...result, graph };
}

async function runLiveFetch(
  options: AuthorsCommandOptions
): Promise<AuthorsCommandResult> {
  const includeRepos = parseRepoList(options.repos, '--repos');
  const ignoredRepos = parseIgnoredRepos(options.ignoreRepos);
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

  if (!isPullRequestListCapable(enumerator)) {
    throw new PullRequestFetchError(
      `Author sizing requires pull-request listing for this SCM provider.`
    );
  }

  const repos = await enumerator.enumerate(scope, {
    includeArchived: options.includeArchived ?? true,
    includeForks: options.includeForks ?? true,
  });
  const enumeratedNames = new Set(repos.map((r) => r.fullName.toLowerCase()));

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
    const emptyGraph = buildGraph(options.scope ?? 'all', []);
    if (options.dump) await writePrGraph(options.dump, emptyGraph);
    const result = await finalise(
      [],
      options.format ?? 'csv',
      options
    );
    return { ...result, graph: emptyGraph };
  }

  // Fail fast on PR access before fan-out. A one-PR probe avoids downloading
  // the first repo's history twice.
  if (enumerator.probePullRequestAccess) {
    await enumerator.probePullRequestAccess(included[0].full_name);
  } else {
    await enumerator.listPullRequests(
      included[0].full_name,
      options.now ? { now: options.now } : undefined
    );
  }

  const reporter: ProgressReporter = options.quiet
    ? QUIET_REPORTER
    : createStderrReporter();
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  reporter.start('(no clone — PR API only)', included.length, concurrency);

  const startedAt = Date.now();
  let nextIndex = 0;
  const limiter = pLimit(concurrency);
  const graphRepos: PrGraphRepo[] = [];

  await Promise.all(
    included.map((row) =>
      limiter(async () => {
        const index = ++nextIndex;
        const t0 = Date.now();
        reporter.repoStart(index, included.length, row.full_name);
        const pullRequests = await listRepoPrs(
          enumerator,
          row.full_name,
          options.now
        );
        graphRepos.push({ fullName: row.full_name, pullRequests });
        reporter.repoDone(
          index,
          included.length,
          row.full_name,
          `${pullRequests.length.toLocaleString('en-US')} PRs`,
          Date.now() - t0
        );
      })
    )
  );

  reporter.end(Date.now() - startedAt, included.length, 0);

  // Stable order for dumps (fan-out completion order is racy).
  graphRepos.sort((a, b) => a.fullName.localeCompare(b.fullName));
  const graph = buildGraph(options.scope ?? 'all', graphRepos);

  if (options.dump) {
    await writePrGraph(options.dump, graph);
    if (!options.quiet) {
      process.stderr.write(
        `[sizer] wrote PR graph (${graph.repos.length} repos, ${flattenPullRequests(graph).length} PRs) → ${options.dump}\n`
      );
    }
  }

  const rows = aggregateAuthors(flattenPullRequests(graph), {
    now: options.now,
    sizeAvailable: credentials.provider !== 'azure',
  }).map(toAuthorSizedRow);
  const format = options.format ?? 'csv';
  const result = await finalise(rows, format, options);
  return { ...result, graph };
}

function selectGraphRepos(
  graph: PrGraph,
  includeRepos: Set<string>,
  ignoreRepos: Set<string>
): PrGraph {
  if (includeRepos.size === 0 && ignoreRepos.size === 0) return graph;
  const known = new Set(graph.repos.map((repo) => repo.fullName.toLowerCase()));
  assertExplicitReposVisible(includeRepos, known);
  assertReposNotIgnored(includeRepos, ignoreRepos);
  return {
    ...graph,
    repos: graph.repos.filter((repo) => {
      const name = repo.fullName.toLowerCase();
      if (ignoreRepos.has(name)) return false;
      if (includeRepos.size > 0 && !includeRepos.has(name)) return false;
      return true;
    }),
  };
}

function buildGraph(scope: string, repos: PrGraphRepo[]): PrGraph {
  return {
    version: 1,
    fetchedAt: new Date().toISOString(),
    scope,
    repos,
  };
}

async function listRepoPrs(
  enumerator: ScmEnumerator & {
    listPullRequests: NonNullable<ScmEnumerator['listPullRequests']>;
  },
  fullName: string,
  now: Date | undefined
): Promise<PullRequestNode[]> {
  return enumerator.listPullRequests(fullName, now ? { now } : undefined);
}

async function finalise(
  rows: AuthorSizedRow[],
  format: SizeOutputFormat,
  options: { output?: string }
): Promise<AuthorsCommandResult> {
  const output =
    format === 'csv' ? writeAuthorsCsv(rows) : renderAuthorsTable(rows);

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
