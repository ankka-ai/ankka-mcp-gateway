import * as v from 'valibot'

// These source identities also bind existing installations to their Cloudflare resources.
export const ESSENTIALS_SOURCE_ID = 'source-666565646261636b'
export const RETIRED_GUIDE_ID = 'source-67756964656d6170'
const sourceAuthModeSchema = v.picklist(['none', 'oauth', 'access_service_token'])
/**
 * Where you write a service-token source's credential: identifiers only. The gateway never handles the token.
 */
const credentialTargetSchema = v.strictObject({
  accountId: v.pipe(v.string(), v.regex(/^[a-f0-9]{32}$/u)),
  serverId: v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9-]{0,31}$/u)),
})
export type CredentialTarget = v.InferOutput<typeof credentialTargetSchema>
const cloudflareSourceUrlSchema = v.pipe(v.string(), v.regex(/^https:\/\/dash\.cloudflare\.com\/[a-f0-9]{32}\/one\/access-controls\/ai-controls\/mcp-server\/edit\/[a-z0-9_-]+$/u))
const sourceStatusSchema = v.picklist(['installed', 'draft'])
const runtimeOperationSchema = v.picklist(['update', 'rollback'])
const actionStatusSchema = v.picklist([
  'authorization_required',
  'applying',
  'succeeded',
  'failed',
  'recovery_required',
])
const runtimeVersionSchema = v.strictObject({
  release: v.string(),
  artifactSha256: v.string(),
})
const preparedActionSchema = v.strictObject({
  schemaVersion: v.literal(1),
  actionId: v.string(),
  status: v.literal('authorization_required'),
  expiresAt: v.string(),
  handoffUrl: v.string(),
})
const sourceApplyResultSchema = v.union([
  preparedActionSchema,
  v.strictObject({ schemaVersion: v.literal(1), actionId: v.string(),
    status: v.literal('succeeded'), expiresAt: v.string() }),
])
const controlPlaneOriginSchema = v.pipe(
  v.string(),
  v.check(validControlPlaneOrigin),
)
const gatewayStatusSchema = v.strictObject({
  schemaVersion: v.literal(1),
  status: v.literal('ready'),
  controlPlaneOrigin: controlPlaneOriginSchema,
  release: v.string(),
  gateway: v.strictObject({
    name: v.string(),
    hostname: v.string(),
    mcpUrl: v.string(),
    capabilityMode: v.picklist(['read_only', 'read_write']),
    codeMode: v.literal('default_on'),
  }),
  source: v.nullable(v.strictObject({
    label: v.string(),
    endpoint: v.string(),
    enabledTools: v.array(v.string()),
  })),
  access: v.strictObject({
    administratorCount: v.number(),
    memberCount: v.number(),
  }),
  // The one machine identity the gateway admits; null on every gateway the hosted installer deploys.
  serviceIdentity: v.optional(v.nullable(v.strictObject({ clientId: v.string() }))),
  updatedAt: v.string(),
})
export const toolMetadataSchema = v.array(v.strictObject({
  name: v.string(),
  alias: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(40), v.regex(/^[a-zA-Z0-9]+([_-][a-zA-Z0-9]+)*$/u))),
  description: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(2000))),
}))
export type ToolMetadata = v.InferOutput<typeof toolMetadataSchema>
interface InstalledSourceDetailsInput { schemaVersion: number; revision: number; label: string; company?: string }
interface InstalledToolsInput { schemaVersion: number; revision: number; enabledTools: string[]; toolMetadata?: ToolMetadata; sharedConnection?: true; allTools?: boolean; catalogueDigest?: string }
export const sourceConnectionSchema = v.strictObject({
  schemaVersion: v.literal(1),
  sourceId: v.string(),
  state: v.picklist(['connected', 'authorization_required', 'service_auth_required', 'forbidden', 'unavailable', 'unknown', 'user_managed']),
  reason: v.nullable(v.picklist(['management_credential_required', 'lifecycle_pending', 'configuration_changed', 'source_missing', 'check_failed', 'check_pending'])),
  checkedAt: v.nullable(v.pipe(v.string(), v.isoTimestamp())),
  reconnectUrl: v.optional(cloudflareSourceUrlSchema),
  credentialTarget: v.optional(credentialTargetSchema),
})
export type SourceConnection = v.InferOutput<typeof sourceConnectionSchema>

const managedSourceSchema = v.strictObject({
  company: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(80))),
  id: v.string(),
  label: v.string(),
  url: v.string(),
  authMode: sourceAuthModeSchema,
  onBehalfOfUser: v.boolean(),
  enabledTools: v.array(v.string()),
  allTools: v.optional(v.boolean()),
  status: sourceStatusSchema,
  toolMetadata: v.optional(toolMetadataSchema),
  // The public Meta App ID of a Meta Ads connector's last completed sign-in.
  metaAppId: v.optional(v.pipe(v.string(), v.regex(/^[1-9][0-9]{0,31}$/u))),
})
const managedSourcesSchema = v.strictObject({
  schemaVersion: v.literal(1),
  revision: v.number(),
  applyMode: v.picklist(['oauth_per_action', 'account_token']),
  installationEnabled: v.optional(v.boolean(), false),
  // The release a rollback can still restore today and no longer could once a source installation starts;
  // null or absent whenever installing decides nothing about rollback. The gateway decides, never this page.
  installEndsRollbackTo: v.optional(v.nullable(v.string())),
  removalEnabled: v.optional(v.boolean()),
  removalCredentialConfigured: v.optional(v.boolean()),
  pendingRemoval: v.optional(v.nullable(v.strictObject({ sourceId: v.pipe(v.string(), v.regex(/^source-[a-f0-9]{16}$/u)) }))),
  // An installed sign-in source moving to its Access service token, while the gateway's journal is open.
  tokenSwitch: v.optional(v.nullable(v.strictObject({
    sourceId: v.pipe(v.string(), v.regex(/^source-[a-f0-9]{16}$/u)),
    phase: v.picklist(['create_armed', 'credential', 'moving', 'returning', 'retiring']),
    reason: v.nullable(v.string()),
    credentialTarget: credentialTargetSchema,
    canRollback: v.boolean(),
    // Gateway Management: the gateway creates and writes the token itself, so there is no command to show.
    managed: v.optional(v.literal(true)),
  }))),
  sources: v.array(managedSourceSchema),
})
const discoveredToolSchema = v.strictObject({
  name: v.string(),
  title: v.nullish(v.string()),
  description: v.nullish(v.string()),
  readOnlyHint: v.nullish(v.boolean()),
  destructiveHint: v.nullish(v.boolean()),
  openWorldHint: v.nullish(v.boolean()),
  defaultSelected: v.optional(v.boolean()),
})
const sourceDiscoverySchema = v.strictObject({
  schemaVersion: v.literal(1),
  status: v.picklist(['discovered', 'authorization_required', 'service_token_required']),
  endpoint: v.string(),
  protocolVersion: v.nullable(v.string()),
  authentication: sourceAuthModeSchema,
  tools: v.array(discoveredToolSchema),
  connectionBlock: v.optional(v.literal('source_google_shared_oauth_unsupported')),
  // The endpoint sits behind a self-hosted Access application in your account, so it can use a service token.
  serviceTokenAvailable: v.optional(v.literal(true)),
})
const bigQuerySetupsSchema = v.strictObject({
  schemaVersion: v.literal(1), available: v.boolean(), setups: v.array(v.strictObject({
    sourceId: v.string(), actionId: v.string(), ready: v.boolean(), credentialRequired: v.boolean(), recoveryRequired: v.boolean(),
    pendingResource: v.optional(v.nullable(v.picklist(['application', 'worker', 'domain']))),
    failure: v.optional(v.nullable(v.strictObject({ stage: v.picklist(['application', 'worker', 'domain']),
      httpStatus: v.nullable(v.pipe(v.number(), v.safeInteger(), v.minValue(100), v.maxValue(599))),
    }))),
  })),
})
const bigQueryPreparedSchema = v.strictObject({
  schemaVersion: v.literal(1), actionId: v.string(), sourceId: v.string(), expiresAt: v.string(), handoffUrl: v.string(),
})
export type BigQuerySetups = v.InferOutput<typeof bigQuerySetupsSchema>
export type BigQueryPrepared = v.InferOutput<typeof bigQueryPreparedSchema>
export interface BigQuerySetupInput {
  company?: string
  revision: number
  label: string
  configuration: { queryProjectId: string; allowedDatasets: { projectId: string; datasetId: string }[] }
  readOnlyConfirmed: true
}

const BIGQUERY_PREFLIGHT_FAILURE = /^bigquery_(?:google_key_invalid|google_auth_(?:unavailable|response_invalid|http_[1-5][0-9]{2})|google_query_(?:unavailable|rejected|http_[1-5][0-9]{2})|google_response_invalid|runtime_unavailable|setup_failed)$/u
export function isBigQueryPreflightFailure(code: string | null): code is string {
  return code !== null && BIGQUERY_PREFLIGHT_FAILURE.test(code)
}

