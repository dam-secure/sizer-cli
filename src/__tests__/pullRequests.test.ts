/**
 * Unit tests for PR aggregation + GitHub GraphQL pagination.
 */

import { describe, expect, it } from 'vitest';
import {
  aggregateAuthors,
  aggregatePullRequests,
  EMPTY_PR_STATS,
  PullRequestFetchError,
  type PullRequestNode,
} from '../analyse/pullRequests.js';
import { GitHubEnumerator } from '../scm/github.js';

const NOW = new Date('2026-08-01T00:00:00Z');

function pr(overrides: Partial<PullRequestNode>): PullRequestNode {
  return {
    number: 1,
    state: 'MERGED',
    createdAt: '2026-07-20T00:00:00Z',
    authorLogin: 'alice',
    additions: 10,
    deletions: 2,
    ...overrides,
  };
}

describe('aggregatePullRequests', () => {
  it('returns empty stats for no PRs', () => {
    expect(aggregatePullRequests([], { now: NOW })).toEqual(EMPTY_PR_STATS);
  });

  it('keeps Azure size fields unavailable even when counts exist', () => {
    const stats = aggregatePullRequests(
      [pr({ createdAt: '2026-07-28T00:00:00Z', additions: 0, deletions: 0 })],
      { now: NOW, sizeAvailable: false }
    );
    expect(stats.prsLast4w).toBe(1);
    expect(stats.avgPrSizeLast4w).toBe(-1);
    expect(stats.medianPrSizeLast4w).toBe(-1);
  });

  it('aggregates window counts and authors', () => {
    const stats = aggregatePullRequests(
      [
        pr({
          number: 1,
          createdAt: '2026-07-28T00:00:00Z', // within 1w
          authorLogin: 'alice',
        }),
        pr({
          number: 2,
          createdAt: '2026-07-10T00:00:00Z', // within 4w, outside 1w
          authorLogin: 'bob',
        }),
        pr({
          number: 3,
          createdAt: '2026-05-15T00:00:00Z', // within 3m
          authorLogin: 'carol',
        }),
        pr({
          number: 4,
          createdAt: '2025-10-01T00:00:00Z', // within 12m
          authorLogin: 'dave',
        }),
        pr({
          number: 5,
          createdAt: '2024-10-01T00:00:00Z', // within 24m
          authorLogin: 'erin',
        }),
        pr({
          number: 6,
          createdAt: '2023-01-01T00:00:00Z', // older than 24m
          authorLogin: 'frank',
        }),
      ],
      { now: NOW }
    );

    expect(stats.lastPrAt).toBe('2026-07-28T00:00:00Z');
    expect(stats.prsLast1w).toBe(1);
    expect(stats.prsLast4w).toBe(2);
    expect(stats.prsLast3m).toBe(3);
    expect(stats.prsLast12m).toBe(4);
    expect(stats.prsLast24m).toBe(5);
    expect(stats.prAuthorsLast1w).toBe(1);
    expect(stats.prAuthorsLast4w).toBe(2);
    expect(stats.prAuthorsLast3m).toBe(3);
    expect(stats.prAuthorsLast12m).toBe(4);
    expect(stats.prAuthorsLast24m).toBe(5);
    // Both 4w PRs use the default 10 additions + 2 deletions.
    expect(stats.avgPrSizeLast4w).toBe(12);
    expect(stats.medianPrSizeLast4w).toBe(12);
  });

  it('averages additions + deletions over the last 4 weeks', () => {
    const stats = aggregatePullRequests(
      [
        pr({
          number: 1,
          createdAt: '2026-07-20T00:00:00Z',
          additions: 1000,
          deletions: 1000,
        }),
        pr({
          number: 2,
          createdAt: '2026-07-28T00:00:00Z',
          additions: 10,
          deletions: 0,
        }),
        pr({
          number: 3,
          createdAt: '2026-05-15T00:00:00Z',
          additions: 5000,
          deletions: 5000,
        }),
      ],
      { now: NOW }
    );

    expect(stats.prsLast4w).toBe(2);
    // (2000 + 10) / 2. The May PR is outside the window.
    expect(stats.avgPrSizeLast4w).toBe(1005);
    expect(stats.medianPrSizeLast4w).toBe(1005);
  });

  it('keeps the median on the typical PR when one PR is large', () => {
    const stats = aggregatePullRequests(
      [
        pr({ number: 1, createdAt: '2026-07-20T00:00:00Z', additions: 10, deletions: 0 }),
        pr({ number: 2, createdAt: '2026-07-21T00:00:00Z', additions: 10, deletions: 0 }),
        pr({ number: 3, createdAt: '2026-07-22T00:00:00Z', additions: 1000, deletions: 0 }),
      ],
      { now: NOW }
    );

    expect(stats.avgPrSizeLast4w).toBe(340);
    expect(stats.medianPrSizeLast4w).toBe(10);
  });

  it('rounds the 4-week average to the nearest line', () => {
    const stats = aggregatePullRequests(
      [
        pr({ number: 1, createdAt: '2026-07-20T00:00:00Z', additions: 1, deletions: 0 }),
        pr({ number: 2, createdAt: '2026-07-21T00:00:00Z', additions: 1, deletions: 1 }),
      ],
      { now: NOW }
    );

    expect(stats.avgPrSizeLast4w).toBe(2);
    expect(stats.medianPrSizeLast4w).toBe(2);
  });
});

