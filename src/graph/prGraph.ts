/**
 * On-disk PR "knowledge graph" for offline reporting iteration.
 *
 * Dump after a live GitHub fetch (`--dump`), reload with `--input` to skip
 * the network and re-run author/repo aggregations.
 */

import { readFile, writeFile } from 'node:fs/promises';
import type { PullRequestNode } from '../analyse/pullRequests.js';

export const PR_GRAPH_VERSION = 1 as const;

export interface PrGraphRepo {
  fullName: string;
  pullRequests: PullRequestNode[];
}

export interface PrGraph {
  version: typeof PR_GRAPH_VERSION;
  /** ISO timestamp when the graph was fetched/written. */
  fetchedAt: string;
  /** Scope string used for the fetch, if any. */
  scope: string;
  repos: PrGraphRepo[];
}

export async function writePrGraph(path: string, graph: PrGraph): Promise<void> {
  await writeFile(path, JSON.stringify(graph, null, 2) + '\n', 'utf8');
}

export async function readPrGraph(path: string): Promise<PrGraph> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    throw new Error(
      `Could not read PR graph from ${path}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `PR graph at ${path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  return validatePrGraph(parsed, path);
}

export function validatePrGraph(parsed: unknown, path = '<input>'): PrGraph {
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`PR graph at ${path} must be a JSON object.`);
  }
  const g = parsed as Record<string, unknown>;
  if (g.version !== PR_GRAPH_VERSION) {
    throw new Error(
      `PR graph at ${path} has unsupported version ${String(g.version)} (expected ${PR_GRAPH_VERSION}).`
    );
  }
  if (typeof g.fetchedAt !== 'string' || !g.fetchedAt) {
    throw new Error(`PR graph at ${path} is missing fetchedAt.`);
  }
  if (typeof g.scope !== 'string') {
    throw new Error(`PR graph at ${path} is missing scope.`);
  }
  if (!Array.isArray(g.repos)) {
    throw new Error(`PR graph at ${path} is missing repos[].`);
  }

  const repos: PrGraphRepo[] = g.repos.map((repo, i) => {
    if (!repo || typeof repo !== 'object') {
      throw new Error(`PR graph at ${path}: repos[${i}] must be an object.`);
    }
    const r = repo as Record<string, unknown>;
    if (typeof r.fullName !== 'string' || !r.fullName) {
      throw new Error(`PR graph at ${path}: repos[${i}].fullName is required.`);
    }
    if (!Array.isArray(r.pullRequests)) {
      throw new Error(`PR graph at ${path}: repos[${i}].pullRequests must be an array.`);
    }
    const pullRequests = r.pullRequests.map((pr, j) =>
      validatePrNode(pr, `${path}: repos[${i}].pullRequests[${j}]`)
    );
    return { fullName: r.fullName, pullRequests };
  });

  return {
    version: PR_GRAPH_VERSION,
    fetchedAt: g.fetchedAt,
    scope: g.scope,
    repos,
  };
}

export function flattenPullRequests(graph: PrGraph): PullRequestNode[] {
  const out: PullRequestNode[] = [];
  for (const repo of graph.repos) {
    out.push(...repo.pullRequests);
  }
  return out;
}

function validatePrNode(pr: unknown, label: string): PullRequestNode {
  if (!pr || typeof pr !== 'object') {
    throw new Error(`${label} must be an object.`);
  }
  const p = pr as Record<string, unknown>;
  if (typeof p.number !== 'number') throw new Error(`${label}.number must be a number.`);
  if (p.state !== 'OPEN' && p.state !== 'CLOSED' && p.state !== 'MERGED') {
    throw new Error(`${label}.state must be OPEN|CLOSED|MERGED.`);
  }
  if (typeof p.createdAt !== 'string') throw new Error(`${label}.createdAt must be a string.`);
  if (p.authorLogin !== null && typeof p.authorLogin !== 'string') {
    throw new Error(`${label}.authorLogin must be a string or null.`);
  }
  if (typeof p.additions !== 'number') throw new Error(`${label}.additions must be a number.`);
  if (typeof p.deletions !== 'number') throw new Error(`${label}.deletions must be a number.`);
  return {
    number: p.number,
    state: p.state,
    createdAt: p.createdAt,
    authorLogin: p.authorLogin,
    additions: p.additions,
    deletions: p.deletions,
  };
}
