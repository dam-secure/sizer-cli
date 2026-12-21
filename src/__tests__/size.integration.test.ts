/**
 * End-to-end-ish test for `runSizeCommand`.
 *
 * Strategy: stub out the network (Octokit's repo enumeration) by injecting a
 * fake clone URL pointing at a local bare repo. The size pipeline then
 * partial-clones, runs `analyseFiles` + `analyseActivity`, and writes the
 * sized CSV. This exercises Workspace cleanup, partial clone, file/activity
 * analysis, and CSV emission as a single chain.
 *
 * Note: we intercept the enumerator factory so the test does not need an HTTP
 * mock for Octokit.
 */

import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';
import { simpleGit } from 'simple-git';
import {
  mkdtemp,
  rm,
  writeFile,
  mkdir,
  readFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runSizeCommand } from '../commands/size.js';
import {
  parseIgnoredRepos,
  parseRepoList,
  selectListRows,
} from '../filtering/repos.js';
import type { RepoListRow } from '../reporting/csv.js';

vi.mock('../scm/factory.js', async (importActual) => {
  const actual: typeof import('../scm/factory.js') = await importActual();
  return {
    ...actual,
    createSession: vi.fn(),
  };
});

import { createSession } from '../scm/factory.js';
import type { ScmEnumerator } from '../scm/types.js';

function mockSession(enumerator: ScmEnumerator): void {
  vi.mocked(createSession).mockReturnValue({
    credentials: { provider: 'github', token: 'ghp_fake_for_test' },
    enumerator,
  });
}