describe('aggregateAuthors', () => {
  it('marks Azure author size and volume unavailable', () => {
    const rows = aggregateAuthors(
      [pr({ authorLogin: 'alice', createdAt: '2026-07-28T00:00:00Z' })],
      { now: NOW, sizeAvailable: false }
    );
    expect(rows[0].prsLast6m).toBe(1);
    expect(rows[0].avgPrSize).toBe(-1);
    expect(rows[0].volume6m).toBe(-1);
  });

  it('rolls up 1w/1m/3m/6m counts, avg size, and volume', () => {
    const rows = aggregateAuthors(
      [
        pr({
          authorLogin: 'alice',
          createdAt: '2026-07-28T00:00:00Z', // within 1w
          additions: 100,
          deletions: 20,
        }),
        pr({
          number: 2,
          authorLogin: 'alice',
          createdAt: '2026-07-15T00:00:00Z', // within 1m, outside 1w
          additions: 50,
          deletions: 10,
        }),
        pr({
          number: 3,
          authorLogin: 'alice',
          createdAt: '2026-05-15T00:00:00Z', // within 3m
          additions: 30,
          deletions: 0,
        }),
        pr({
          number: 4,
          authorLogin: 'alice',
          createdAt: '2026-03-01T00:00:00Z', // within 6m
          additions: 20,
          deletions: 0,
        }),
        pr({
          number: 5,
          authorLogin: 'bob',
          createdAt: '2026-07-25T00:00:00Z',
          additions: 10,
          deletions: 0,
        }),
        pr({
          number: 6,
          authorLogin: 'carol',
          createdAt: '2025-01-01T00:00:00Z', // older than 6m — ignored
          additions: 999,
          deletions: 999,
        }),
      ],
      { now: NOW }
    );

    expect(rows.map((r) => r.author)).toEqual(['alice', 'bob']);
    const alice = rows[0];
    expect(alice.prsLast1w).toBe(1);
    expect(alice.prsLast1m).toBe(2);
    expect(alice.prsLast3m).toBe(3);
    expect(alice.prsLast6m).toBe(4);
    // (120 + 60 + 30 + 20) / 4 = 230/4 = 57.5 → 58
    expect(alice.avgPrSize).toBe(58);
    // (100-20) + (50-10) + (30-0) + (20-0) = 170
    expect(alice.totalLines).toBe(170);
    // same-window churn (additions + deletions)
    expect(alice.volume1w).toBe(120);
    expect(alice.volume1m).toBe(180);
    expect(alice.volume3m).toBe(210);
    expect(alice.volume6m).toBe(230);
  });
});

