---
title: A grouped npm update installs conflicting workspace dependencies
date: 2026-12-15
module: npm workspaces
problem_type: test_failure
component: testing_framework
severity: medium
symptoms:
  - Dashboard tests fail with invalid React hook calls
  - Vite plugins have incompatible types
  - The reviewed canary generator cannot verify the toolchain
root_cause: dependency_issue
resolution_type: dependency_update
applies_when:
  - Dependabot updates multiple workspaces that share the root lockfile
tags: [dependabot, npm, workspaces, wrangler, react]
---

# A grouped npm update installs conflicting workspace dependencies

## Problem

The dashboard loaded two copies of React after a grouped update. Vite and
its plugins also resolved different versions. Some older dependencies still
appeared in the root lockfile even after a workspace had upgraded.

## Cause

Updating workspace manifests independently can leave the old packages at
the root and add newer copies under each app. The Agents SDK also requires
specific MCP peers. Upgrading only the directly declared MCP packages can
leave an older peer in use.

## Fix

Resolve the workspace changes together with the repository's pinned npm.
Check the Agents SDK's exact peer versions when choosing the MCP versions.
Use `npm ls --all --package-lock-only` to catch missing or invalid peers.
Inspect every locked copy of each affected dependency against its advisory.

After `npm ci`, check `npm ls react react-dom vite wrangler esbuild valibot`.
The dashboard needs a shared React instance and consistent Vite types.
Keep the reviewed tools at the root paths checked by
`generate-reviewed-canary.mjs`. Match Wrangler's esbuild version in both
that script and `build-gateway-release-candidate.mjs`, then update the
canary provenance test. Verify the dashboard and the installer with their
normal checks.
