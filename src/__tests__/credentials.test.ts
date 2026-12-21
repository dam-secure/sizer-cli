import { describe, expect, it } from 'vitest';
import { PreflightError } from '../preflight.js';
import { resolveCredentials } from '../scm/credentials.js';

describe('resolveCredentials', () => {
  it('selects GitHub when only GHPAT is present', () => {
    expect(resolveCredentials({ env: { GHPAT: 'gh' } })).toEqual({
      provider: 'github',
      token: 'gh',
    });
  });

  it('selects Azure when only Azure credentials are present', () => {
    expect(
      resolveCredentials({
        env: { AZURE_DEVOPS_PAT: 'ado', AZURE_DEVOPS_ORG: 'acme' },
      })
    ).toEqual({
      provider: 'azure',
      token: 'ado',
      organization: 'acme',
    });
  });

  it('requires --provider when both GitHub and Azure credentials are present', () => {
    expect(() =>
      resolveCredentials({
        env: {
          GHPAT: 'gh',
          AZURE_DEVOPS_PAT: 'ado',
          AZURE_DEVOPS_ORG: 'acme',
        },
      })
    ).toThrow(/--provider github or --provider azure/);
  });

  it('lets --provider azure win when both credentials are present', () => {
    expect(
      resolveCredentials({
        providerFlag: 'azure',
        env: {
          GHPAT: 'gh',
          AZURE_DEVOPS_PAT: 'ado',
          AZURE_DEVOPS_ORG: 'acme',
        },
      })
    ).toEqual({
      provider: 'azure',
      token: 'ado',
      organization: 'acme',
    });
  });

  it('does not treat --token as an Azure PAT unless --provider azure is set', () => {
    expect(() =>
      resolveCredentials({
        tokenFlag: 'flag-token',
        env: { AZURE_DEVOPS_PAT: 'ado', AZURE_DEVOPS_ORG: 'acme' },
      })
    ).toThrow(/--provider github or --provider azure/);
  });

  it('uses --token as the Azure PAT when --provider azure is set', () => {
    expect(
      resolveCredentials({
        providerFlag: 'azure',
        tokenFlag: 'flag-token',
        env: { AZURE_DEVOPS_ORG: 'acme' },
      })
    ).toEqual({
      provider: 'azure',
      token: 'flag-token',
      organization: 'acme',
    });
  });

  it('requires AZURE_DEVOPS_ORG for Azure', () => {
    try {
      resolveCredentials({
        providerFlag: 'azure',
        env: { AZURE_DEVOPS_PAT: 'ado' },
      });
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(PreflightError);
      expect((err as Error).message).toContain('AZURE_DEVOPS_ORG');
    }
  });
});