describe('GitHubEnumerator.fetchPullRequestStats', () => {
  it('counts 24 months of metadata and diff-stats only the last 4 weeks', async () => {
    const page = (
      nodes: unknown[],
      hasNextPage: boolean,
      endCursor: string | null
    ) => ({
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage, endCursor },
            nodes,
          },
        },
      },
    });
    const recent = [
      {
        number: 2,
        state: 'OPEN',
        createdAt: '2026-07-28T00:00:00Z',
        additions: 30,
        deletions: 4,
        author: { login: 'bob' },
      },
      {
        number: 1,
        state: 'MERGED',
        createdAt: '2026-07-20T00:00:00Z',
        additions: 10,
        deletions: 1,
        author: { login: 'alice' },
      },
    ];
    const within24m = [
      {
        number: 3,
        state: 'MERGED',
        createdAt: '2026-05-15T00:00:00Z',
        additions: 500,
        deletions: 500,
        author: { login: 'carol' },
      },
    ];
    const olderThan24m = [
      {
        number: 4,
        state: 'MERGED',
        createdAt: '2024-01-01T00:00:00Z',
        additions: 9000,
        deletions: 9000,
        author: { login: 'dave' },
      },
    ];

    const pagesFor = () => [
      { after: null as string | null, body: page(recent, true, 'cursor-1') },
      { after: 'cursor-1', body: page(within24m, true, 'cursor-2') },
      { after: 'cursor-2', body: page(olderThan24m, true, 'cursor-3') },
    ];
    const metaPages = pagesFor();
    const diffPages = pagesFor();
    const calls: string[] = [];
    let metaQuery = '';

    const fetchMock = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (!url.includes('/graphql')) {
        throw new Error(`unexpected URL ${url}`);
      }
      const payload = JSON.parse(String(init.body ?? '{}')) as {
        query?: string;
        variables?: { cursor?: string | null };
      };
      const query = payload.query ?? '';
      const cursor = payload.variables?.cursor ?? null;
      const kind = query.includes('additions') ? 'diff' : 'meta';
      if (kind === 'meta' && cursor === null) metaQuery = query;
      calls.push(`${kind}:${String(cursor)}`);
      const pages = kind === 'diff' ? diffPages : metaPages;
      const found = pages.find((p) => p.after === cursor);
      if (!found) throw new Error(`no ${kind} page for cursor ${String(cursor)}`);
      pages.splice(pages.indexOf(found), 1);
      return new Response(JSON.stringify(found.body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const enumerator = new GitHubEnumerator('ghp_test', { request: { fetch: fetchMock } });
    const stats = await enumerator.fetchPullRequestStats('acme/api', { now: NOW });

    expect(metaQuery).not.toContain('additions');
    expect(calls.filter((call) => call.startsWith('meta:'))).toEqual([
      'meta:null',
      'meta:cursor-1',
      'meta:cursor-2',
    ]);
    expect(calls.filter((call) => call.startsWith('diff:'))).toEqual([
      'diff:null',
      'diff:cursor-1',
    ]);
    expect(stats.prsLast1w).toBe(1);
    expect(stats.prsLast4w).toBe(2);
    expect(stats.prsLast3m).toBe(3);
    expect(stats.prsLast24m).toBe(3);
    expect(stats.prAuthorsLast4w).toBe(2);
    // (30+4) and (10+1). The May PR is outside 4 weeks, so its 1000-line diff is ignored.
    expect(stats.avgPrSizeLast4w).toBe(23);
    expect(stats.medianPrSizeLast4w).toBe(23);
  });

  it('stops the author listing at 6 months', async () => {
    const page = (
      nodes: unknown[],
      hasNextPage: boolean,
      endCursor: string | null
    ) => ({
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage, endCursor },
            nodes,
          },
        },
      },
    });
    const pages = [
      {
        after: null as string | null,
        body: page(
          [
            {
              number: 1,
              state: 'MERGED',
              createdAt: '2026-07-20T00:00:00Z',
              additions: 10,
              deletions: 1,
              author: { login: 'alice' },
            },
          ],
          true,
          'cursor-1'
        ),
      },
      {
        after: 'cursor-1',
        body: page(
          [
            {
              number: 9,
              state: 'MERGED',
              createdAt: '2024-01-01T00:00:00Z',
              additions: 1,
              deletions: 1,
              author: { login: 'old' },
            },
          ],
          true,
          'cursor-2'
        ),
      },
    ];
    const calls: Array<string | null> = [];
    const fetchMock = (async (_input: string | URL | Request, init: RequestInit = {}) => {
      const payload = JSON.parse(String(init.body ?? '{}')) as {
        variables?: { cursor?: string | null };
      };
      const cursor = payload.variables?.cursor ?? null;
      calls.push(cursor);
      const found = pages.find((p) => p.after === cursor);
      if (!found) throw new Error(`no page for cursor ${String(cursor)}`);
      return new Response(JSON.stringify(found.body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const enumerator = new GitHubEnumerator('ghp_test', { request: { fetch: fetchMock } });
    const nodes = await enumerator.listPullRequests('acme/api', { now: NOW });

    expect(calls).toEqual([null, 'cursor-1']);
    expect(nodes.map((node) => node.number)).toEqual([1]);
  });

  it('throws a loud PullRequestFetchError when GraphQL fails', async () => {
    const fetchMock = (async () =>
      new Response(JSON.stringify({ message: 'Bad credentials' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;

    const enumerator = new GitHubEnumerator('ghp_bad', { request: { fetch: fetchMock } });
    await expect(enumerator.fetchPullRequestStats('acme/api')).rejects.toBeInstanceOf(
      PullRequestFetchError
    );
    await expect(enumerator.fetchPullRequestStats('acme/api')).rejects.toThrow(
      /Pull requests: Read-only/
    );
  });
});