const sourceActionFailureCodes = new Set([
  'source_context_too_large', 'source_action_denied', 'source_action_recovery_required', 'source_action_state_unavailable',
  'source_action_conflict', 'source_action_drift', 'source_discovery_failed', 'source_action_invalid',
  'source_action_authorization_failed', 'source_resource_collision', 'source_action_legacy_policy',
  'source_connection_required', 'source_sync_required', 'source_tools_mismatch', 'bigquery_setup_required',
  // A sign-in source waits with nothing enabled: for its tools to be chosen, then for the chosen tools to be attached.
  'source_tools_required', 'source_tools_chosen', 'source_removal_required',
  // A service-token source waits for you to write its token into Cloudflare.
  'source_credential_required',
])
/** Who prepared an action: an administrator, or the gateway's one configured service identity. */
const actorKindSchema = v.optional(v.picklist(['human', 'service']))
const sourceActionSchema = v.strictObject({
  schemaVersion: v.literal(1),
  actionId: v.string(),
  sourceId: v.string(),
  actorKind: actorKindSchema,
  status: actionStatusSchema,
  expiresAt: v.string(),
  failureCode: v.nullable(v.pipe(v.string(), v.transform((code) => sourceActionFailureCodes.has(code) || isBigQueryPreflightFailure(code) ? code : 'source_action_failed'))),
})
const sourceActionStateSchema = v.picklist([
  'authorization_required', 'authorization_expired', 'applying', 'succeeded', 'failed', 'recovery_required',
])
const sourceActionPointerSchema = v.strictObject({
  kind: v.picklist(['source', 'runtime', 'teardown', 'team', 'management_credential', 'source_removal']),
  actionId: v.pipe(v.string(), v.regex(/^action_[A-Za-z0-9_-]{32}$/u)),
  sourceId: v.optional(v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,31}$/u))),
})
const sourceActionSummarySchema = v.strictObject({
  ...sourceActionSchema.entries,
  actionId: sourceActionPointerSchema.entries.actionId,
  sourceId: v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,31}$/u)),
  issuedAt: v.string(),
  state: sourceActionStateSchema,
  canCancel: v.boolean(),
  canRenew: v.optional(v.boolean()),
  connectionUrl: v.optional(cloudflareSourceUrlSchema),
  credentialTarget: v.optional(credentialTargetSchema),
})
const sourceActionsSchema = v.strictObject({
  schemaVersion: v.literal(1),
  actions: v.array(sourceActionSummarySchema),
  blockingAction: v.nullable(sourceActionPointerSchema),
  // From the installation's durable record: removal has begun deleting. The removal journal alone forgets an
  // interrupted attempt once a later authorization replaces it. Absent when the gateway could not read the record.
  removalStarted: v.optional(v.boolean()),
})
/**
 * The real tools of a paused sign-in installation, from Cloudflare's synced list. Cloudflare types a synced tool as an
 * untyped map, so the gateway passes on a title, a description or a hint only when the record carries it; `tools` is
 * empty unless `state` is `ready`.
 */
const sourceActionToolsSchema = v.strictObject({
  schemaVersion: v.literal(1),
  actionId: sourceActionPointerSchema.entries.actionId,
  sourceId: v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,31}$/u)),
  state: v.picklist(['connection_required', 'service_auth_required', 'sync_required', 'unsupported', 'ready']),
  tools: v.pipe(v.array(discoveredToolSchema), v.maxLength(500)),
})
const catalogueReviewSchema = v.strictObject({
  checkedAt: v.nullable(v.pipe(v.string(), v.isoTimestamp())),
  reviewedAt: v.nullable(v.pipe(v.string(), v.isoTimestamp())),
  digest: v.nullable(v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u))),
  refresh: v.picklist(['gateway', 'sync', 'cached']),
  error: v.nullable(v.picklist(['unavailable', 'incomplete', 'sync_failed'])),
  changes: v.pipe(v.array(v.strictObject({
    name: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
    status: v.picklist(['new', 'changed', 'unavailable']),
    fields: v.array(v.picklist(['title', 'description', 'inputSchema', 'outputSchema', 'annotations'])),
    previousDescription: v.optional(v.string()),
  })), v.maxLength(1000)),
})
const installedSourceToolsSchema = v.strictObject({
  schemaVersion: v.literal(1),
  sourceId: v.pipe(v.string(), v.regex(/^source-[a-f0-9]{16}$/u)),
  revision: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  state: sourceActionToolsSchema.entries.state,
  tools: sourceActionToolsSchema.entries.tools,
  enabledTools: v.pipe(v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(128))), v.maxLength(500)),
  allTools: v.optional(v.boolean()),
  pendingAllTools: v.optional(v.nullable(v.boolean())),
  catalogueSource: v.optional(v.literal('gateway')),
  review: v.optional(catalogueReviewSchema),
  toolMetadata: v.optional(toolMetadataSchema),
  pendingToolMetadata: v.optional(v.nullable(toolMetadataSchema)),
  pendingTools: v.nullable(v.pipe(v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(128))), v.minLength(1), v.maxLength(500))),
})
const sourceAuthorizationSchema = v.strictObject({
  schemaVersion: v.literal(1),
  authorizationUrl: v.pipe(v.string(), v.maxLength(16384), v.url(), v.check((value) => {
    try {
      const url = new URL(value)
      return url.protocol === 'https:' && !url.username && !url.password && !url.hash
    } catch { return false }
  })),
  expiresAt: v.string(),
})
export type SourceAuthorization = v.InferOutput<typeof sourceAuthorizationSchema>
const oauthScopesSchema = v.pipe(
  v.array(v.pipe(v.string(), v.maxLength(256), v.regex(/^[\x21\x23-\x5B\x5D-\x7E]+$/u))),
  v.maxLength(100),
  v.check(scopes => new Set(scopes).size === scopes.length && scopes.join(' ').length <= 4096),
)
const sourcePermissionsSchema = v.pipe(v.strictObject({
  schemaVersion: v.literal(1),
  supportedScopes: v.pipe(oauthScopesSchema, v.minLength(1)),
  selectedScopes: oauthScopesSchema,
}), v.check(({ supportedScopes, selectedScopes }) => selectedScopes.every(scope => supportedScopes.includes(scope))))
export type SourcePermissions = v.InferOutput<typeof sourcePermissionsSchema>
/** A saved tool choice: the draft revision the paused installation is now bound to, and its exact allowlist. */
const sourceToolChoiceSchema = v.strictObject({
  allTools: v.optional(v.boolean()),
  schemaVersion: v.literal(1),
  actionId: sourceActionPointerSchema.entries.actionId,
  sourceId: v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,31}$/u)),
  revision: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  enabledTools: v.pipe(v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(128))), v.minLength(1), v.maxLength(500)),
})
const sourceActionConflictReasonSchema = v.picklist([
  'draft_changed', 'source_pending', 'lifecycle_pending', 'recovery_required',
])
const sourceActionConflictSchema = v.strictObject({
  reason: v.optional(sourceActionConflictReasonSchema),
  action: v.optional(sourceActionPointerSchema),
})
const runtimeUpdateSchema = v.strictObject({
  schemaVersion: v.literal(1),
  channel: v.picklist(['canary', 'stable']),
  status: v.picklist(['available', 'up_to_date', 'newer_than_channel', 'unavailable']),
  current: v.nullable(runtimeVersionSchema),
  available: v.nullable(v.strictObject({
    release: v.string(),
    artifactSha256: v.string(),
    sourceCommit: v.string(),
    classification: v.strictObject({
      kind: v.literal('normal'),
      updaterProtocol: v.literal(2),
      changes: v.array(v.string()),
      excludes: v.array(v.string()),
    }),
    notes: v.array(v.string()),
  })),
  rollback: v.union([
    v.strictObject({ available: v.literal(false) }),
    // A previous release is recorded, but the gateway's saved state no longer allows restoring it.
    v.strictObject({ available: v.literal(false), reason: v.literal('minimum_runtime_release'), release: v.string() }),
    v.strictObject({
      available: v.literal(true),
      release: v.string(),
      artifactSha256: v.string(),
      dataRollback: v.literal(false),
    }),
  ]),
})
const runtimeActionSchema = v.strictObject({
  schemaVersion: v.literal(1),
  actionId: v.string(),
  operation: runtimeOperationSchema,
  status: actionStatusSchema,
  stage: v.nullable(v.string()),
  from: runtimeVersionSchema,
  to: runtimeVersionSchema,
  expiresAt: v.string(),
  failureCode: v.nullable(v.string()),
  /** The release of the gateway entrypoint that answered; absent from a gateway release before it was reported. */
  servingRelease: v.optional(v.string()),
  /** The target already serves here while the gateway has not yet recorded the action as succeeded. */
  journalPending: v.optional(v.boolean()),
})
// The removal journal never records `succeeded`: once the connected resources are gone the action reads `gateway_removed`.
const teardownActionStatusSchema = v.picklist([
  'authorization_required',
  'applying',
  'gateway_removed',
  'failed',
  'recovery_required',
])
const teardownActionSchema = v.strictObject({
  schemaVersion: v.literal(1),
  actionId: v.string(),
  status: teardownActionStatusSchema,
  expiresAt: v.string(),
  failureCode: v.nullable(v.string()),
})
const teamActionSchema = v.strictObject({
  ...teardownActionSchema.entries,
  status: actionStatusSchema,
  action: v.optional(v.literal('access')),
  actorKind: actorKindSchema,
  canCancel: v.optional(v.boolean(), false),
})
const teamActionResultSchema = v.strictObject({
  schemaVersion: v.literal(1),
  action: v.strictObject({
    ...teamActionSchema.entries,
    status: v.picklist(['applying', 'succeeded', 'failed', 'recovery_required']),
  }),
})
const TEAM_MAX_SOURCES = 32
const teamEmailSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(254))
const teamSourceIdSchema = v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,31}$/u))
const teamMemberSchema = v.strictObject({
  email: teamEmailSchema,
  allSources: v.optional(v.boolean()),
  dashboardAccess: v.optional(v.boolean()),
  sourceIds: v.pipe(v.array(teamSourceIdSchema), v.maxLength(TEAM_MAX_SOURCES)),
})
const teamMembersSchema = v.array(teamMemberSchema)
const teamGrantSchema = v.strictObject({
  id: v.pipe(v.string(), v.regex(/^team-[a-f0-9]{16}$/u)),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(80)),
  memberEmails: v.pipe(v.array(teamEmailSchema), v.maxLength(500)),
  sourceIds: v.pipe(v.array(teamSourceIdSchema), v.maxLength(TEAM_MAX_SOURCES)),
  allSources: v.optional(v.boolean()),
})
const teamGrantsSchema = v.pipe(v.array(teamGrantSchema), v.maxLength(16))
// An agent signs in with its own Cloudflare Access service token. The gateway keeps only the token's client id
// and token id, never its secret. Its sources are either an explicit list or `teamId`, which follows that team.
const agentGrantSchema = v.strictObject({
  id: v.pipe(v.string(), v.regex(/^agent-[a-f0-9]{16}$/u)),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(80)),
  clientId: v.pipe(v.string(), v.regex(/^[a-f0-9]{32}\.access$/u)),
  tokenId: v.pipe(v.string(), v.regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u)),
  enabled: v.boolean(),
  teamId: v.optional(v.pipe(v.string(), v.regex(/^team-[a-f0-9]{16}$/u))),
  sourceIds: v.optional(v.pipe(v.array(teamSourceIdSchema), v.maxLength(TEAM_MAX_SOURCES))),
  // The tools it may call through the agent entrance, by connector and exact upstream name.
  tools: v.optional(v.pipe(v.array(v.strictObject({
    name: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
    sourceId: teamSourceIdSchema,
  })), v.maxLength(500))),
})
const agentGrantsSchema = v.pipe(v.array(agentGrantSchema), v.maxLength(16))
// As saved: `appliedSourceIds` are the sources whose Cloudflare policy names this agent's token right now.
const teamAgentSchema = v.strictObject({
  ...agentGrantSchema.entries,
  appliedSourceIds: v.pipe(v.array(teamSourceIdSchema), v.maxLength(TEAM_MAX_SOURCES)),
  lastUsedAt: v.optional(v.nullable(v.string()), null),
})
// One line per tool call through the agent entrance: never a header, an argument or a result.
const agentCallSchema = v.strictObject({
  agentId: v.pipe(v.string(), v.regex(/^agent-[a-f0-9]{16}$/u)),
  at: v.string(),
  tool: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  outcome: v.picklist(['ok', 'tool_error', 'rpc_error', 'refused', 'portal_denied', 'portal_error', 'failed', 'too_large', 'cancelled']),
  durationMs: v.pipe(v.number(), v.integer(), v.minValue(0)),
  responseBytes: v.pipe(v.number(), v.integer(), v.minValue(0)),
})
const agentEntranceSchema = v.strictObject({
  schemaVersion: v.literal(1),
  status: v.picklist(['off', 'attaching', 'on', 'detaching']),
  hostname: v.nullable(v.string()),
  url: v.nullable(v.string()),
  suggestedHostname: v.nullable(v.string()),
})
const managementCredentialStatusSchema = v.strictObject({
  schemaVersion: v.literal(1),
  managementCredentialConfigured: v.boolean(),
  managementCredentialChoice: v.nullable(v.picklist(['provided', 'skipped'])),
})

