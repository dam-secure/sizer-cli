#!/usr/bin/env node
// Suppress Node's DEP0040 (punycode) deprecation warning, emitted at
// import time by a transitive dep (likely Octokit / simple-git). The
// api/worker packages use NODE_OPTIONS='--disable-warning=DEP0040' on
// their npm scripts (mirrored on our dev/test scripts in package.json);
// we also need a runtime filter that travels with the compiled
// `dist/cli.js` and Docker install paths. Targets DEP0040 by
// code — every other warning still surfaces via the saved default
// listeners. Must run before any imports so the filter is installed
// before transitive deps trigger the warning at load time.
const defaultWarningListeners = process.listeners('warning');
for (const listener of defaultWarningListeners) {
  process.removeListener('warning', listener);
}
process.on('warning', (warning) => {
  if ((warning as Error & { code?: string }).code === 'DEP0040') return;
  for (const listener of defaultWarningListeners) listener(warning);
});

/**
 * @damsecure/sizer entry point. The root command sizes repos by default;
 * pass `--list-only` to enumerate and print the list CSV without cloning.
 * Command handlers call `preflight` to install the log redactor and resolve
 * the token before doing anything else.
 *
 * Friendly errors: any thrown `Error` reaches the caller via commander; we
 * wrap the top level in a small `try/catch` to print a concise message and
 * a non-zero exit code, suppressing stack traces unless `--debug` is set.
 */

import { Command, Option } from 'commander';
import { runAuthorsCommand } from './commands/authors.js';
import { runCheckAuthCommand } from './commands/checkAuth.js';
import { runListCommand } from './commands/list.js';
import { runSizeCommand } from './commands/size.js';
import { enableDebugLog } from './debugLog.js';

const VERSION = '0.1.0';

function makeProgram(): Command {
  const program = new Command();
  program
    .name('damsecure-sizer')
    .description(
      'Produce a pull-request, file-count, and activity fact sheet for your repositories that Dam Secure can quote against — without giving us access to your code. No pricing logic; the output CSV is the deliverable.'
    )
    .version(VERSION)
    .option(
      '-s, --scope <spec>',
      'GitHub owner or Azure DevOps project to include (default: all visible repos)'
    )
    .option('-t, --token <pat>', 'PAT (GitHub: env GHPAT; Azure: env AZURE_DEVOPS_PAT with --provider azure)')
    .addOption(
      new Option(
        '--provider <name>',
        'SCM provider: github or azure. Required only when both credentials are present'
      ).choices(['github', 'azure'])
    )
    .option(
      '--check-auth',
      'verify credentials; for Azure DevOps, list projects visible to the token',
      false
    )
    .option('--list-only', 'enumerate repos and write the list CSV to stdout without cloning', false)
    .option(
      '--authors',
      'aggregate by PR author instead of repo (1w/1m/3m/6m PR counts, avg size, volume; no clone)',
      false
    )
    .option(
      '--input <path>',
      'load a previously dumped PR knowledge-graph JSON (skips GitHub; use with --authors)'
    )
    .option(
      '--dump <path>',
      'write the raw PR knowledge-graph JSON after fetch (use with --authors to cache for --input)'
    )
    .option('-o, --output <path>', 'write sizing report (CSV/table) to this file (default: stdout)')
    .addOption(
      new Option('--format <fmt>', 'csv | table')
        .choices(['csv', 'table'])
        .default('csv')
    )
    .option('-i, --interactive', 'show a checkbox prompt to deselect repos before sizing (requires a TTY)', false)
    .option(
      '--repos <repos>',
      'comma-separated owner/repo or project/repo names to size; only these repos are included'
    )
    .option('--ignore-repos <repos>', 'comma-separated owner/repo or project/repo names to skip before sizing')
    .option('--no-activity', 'skip git log calls (sizing only)')
    .option('-c, --concurrency <n>', 'parallel repos (default 5)', (v) => parseInt(v, 10))
    .option('-q, --quiet', 'suppress per-repo progress lines on stderr', false)
    .option('--include-archived', 'enumerate archived repos as included=false (default true)', true)
    .option('--no-include-archived', 'drop archived repos from enumeration')
    .option('--include-forks', 'enumerate fork repos as included=false (default true)', true)
    .option('--no-include-forks', 'drop fork repos from enumeration')
    // Top-level --debug: enables stderr emission of caught-and-suppressed
    // errors via debugLog(), AND prints the stack of any thrown error in
    // the top-level catch below. Off by default — Rule 3 requires we never
    // leak internal details to a user who didn't ask.
    .option('--debug', 'verbose error output to stderr (caught error details + stack traces)', false)
    .hook('preAction', (thisCommand) => {
      const opts = thisCommand.opts() as { debug?: boolean };
      if (opts.debug) enableDebugLog();
    })
    .action(async (opts) => {
      if (opts.checkAuth) {
        await runCheckAuthCommand({
          provider: opts.provider,
          token: opts.token,
          quiet: opts.quiet,
        });
        return;
      }

      if (opts.listOnly) {
        await runListCommand({
          scope: opts.scope,
          token: opts.token,
          provider: opts.provider,
          repos: opts.repos,
          ignoreRepos: opts.ignoreRepos,
          includeArchived: opts.includeArchived,
          includeForks: opts.includeForks,
          quiet: opts.quiet,
        });
        return;
      }

      if (opts.input && !opts.authors) {
        throw new Error('--input currently requires --authors (PR knowledge graph).');
      }
      if (opts.dump && !opts.authors) {
        throw new Error('--dump currently requires --authors (PR knowledge graph).');
      }

      if (opts.authors) {
        await runAuthorsCommand({
          scope: opts.scope,
          token: opts.token,
          provider: opts.provider,
          output: opts.output,
          dump: opts.dump,
          input: opts.input,
          format: opts.format,
          concurrency: opts.concurrency,
          quiet: opts.quiet,
          interactive: opts.interactive,
          repos: opts.repos,
          ignoreRepos: opts.ignoreRepos,
          includeArchived: opts.includeArchived,
          includeForks: opts.includeForks,
        });
        return;
      }

      await runSizeCommand({
        scope: opts.scope,
        token: opts.token,
        provider: opts.provider,
        output: opts.output,
        format: opts.format,
        concurrency: opts.concurrency,
        noActivity: opts.activity === false,
        quiet: opts.quiet,
        interactive: opts.interactive,
        repos: opts.repos,
        ignoreRepos: opts.ignoreRepos,
        includeArchived: opts.includeArchived,
        includeForks: opts.includeForks,
      });
    });

  return program;
}

