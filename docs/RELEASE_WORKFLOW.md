# Release workflow

The [Release workflow](../.github/workflows/release.yml) builds, signs and
publishes a gateway release in GitHub Actions, so a release needs no
maintainer's computer. Anyone who can run workflows here can start it. Nothing
is signed or published until a person approves it.

**It is off until a maintainer completes the setup below.** Without the
protected environment the first job refuses, and that job holds no credential.

It runs the same reviewed scripts as a release from a computer. An offline
rehearsal on Linux on 24 December 2026 reproduced the manifest of
`gateway-v0.2.64` byte for byte and ran every step with a throwaway key and a
local bucket. The live calls to Google, Cloudflare and GitHub have not run yet.

## Run a release

1. Start **Actions → Release → Run workflow** on `main` with the next version
   and a channel. An agent may do this when you ask for a release.
2. The `candidate` job checks that the commit passed `check`, that the version
   is new, and that the approval cannot be skipped. It builds the release and
   shows its version, channel, commit and hashes in the run summary.
3. Compare that summary with what you asked for, then approve the `release`
   environment. **Agents never approve.**
4. The `release` job rebuilds the candidate, stops unless it is identical to
   the one you approved, and then signs and publishes it.

| Channel | Result |
| --- | --- |
| `canary` | Signed files in the release bucket and a GitHub prerelease. No gateway is offered it. |
| `stable` | The same as a full release, then the hosted installer is deployed with the new pin, which offers the release to installed gateways. |

One approval covers all of it. Approve a stable release only when you would
also be content for every gateway on that channel to install it: a gateway with
a [management token](MANAGEMENT_TOKEN.md) can update without another person
approving. No gateway is updated by the workflow itself.

## Set it up

You need to do this yourself, from a computer that already holds the signing
key. Never put the key in GitHub, a cloud session, a repository or a chat.

### 1. Move signing into a key service

The workflow signs with Google Cloud KMS, which signs without revealing the
key. AWS KMS does not fit: it accepts at most 4 KB per signature and a release
statement is about 14 KB. Google supports this signature type in software keys,
not in hardware ones.

1. In a Google Cloud project used for nothing else, create an import-only key
   with algorithm `ec-sign-ed25519`, and
   [import the existing release key](https://docs.cloud.google.com/kms/docs/importing-a-key)
   as PKCS #8 DER. Keep the existing encrypted backup.
2. Check that KMS reports the public key in the `release-verification.json` of
   any published release. Then sign a 14 KB test message.

If Google refuses the import, or either check fails, stop. Do not use a new key:
installed gateways trust only the existing one, and replacing it is a
[separate migration](RELEASING.md#signing-key-lifecycle).

### 2. Let only this workflow use it

Create a workload identity provider for `https://token.actions.githubusercontent.com`
that maps `google.subject` to `assertion.sub`, with this condition:

```text
assertion.sub == 'repo:ankka-ai/ankka-mcp-gateway:environment:release' &&
assertion.workflow_ref == 'ankka-ai/ankka-mcp-gateway/.github/workflows/release.yml@refs/heads/main'
```

Grant that one subject **Cloud KMS CryptoKey Signer** on the key and nothing
else. No Google credential is stored in GitHub.

### 3. Protect the approval

In the repository's **Settings → Environments**, create `release`:

- **Required reviewers:** a maintainer.
- **Allow administrators to bypass:** off.
- **Deployment branches:** selected branches, `main` only.

A run an agent starts with your GitHub sign-in counts as yours, so **Prevent
self-review** works only with a second maintainer. For the same reason, confirm
that your agents' GitHub access cannot approve deployments before you add the
values below.

### 4. Add the values to that environment

Add them to the `release` environment, never to the repository.

| Name | Kind | Value |
| --- | --- | --- |
| `RELEASE_KEY_ID`, `RELEASE_PUBLIC_KEY` | Variable | `keyId` and `publicKey` from `release-verification.json` |
| `RELEASE_KMS_KEY_VERSION` | Secret | `projects/…/cryptoKeyVersions/…` |
| `RELEASE_KMS_PROVIDER` | Secret | `projects/…/locations/global/workloadIdentityPools/…/providers/…` |
| `CLOUDFLARE_ACCOUNT_ID`, `RELEASE_BUCKET` | Secret | The account and bucket that hold releases. Logs here are public, so these are secrets to keep them masked. |
| `CLOUDFLARE_API_TOKEN` | Secret | A token for that account only, able to write the release bucket and deploy the installer Worker and its domain |
| `RELEASE_GITHUB_TOKEN` | Secret | A fine-grained token for this repository only, with **Contents: write** and **Administration: read**. The built-in token cannot confirm that releases are immutable. |

### 5. Prove it on canary

Release a `canary` version first. Confirm the GitHub release verifies and that
installed gateways are not offered it. Only then use `stable`.

## If a run stops

- **Before "Publish the signed files":** nothing left the runner. Fix the cause
  and start a new run.
- **At or after it:** the version's files may exist and cannot be overwritten.
  Do not retry that version. Check the release bucket and the GitHub release,
  then release the next version.
- **"the installer was not deployed" or "stable does not offer":** the release is
  published. Check what `/api/releases/stable` offers before acting.

To switch the workflow off, disable it in **Actions**, or remove the signer
grant in Google Cloud. A release from a maintainer's computer keeps working.
