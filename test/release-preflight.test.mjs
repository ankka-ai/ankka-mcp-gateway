import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { releaseRefusals } from '../scripts/release-preflight.mjs';

const COMMIT = 'a'.repeat(40);
const GOOD = Object.freeze({
  'releases?per_page=100': [{ tag_name: 'gateway-v0.2.9' }, { tag_name: 'gateway-v0.1.82' }],
  'git/matching-refs/tags/gateway-v0.2.10': [],
  [`commits/${COMMIT}/check-runs?check_name=check&filter=latest&per_page=100`]: { check_runs: [{ app: { id: 15368 }, conclusion: 'success' }] },
  'environments/release': { can_admins_bypass: false, protection_rules: [{ type: 'required_reviewers', reviewers: [{ type: 'User' }] }] },
  'environments/release/deployment-branch-policies': { branch_policies: [{ name: 'main', type: 'branch' }] },
});

function refusals(answers = {}, input = {}) {
  const all = { ...GOOD, ...answers };
  return releaseRefusals({ repository: 'example/gateway', ref: 'refs/heads/main', commit: COMMIT, release: 'gateway-v0.2.10',
    api: async (path) => {
      const value = all[path.replace('repos/example/gateway/', '')];
      if (value === undefined) throw new Error('not_found');
      return value;
    }, ...input });
}

test('a newer release from a checked main commit may ask for approval', async () => {
  assert.deepEqual(await refusals(), []);
});

test('an environment that would not stop for a person is refused', async () => {
  const environment = GOOD['environments/release'];
  assert.deepEqual(await refusals({ 'environments/release': undefined }), ['approval_environment_missing']);
  assert.deepEqual(await refusals({ 'environments/release': { ...environment, protection_rules: [{ type: 'branch_policy' }] } }),
    ['approval_reviewer_missing']);
  assert.deepEqual(await refusals({ 'environments/release': { protection_rules: environment.protection_rules } }),
    ['approval_can_be_bypassed']);
  for (const policies of [undefined, { branch_policies: [] }, { branch_policies: [{ name: '*', type: 'branch' }] },
    { branch_policies: [{ name: 'main', type: 'branch' }, { name: 'claude/*', type: 'branch' }] }]) {
    assert.deepEqual(await refusals({ 'environments/release/deployment-branch-policies': policies }), ['approval_not_limited_to_main']);
  }
});

test('an unchecked commit, another branch and a reused or older version are refused', async () => {
  const checks = `commits/${COMMIT}/check-runs?check_name=check&filter=latest&per_page=100`;
  for (const runs of [[], [{ app: { id: 15368 }, conclusion: null }], [{ app: { id: 1 }, conclusion: 'success' }]]) {
    assert.deepEqual(await refusals({ [checks]: { check_runs: runs } }), ['check_not_passed']);
  }
  assert.deepEqual(await refusals({}, { ref: 'refs/heads/topic' }), ['not_started_from_main']);
  assert.deepEqual(await refusals({}, { release: 'v0.2.10; echo' }), ['release_name_invalid']);
  assert.deepEqual(await refusals({ 'releases?per_page=100': undefined }), ['releases_unreadable']);
  assert.deepEqual(await refusals({ 'releases?per_page=100': [{ tag_name: 'gateway-v0.3.0' }] }), ['release_not_newer']);
  assert.deepEqual(await refusals({ 'git/matching-refs/tags/gateway-v0.2.10': [{ ref: 'refs/tags/gateway-v0.2.10' }] }), ['release_not_newer']);
});

test('only the job that waits for approval can reach a credential', async () => {
  const workflow = await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  const [before, release, ...rest] = workflow.split(/^ {2}release:$/mu);
  assert.equal(rest.length, 0);
  assert.match(before, /^permissions: \{\}$/mu);
  assert.match(before, /run: node scripts\/release-preflight\.mjs/u);
  assert.doesNotMatch(before, /secrets\.|id-token|: write/u);
  assert.match(release, /^ {4}needs: candidate$/mu);
  assert.match(release, /^ {4}environment: release$/mu);
  // Inputs reach the shell as environment values, never as script text.
  assert.doesNotMatch(workflow.replaceAll(/^ +[A-Z_]+: \$\{\{.*\}\}$/gmu, ''), /run:[^\n]*\$\{\{|^ {10,}[^\n]*\$\{\{/mu);
});
