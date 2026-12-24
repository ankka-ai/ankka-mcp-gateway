#!/usr/bin/env node

// Signs one release candidate with an Ed25519 key held in Google Cloud KMS.
// The key never leaves KMS. The Release workflow's own GitHub identity is
// exchanged for a short-lived Google token, so no Google credential is stored
// anywhere. See docs/RELEASE_WORKFLOW.md.
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import * as v from 'valibot';

import { prepareSignedReleasePublishPlan, writeSignedReleasePublishDirectory } from './sign-gateway-release.mjs';

const KEY_VERSION = /^projects\/[a-z0-9-]+\/locations\/[a-z0-9-]+\/keyRings\/[A-Za-z0-9_-]+\/cryptoKeys\/[A-Za-z0-9_-]+\/cryptoKeyVersions\/[1-9][0-9]*$/u;
const PROVIDER = /^projects\/[0-9]+\/locations\/global\/workloadIdentityPools\/[a-z0-9-]+\/providers\/[a-z0-9-]+$/u;
const BASE64_SIGNATURE = /^[A-Za-z0-9+/]{86}==$/u;
const REQUEST_TIMEOUT_MS = 20_000;
const FLAGS = ['--release-dir', '--release', '--channel', '--key-id', '--public-key', '--out'];
const environmentSchema = v.object({
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: v.pipe(v.string(), v.nonEmpty()),
  ACTIONS_ID_TOKEN_REQUEST_URL: v.pipe(v.string(), v.url(), v.startsWith('https://')),
  RELEASE_KMS_KEY_VERSION: v.pipe(v.string(), v.regex(KEY_VERSION)),
  RELEASE_KMS_PROVIDER: v.pipe(v.string(), v.regex(PROVIDER)),
});

/** Fixed codes only: a provider's own error text never reaches the public log. */
export class ReleaseKmsError extends Error {
  constructor(code) {
    super(code);
    this.name = 'ReleaseKmsError';
    this.code = code;
  }
}

async function requestJson(fetchImpl, url, init, schema, code) {
  let body;
  try {
    const response = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!response.ok) throw new ReleaseKmsError(`${code}_http_${response.status}`);
    body = await response.json();
  } catch (error) {
    if (error instanceof ReleaseKmsError) throw error;
    throw new ReleaseKmsError(`${code}_unavailable`);
  }
  const parsed = v.safeParse(schema, body);
  if (!parsed.success) throw new ReleaseKmsError(`${code}_answer_invalid`);
  return parsed.output;
}

function jsonPost(body, headers = {}) {
  return { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) };
}

/** A `signStatement` callback for one KMS key version, authorized by the running workflow job. */
export function createKmsStatementSigner(environment, fetchImpl = fetch) {
  const parsed = v.safeParse(environmentSchema, environment);
  if (!parsed.success) throw new ReleaseKmsError('release_kms_not_configured');
  const { ACTIONS_ID_TOKEN_REQUEST_TOKEN: requestBearer, ACTIONS_ID_TOKEN_REQUEST_URL: requestUrl,
    RELEASE_KMS_KEY_VERSION: keyVersion, RELEASE_KMS_PROVIDER: provider } = parsed.output;
  return async (statement) => {
    const identityUrl = new URL(requestUrl);
    identityUrl.searchParams.set('audience', `https://iam.googleapis.com/${provider}`);
    const identity = await requestJson(fetchImpl, identityUrl.href, { headers: { authorization: `Bearer ${requestBearer}` } },
      v.object({ value: v.pipe(v.string(), v.nonEmpty()) }), 'release_identity');
    const exchanged = await requestJson(fetchImpl, 'https://sts.googleapis.com/v1/token', jsonPost({
      audience: `//iam.googleapis.com/${provider}`,
      grantType: 'urn:ietf:params:oauth:grant-type:token-exchange',
      requestedTokenType: 'urn:ietf:params:oauth:token-type:access_token',
      scope: 'https://www.googleapis.com/auth/cloudkms',
      subjectToken: identity.value,
      subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt',
    }), v.object({ access_token: v.pipe(v.string(), v.nonEmpty()) }), 'release_exchange');
    const signed = await requestJson(fetchImpl, `https://cloudkms.googleapis.com/v1/${keyVersion}:asymmetricSign`,
      jsonPost({ data: Buffer.from(statement).toString('base64') }, { authorization: `Bearer ${exchanged.access_token}` }),
      v.object({ signature: v.pipe(v.string(), v.regex(BASE64_SIGNATURE)) }), 'release_kms');
    return Buffer.from(signed.signature, 'base64');
  };
}

function parseArguments(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    if (!FLAGS.includes(flag) || Object.hasOwn(values, flag) || !argv[index + 1] || argv[index + 1].startsWith('--')) {
      throw new ReleaseKmsError('release_arguments_invalid');
    }
    values[flag] = argv[index + 1];
  }
  if (!FLAGS.every((flag) => Object.hasOwn(values, flag))) throw new ReleaseKmsError('release_arguments_invalid');
  return values;
}

export async function runKmsReleaseSigningCli({ argv, environment, stdout, stderr, fetchImpl = fetch }) {
  // The signer reports one fixed failure for everything, so keep the reason the key service gave us.
  let reason = 'release_signing_failed';
  try {
    const options = parseArguments(argv);
    const signStatement = createKmsStatementSigner(environment, fetchImpl);
    const prepared = await prepareSignedReleasePublishPlan({
      channel: options['--channel'],
      keyId: options['--key-id'],
      publicKey: options['--public-key'],
      release: options['--release'],
      releaseDirectory: options['--release-dir'],
      signStatement: async (statement) => {
        try { return await signStatement(statement); } catch (error) { reason = error.code; throw error; }
      },
    });
    await writeSignedReleasePublishDirectory(prepared, options['--out']);
    stdout.write(`Signed ${prepared.release} for ${prepared.channel}: artifact ${prepared.artifactSha256}\n`);
    return 0;
  } catch (error) {
    if (error instanceof ReleaseKmsError) reason = error.code;
    stderr.write(`Release signing failed: ${reason}. Nothing was published.\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await runKmsReleaseSigningCli({
    argv: process.argv.slice(2), environment: process.env, stdout: process.stdout, stderr: process.stderr,
  });
}