const teamSchema = v.strictObject({
  schemaVersion: v.literal(1),
  revision: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(Number.MAX_SAFE_INTEGER - 1)),
  editingEnabled: v.boolean(),
  editingDisabledReason: v.nullable(v.picklist([
    'managed_in_cloudflare', 'release_review_required', 'lifecycle_action_pending', 'management_credential_missing', 'source_missing',
  ])),
  managementCredentialConfigured: v.boolean(),
  // What setup recorded at its token step, as a fixed word: null for a gateway that was never asked. Never the token.
  managementCredentialChoice: v.optional(v.nullable(v.picklist(['provided', 'skipped']))),
  observedAt: v.optional(v.nullable(v.string())),
  members: teamMembersSchema,
  dashboardAccessAvailable: v.optional(v.boolean()),
  adminEmails: v.pipe(v.array(teamEmailSchema), v.minLength(1)),
  sources: v.pipe(v.array(v.strictObject({
    id: teamSourceIdSchema,
    label: v.pipe(v.string(), v.minLength(1), v.maxLength(80)),
    enabledTools: v.pipe(v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(128))), v.maxLength(500)),
    status: sourceStatusSchema,
    // Whether an agent's service token can reach this installed connector: only through the Portal's shared sign-in.
    agentAccess: v.optional(v.picklist(['available', 'individual_sign_in', 'management'])),
    // Agents see the connector's tools as `<prefix>__<tool>` through the agent entrance.
    agentToolPrefix: v.optional(v.pipe(v.string(), v.regex(/^[a-z0-9]+(?:_[a-z0-9]+)*$/u), v.maxLength(32))),
  })), v.maxLength(TEAM_MAX_SOURCES)),
  teams: v.optional(teamGrantsSchema, []),
  agents: v.optional(v.pipe(v.array(teamAgentSchema), v.maxLength(16)), []),
  // An agent policy in Cloudflare that no longer matches what was saved: where, in fixed words.
  agentDrift: v.optional(v.nullable(v.strictObject({
    reason: v.picklist(['team_agent_policy_missing', 'team_agent_policy_changed']),
    policyKind: v.picklist(['portal_agents', 'source_agents']),
    sourceId: v.optional(teamSourceIdSchema),
  })), null),
  agentCalls: v.optional(v.pipe(v.array(agentCallSchema), v.maxLength(200)), []),
  agentEntrance: v.optional(v.nullable(agentEntranceSchema), null),
  pendingAction: v.nullable(teamActionSchema),
  proposedMembers: v.nullable(teamMembersSchema),
  proposedTeams: v.optional(v.nullable(teamGrantsSchema), null),
  proposedAgents: v.optional(v.nullable(agentGrantsSchema), null),
})
/** The gateway's own page that shows a team how to connect, at this path on the dashboard host. */
/** The trailing windows the gateway reads from Cloudflare, in days. */
export const ANALYTICS_WINDOWS = [7, 30, 90] as const
export type AnalyticsWindow = typeof ANALYTICS_WINDOWS[number]
export type AnalyticsStatus = 'all' | 'error'
const dayCountsSchema = v.pipe(v.array(v.pipe(v.number(), v.integer(), v.minValue(0))), v.maxLength(90))
const toolCallAnalyticsSchema = v.pipe(v.strictObject({
  schemaVersion: v.literal(1),
  status: v.picklist(['all', 'error']),
  /** UTC calendar days, oldest first. */
  days: v.pipe(v.array(v.pipe(v.string(), v.regex(/^\d{4}-\d{2}-\d{2}$/u))), v.minLength(1), v.maxLength(90)),
  /** Calls through the gateway's Portal, one count per day. */
  counts: dayCountsSchema,
  /** Each installed connector's own calls; null when Cloudflare did not answer for it. */
  sources: v.pipe(v.array(v.strictObject({
    sourceId: v.pipe(v.string(), v.regex(/^source-[a-f0-9]{16}$/u)),
    counts: v.nullable(dayCountsSchema),
  })), v.maxLength(32)),
}), v.check(value => value.counts.length === value.days.length &&
  value.sources.every(source => source.counts === null || source.counts.length === value.days.length)))
export type ToolCallAnalytics = v.InferOutput<typeof toolCallAnalyticsSchema>

export const CONNECT_PAGE_PATH = '/__ankka/connect'
export const CONNECT_EXAMPLES_MAX = 60
export const CONNECT_PROMPT_MAX = 600
export const CONNECT_ANSWER_MAX = 300
export const CONNECT_EXAMPLE_SOURCES_MAX = 4
const connectExampleSchema = v.strictObject({
  id: v.pipe(v.string(), v.regex(/^example-[a-f0-9]{12}$/u)),
  prompt: v.pipe(v.string(), v.minLength(1), v.maxLength(CONNECT_PROMPT_MAX)),
  // What the answer shows, so people know what kind of response to expect.
  answer: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(CONNECT_ANSWER_MAX))),
  sourceIds: v.pipe(v.array(v.pipe(v.string(), v.regex(/^source-[a-f0-9]{16}$/u))), v.maxLength(CONNECT_EXAMPLE_SOURCES_MAX)),
})
const connectFailureSchema = v.picklist(['connect_page_permission_missing', 'connect_page_conflict', 'connect_page_drift',
  'connect_page_unconfirmed', 'connect_page_removal_pending'])
