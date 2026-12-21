/**
 * Provider credential detection.
 *
 * A single provider's credentials are enough to select that provider.
 * `--provider` is required only when both GitHub and Azure credentials
 * are present. `--token` is a GitHub PAT unless `--provider azure` is set.
 */

import {
  ENV_AZURE_ORG,
  ENV_AZURE_PAT,
  ENV_TOKEN,
  PreflightError,
  SIZER_ENV_FILENAME,
} from '../preflight.js';
import type { ScmCredentials, ScmProviderId } from './types.js';

export { ENV_AZURE_ORG, ENV_AZURE_PAT };

const PROVIDER_IDS: readonly ScmProviderId[] = [
  'github',
  'gitlab',
  'bitbucket',
  'azure',
];

export interface ResolveCredentialsOptions {
  providerFlag?: string;
  tokenFlag?: string;
  env: NodeJS.ProcessEnv;
}

export function parseProviderFlag(
  raw: string | undefined
): ScmProviderId | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = raw.trim().toLowerCase();
  if ((PROVIDER_IDS as readonly string[]).includes(value)) {
    return value as ScmProviderId;
  }
  throw new PreflightError(
    `Unknown --provider "${raw}". Use github or azure.`
  );
}

export function resolveCredentials(
  options: ResolveCredentialsOptions
): ScmCredentials {
  const providerFlag = parseProviderFlag(options.providerFlag);
  const githubToken = githubTokenFrom(options.tokenFlag, options.env, providerFlag);
  const azureToken = azureTokenFrom(options.tokenFlag, options.env, providerFlag);
  const azureOrg = nonEmpty(options.env[ENV_AZURE_ORG]);

  const githubPresent = Boolean(githubToken);
  const azurePresent = Boolean(azureToken);

  let provider: ScmProviderId;
  if (providerFlag) {
    provider = providerFlag;
  } else if (githubPresent && azurePresent) {
    throw new PreflightError(
      'Both GitHub and Azure DevOps credentials are present. Pass --provider github or --provider azure.'
    );
  } else if (azurePresent) {
    provider = 'azure';
  } else if (githubPresent) {
    provider = 'github';
  } else {
    throw new PreflightError(missingCredentialsMessage());
  }

  if (provider === 'gitlab' || provider === 'bitbucket') {
    throw new PreflightError(
      `${provider} support is planned for v2; not implemented yet.`
    );
  }

  if (provider === 'azure') {
    if (!azureToken) {
      throw new PreflightError(
        `Missing Azure DevOps PAT. Set ${ENV_AZURE_PAT}, add ${ENV_AZURE_PAT}=<pat> to ${SIZER_ENV_FILENAME}, or pass --token with --provider azure.`
      );
    }
    if (!azureOrg) {
      throw new PreflightError(
        `Missing Azure DevOps organization. Set ${ENV_AZURE_ORG} or add ${ENV_AZURE_ORG}=<organisation> to ${SIZER_ENV_FILENAME}.`
      );
    }
    return { provider: 'azure', token: azureToken, organization: azureOrg };
  }

  if (!githubToken) {
    throw new PreflightError(missingGitHubTokenMessage());
  }
  return { provider: 'github', token: githubToken };
}

function githubTokenFrom(
  tokenFlag: string | undefined,
  env: NodeJS.ProcessEnv,
  providerFlag: ScmProviderId | undefined
): string | undefined {
  if (providerFlag === 'azure') return undefined;
  return nonEmpty(tokenFlag) ?? nonEmpty(env[ENV_TOKEN]);
}

function azureTokenFrom(
  tokenFlag: string | undefined,
  env: NodeJS.ProcessEnv,
  providerFlag: ScmProviderId | undefined
): string | undefined {
  const fromEnv = nonEmpty(env[ENV_AZURE_PAT]);
  if (fromEnv) return fromEnv;
  if (providerFlag === 'azure') return nonEmpty(tokenFlag);
  return undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value && value.length > 0) return value;
  return undefined;
}

function missingCredentialsMessage(): string {
  return (
    `Missing SCM credentials. For GitHub, pass --token <pat>, set ${ENV_TOKEN}, or add ${ENV_TOKEN}=<pat> to ${SIZER_ENV_FILENAME}. ` +
    `For Azure DevOps, set ${ENV_AZURE_PAT} and ${ENV_AZURE_ORG} in ${SIZER_ENV_FILENAME}.`
  );
}

function missingGitHubTokenMessage(): string {
  return (
    `Missing GitHub PAT. Pass --token <pat>, set ${ENV_TOKEN}, or add ${ENV_TOKEN}=<pat> to ${SIZER_ENV_FILENAME}.\n` +
    `Docker: docker run --env-file ${SIZER_ENV_FILENAME} ...  (do not prefix the line with export).\n` +
    `\n` +
    `To create a fine-grained PAT:\n` +
    `  1. https://github.com/settings/personal-access-tokens/new\n` +
    `  2. Repository access: All repositories (or select the target org's repos)\n` +
    `  3. Permissions ▸ Repository ▸ Metadata: Read-only (auto-included)\n` +
    `  4. Permissions ▸ Repository ▸ Contents: Read-only\n` +
    `  5. Permissions ▸ Repository ▸ Pull requests: Read-only\n` +
    `  6. Generate, copy, and put ${ENV_TOKEN}=<pat> in ${SIZER_ENV_FILENAME}.`
  );
}
