# Read and edit access

Connected MCP servers can expose read and edit tools through the gateway. In
**Sources**, connect the server, review its actual tool list, and select the
tools your team needs. For an installed source, use **Edit tools**. By default
new tools stay disabled until you select them. If you explicitly enable
**All tools**, future tools are included even before you review them. An
upgrade preserves your choice and the permissions granted by the provider.

An edit tool also needs permission at the provider. Authorize only the operations
and records you intend to share. Existing read-only grants and dedicated read-only
endpoints cannot acquire write authority merely by selecting another tool.
Provider credentials remain in your Cloudflare account.

## Review catalogue changes

Open **Edit tools** to see the available tools alongside your saved selection.
Choose **Refresh tools** to check again. Your gateway reads its own built-in
catalogues directly. For a shared remote connection, refresh requests a
[capability sync](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/#synchronize-the-mcp-server)
and reads the result from Cloudflare. If each user signs in separately,
the gateway can only read Cloudflare’s saved list. The check time shows
when the gateway read that list. The provider may have changed since
Cloudflare last synced it. After a failed sync, choose **Refresh tools**
again to retry. Reopening the editor keeps the failure visible.

An activated API tool may appear in your gateway before Cloudflare can
map it. If saving asks you to sync the connector, sync its capabilities
in Cloudflare and save your selection again.

**Review changes** compares the last successful check with the catalogue you
last reviewed. On the first review every available tool is new. A rename
appears as an unavailable name and a new name. Decide separately whether to
allow the new name. A changed input schema may require different arguments,
and an output change can affect an agent that processes the result. You can
only see changes to fields the source and Cloudflare supply. Even identical
metadata cannot establish that the provider still runs the same code.

Review the selection before you save. Refreshing alone never runs a tool or
changes assignments. A failed or incomplete check keeps the last successful
list available for reference. Check again before saving if the list is stale
or changed while you were reviewing it.

If the connector has a [Company](TOOL_METADATA.md#company-context), saving a
reviewed list also publishes its changed descriptions, because your gateway
serves its own copy of them. Reconnect your LLM client to load the new text.

Your gateway stores two bounded snapshots in your Cloudflare account.
Large catalogues show shorter previews. The gateway compares hashes of the
original fields even when only a preview fits. Changing a connector from
shared sign-in to a service token clears its previous catalogue.
The review history contains no invocation arguments,
results or credentials. Treat the descriptions and annotations as untrusted
provider content.

## Who can edit

Everyone assigned to a source can use its entire selected tool list. Ordinary
OAuth sources use the operator's shared upstream connection. A tool selection is
shared across those people; Team access does not offer a separate reader/editor
role. Use separate source endpoints and appropriately scoped upstream identities
when different people need different authority. Per-user upstream authentication,
where supported, still relies on that provider to enforce each identity's access.

There is no extra gateway approval for each call. Tool names, descriptions,
`readOnlyHint`, and `destructiveHint` are source-authored review aids. An edit tool
may create, update, delete, or trigger other effects depending on its provider
implementation; selecting it does not mean the gateway limits it to updates.

## Configuration and compatibility

Declarative configuration accepts `policy.capabilityMode: "read_only"` and
`"read_write"`. Use `read_write` when your exact `enabledTools` list includes
edits. Existing `read_only` configuration remains valid and retains its previous
plan hashes. Both modes require exact names and reject wildcard tool selection.
The mode records the intended source capability; it does not inspect tool
arguments or prove that a tool is read-only. Enforce read-only intent with
upstream credentials or a dedicated read-only endpoint.

The dashboard runtime and new installer plans advertise `read_write` support.
This describes what connected MCP servers may expose, not the permissions of
every installed source. Legacy saved status is accepted, and reading it does not
rewrite it. Hosted installation resource hashes retain their historical
`read_only` labels so updates, ownership verification, recovery, and removal
continue to recognize existing receipts. These labels are not sent to Cloudflare
as authorization controls. The actual Cloudflare policy remains default-deny
with exactly the selected tools enabled. Tool selection does not cover
[MCP Events](MCP_EVENTS.md), which Cloudflare forwards per connector.

Agent-authored API connectors, BigQuery and other dedicated readers, and
provider-specific read-only OAuth recipes retain their existing restrictions.
Read-only catalog recommendations remain read-only recommendations; allowing
generic MCP edits does not qualify a provider integration or broaden its scopes.

## Operation risks and verification

An agent mistake or malicious tool response can lead to an unwanted edit when
the caller has permission. The boundary is the assigned source, exact tool
selection, and provider-enforced authority. Review the actual operation and its
arguments against a synthetic or disposable provider account before enabling it
for your team. Verify that unselected tools and unauthorized records are denied.

A timeout or lost response does not establish that an edit failed. The gateway
does not add business-operation retries, rollback, or an exactly-once guarantee
to upstream calls. Check the provider's state before retrying an uncertain write;
use the provider's idempotency support when available. Gateway configuration
journals govern management changes, not arbitrary business-tool effects.

Local tests verify configuration acceptance, exact tool selection, unchanged
assignments, status compatibility, and disabled unselected tools using synthetic
providers. They do not establish a real provider's write behavior or a deployed
Cloudflare integration. No production source grant is changed by this code change.