async function main(argv: string[]): Promise<void> {
  // We check for --debug here too so the early-throw path (e.g., commander
  // failing to parse args before the preAction hook fires) still honours it.
  const debug = argv.includes('--debug');
  if (debug) enableDebugLog();

  const program = makeProgram();
  try {
    await program.parseAsync(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`damsecure-sizer: ${message}\n`);
    if (debug && err instanceof Error && err.stack) {
      process.stderr.write(err.stack + '\n');
    }
    process.exitCode = 1;
  }
}

function looksLikeNodeStyleArgv(argv: string[]): boolean {
  const script = argv[1] ?? '';
  return (
    script.endsWith('cli.ts') ||
    script.endsWith('cli.js') ||
    script.endsWith('damsecure-sizer')
  );
}

/**
 * Docker (and any other non-TTY pipe) fully buffers Node stdout, and the
 * GitHub client leaves keep-alive sockets open. The report is written once
 * at the end, so the container looks hung and the CSV never appears.
 * Blocking writes flush each chunk immediately; exiting after the command
 * finishes drops those sockets so `docker run` returns.
 */
function configureRuntimeStdio(): void {
  process.env.GIT_TERMINAL_PROMPT ??= '0';
  process.env.GCM_INTERACTIVE ??= 'Never';
  for (const stream of [process.stdout, process.stderr]) {
    const handle = (
      stream as NodeJS.WriteStream & {
        _handle?: { setBlocking?: (blocking: boolean) => void };
      }
    )._handle;
    handle?.setBlocking?.(true);
  }
}

// Only run when invoked directly (lets tests import the program lazily).
const isDirect = looksLikeNodeStyleArgv(process.argv);
if (isDirect) {
  configureRuntimeStdio();
  void main(process.argv).then(
    () => {
      process.exit(process.exitCode ?? 0);
    },
    () => {
      process.exit(process.exitCode ?? 1);
    }
  );
}

export { makeProgram, main };
