import { describe, expect, it } from 'vitest';
import { AzureDevOpsClient, AzureDevOpsError } from '../scm/azureClient.js';
import { AzureDevOpsEnumerator } from '../scm/azure.js';
import { formatAuthCheck, runCheckAuthCommand } from '../commands/checkAuth.js';

function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {}
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...init.headers },
  });
}

describe('AzureDevOpsClient', () => {
  it('sends Basic auth to the organization projects URL', async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, auth: headers.get('Authorization') });
      return jsonResponse({ count: 1, value: [{ id: '1', name: 'App' }] });
    };

    const client = new AzureDevOpsClient('acme', 'secret-pat', { fetch: fetchMock });
    await expect(client.listProjects()).resolves.toEqual([{ id: '1', name: 'App' }]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain('https://dev.azure.com/acme/_apis/projects');
    expect(calls[0].url).toContain('api-version=7.1');
    expect(calls[0].auth).toBe(
      `Basic ${Buffer.from(':secret-pat', 'utf8').toString('base64')}`
    );
  });

  it('follows continuation tokens', async () => {
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('continuationToken=page-2')) {
        return jsonResponse({ value: [{ id: '2', name: 'Two' }] });
      }
      return jsonResponse(
        { value: [{ id: '1', name: 'One' }] },
        { headers: { 'x-ms-continuationtoken': 'page-2' } }
      );
    };

    const client = new AzureDevOpsClient('acme', 'pat', { fetch: fetchMock });
    await expect(client.listProjects()).resolves.toEqual([
      { id: '1', name: 'One' },
      { id: '2', name: 'Two' },
    ]);
  });

  it('treats HTTP 203 HTML as an auth failure', async () => {
    const fetchMock: typeof fetch = async () =>
      new Response('<html>sign in</html>', {
        status: 203,
        headers: { 'content-type': 'text/html' },
      });
    const client = new AzureDevOpsClient('acme', 'pat', { fetch: fetchMock });
    await expect(client.listProjects()).rejects.toBeInstanceOf(AzureDevOpsError);
    await expect(client.listProjects()).rejects.toThrow(/rejected the token/);
  });

  it('maps 401 to an auth error that does not include the PAT', async () => {
    const fetchMock: typeof fetch = async () =>
      jsonResponse({ message: 'unauthorized' }, { status: 401 });
    const client = new AzureDevOpsClient('acme', 'super-secret-pat', {
      fetch: fetchMock,
    });
    try {
      await client.listProjects();
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(AzureDevOpsError);
      expect((err as Error).message).toMatch(/401/);
      expect((err as Error).message).not.toContain('super-secret-pat');
    }
  });
});

describe('AzureDevOpsEnumerator pull requests', () => {
  it('maps completed PRs and leaves size unavailable', async () => {
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/pullrequests')) {
        expect(url).toContain('searchCriteria.status=all');
        expect(url).toContain('searchCriteria.minTime=');
        return jsonResponse({
          value: [
            {
              pullRequestId: 7,
              status: 'completed',
              creationDate: '2026-07-20T00:00:00Z',
              createdBy: { uniqueName: 'pat@example.com', displayName: 'Pat' },
            },
          ],
        });
      }
      if (url.includes('/_apis/git/repositories')) {
        return jsonResponse({
          value: [
            {
              id: 'r1',
              name: 'api',
              defaultBranch: 'refs/heads/main',
              project: { name: 'Resume Hub' },
              remoteUrl: 'https://dev.azure.com/acme/Resume Hub/_git/api',
            },
          ],
        });
      }
      throw new Error(`unexpected ${url}`);
    };

    const enumerator = new AzureDevOpsEnumerator('pat', 'acme', { fetch: fetchMock });
    await enumerator.enumerate(
      { provider: 'azure', organization: 'acme' },
      { includeArchived: true, includeForks: true }
    );
    const stats = await enumerator.fetchPullRequestStats('Resume Hub/api', {
      now: new Date('2026-08-01T00:00:00Z'),
    });
    expect(stats.prsLast4w).toBe(1);
    expect(stats.avgPrSizeLast4w).toBe(-1);
    expect(stats.medianPrSizeLast4w).toBe(-1);

    const nodes = await enumerator.listPullRequests('Resume Hub/api', {
      now: new Date('2026-08-01T00:00:00Z'),
    });
    expect(nodes[0]).toMatchObject({
      number: 7,
      state: 'MERGED',
      authorLogin: 'pat@example.com',
    });
  });
});

describe('AzureDevOpsEnumerator.checkAuth', () => {
  it('lists projects and counts repos in the first project', async () => {
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/_apis/git/repositories')) {
        return jsonResponse({
          value: [
            { id: 'r1', name: 'api' },
            { id: 'r2', name: 'web' },
          ],
        });
      }
      return jsonResponse({ value: [{ id: 'p1', name: 'Platform' }] });
    };

    const enumerator = new AzureDevOpsEnumerator('pat', 'acme', { fetch: fetchMock });
    await expect(enumerator.checkAuth()).resolves.toEqual({
      provider: 'azure',
      organization: 'acme',
      projects: ['Platform'],
      sampleRepositoryCount: 2,
    });
  });
});

describe('runCheckAuthCommand', () => {
  it('prints Azure project names from mocked responses', async () => {
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/_apis/git/repositories')) {
        return jsonResponse({ value: [{ id: 'r1', name: 'api' }] });
      }
      return jsonResponse({ value: [{ id: 'p1', name: 'Platform' }] });
    };

    const chunks: string[] = [];
    const stderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    try {
      const result = await runCheckAuthCommand({
        provider: 'azure',
        env: {
          AZURE_DEVOPS_ORG: 'acme',
          AZURE_DEVOPS_PAT: 'ado-pat',
        },
        fetch: fetchMock,
        quiet: false,
      });
      expect(result.projects).toEqual(['Platform']);
      expect(chunks.join('')).toContain('Azure DevOps organization: acme');
      expect(chunks.join('')).toContain('Platform');
      expect(chunks.join('')).not.toContain('ado-pat');
    } finally {
      process.stderr.write = stderrWrite;
    }
  });
});

describe('formatAuthCheck', () => {
  it('formats Azure project names', () => {
    expect(
      formatAuthCheck({
        provider: 'azure',
        organization: 'acme',
        projects: ['Platform'],
        sampleRepositoryCount: 2,
      })
    ).toContain('projects: 1');
  });
});
