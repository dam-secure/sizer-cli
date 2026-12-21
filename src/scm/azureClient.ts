/**
 * Azure DevOps REST client.
 *
 * Auth is HTTP Basic with an empty username and the PAT as the password.
 * Azure often answers a bad token with HTTP 203 and an HTML sign-in page,
 * so this client treats non-JSON bodies as authentication failures.
 */

export const AZURE_API_VERSION = '7.1';
export const AZURE_DEVOPS_HOST = 'dev.azure.com';

export class AzureDevOpsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AzureDevOpsError';
  }
}

export interface AzureDevOpsClientOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
}

export interface AzureProject {
  id: string;
  name: string;
}

export interface AzureRepository {
  id: string;
  name: string;
  defaultBranch?: string | null;
  size?: number;
  remoteUrl?: string;
  isDisabled?: boolean;
  isFork?: boolean;
  project?: { id?: string; name?: string };
}

export interface AzureIdentity {
  uniqueName?: string;
  displayName?: string;
}

export interface AzurePullRequest {
  pullRequestId: number;
  status?: string;
  creationDate?: string;
  createdBy?: AzureIdentity;
  repository?: { id?: string; name?: string };
}

interface AzureListResponse<T> {
  count?: number;
  value?: T[];
}

export class AzureDevOpsClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly authHeader: string;

  constructor(
    readonly organization: string,
    token: string,
    options: AzureDevOpsClientOptions = {}
  ) {
    this.baseUrl =
      options.baseUrl ??
      `https://${AZURE_DEVOPS_HOST}/${encodeURIComponent(organization)}`;
    this.fetchImpl = options.fetch ?? fetch;
    this.authHeader = `Basic ${Buffer.from(`:${token}`, 'utf8').toString('base64')}`;
  }

  async listProjects(): Promise<AzureProject[]> {
    return this.getAllPages<AzureProject>('/_apis/projects');
  }

  async listRepositories(project?: string): Promise<AzureRepository[]> {
    const path = project
      ? `/${encodeURIComponent(project)}/_apis/git/repositories`
      : '/_apis/git/repositories';
    return this.getAllPages<AzureRepository>(path);
  }

  async listPullRequests(
    project: string,
    repositoryId: string,
    options: { minTime?: string; top?: number; maxPages?: number } = {}
  ): Promise<AzurePullRequest[]> {
    const top = options.top ?? 100;
    const items: AzurePullRequest[] = [];
    let skip = 0;
    let pages = 0;

    while (true) {
      const query: Record<string, string> = {
        'api-version': AZURE_API_VERSION,
        'searchCriteria.status': 'all',
        $top: String(top),
        $skip: String(skip),
      };
      if (options.minTime) {
        query['searchCriteria.minTime'] = options.minTime;
        query['searchCriteria.queryTimeRangeType'] = 'created';
      }
      const { body } = await this.getJson<{ value?: AzurePullRequest[] }>(
        `/${encodeURIComponent(project)}/_apis/git/repositories/${encodeURIComponent(repositoryId)}/pullrequests`,
        query
      );
      const page = Array.isArray(body.value) ? body.value : [];
      items.push(...page);
      pages += 1;
      if (page.length < top) break;
      if (options.maxPages !== undefined && pages >= options.maxPages) break;
      skip += top;
    }

    return items;
  }

  async getAllPages<T>(path: string): Promise<T[]> {
    const items: T[] = [];
    let continuation: string | undefined;

    do {
      const query: Record<string, string> = { 'api-version': AZURE_API_VERSION };
      if (continuation) query.continuationToken = continuation;
      const { body, continuationToken } = await this.getJson<AzureListResponse<T>>(
        path,
        query
      );
      if (Array.isArray(body.value)) items.push(...body.value);
      continuation = continuationToken;
    } while (continuation);

    return items;
  }

  async getJson<T>(
    path: string,
    query: Record<string, string> = {}
  ): Promise<{ body: T; continuationToken?: string }> {
    const url = new URL(path.replace(/^\//, ''), `${this.baseUrl.replace(/\/$/, '')}/`);
    for (const [key, value] of Object.entries(query)) {
      url.searchParams.set(key, value);
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: this.authHeader,
        },
      });
    } catch (err) {
      throw new AzureDevOpsError(
        `Azure DevOps request failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const continuationToken =
      response.headers.get('x-ms-continuationtoken') ?? undefined;
    const contentType = response.headers.get('content-type') ?? '';
    const text = await response.text();

    if (response.status === 203 || looksLikeHtml(contentType, text)) {
      throw new AzureDevOpsError(
        'Azure DevOps rejected the token. Check that the PAT has not expired and has Code (Read) and Project and Team (Read).'
      );
    }
    if (response.status === 401) {
      throw new AzureDevOpsError(
        'Azure DevOps rejected the token (401). Check that the PAT has not expired and has the right scopes.'
      );
    }
    if (response.status === 403) {
      throw new AzureDevOpsError(
        'Azure DevOps denied the request (403). The token likely lacks read access to this organization.'
      );
    }
    if (response.status === 404) {
      throw new AzureDevOpsError(
        `Azure DevOps returned 404 for organization "${this.organization}". Check ${'AZURE_DEVOPS_ORG'} and that the PAT can see that organization.`
      );
    }
    if (!response.ok) {
      throw new AzureDevOpsError(
        `Azure DevOps request failed (HTTP ${response.status}).`
      );
    }

    try {
      return {
        body: JSON.parse(text) as T,
        ...(continuationToken ? { continuationToken } : {}),
      };
    } catch {
      throw new AzureDevOpsError(
        'Azure DevOps returned a non-JSON response. Check that the PAT is valid for this organization.'
      );
    }
  }
}

function looksLikeHtml(contentType: string, body: string): boolean {
  if (contentType.toLowerCase().includes('text/html')) return true;
  const trimmed = body.trimStart().toLowerCase();
  return trimmed.startsWith('<!doctype html') || trimmed.startsWith('<html');
}