const connectStateSchema = v.strictObject({
  schemaVersion: v.literal(1),
  revision: v.pipe(v.number(), v.integer(), v.minValue(0)),
  examples: v.pipe(v.array(connectExampleSchema), v.maxLength(CONNECT_EXAMPLES_MAX)),
  updatedAt: v.nullable(v.string()),
  updatedBy: v.nullable(v.string()),
  page: v.strictObject({
    status: v.picklist(['off', 'enabling', 'on', 'disabling']),
    failureCode: v.nullable(connectFailureSchema),
  }),
  managementCredentialConfigured: v.boolean(),
})
export type ConnectExample = v.InferOutput<typeof connectExampleSchema>
export type ConnectState = v.InferOutput<typeof connectStateSchema>
export type ConnectFailure = v.InferOutput<typeof connectFailureSchema>
/** Why turning the connect page on or off stopped. The page state is saved; repeating the action continues it. */
export const CONNECT_FAILURE_MESSAGES = {
  connect_page_permission_missing: 'Cloudflare refused the management token. It needs Access: Apps and Policies Edit. Verify management access in Settings, then try again.',
  connect_page_conflict: 'Another Cloudflare Access application already covers this page’s address. Review it in Cloudflare; the gateway will not adopt or delete it.',
  connect_page_drift: 'The page’s Access application or its policy was changed in Cloudflare. Restore it, or delete the application there, then try again.',
  connect_page_unconfirmed: 'Cloudflare did not confirm the change. Try again; the gateway continues from what it saved.',
  connect_page_removal_pending: 'Cloudflare accepted the removal but has not finished it. Try again in a moment.',
} satisfies Record<ConnectFailure, string>
const managementPermissionSchema = v.picklist(['verified', 'permission_missing', 'drift', 'unconfirmed', 'not_checked'])
/**
 * What the installed management token can do, as fixed words. `portals` stands for MCP Portals Edit and
 * `accessPolicies` for Access: Apps and Policies Edit; each is proven by writing the gateway's own resource back unchanged.
 */
const managementVerificationSchema = v.strictObject({
  schemaVersion: v.literal(1),
  status: v.picklist(['verified', 'missing', 'rejected', 'permission_missing', 'drift', 'busy', 'unconfirmed']),
  token: v.picklist(['active', 'missing', 'rejected', 'unconfirmed', 'not_checked']),
  portals: managementPermissionSchema,
  accessPolicies: managementPermissionSchema,
})
const runtimePreparedActionSchema = v.strictObject({
  schemaVersion: v.literal(1),
  actionId: v.string(),
  status: v.literal('authorization_required'),
  expiresAt: v.string(),
  handoffUrl: v.string(),
  operation: runtimeOperationSchema,
})
const errorResponseSchema = v.object({ error: v.string() })

export type SourceAuthMode = v.InferOutput<typeof sourceAuthModeSchema>
export type ServiceTokenSwitchOperation = 'start' | 'continue' | 'rollback' | 'renew'
export type ServiceTokenSwitch = NonNullable<ManagedSources['tokenSwitch']>
export type SourceStatus = v.InferOutput<typeof sourceStatusSchema>
export type RuntimeOperation = v.InferOutput<typeof runtimeOperationSchema>
export type ActionStatus = v.InferOutput<typeof actionStatusSchema>
export type GatewayStatus = v.InferOutput<typeof gatewayStatusSchema>
export type ManagedSource = v.InferOutput<typeof managedSourceSchema>
export type ManagedSources = v.InferOutput<typeof managedSourcesSchema>
export type DiscoveredTool = v.InferOutput<typeof discoveredToolSchema>
export type SourceDiscovery = v.InferOutput<typeof sourceDiscoverySchema>

export interface SourceDraftInput {
  allTools?: boolean
  company?: string
  label: string
  url: string
  authMode: SourceAuthMode
  enabledTools: string[]
}

export type SourceApplyResult = v.InferOutput<typeof sourceApplyResultSchema>
export type PreparedAction = v.InferOutput<typeof preparedActionSchema>
export type SourceAction = v.InferOutput<typeof sourceActionSchema>
export type SourceActionState = v.InferOutput<typeof sourceActionStateSchema>
export type SourceActionSummary = v.InferOutput<typeof sourceActionSummarySchema>
export type SourceActionPointer = v.InferOutput<typeof sourceActionPointerSchema>
export type SourceActionTools = v.InferOutput<typeof sourceActionToolsSchema>
export type InstalledSourceTools = v.InferOutput<typeof installedSourceToolsSchema>
export type SourceToolChoice = v.InferOutput<typeof sourceToolChoiceSchema>
export type SourceActions = v.InferOutput<typeof sourceActionsSchema>
export type SourceActionConflictReason = v.InferOutput<typeof sourceActionConflictReasonSchema>
export type RuntimeVersion = v.InferOutput<typeof runtimeVersionSchema>
export type RuntimeUpdate = v.InferOutput<typeof runtimeUpdateSchema>
export type RuntimeAction = v.InferOutput<typeof runtimeActionSchema>
export type TeardownAction = v.InferOutput<typeof teardownActionSchema>
export type TeamMember = v.InferOutput<typeof teamMemberSchema>
export type TeamGrant = v.InferOutput<typeof teamGrantSchema>
export type AgentGrant = v.InferOutput<typeof agentGrantSchema>
export type TeamAgent = v.InferOutput<typeof teamAgentSchema>
export type AgentCall = v.InferOutput<typeof agentCallSchema>
export type AgentEntrance = v.InferOutput<typeof agentEntranceSchema>
export type Team = v.InferOutput<typeof teamSchema>
export type TeamAction = v.InferOutput<typeof teamActionSchema>
export type TeamActionResult = v.InferOutput<typeof teamActionResultSchema>
export type ManagementCredentialStatus = v.InferOutput<typeof managementCredentialStatusSchema>
export type ManagementVerification = v.InferOutput<typeof managementVerificationSchema>
export type ManagementCredentialChoice = NonNullable<Team['managementCredentialChoice']>

export interface GatewayAdminApi {
  getStatus(): Promise<GatewayStatus>
  getBigQuerySetups(): Promise<BigQuerySetups>
  prepareBigQuery(input: BigQuerySetupInput): Promise<BigQueryPrepared>
  resumeBigQuery(actionId: string): Promise<BigQueryPrepared>
  prepareBigQueryRemoval(revision: number, sourceId: string): Promise<BigQueryPrepared>
  getSources(): Promise<ManagedSources>
  checkSourceConnection(sourceId: string, signal?: AbortSignal): Promise<SourceConnection>
  getTeam(): Promise<Team>
  prepareTeamAction(expectedRevision: number, members: TeamMember[], teams?: TeamGrant[], agents?: AgentGrant[]): Promise<TeamActionResult>
  getTeamAction(actionId: string): Promise<TeamAction>
  cancelTeamAction(actionId: string): Promise<TeamAction>
  /** Cloudflare's daily tool-call counts of one status, for the gateway and for each installed connector. Counts name no person and no tool. */
  getAnalytics(days: AnalyticsWindow, status: AnalyticsStatus): Promise<ToolCallAnalytics>
  /** Saved example questions and whether the connect page's Access application is on. */
  getConnect(): Promise<ConnectState>
  /** Replaces every example question at once; refused when another tab saved first. */
  saveConnectExamples(expectedRevision: number, examples: ConnectExample[]): Promise<ConnectState>
  /** Creates or removes the page's Access application with the gateway's management token. */
  setConnectPage(enabled: boolean): Promise<ConnectState>
  /** Turns the agent entrance on at a hostname under this gateway's zone, or off. */
  setAgentEntrance(hostname: string): Promise<AgentEntrance>
  removeAgentEntrance(): Promise<AgentEntrance>
  getUpdate(): Promise<RuntimeUpdate>
  discoverSource(url: string): Promise<SourceDiscovery>
  saveSourceDraft(revision: number, source: SourceDraftInput): Promise<ManagedSources>
  removeSourceDraft(revision: number, sourceId: string): Promise<ManagedSources>
  removeSource(revision: number, sourceId: string): Promise<ManagedSources>
  prepareSourceAction(revision: number, sourceId: string, renewActionId?: string): Promise<SourceApplyResult>
  getSourceActions(): Promise<SourceActions>
  getSourceAction(actionId: string): Promise<SourceAction>
  cancelSourceAction(actionId: string): Promise<SourceAction>
  /** The real tools of a paused sign-in installation, once Cloudflare has synced them. */
  getSourceActionTools(actionId: string): Promise<SourceActionTools>
  getSourcePermissions?(actionId: string | null, revision: number, sourceId: string): Promise<SourcePermissions>
  authorizeSource(actionId: string, revision: number, sourceId: string, metaAppId?: string, oauthScopes?: string[]): Promise<SourceAuthorization>
  reconnectSource(revision: number, sourceId: string, metaAppId?: string, oauthScopes?: string[]): Promise<SourceAuthorization>
  /**
   * Moves an installed shared sign-in connector to an Access service token you write into Cloudflare yourself:
   * `start` creates its new server record, `continue` resumes, `rollback` returns to the sign-in record while it exists.
   */
  switchSourceToServiceToken(revision: number, sourceId: string, operation: ServiceTokenSwitchOperation): Promise<ManagedSources>
  /** Saves the tool choice as its own revision-bound step; the recorded installation is resumed separately. */
  chooseSourceActionTools(actionId: string, revision: number, sourceId: string, enabledTools: string[], allTools?: boolean): Promise<SourceToolChoice>
  /** Reads the gateway or Cloudflare catalogue without requesting a provider sync. */
  getInstalledSourceTools(sourceId: string): Promise<InstalledSourceTools>
  refreshInstalledSourceTools?(sourceId: string, revision: number): Promise<InstalledSourceTools>
  /** Replaces an installed connector’s allowlist and its Portal tool configuration. Assignments stay as they are. */
  updateInstalledSourceTools(revision: number, sourceId: string, enabledTools: string[], toolMetadata?: ToolMetadata, sharedConnection?: true, allTools?: boolean, catalogueDigest?: string): Promise<ManagedSources>
  /** Renames an installed connector in the gateway, in Team, and on its Access policy. Assignments stay as they are. */
  renameInstalledSource(revision: number, sourceId: string, label: string, company?: string): Promise<ManagedSources>
  prepareRuntimeAction(operation: RuntimeOperation, expectedTarget?: RuntimeVersion): Promise<PreparedAction & { operation: RuntimeOperation }>
  getRuntimeAction(actionId: string): Promise<RuntimeAction>
  prepareTeardownAction(): Promise<PreparedAction>
  getTeardownAction(actionId: string): Promise<TeardownAction>
  /** Local token presence and setup choice; does not check provider permissions. */
  getManagementCredentialStatus(): Promise<ManagementCredentialStatus>
  /** Prepares the one approval that lets the gateway save its own management token; the token is pasted into the gateway afterwards. */
  prepareManagementCredentialAction(): Promise<PreparedAction>
  /** Proves both permissions of the installed token by writing the gateway's own Portal and Access policy back unchanged. */
  verifyManagementAccess(): Promise<ManagementVerification>
}

