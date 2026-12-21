/**
 * `--check-auth`: prove the selected provider credentials work.
 *
 * Azure lists projects, then counts repositories in the first project.
 * GitHub asks for the authenticated user. Neither path clones or sizes.
 */

import { preflight } from '../preflight.js';
import { resolveCredentials } from '../scm/credentials.js';
import { createSession } from '../scm/factory.js';
import type { ScmAuthCheckResult } from '../scm/types.js';

export interface CheckAuthCommandOptions {
  provider?: string;
  token?: string;
  quiet?: boolean;
  /** Test override — replaces process.env. */
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
}

export async function runCheckAuthCommand(
  options: CheckAuthCommandOptions = {}
): Promise<ScmAuthCheckResult> {
  await preflight({
    tokenFlag: options.token,
    env: options.env,
    checkGit: async () => {},
  });

  const env = options.env ?? process.env;
  const credentials = resolveCredentials({
    providerFlag: options.provider,
    tokenFlag: options.token,
    env,
  });
  const session = createSession(credentials, { fetch: options.fetch });
  if (!session.enumerator.checkAuth) {
    throw new Error(
      `Auth check is not implemented for provider "${credentials.provider}".`
    );
  }

  const result = await session.enumerator.checkAuth();
  if (!options.quiet) {
    process.stderr.write(formatAuthCheck(result));
  }
  return result;
}

export function formatAuthCheck(result: ScmAuthCheckResult): string {
  if (result.provider === 'azure') {
    const projects = result.projects ?? [];
    const lines = [
      `[sizer] Azure DevOps organization: ${result.organization ?? ''}`,
      `[sizer] projects: ${projects.length}`,
      ...projects.map((name) => `[sizer]   ${name}`),
    ];
    if (result.sampleRepositoryCount !== undefined) {
      lines.push(
        `[sizer] repositories in ${projects[0]}: ${result.sampleRepositoryCount}`
      );
    }
    return `${lines.join('\n')}\n`;
  }

  if (result.provider === 'github') {
    return `[sizer] GitHub authenticated as ${result.login ?? 'unknown'}\n`;
  }

  return `[sizer] ${result.provider} authenticated\n`;
}
