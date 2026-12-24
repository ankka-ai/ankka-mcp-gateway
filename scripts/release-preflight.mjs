// The Release workflow's gate. It runs before the job that can sign, and
// refuses unless a person has to approve that job. Read docs/RELEASE_WORKFLOW.md.
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const RELEASE = /^gateway-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const GITHUB_ACTIONS_APP_ID = 15368;
export const RELEASE_ENVIRONMENT = 'release';

function version(tag) {
  const match = RELEASE.exec(tag ?? '');
  return match ? match.slice(1).map(Number) : null;
}

function newer(left, right) {
  const index = left.findIndex((part, position) => part !== right[position]);
  return index >= 0 && left[index] > right[index];
}

/**
 * Why this release may not proceed, as fixed codes; empty when it may. `api`
 * reads one GitHub API path and rejects when GitHub does not answer 200.
 */
export async function releaseRefusals({ repository, ref, commit, release, api }) {
  const refusals = [];
  const read = async (path) => { try { return await api(`repos/${repository}/${path}`); } catch { return null; } };
  if (ref !== 'refs/heads/main') refusals.push('not_started_from_main');

  const wanted = version(release);
  const [releases, tag] = await Promise.all([read('releases?per_page=100'), read(`git/matching-refs/tags/${release}`)]);
  if (!wanted) refusals.push('release_name_invalid');
  else if (!Array.isArray(releases) || !Array.isArray(tag)) refusals.push('releases_unreadable');
  else if (tag.some((entry) => entry.ref === `refs/tags/${release}`) ||
      !releases.map((entry) => version(entry.tag_name)).every((existing) => !existing || newer(wanted, existing))) {
    refusals.push('release_not_newer');
  }

  const checks = await read(`commits/${commit}/check-runs?check_name=check&filter=latest&per_page=100`);
  const gate = checks?.check_runs?.filter((run) => run.app?.id === GITHUB_ACTIONS_APP_ID) ?? [];
  if (gate.length === 0 || !gate.every((run) => run.conclusion === 'success')) refusals.push('check_not_passed');

  // GitHub creates a missing environment, without any protection, the first
  // time a job names it. So its protection is proven here, where nothing can sign.
  const environment = await read(`environments/${RELEASE_ENVIRONMENT}`);
  const branches = await read(`environments/${RELEASE_ENVIRONMENT}/deployment-branch-policies`);
  if (!environment) refusals.push('approval_environment_missing');
  else {
    if (!environment.protection_rules?.some((rule) => rule.type === 'required_reviewers' && rule.reviewers?.length > 0)) {
      refusals.push('approval_reviewer_missing');
    }
    if (environment.can_admins_bypass !== false) refusals.push('approval_can_be_bypassed');
    const allowed = branches?.branch_policies ?? [];
    if (allowed.length !== 1 || allowed[0].name !== 'main' || (allowed[0].type ?? 'branch') !== 'branch') {
      refusals.push('approval_not_limited_to_main');
    }
  }
  return refusals;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const refusals = await releaseRefusals({
    repository: process.env.GITHUB_REPOSITORY, ref: process.env.GITHUB_REF, commit: process.env.GITHUB_SHA,
    release: process.env.RELEASE,
    api: async (path) => JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 })),
  });
  if (refusals.length > 0) {
    process.stderr.write(`Release refused: ${refusals.join(', ')}. See docs/RELEASE_WORKFLOW.md.\n`);
    process.exitCode = 1;
  } else process.stdout.write('Release preflight passed.\n');
}