export const SOURCE_ADDITION_PAUSED_MESSAGE = 'New-connector installation is temporarily unavailable in this release. Existing connectors and team permissions remain available.'
/** Shown beside a control that starts or resumes a source installation, only while the gateway reports that it ends a rollback. */
export function rollbackEndsMessage(release: string): string {
  return `After this you can no longer roll back to ${release}.`
}
export const GOOGLE_SHARED_OAUTH_BLOCK_MESSAGE = 'BigQuery requires a manually registered Google OAuth client. Cloudflare currently documents manual OAuth without an admin credential flow, so one operator connection for your team is not supported. No credentials have been requested. Keep Require user auth off; see the BigQuery setup guide.'

const ERROR_MESSAGES = new Map([
  ['source_not_found', 'This connector has already been removed. Refresh Connectors.'],
  ['source_removal_requires_cleanup', 'This connector has started provisioning. Check its installation status; its resources must be cleaned up before it can be removed.'],
  ['source_removal_unavailable', 'This connector cannot be removed while another operation or an uncertain resource write needs attention. Check its installation status.'],
  ['source_removal_unverified', 'The gateway could not verify removal of the BigQuery bridge. Its cleanup records are saved. Continue removal with a fresh Cloudflare approval.'],
  ['source_oauth_invalid', 'This authorization attempt is no longer valid. Start again from your connector.'],
  ['source_oauth_unavailable', 'This connector could not be authorized here. Try again, or open it in Cloudflare for manual OAuth setup.'],
  ['source_oauth_redirect_not_allowed', 'This connector’s Cloudflare Access application does not allow your gateway callback. Add the URL below to its Managed OAuth redirect allowlist, then try again.'],
  ['source_oauth_meta_app_required', 'Enter your Meta App ID and register the callback URL shown on this connector. Meta does not allow automatic registration for this client.'],
  ['source_oauth_scope_unsupported', 'The provider did not confirm the requested permissions or granted extra access. Your gateway stopped before importing credentials.'],
  ['bigquery_setup_invalid', 'Review the query project and dataset names before continuing.'],
  ['preview_only', 'This is a local preview. Open your deployed gateway to connect BigQuery.'],
  ['bigquery_setup_conflict', 'Check the existing BigQuery setup before starting another attempt.'],
  ['bigquery_setup_required', 'Your BigQuery bridge setup needs to resume before its connector can connect.'],
  ['bigquery_setup_failed', 'BigQuery setup could not be confirmed. Check its recorded status before trying again.'],
  ['bigquery_google_connection_failed', 'The Google identity could not run the connection check. Review its key and project permissions, then retry setup.'],
  ['bigquery_resource_collision', 'A Cloudflare resource already uses the bridge address or name. Review it before continuing.'],
  ['bigquery_resource_uncertain', 'Cloudflare did not confirm a resource creation. Keep this setup record and review the resource in Cloudflare before recovery.'],
  ['webmcp_input_invalid', 'The tool arguments do not match the declared schema. Review the tool inputs before retrying.'],
  ['webmcp_call_cancelled', 'The call was canceled before the operation started.'],
  ['webmcp_handoff_invalid', 'The authorization handoff could not be verified. Check the recorded action before retrying.'],
  ['access_required', 'Your Cloudflare Access session is no longer active. Sign in again and refresh.'],
  ['origin_required', 'Reload this management page before making changes.'],
  ['management_credential_required', 'Add a valid management token in Settings before installing connectors.'],
  ['analytics_unavailable', 'Cloudflare did not return usage numbers. Try again in a moment.'],
  ['management_credential_action_conflict', 'Your gateway has an unfinished connector installation, update, removal, Team change or management token change. Finish it, or wait for its approval to expire (ten minutes at most), then try again.'],
  ['management_credential_unavailable', 'Your gateway could not reach its management state. Try again in a moment.'],
  ['team_conflict', 'Team access changed in another tab. Refresh before preparing another change.'],
  ['team_invalid', 'Review the email addresses and installed connector selections before trying again.'],
  ['team_action_conflict', 'A team access change is already in progress. Refresh to review or resume it.'],
  ['team_action_invalid', 'The team access action could not be verified. Refresh before trying again.'],
  ['team_recovery_required', 'Some access policies may already have changed. Resume the recorded change before editing access again.'],
  ['team_access_revision_conflict', 'Team access changed in another tab. Refresh before preparing another change.'],
  ['team_access_invalid_request', 'Review the email addresses and installed connector selections before trying again.'],
  ['team_access_admin_required', 'Deployment administrators must remain in your team and keep dashboard access. Only dashboard administrators can change dashboard access.'],
  ['team_access_invalid_state', 'The saved access configuration could not be verified. Refresh before making changes.'],
  ['team_access_invalid_target', 'The owned access policies could not be verified. No new change can be prepared.'],
  ['team_agent_source_unsupported', 'An agent can use only connectors your Portal reaches with its own shared sign-in. Gateway Management and connectors with individual sign-in are not available to agents.'],
  ['agent_entrance_invalid', 'Enter one hostname directly under your gateway’s zone, such as agents.example.com.'],
  ['agent_entrance_hostname_invalid', 'Choose one name directly under your gateway’s zone that is not its dashboard or Portal hostname.'],
  ['agent_entrance_hostname_unavailable', 'That hostname is already in use in Cloudflare. Choose another, or remove what uses it.'],
  ['agent_entrance_admin_required', 'Only a dashboard administrator can turn the agent entrance on or off.'],
  ['agent_entrance_credential_required', 'Add your management token in Settings before turning on the agent entrance.'],
  ['agent_entrance_permission_missing', 'The management token cannot attach a custom domain to your gateway Worker. Give it Workers Scripts Edit (Workers Editor in the template link), then try again.'],
  ['agent_entrance_busy', 'Finish the unfinished connector, Team, update or removal change first, then try again.'],
  ['agent_entrance_present', 'The agent entrance is already on at another hostname. Turn it off first.'],
  ['agent_entrance_unconfirmed', 'Cloudflare did not confirm the agent entrance hostname. Nothing was changed; try again.'],
  ['agent_entrance_recovery_required', 'Cloudflare did not confirm the change to the agent entrance hostname. Try again to finish it.'],
  ['agent_entrance_drift', 'The agent entrance hostname no longer matches what your gateway recorded in Cloudflare. Review it there before trying again.'],
  ['agent_entrance_unavailable', 'Your gateway could not read its agent entrance. Try again in a moment.'],
  ['team_agent_team_missing', 'An agent follows a team that no longer exists. Choose its connectors or another team before saving.'],
  ['team_action_recovery_required', 'Some access policies may already have changed. Resume the recorded change before editing access again.'],
  ['team_policy_drift', 'Cloudflare access policies no longer match the saved configuration. Review the Cloudflare policies before trying again. This page will not reset them automatically.'],
  ['team_release_review_required', 'Team access editing is not available in this gateway release.'],
  ['team_editing_managed_in_cloudflare', 'Team access is managed directly in Cloudflare for this release. No gateway management credential is accepted.'],
  ['team_management_credential_missing', 'Add your management token in Settings, then retry.'],
  ['team_management_credential_invalid', 'Cloudflare rejected the management token. Verify management access in Settings to see what is missing, or replace the token there.'],
  ['team_access_group_permission_missing', 'The management token cannot edit Cloudflare Access groups. Teams need Access group write in your Cloudflare account. Apps and Policies Edit does not include that permission.'],
  ['team_prepare_failed', 'The team access request could not be confirmed. Refresh to check whether a change was recorded before trying again.'],
  ['team_cancel_failed', 'Cancellation could not be confirmed. Refresh to check the recorded change before trying again.'],
  ['team_teardown_requires_compatible_release', 'Automatic removal is unavailable after connector provisioning or team policy changes begin. A compatible removal release is required; do not discard the ownership or recovery records.'],
  ['source_action_conflict', 'This connector action cannot proceed. Check the recorded status before trying again.'],
  ['source_action_state_unavailable', 'The saved connector action state could not be verified. Check status before starting another installation.'],
  ['source_actions_unavailable', 'The saved connector action state could not be verified. Check status before starting another installation.'],
  ['response_invalid', 'The gateway response could not be verified. Check status before trying again.'],
  ['source_action_not_found', 'The recorded connector action was not found. Check status to review the saved actions.'],
  ['source_action_recovery_required', 'Connector provisioning may have started. Keep the recorded action and review its status before attempting recovery.'],
  ['source_action_failed', 'The connector action failed. Check its recorded status before trying again.'],
  ['source_action_legacy_policy', 'This connector authorization uses an older permission policy. Cancel it only if provisioning never started; otherwise retain its journal for reconciliation.'],
  ['source_action_invalid', 'The connector action no longer matches the saved draft.'],
  ['source_addition_paused', SOURCE_ADDITION_PAUSED_MESSAGE],
  ['source_authentication_changed', 'The endpoint authentication mode changed. Inspect it again before saving.'],
  ['source_authentication_unsupported', 'The endpoint did not return supported MCP OAuth metadata or a standard discovery challenge.'],
  ['source_google_shared_oauth_unsupported', GOOGLE_SHARED_OAUTH_BLOCK_MESSAGE],
  ['source_capacity_exceeded', 'This connector would exceed the gateway connector capacity. Reduce its tool selection or remove another draft.'],
  ['source_removal_credential_required', 'Add a valid management token in Settings before removing this connector.'],
  ['source_not_found', 'This connector has already been removed. Refresh the connector list.'],
  ['source_removal_unavailable', 'Connector removal could not read your gateway’s saved records. Refresh and try again.'],
  ['source_removal_pending', 'Finish the connector removal already in progress before changing another connector.'],
  ['source_removal_action_conflict', 'Finish or cancel the pending installation, Team change, update, gateway removal or management token change before removing this connector.'],
  ['source_removal_agents_assigned', 'An agent still uses this connector. Remove it from your agents on the Team page, including agents that follow a team with it, then remove the connector.'],
  ['source_removal_ownership_conflict', 'Removal stopped because your gateway could not verify ownership or confirm that only this Portal uses the connector. Check its resources in Cloudflare, then try again.'],
  ['source_removal_recovery_required', 'Removal could not be confirmed. Check status, then continue removal; your gateway will check saved progress before making further changes.'],
  ['source_removal_managed_bigquery', 'Individual removal of managed BigQuery bridges is not available yet. Their Worker and stored key require separate Cloudflare authorization. You can revoke connector access in Team. Full gateway removal cleans up the bridge too.'],
  ['source_conflict', 'The connector list changed in another tab. Refresh and try again.'],
  ['source_invalid', 'The connector draft was rejected. Review its endpoint and exact tool selection.'],
  ['source_protocol_unsupported', 'The endpoint did not accept a supported MCP discovery protocol.'],
  ['source_response_invalid', 'The endpoint returned an invalid or oversized MCP response.'],
  ['source_tool_list_invalid', 'The endpoint returned an invalid or duplicate tool catalogue.'],
  ['source_tools_changed', 'The tool catalogue changed. Inspect it again before saving.'],
  ['source_access_application_required', 'A service token needs a self-hosted Cloudflare Access application in this account in front of this endpoint. Add one, or connect with sign-in instead.'],
  ['source_access_unavailable', 'Your gateway could not read the Access applications in your account. Check the management token, then try again.'],
  ['source_switch_invalid', 'The switch request was rejected. Refresh the connector list and try again.'],
  ['source_switch_unavailable', 'Only an installed connector that uses your shared sign-in can switch to a service token.'],
  ['source_switch_pending', 'This connector is already switching to its service token. Continue or roll back that switch.'],
  ['source_switch_not_found', 'This connector is not switching to a service token. Refresh the connector list.'],
  ['source_switch_drift', 'The new server record or the Portal no longer matches what your gateway created, so the switch stopped. Write only the token into the record, then continue, or roll back.'],
  ['source_switch_provider_unavailable', 'Cloudflare did not answer every read the switch needs. Nothing new was changed. Continue to try again.'],
  ['source_switch_recovery_required', 'The switch could not confirm its last step. Continue to resume from the saved progress, or roll back while the sign-in record exists.'],
  ['source_switch_rollback_unavailable', 'The sign-in record is already gone, so the switch can only continue.'],
  ['management_service_permission_missing', 'Your gateway’s management token cannot create Access service tokens. In Settings, replace it with a token that also has Access: Service Tokens Edit, then try again. Nothing was changed.'],
  // An installation that waits for the operator is not a failed request: say what it waits for.
  ['source_credential_required', 'The connector’s server record has no working service token yet. Write the token into it as shown below, then continue.'],
  ['source_connection_required', 'The connector is installed with nothing enabled and nobody assigned. Connect it in Cloudflare, then continue below.'],
  ['source_sync_required', 'Cloudflare has not finished syncing the tools of this connector. Sync its capabilities in Cloudflare, then continue below.'],
  ['source_tools_required', 'The connector is connected and nothing is enabled yet. Choose its tools below to finish installation.'],
  ['source_tools_mismatch', 'A selected tool is not in the list Cloudflare synced from this connector. Review the selection below.'],
  ['source_tools_unavailable', 'This installation is not waiting for a tool choice. Check its recorded status.'],
  ['source_tool_metadata_invalid', 'Use unique custom names with letters, numbers, underscores or hyphens, up to 40 characters. Descriptions can have up to 2,000 characters.'],
  ['source_tools_invalid', 'Select between 1 and 500 tools from the list, then try again.'],
  ['source_tools_unsupported', 'Cloudflare’s synced list for this connector cannot be offered here. Nothing was enabled.'],
  ['source_catalogue_unavailable', 'Cloudflare did not return this connector’s server record. Try again in a moment.'],
  ['source_management_sync_pending', 'Gateway Management is still syncing its new tools. Your selection was not changed. Wait a moment, then save the same selection again here.'],
  ['source_management_connection_required', 'Gateway Management needs to be reauthenticated in Cloudflare before its tools can be synced. Your selection was not changed.'],
  ['source_tools_pending', 'A tool update for this connector is already in progress. Refresh and save that same selection to finish it.'],
  ['source_catalogue_changed', 'The tool list changed before you saved. Refresh tools and review the latest changes before saving again.'],
  ['source_tools_recovery_required', 'The tool update could not be confirmed. Retry the same selection; the gateway continues from the saved progress.'],
  ['source_portal_drift', 'The Portal configuration does not match this gateway’s record, so the tool selection was not saved. Review the connector in Cloudflare, then try again.'],
  ['source_tool_edit_unavailable', 'This connector’s saved ownership could not be verified, so its tools were not changed. Refresh and try again.'],
  ['source_context_too_large', 'The connector’s tool descriptions exceed the context limit. Company was not saved. Shorten the upstream descriptions and try again.'],
  ['source_label_invalid', 'Use 2–80 characters for the name and up to 80 for Company, without surrounding spaces or control characters.'],
  ['source_label_unavailable', 'Only an installed connector can be renamed.'],
  ['source_label_pending', 'A rename for this connector is already in progress. Refresh and save that same name to finish it.'],
  ['source_label_recovery_required', 'The rename could not be confirmed. Retry the same name and Company; the gateway continues from the saved progress.'],
  ['source_label_drift', 'The connector or its Access policy does not match the saved state, so the name was not saved. Review the connector in Cloudflare, then try again.'],
  ['source_label_unconfirmed', 'The connector’s Access policy could not be read, so the name was not saved. Try again.'],
  ['source_unreachable', 'The MCP endpoint could not be reached within the discovery deadline.'],
  ['source_url_invalid', 'Enter a public HTTPS MCP endpoint without credentials, query parameters, or a custom port.'],
  ['runtime_action_conflict', 'Another runtime action is active or the installed version changed.'],
  ['runtime_action_invalid', 'The runtime action is no longer valid.'],
  ['runtime_update_not_available', 'The installed runtime already matches its release channel.'],
  ['teardown_action_conflict', 'Finish or cancel any unfinished connector installation, update or Team change, or wait for an open removal authorization to expire, then try again; if nothing is unfinished, the installation record could not be verified.'],
  ['teardown_teams_present', 'Delete your teams on the Team page first. Removal does not delete their Cloudflare Access groups.'],
  ['teardown_agents_present', 'Remove or turn off your agents on the Team page first. Removal does not delete their Cloudflare Access policies.'],
  ['teardown_connect_page_present', 'Turn off team connect pages first. Removal does not delete their Cloudflare Access application.'],
  ['teardown_management_service_present', 'Your gateway could not delete Gateway Management’s own service token and its Access policy. Check the management token in Settings, then start removal again.'],
  ['connect_unavailable', 'The connect page settings could not be read. Refresh and try again.'],
  ['connect_examples_invalid', 'Each question needs 1–600 characters and each answer description up to 300, and an example can name at most four installed connectors.'],
  ['connect_examples_revision_conflict', 'The examples changed in another tab. Refresh before saving again.'],
  ['connect_page_invalid', 'The request was rejected. Reload this page before trying again.'],
  ['connect_management_credential_missing', 'Add your management token in Settings, then turn on connect pages.'],
  ['connect_lifecycle_pending', 'Finish the Team change or gateway removal in progress, then try again.'],
  ['teardown_action_invalid', 'The teardown request was rejected. Reload the management page before trying again.'],
  ['teardown_actions_unavailable', 'Receipt-authorized teardown is not available from this gateway release.'],
  ['update_channel_unavailable', 'The signed release channel is temporarily unavailable.'],
])

