/**
 * Azure DevOps enumerator.
 *
 * Lists Git repositories across the organization, clones with a PAT-injected
 * URL, and maps pull-request metadata onto the shared sizing pipeline.
 * Azure does not return additions/deletions, so size fields stay unavailable.
 */

import {
  aggregatePullRequests,
  PullRequestFetchError,
  type PullRequestNode,
  type PullRequestStats,
  type PullRequestState,
} from '../analyse/pullRequests.js';
import {
  AzureDevOpsClient,
  AzureDevOpsError,
  type AzureDevOpsClientOptions,
  type AzurePullRequest,
  type AzureRepository,
} from './azureClient.js';
import type {
  EnumerateOptions,
  RepoListing,
  ScmAuthCheckResult,
  ScmEnumerator,
  ScmScope,
} from './types.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const COUNT_WINDOW_DAYS = 730;
const AUTHOR_WINDOW_DAYS = 180;

interface AzureRepoRef {
  project: string;
  id: string;
}

export function buildAzureCloneUrl(httpsUrl: string, token: string): string {
  const u = new URL(httpsUrl);
  u.username = '';
  u.password = token;
  return u.toString();
}

export class AzureDevOpsEnumerator implements ScmEnumerator {
  readonly client: AzureDevOpsClient;
  private readonly token: string;
  private readonly reposByFullName = new Map<string, AzureRepoRef>();

  constructor(
    token: string,
    organization: string,
    options: AzureDevOpsClientOptions = {}
  ) {
    this.token = token;
    this.client = new AzureDevOpsClient(organization, token, options);
  }

  async checkAuth(): Promise<ScmAuthCheckResult> {
    const projects = await this.client.listProjects();
    const names = projects.map((project) => project.name);
    let sampleRepositoryCount: number | undefined;
    if (names[0]) {
      const repos = await this.client.listRepositories(names[0]);
      sampleRepositoryCount = repos.length;
    }
    return {
      provider: 'azure',
      organization: this.client.organization,
      projects: names,
      ...(sampleRepositoryCount !== undefined ? { sampleRepositoryCount } : {}),
    };
  }

  async enumerate(
    scope: ScmScope,
    opts: EnumerateOptions
  ): Promise<RepoListing[]> {
    if (scope.provider !== 'azure') {
      throw new Error(
        `AzureDevOpsEnumerator received non-azure scope: ${scope.provider}`
      );
    }

    let raw: AzureRepository[];
    try {
      raw = await this.client.listRepositories(scope.project);
    } catch (err) {
      throw mapAzureError(err);
    }

    const listings: RepoListing[] = [];
    for (const repo of raw) {
      const listing = this.toListing(repo);
      if (!listing) continue;
      if (
        scope.project &&
        projectOf(listing.fullName) !== scope.project.toLowerCase()
      ) {
        continue;
      }
      if (!opts.includeArchived && listing.isArchived) continue;
      if (!opts.includeForks && listing.isFork) continue;
      listings.push(listing);
    }
    return listings;
  }

  async probePullRequestAccess(fullName: string): Promise<void> {
    const ref = await this.resolveRepo(fullName);
    try {
      await this.client.listPullRequests(ref.project, ref.id, {
        top: 1,
        maxPages: 1,
      });
    } catch (err) {
      throw mapAzurePullRequestError(err, fullName);
    }
  }

  async fetchPullRequestStats(
    fullName: string,
    options: { now?: Date } = {}
  ): Promise<PullRequestStats> {
    const nodes = await this.loadPullRequests(
      fullName,
      COUNT_WINDOW_DAYS,
      options.now
    );
    return aggregatePullRequests(nodes, {
      now: options.now,
      sizeAvailable: false,
    });
  }

  async listPullRequests(
    fullName: string,
    options: { now?: Date } = {}
  ): Promise<PullRequestNode[]> {
    return this.loadPullRequests(fullName, AUTHOR_WINDOW_DAYS, options.now);
  }

