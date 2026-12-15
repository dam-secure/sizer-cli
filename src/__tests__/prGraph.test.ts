import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  flattenPullRequests,
  readPrGraph,
  validatePrGraph,
  writePrGraph,
  type PrGraph,
} from '../graph/prGraph.js';
import { aggregateAuthors } from '../analyse/pullRequests.js';
import { runAuthorsCommand } from '../commands/authors.js';

const NOW = new Date('2026-08-01T00:00:00Z');

function sampleGraph(): PrGraph {
  return {
    version: 1,
    fetchedAt: '2026-08-01T00:00:00.000Z',
    scope: 'acme',
    repos: [
      {
        fullName: 'acme/api',
        pullRequests: [
          {
            number: 1,
            state: 'MERGED',
            createdAt: '2026-07-20T00:00:00Z',
            authorLogin: 'alice',
            additions: 100,
            deletions: 20,
          },
          {
            number: 2,
            state: 'OPEN',
            createdAt: '2026-05-15T00:00:00Z',
            authorLogin: 'alice',
            additions: 50,
            deletions: 10,
          },
        ],
      },
      {
        fullName: 'acme/web',
        pullRequests: [
          {
            number: 3,
            state: 'MERGED',
            createdAt: '2026-07-25T00:00:00Z',
            authorLogin: 'bob',
            additions: 10,
            deletions: 0,
          },
        ],
      },
    ],
  };
}

describe('prGraph', () => {
  let dir: string;

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('round-trips through write/read', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sizer-graph-'));
    const path = join(dir, 'graph.json');
    const graph = sampleGraph();
    await writePrGraph(path, graph);
    const loaded = await readPrGraph(path);
    expect(loaded).toEqual(graph);
    expect(flattenPullRequests(loaded)).toHaveLength(3);
  });

  it('rejects unsupported versions', () => {
    expect(() =>
      validatePrGraph({ ...sampleGraph(), version: 99 }, 'x.json')
    ).toThrow(/unsupported version/);
  });

  it('runAuthorsCommand --input aggregates without GitHub', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sizer-graph-'));
    const graphPath = join(dir, 'graph.json');
    const outPath = join(dir, 'authors.csv');
    await writeFile(graphPath, JSON.stringify(sampleGraph()), 'utf8');

    const result = await runAuthorsCommand({
      input: graphPath,
      output: outPath,
      format: 'csv',
      quiet: true,
      now: NOW,
    });

    expect(result.rows.map((r) => r.author)).toEqual(['alice', 'bob']);
    expect(result.rows[0].prs_last_6m).toBe(2);
    const csv = await readFile(outPath, 'utf8');
    expect(csv).toContain('alice');
    expect(csv).toContain('bob');

    // Same numbers as aggregating the flattened graph directly.
    const direct = aggregateAuthors(flattenPullRequests(sampleGraph()), { now: NOW });
    expect(result.rows[0].volume_6m).toBe(direct[0].volume6m);
  });

  it('runAuthorsCommand --input --repos keeps only the named repos', async () => {
    dir = await mkdtemp(join(tmpdir(), 'sizer-graph-'));
    const graphPath = join(dir, 'graph.json');
    const outPath = join(dir, 'authors.csv');
    await writeFile(graphPath, JSON.stringify(sampleGraph()), 'utf8');

    const result = await runAuthorsCommand({
      input: graphPath,
      output: outPath,
      format: 'csv',
      quiet: true,
      repos: 'acme/web',
      now: NOW,
    });

    expect(result.rows.map((r) => r.author)).toEqual(['bob']);
    expect(result.graph?.repos.map((repo) => repo.fullName)).toEqual(['acme/web']);
  });
});