export class GatewayApiError extends Error {
  readonly status: number
  readonly code: string
  readonly reason: SourceActionConflictReason | undefined
  readonly action: SourceActionPointer | undefined

  constructor(status: number, code: string, details?: v.InferOutput<typeof sourceActionConflictSchema>) {
    const parsed = v.safeParse(sourceActionConflictSchema, details ?? {})
    const conflict = code === 'source_action_conflict' && parsed.success ? parsed.output : {}
    super(sourceActionConflictMessage(conflict.reason) ?? ERROR_MESSAGES.get(code) ?? 'The gateway request failed. Refresh and try again.')
    this.name = 'GatewayApiError'
    this.status = status
    this.code = code
    this.reason = conflict.reason
    this.action = conflict.action
  }
}

function sourceActionConflictMessage(reason: SourceActionConflictReason | undefined): string | undefined {
  switch (reason) {
    case 'draft_changed': return 'The saved connector draft changed. Refresh and review its current tool selection before applying.'
    case 'source_pending': return 'A connector installation is already pending. Check its recorded status before starting another installation.'
    case 'lifecycle_pending': return 'Another gateway action is pending. Review that action before starting a connector installation.'
    case 'recovery_required': return 'Connector provisioning may have started. Keep the recorded action and review its recovery status; starting again is blocked.'
    default: return undefined
  }
}