  private async loadPullRequests(
    fullName: string,
    windowDays: number,
    now: Date | undefined
  ): Promise<PullRequestNode[]> {
    const ref = await this.resolveRepo(fullName);
    const nowDate = now ?? new Date();
    const minTime = new Date(
      nowDate.getTime() - windowDays * MS_PER_DAY
    ).toISOString();
    try {
      const raw = await this.client.listPullRequests(ref.project, ref.id, {
        minTime,
      });
      return raw.map(toPullRequestNode);
    } catch (err) {
      throw mapAzurePullRequestError(err, fullName);
    }
  }

  private async resolveRepo(fullName: string): Promise<AzureRepoRef> {
    const cached = this.reposByFullName.get(fullName.toLowerCase());
    if (cached) return cached;

    const { project, name } = splitAzureFullName(fullName);
    const repos = await this.client.listRepositories(project);
    for (const repo of repos) {
      this.toListing(repo);
    }
    const found = this.reposByFullName.get(`${project}/${name}`.toLowerCase());
    if (!found) {
      throw new PullRequestFetchError(
        `Cannot fetch pull requests for unknown Azure repository "${fullName}".`
      );
    }
    return found;
  }

  private toListing(repo: AzureRepository): RepoListing | null {
    const project = repo.project?.name?.trim();
    const name = repo.name?.trim();
    if (!project || !name || !repo.id) return null;

    const fullName = `${project}/${name}`;
    this.reposByFullName.set(fullName.toLowerCase(), {
      project,
      id: repo.id,
    });

    const remoteUrl =
      repo.remoteUrl ??
      `https://dev.azure.com/${encodeURIComponent(this.client.organization)}/${encodeURIComponent(project)}/_git/${encodeURIComponent(name)}`;
    const defaultBranch = stripRefsHeads(repo.defaultBranch ?? '');

    return {
      fullName,
      cloneUrl: buildAzureCloneUrl(remoteUrl, this.token),
      defaultBranch,
      sizeKb: Math.round((repo.size ?? 0) / 1024),
      pushedAt: '',
      isArchived: Boolean(repo.isDisabled),
      isFork: Boolean(repo.isFork),
      isEmpty: !defaultBranch,
    };
  }
}

function stripRefsHeads(branch: string): string {
  return branch.replace(/^refs\/heads\//, '');
}

function projectOf(fullName: string): string {
  return fullName.split('/')[0]?.toLowerCase() ?? '';
}

function splitAzureFullName(fullName: string): { project: string; name: string } {
  const slash = fullName.indexOf('/');
  if (slash <= 0 || slash === fullName.length - 1) {
    throw new PullRequestFetchError(
      `Cannot fetch pull requests for invalid repository name "${fullName}".`
    );
  }
  return { project: fullName.slice(0, slash), name: fullName.slice(slash + 1) };
}

function toPullRequestNode(pr: AzurePullRequest): PullRequestNode {
  return {
    number: pr.pullRequestId,
    state: normalizeAzurePrState(pr.status),
    createdAt: pr.creationDate ?? '',
    authorLogin:
      pr.createdBy?.uniqueName?.trim() ||
      pr.createdBy?.displayName?.trim() ||
      null,
    additions: 0,
    deletions: 0,
  };
}

function normalizeAzurePrState(status: string | undefined): PullRequestState {
  const value = (status ?? '').toLowerCase();
  if (value === 'active') return 'OPEN';
  if (value === 'completed') return 'MERGED';
  return 'CLOSED';
}

function mapAzureError(err: unknown): Error {
  if (err instanceof AzureDevOpsError) return err;
  return new Error(
    `Azure DevOps enumeration failed: ${err instanceof Error ? err.message : String(err)}`
  );
}

function mapAzurePullRequestError(
  err: unknown,
  fullName: string
): PullRequestFetchError {
  if (err instanceof PullRequestFetchError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new PullRequestFetchError(
    `Failed to fetch pull requests for ${fullName}. ` +
      `Check that the Azure DevOps PAT has Code (Read).\n` +
      `Underlying error: ${message.split('\n')[0]}`
  );
}
