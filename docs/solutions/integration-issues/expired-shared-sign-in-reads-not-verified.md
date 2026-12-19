---
title: An expired shared sign-in reads Not verified while Cloudflare still says connected
date: 2026-12-19
module: gateway worker
problem_type: integration_issue
component: api_layer
severity: medium
symptoms:
  - "One operator-connected OAuth connector shows Not verified"
  - "The connection could not be verified. Check again to get its current status."
  - "state unknown, reason check_failed"
  - "Authorization failed: needs_reauth"
  - "OAuth token refresh failed"
root_cause: logic_error
resolution_type: code_fix
applies_when:
  - one OAuth connector stopped working weeks after it was connected and the others are fine
  - Cloudflare lists the server with authentication_status connected and status error
tags: [cloudflare, mcp-server, oauth, token-refresh, connection-check, meta-ads, cf-cli]
---

# An expired shared sign-in reads Not verified

## Problem

A Meta Ads connector stopped answering 60 days after it was connected. The
Sources page showed **Not verified** with the generic text and a secondary
**Sign in again** button. Gateway Management still listed the connector as
installed, and `diagnose_mcp_source` showed only the successful sign-in from
two months earlier. Observed 2026-12-19; Cloudflare's last successful sync
was 60 days after the sign-in, to the hour.

## Cause

Cloudflare could no longer refresh the shared sign-in. Its server record
then read:

```json
{
  "authentication_status": "connected",
  "status": "error",
  "error_details": { "status_code": 401, "retryable": true, "is_upstream": true,
    "cause": "OAuth token refresh failed" }
}
```

The connection check reported **Reconnect required** in two cases: when
`authentication_status` was `required` or `stale`, or when the sync request
succeeded and its result carried a 401. Neither held. `authentication_status`
stayed `connected`, and `POST …/sync` failed as a request (`cf mcp servers
sync` prints an API envelope error; its HTTP status was not captured). A
failed management request says nothing about the upstream on its own, so
the check answered `unknown / check_failed`.

## Fix

After a refused sync, the check reads the server record once more. If it
still matches the gateway's configuration and records `status: error`, its
`error_details.status_code` is classified as for a successful sync: 401 is
**Reconnect required**, 403 **Access denied**, anything else **Connection
failed**. A record that reads `ready` after a refused sync stays **Not
verified**.

Gateway Management gained `check_mcp_source_connection`, so an agent sees
the same state as the dashboard.

## Tell it apart

```bash
npx cf mcp servers list
```

Compare `last_synced` with `last_successful_sync` and read `error_details`.
A sign-in that stopped refreshing has an old `last_successful_sync`, a 401
and `is_upstream: true`, while `authentication_status` can still say
`connected`.

## Prevention

Do not read `authentication_status` as proof of a working sign-in. Meta's
sign-in lasts about 60 days, so expect this at that interval for a Meta Ads
connector.