export function safeGatewayErrorCode(code: string): string {
  return ERROR_MESSAGES.has(code) ? code : 'request_failed'
}

function validControlPlaneOrigin(value: string): boolean {
  if (value.length === 0 || value.length > 2_048) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.origin === value && !url.username && !url.password &&
      !url.port && url.pathname === '/' && url.search === '' && url.hash === ''
  } catch {
    return false
  }
}

/** The gateway's own page that turns one prepared action into one Cloudflare consent. */
export const OPERATION_HANDOFF_PATH = '/__ankka/operation'

function validPageOrigin(value: string): boolean {
  if (value.length === 0 || value.length > 2_048) return false
  try {
    const url = new URL(value)
    return url.origin === value && !url.username && !url.password
  } catch {
    return false
  }
}

/** A handoff is only ever this gateway's operation page with a fragment; nothing else is navigated to. */
export function validHandoffUrl(value: string, expectedOrigin: string): string | null {
  if (!validPageOrigin(expectedOrigin)) return null
  try {
    const url = new URL(value)
    return url.origin === expectedOrigin && !url.username && !url.password &&
      [OPERATION_HANDOFF_PATH, `${OPERATION_HANDOFF_PATH}/teardown`].includes(url.pathname) &&
      url.search === '' && /^#[A-Za-z0-9_-]{40,8192}$/u.test(url.hash) ? url.href : null
  } catch {
    return null
  }
}

/** Typed same-origin boundary for the gateway management Worker. */
export class HttpGatewayAdminApi implements GatewayAdminApi {
  getStatus(): Promise<GatewayStatus> { return this.#request('/api/status', gatewayStatusSchema) }
  async getBigQuerySetups(): Promise<BigQuerySetups> {
    try { return await this.#request('/api/bigquery', bigQuerySetupsSchema) }
    catch (error) {
      if (error instanceof GatewayApiError && error.status === 404) return { schemaVersion: 1, available: false, setups: [] }
      throw error
    }
  }
  prepareBigQuery(input: BigQuerySetupInput): Promise<BigQueryPrepared> {
    return this.#request('/api/bigquery', bigQueryPreparedSchema, { method: 'POST', body: JSON.stringify({ schemaVersion: 1, ...input }) })
  }
  resumeBigQuery(actionId: string): Promise<BigQueryPrepared> {
    return this.#request('/api/bigquery/resume', bigQueryPreparedSchema, { method: 'POST', body: JSON.stringify({ schemaVersion: 1, actionId }) })
  }
  prepareBigQueryRemoval(revision: number, sourceId: string): Promise<BigQueryPrepared> {
    return this.#request('/api/bigquery/remove', bigQueryPreparedSchema, {
      method: 'POST', body: JSON.stringify({ schemaVersion: 1, revision, sourceId }),
    })
  }
  getSources(): Promise<ManagedSources> { return this.#request('/api/sources', managedSourcesSchema) }
  checkSourceConnection(sourceId: string, signal?: AbortSignal): Promise<SourceConnection> {
    return this.#request(`/api/sources/${encodeURIComponent(sourceId)}/connection`, sourceConnectionSchema, { method: 'POST', signal: signal ?? null })
  }
  getTeam(): Promise<Team> { return this.#request('/api/team', teamSchema) }

  prepareTeamAction(expectedRevision: number, members: TeamMember[], teams?: TeamGrant[], agents?: AgentGrant[]): Promise<TeamActionResult> {
    type TeamActionRequest = {
      schemaVersion: 1
      expectedRevision: number
      members: TeamMember[]
      teams?: TeamGrant[]
      agents?: AgentGrant[]
    }
    const body: TeamActionRequest = { schemaVersion: 1, expectedRevision, members }
    if (teams !== undefined) body.teams = teams
    // Omitted agents stay exactly as saved.
    if (agents !== undefined) body.agents = agents
    return this.#request('/api/team-actions', teamActionResultSchema, {
      method: 'POST',
      body: JSON.stringify(body),
    })
  }

  getTeamAction(actionId: string): Promise<TeamAction> {
    return this.#request(`/api/team-actions/${encodeURIComponent(actionId)}`, teamActionSchema)
  }