describe('runSizeCommand — end-to-end against a local bare fixture', () => {
  let bareRepoPath: string;
  let emptyBareRepoPath: string;
  let workTreePath: string;

  beforeAll(async () => {
    workTreePath = await mkdtemp(join(tmpdir(), 'sizer-e2e-work-'));
    bareRepoPath = await mkdtemp(join(tmpdir(), 'sizer-e2e-bare-'));
    emptyBareRepoPath = await mkdtemp(join(tmpdir(), 'sizer-e2e-empty-bare-'));

    const git = simpleGit(workTreePath);
    await git.init();
    await git.addConfig('user.email', 'sizer-test@example.invalid');
    await git.addConfig('user.name', 'sizer-test');
    await mkdir(join(workTreePath, 'src'));
    await writeFile(join(workTreePath, 'README.md'), '# e2e');
    await writeFile(join(workTreePath, 'src', 'a.ts'), 'export const A = 1;');
    await writeFile(join(workTreePath, 'logo.png'), 'png-bytes');
    await writeFile(join(workTreePath, '.damsecure-ignore'), 'private/\n');
    await mkdir(join(workTreePath, 'private'));
    await writeFile(join(workTreePath, 'private', 'note.md'), 'private');
    await git.add('.');
    await git.commit('initial');
    await git.raw(['branch', '-M', 'main']);

    await simpleGit().clone(workTreePath, bareRepoPath, ['--bare']);
    await simpleGit().raw(['init', '--bare', emptyBareRepoPath]);
  }, 60_000);

  afterAll(async () => {
    await rm(workTreePath, { recursive: true, force: true });
    await rm(bareRepoPath, { recursive: true, force: true });
    await rm(emptyBareRepoPath, { recursive: true, force: true });
  });

  it('clones, analyses files + activity, and writes a sized CSV to --output', async () => {
    // Inject a fake enumerator that returns the bare-repo file:// URL.
    const fakeEnumerator: ScmEnumerator = {
      enumerate: async () => [
        {
          fullName: 'acme/api',
          cloneUrl: `file://${bareRepoPath}`,
          defaultBranch: 'main',
          sizeKb: 0,
          pushedAt: '',
          isArchived: false,
          isFork: false,
          isEmpty: false,
        },
        {
          fullName: 'acme/ignored',
          cloneUrl: 'file:///does/not/exist',
          defaultBranch: 'main',
          sizeKb: 0,
          pushedAt: '',
          isArchived: false,
          isFork: false,
          isEmpty: false,
        },
      ],
      fetchPullRequestStats: async () => ({
        lastPrAt: '2026-07-01T00:00:00Z',
        prsLast1w: 1,
        prsLast4w: 2,
        prsLast3m: 3,
        prsLast12m: 3,
        prsLast24m: 3,
        prAuthorsLast1w: 1,
        prAuthorsLast4w: 1,
        prAuthorsLast3m: 2,
        prAuthorsLast12m: 2,
        prAuthorsLast24m: 2,
        avgPrSizeLast4w: 240,
        medianPrSizeLast4w: 180,
      }),
    };
    mockSession(fakeEnumerator);

    const outputPath = join(workTreePath, 'sized.csv');
    process.env.GHPAT = 'ghp_fake_for_test';
    const result = await runSizeCommand({
      scope: 'acme',
      provider: 'github',
      output: outputPath,
      format: 'csv',
      ignoreRepos: 'acme/ignored',
    });

    expect(result.rows).toHaveLength(1);
    const row = result.rows[0];
    expect(row.full_name).toBe('acme/api');
    expect(row.error).toBe('');
    // 5 files in the fixture: README.md, src/a.ts, logo.png, .damsecure-ignore, private/note.md
    expect(row.total_files).toBe(5);
    expect(row.excluded_global).toBe(1); // logo.png
    expect(row.excluded_repo).toBe(1); // private/note.md
    expect(row.counted_files).toBe(3); // README.md, src/a.ts, .damsecure-ignore
    expect(row.has_damsecure_ignore).toBe(true);
    expect(row.damsecure_ignore_lines).toBe(1);
    expect(row.activity_unavailable).toBe(false);
    expect(row.prs_last_4w).toBe(2);
    expect(row.avg_pr_size_last_4w).toBe(240);
    expect(row.median_pr_size_last_4w).toBe(180);
    expect(row.prs_last_24m).toBe(3);
    expect(row.last_pr_at).toBe('2026-07-01T00:00:00Z');
    // Activity columns should NOT be -1 since we have 1 commit.
    expect(row.commits_last_52w).toBeGreaterThanOrEqual(1);

    // Sized CSV was written to --output.
    const csvContent = await readFile(outputPath, 'utf8');
    expect(csvContent).toContain('acme/api');
    expect(csvContent).not.toContain('acme/ignored');
    expect(csvContent).toContain('counted_files');
    expect(csvContent).toContain('prs_last_4w');
    // No tier / credits columns:
    expect(csvContent).not.toMatch(/\btier\b/i);
    expect(csvContent).not.toMatch(/\bcredits?\b/i);
  }, 60_000);

  it('validates ignored repo names', () => {
    expect(parseIgnoredRepos('acme/api, ACME/Web')).toEqual(
      new Set(['acme/api', 'acme/web'])
    );
    expect(() => parseIgnoredRepos('acme/api,,acme/web')).toThrow(/empty entry/);
    expect(() => parseIgnoredRepos('not-a-full-name')).toThrow(/owner\/repo/);
  });

  it('sizes only the repos named by --repos', async () => {
    const fakeEnumerator: ScmEnumerator = {
      enumerate: async () => [
        {
          fullName: 'acme/api',
          cloneUrl: `file://${bareRepoPath}`,
          defaultBranch: 'main',
          sizeKb: 0,
          pushedAt: '',
          isArchived: false,
          isFork: false,
          isEmpty: false,
        },
        {
          fullName: 'acme/other',
          cloneUrl: 'file:///does/not/exist',
          defaultBranch: 'main',
          sizeKb: 0,
          pushedAt: '',
          isArchived: false,
          isFork: false,
          isEmpty: false,
        },
      ],
      fetchPullRequestStats: async () => ({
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
      }),
    };
    mockSession(fakeEnumerator);

    process.env.GHPAT = 'ghp_fake_for_test';
    const result = await runSizeCommand({
      scope: 'acme',
      provider: 'github',
      format: 'csv',
      quiet: true,
      repos: 'acme/api',
      output: join(workTreePath, 'repos-sized.csv'),
    });

    expect(result.rows.map((row) => row.full_name)).toEqual(['acme/api']);
    expect(result.rows[0].error).toBe('');
  }, 60_000);

  it('defaults omitted scope to repos visible to the GitHub token', async () => {
    const fakeEnumerator: ScmEnumerator = {
      enumerate: async () => [],
    };
    vi.mocked(createSession).mockClear();
    mockSession(fakeEnumerator);

    const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    process.env.GHPAT = 'ghp_fake_for_test';
    try {
      const result = await runSizeCommand({
        provider: 'github',
        format: 'csv',
        output: join(workTreePath, 'default-scope-sized.csv'),
      });

      expect(result.rows).toEqual([]);
      expect(createSession).toHaveBeenCalledWith({
        provider: 'github',
        token: 'ghp_fake_for_test',
      });
      expect(stderrWrite).toHaveBeenCalledWith(
        expect.stringContaining('no --scope supplied')
      );
    } finally {
      stderrWrite.mockRestore();
    }
  });

  it('treats a cloned repo with no HEAD commit as empty, not errored', async () => {
    const fakeEnumerator: ScmEnumerator = {
      enumerate: async () => [
        {
          fullName: 'acme/empty',
          cloneUrl: `file://${emptyBareRepoPath}`,
          defaultBranch: 'main',
          sizeKb: 0,
          pushedAt: '',
          isArchived: false,
          isFork: false,
          isEmpty: false,
        },
      ],
      fetchPullRequestStats: async () => ({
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
      }),
    };
    mockSession(fakeEnumerator);

    process.env.GHPAT = 'ghp_fake_for_test';
    const outputPath = join(workTreePath, 'empty-sized.csv');
    const result = await runSizeCommand({
      scope: 'acme',
      provider: 'github',
      format: 'csv',
      quiet: true,
      output: outputPath,
    });

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      full_name: 'acme/empty',
      total_files: 0,
      counted_files: 0,
      error: '',
    });
    expect(result.output).not.toContain('ambiguous argument');
  }, 60_000);
});

