---
title: A bundler update makes the release build refuse the dashboard
date: 2026-12-25
module: release tooling
problem_type: test_failure
component: tooling
severity: medium
symptoms:
  - "Release candidate build failed: payload_text_not_lf"
  - The release build fails on main although every check passed
root_cause: dependency_issue
resolution_type: dependency_update
applies_when:
  - vite or rolldown changes in the root lockfile
tags: [release, vite, rolldown, dashboard, dependabot]
---

# A bundler update makes the release build refuse the dashboard

## Problem

After an update to vite 8.4.4 with rolldown 1.5.1, the release candidate
build stopped with `payload_text_not_lf`. No payload file had Windows line
endings.

## Cause

The code also covers NUL characters. A dashboard dependency uses `\0` in a
template literal. The new rolldown wrote it into the bundle as a raw NUL byte;
1.4.0 kept the escape. Both are valid JavaScript, but release text must not
contain NUL. No check applied that rule to the built dashboard.

## Fix

Keep vite 8.4.3 and rolldown 1.4.0, as one shared copy, until a newer
rolldown keeps the escape. Do not loosen the release builder's rule.

## Prevention

`test/release-payload-layout.test.mjs` applies the same rule to every built
payload file, so a bundler update that does this fails `core-tests`.