  cancelTeamAction(actionId: string): Promise<TeamAction> {
    return this.#request(`/api/team-actions/${encodeURIComponent(actionId)}`, teamActionSchema, {
      method: 'DELETE', body: '{}',
    })
  }
  getAnalytics(days: AnalyticsWindow, status: AnalyticsStatus): Promise<ToolCallAnalytics> {
    return this.#request(`/api/analytics?days=${days}&status=${status}`, toolCallAnalyticsSchema)
  }
  getConnect(): Promise<ConnectState> { return this.#request('/api/connect', connectStateSchema) }

  saveConnectExamples(expectedRevision: number, examples: ConnectExample[]): Promise<ConnectState> {
    return this.#request('/api/connect/examples', connectStateSchema, {
      method: 'PUT', body: JSON.stringify({ schemaVersion: 1, expectedRevision, examples }),
    })
  }

  setConnectPage(enabled: boolean): Promise<ConnectState> {
    return this.#request('/api/connect/page', connectStateSchema, {
      method: 'POST', body: JSON.stringify({ schemaVersion: 1, enabled }),
    })
  }

  setAgentEntrance(hostname: string): Promise<AgentEntrance> {
    return this.#request('/api/agent-entrance', agentEntranceSchema, {
      method: 'POST', body: JSON.stringify({ schemaVersion: 1, hostname }),
    })
  }

  removeAgentEntrance(): Promise<AgentEntrance> {
    return this.#request('/api/agent-entrance', agentEntranceSchema, { method: 'DELETE', body: '{}' })
  }
  getUpdate(): Promise<RuntimeUpdate> { return this.#request('/api/update', runtimeUpdateSchema) }

  discoverSource(url: string): Promise<SourceDiscovery> {
    return this.#request('/api/sources/discover', sourceDiscoverySchema, {
      method: 'POST', body: JSON.stringify({ url }),
    })
  }

  saveSourceDraft(revision: number, source: SourceDraftInput): Promise<ManagedSources> {
    return this.#request('/api/sources', managedSourcesSchema, {
      method: 'PUT',
      body: JSON.stringify({
        schemaVersion: 1,
        revision,
        source: { ...source, enabledTools: [...new Set(source.enabledTools)].sort() },
      }),
    })
  }

  removeSourceDraft(revision: number, sourceId: string): Promise<ManagedSources> {
    return this.#request('/api/sources', managedSourcesSchema, {
      method: 'DELETE', body: JSON.stringify({ schemaVersion: 1, revision, sourceId }),
    })
  }

  removeSource(revision: number, sourceId: string): Promise<ManagedSources> {
    return this.#request(`/api/sources/${encodeURIComponent(sourceId)}`, managedSourcesSchema, {
      method: 'DELETE', body: JSON.stringify({ schemaVersion: 1, revision }),
    })
  }

  prepareSourceAction(revision: number, sourceId: string, renewActionId?: string): Promise<SourceApplyResult> {
    const path = renewActionId === undefined ? '/api/source-actions' : `/api/source-actions/${encodeURIComponent(renewActionId)}/renew`
    return this.#request(path, sourceApplyResultSchema, {
      method: 'POST', body: JSON.stringify({ schemaVersion: 1, revision, sourceId }),
    })
  }

  getSourceActions(): Promise<SourceActions> {
    return this.#request('/api/source-actions', sourceActionsSchema)
  }

  getSourceAction(actionId: string): Promise<SourceAction> {
    return this.#request(`/api/source-actions/${encodeURIComponent(actionId)}`, sourceActionSchema)
  }

  cancelSourceAction(actionId: string): Promise<SourceAction> {
    return this.#request(`/api/source-actions/${encodeURIComponent(actionId)}`, sourceActionSchema, {
      method: 'DELETE', body: '{}',
    })
  }

  getSourceActionTools(actionId: string): Promise<SourceActionTools> {
    return this.#request(`/api/source-actions/${encodeURIComponent(actionId)}/tools`, sourceActionToolsSchema)
  }

  getSourcePermissions(actionId: string | null, revision: number, sourceId: string): Promise<SourcePermissions> {
    const path = actionId === null ? `/api/sources/${encodeURIComponent(sourceId)}` : `/api/source-actions/${encodeURIComponent(actionId)}`
    return this.#request(`${path}/authorize`, sourcePermissionsSchema, {
      method: 'POST', body: JSON.stringify({ schemaVersion: 1, revision, sourceId: actionId === null ? undefined : sourceId, previewScopes: true }),
    })
  }

  authorizeSource(actionId: string, revision: number, sourceId: string, metaAppId?: string, oauthScopes?: string[]): Promise<SourceAuthorization> {
    return this.#request(`/api/source-actions/${encodeURIComponent(actionId)}/authorize`, sourceAuthorizationSchema, {
      method: 'POST', body: JSON.stringify({ schemaVersion: 1, revision, sourceId, metaAppId, oauthScopes }),
    })
  }

  switchSourceToServiceToken(revision: number, sourceId: string, operation: ServiceTokenSwitchOperation): Promise<ManagedSources> {
    return this.#request(`/api/sources/${encodeURIComponent(sourceId)}/service-token`, managedSourcesSchema, {
      method: 'POST', body: JSON.stringify({ schemaVersion: 1, revision, operation }),
    })
  }

  reconnectSource(revision: number, sourceId: string, metaAppId?: string, oauthScopes?: string[]): Promise<SourceAuthorization> {
    return this.#request(`/api/sources/${encodeURIComponent(sourceId)}/authorize`, sourceAuthorizationSchema, {
      method: 'POST', body: JSON.stringify({ schemaVersion: 1, revision, metaAppId, oauthScopes }),
    })
  }

  chooseSourceActionTools(actionId: string, revision: number, sourceId: string, enabledTools: string[], allTools?: boolean): Promise<SourceToolChoice> {
    // The gateway accepts only a sorted list without repeats, the form it hashes.
    const body: InstalledToolsInput & { sourceId: string } = { schemaVersion: 1, revision, sourceId, enabledTools: [...new Set(enabledTools)].sort() }
    if (allTools !== undefined) body.allTools = allTools
    return this.#request(`/api/source-actions/${encodeURIComponent(actionId)}/tools`, sourceToolChoiceSchema, {
      method: 'POST', body: JSON.stringify(body),
    })
  }

  getInstalledSourceTools(sourceId: string): Promise<InstalledSourceTools> {
    return this.#request(`/api/sources/${encodeURIComponent(sourceId)}/tools`, installedSourceToolsSchema)
  }

  refreshInstalledSourceTools(sourceId: string, revision: number): Promise<InstalledSourceTools> {
    return this.#request(`/api/sources/${encodeURIComponent(sourceId)}/tools`, installedSourceToolsSchema, {
      method: 'POST', body: JSON.stringify({ schemaVersion: 1, revision }),
    })
  }

  updateInstalledSourceTools(revision: number, sourceId: string, enabledTools: string[], toolMetadata?: ToolMetadata, sharedConnection?: true, allTools?: boolean, catalogueDigest?: string): Promise<ManagedSources> {
    const body: InstalledToolsInput = { schemaVersion: 1, revision, enabledTools: [...new Set(enabledTools)].sort() }
    if (toolMetadata !== undefined) body.toolMetadata = toolMetadata
    if (allTools !== undefined) body.allTools = allTools
    if (sharedConnection) body.sharedConnection = true
    if (catalogueDigest !== undefined) body.catalogueDigest = catalogueDigest
    return this.#request(`/api/sources/${encodeURIComponent(sourceId)}/tools`, managedSourcesSchema, {
      method: 'PUT',
      body: JSON.stringify(body),
    })
  }

  renameInstalledSource(revision: number, sourceId: string, label: string, company?: string): Promise<ManagedSources> {
    const input: InstalledSourceDetailsInput = { schemaVersion: 1, revision, label }
    if (company !== undefined) input.company = company
    return this.#request(`/api/sources/${encodeURIComponent(sourceId)}/label`, managedSourcesSchema, {
      method: 'PUT',
      body: JSON.stringify(input),
    })
  }

  prepareRuntimeAction(operation: RuntimeOperation, expectedTarget?: RuntimeVersion): Promise<PreparedAction & { operation: RuntimeOperation }> {
    return this.#request('/api/update-actions', runtimePreparedActionSchema, {
      method: 'POST', body: JSON.stringify({ schemaVersion: 1, operation, expectedTarget }),
    })
  }

  getRuntimeAction(actionId: string): Promise<RuntimeAction> {
    return this.#request(`/api/update-actions/${encodeURIComponent(actionId)}`, runtimeActionSchema)
  }

  prepareTeardownAction(): Promise<PreparedAction> {
    return this.#request('/api/teardown-actions', preparedActionSchema, {
      method: 'POST', body: JSON.stringify({ schemaVersion: 1 }),
    })
  }

  getTeardownAction(actionId: string): Promise<TeardownAction> {
    return this.#request(`/api/teardown-actions/${encodeURIComponent(actionId)}`, teardownActionSchema)
  }

  getManagementCredentialStatus(): Promise<ManagementCredentialStatus> {
    return this.#request('/api/management-credential/status', managementCredentialStatusSchema)
  }

  prepareManagementCredentialAction(): Promise<PreparedAction> {
    return this.#request('/api/management-credential/actions', preparedActionSchema, {
      method: 'POST', body: JSON.stringify({ schemaVersion: 1 }),
    })
  }

  verifyManagementAccess(): Promise<ManagementVerification> {
    return this.#request('/api/management-credential/verify', managementVerificationSchema, {
      method: 'POST', body: JSON.stringify({ schemaVersion: 1 }),
    })
  }

  async #request<TSchema extends v.GenericSchema>(
    path: string,
    schema: TSchema,
    init: RequestInit = {},
  ): Promise<v.InferOutput<TSchema>> {
    const requestInit: RequestInit = {
      ...init,
      credentials: 'same-origin',
      redirect: 'error',
      headers: {
        accept: 'application/json',
        ...init.headers,
      },
    }
    if (init.body !== undefined) {
      requestInit.headers = { ...requestInit.headers, 'content-type': 'application/json' }
    }
    const response = await fetch(path, requestInit)
    const payload = await response.json().catch(() => null)
    if (!response.ok) {
      const parsed = v.safeParse(errorResponseSchema, payload)
      const code = parsed.success ? safeGatewayErrorCode(parsed.output.error) : 'request_failed'
      const details = v.safeParse(sourceActionConflictSchema, {
        reason: payload?.reason,
        action: payload?.action,
      })
      throw new GatewayApiError(response.status, code, details.success ? details.output : undefined)
    }
    const parsed = v.safeParse(schema, payload)
    if (!parsed.success) throw new GatewayApiError(502, 'response_invalid')
    return parsed.output
  }
}