function listRow(fullName: string, overrides: Partial<RepoListRow> = {}): RepoListRow {
  return {
    full_name: fullName,
    default_branch: 'main',
    size_kb: 1,
    pushed_at: '',
    is_archived: false,
    is_fork: false,
    is_empty: false,
    included: true,
    note: '',
    ...overrides,
  };
}

describe('selectListRows', () => {
  const keep = { includeArchived: true, includeForks: true };

  it('keeps only the allow-list and sizes archived repos that were named', () => {
    const selected = selectListRows(
      [
        listRow('acme/api'),
        listRow('acme/old', { included: false, is_archived: true }),
        listRow('acme/other'),
      ],
      parseRepoList('acme/api, acme/old', '--repos'),
      new Set(),
      keep
    );
    expect(selected.map((row) => [row.full_name, row.included])).toEqual([
      ['acme/api', true],
      ['acme/old', true],
    ]);
  });

  it('accepts Azure project/repo names that contain spaces', () => {
    expect([...parseRepoList('Resume Hub/api', '--repos')]).toEqual([
      'resume hub/api',
    ]);
  });

  it('rejects a requested repo the token cannot see', () => {
    expect(() =>
      selectListRows([listRow('acme/api')], parseRepoList('acme/missing', '--repos'), new Set(), keep)
    ).toThrow(/acme\/missing/);
  });

  it('rejects a name listed in both --repos and --ignore-repos', () => {
    expect(() =>
      selectListRows(
        [listRow('acme/api')],
        parseRepoList('acme/api', '--repos'),
        parseIgnoredRepos('acme/api'),
        keep
      )
    ).toThrow(/both list/);
  });
});
