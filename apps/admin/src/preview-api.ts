import { ESSENTIALS_SOURCE_ID, GatewayApiError } from './api'
import type {
  AgentEntrance,
  AgentGrant,
  AnalyticsStatus,
  AnalyticsWindow,
  ConnectExample,
  ConnectState,
  GatewayAdminApi,
  InstalledSourceTools,
  GatewayStatus,
  ManagedSources,
  ManagementCredentialStatus,
  ManagementVerification,
  PreparedAction,
  RuntimeAction,
  RuntimeOperation,
  RuntimeUpdate,
  RuntimeVersion,
  SourceAction,
  SourceConnection,
  SourceActions,
  SourceActionSummary,
  SourceActionTools,
  SourceAuthorization,
  SourceApplyResult,
  SourceDiscovery,
  SourceDraftInput,
  SourceToolChoice,
  Team,
  TeamAction,
  TeamActionResult,
  TeamGrant,
  TeamMember,
  TeardownAction,
  ToolCallAnalytics,
} from './api'

const PREVIEW_SCENARIOS = [
  'empty', 'ready', 'update', 'update-running', 'update-failed', 'loading', 'error', 'team-recovery', 'team-readonly', 'team-lifecycle', 'team-legacy', 'team-no-credential', 'team-editable', 'team-populated',
  'source-pending', 'source-applying', 'source-expired', 'source-recovery', 'source-completed', 'source-late-success', 'source-lifecycle',
  'source-sign-in', 'connection-reconnect',
  'management-token',
  'removal-interrupted',
] as const
type PreviewScenario = typeof PREVIEW_SCENARIOS[number]
const PREVIEW_STORAGE_KEY = 'ankka-gateway-ui-preview-scenario'
const ACTION_ID = `action_${'a'.repeat(32)}`
const CONTROL_PLANE_ORIGIN = 'https://deploy.ankka.ai'
const HANDOFF = `${window.location.origin}/__ankka/operation#${'a'.repeat(40)}`
// A sign-in source installed with nothing enabled. Its synced list mixes what such a list may carry: full hints, a
// description only, and a bare name.
const SIGN_IN_SOURCE_ID = 'source-3333333333333333'
const SIGN_IN_TOOLS: SourceActionTools['tools'] = [
  { name: 'contacts_delete', title: null, description: 'Delete one contact.', readOnlyHint: false, destructiveHint: true, openWorldHint: null },
  { name: 'contacts_get', title: null, description: 'Read one contact by identifier.', readOnlyHint: true, destructiveHint: false, openWorldHint: null },
  { name: 'contacts_search', title: 'Search contacts', description: 'Search contacts by name or company.', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  { name: 'reports_export', title: null, description: null, readOnlyHint: null, destructiveHint: null, openWorldHint: null },
]

const status: GatewayStatus = {
  schemaVersion: 1,
  status: 'ready',
  controlPlaneOrigin: CONTROL_PLANE_ORIGIN,
  release: 'gateway-v0.1.12',
  gateway: {
    name: 'Example MCP Gateway',
    hostname: 'mcp.example.com',
    mcpUrl: 'https://mcp.example.com/mcp',
    capabilityMode: 'read_write',
    codeMode: 'default_on',
  },
  source: null,
  access: { administratorCount: 1, memberCount: 2 },
  updatedAt: '2026-08-27T12:00:00.000Z',
}

const installedSources: ManagedSources = {
  schemaVersion: 1,
  revision: 3,
  applyMode: 'oauth_per_action',
  installationEnabled: true,
  removalEnabled: true,
  removalCredentialConfigured: true,
  sources: [
    {
      id: 'source-1111111111111111',
      label: 'Company knowledge',
      url: 'https://knowledge.example.com/mcp',
      authMode: 'oauth',
      onBehalfOfUser: false,
      enabledTools: ['fetch_document', 'search'],
      status: 'installed',
    },
    {
      id: 'source-2222222222222222',
      label: 'Product catalogue',
      url: 'https://catalogue.example.com/mcp',
      authMode: 'none',
      onBehalfOfUser: false,
      enabledTools: ['get_product', 'list_products'],
      status: 'draft',
    },
  ],
}

function scenarioFromLocation(): PreviewScenario {
  const requested = new URLSearchParams(window.location.search).get('preview')
  if (isPreviewScenario(requested)) {
    window.sessionStorage.setItem(PREVIEW_STORAGE_KEY, requested)
    return requested
  }
  const retained = window.sessionStorage.getItem(PREVIEW_STORAGE_KEY)
  return isPreviewScenario(retained) ? retained : 'ready'
}

function isPreviewScenario(value: string | null): value is PreviewScenario {
  return PREVIEW_SCENARIOS.some((scenario) => scenario === value)
}

function legacySourceAction(action: SourceActionSummary): SourceAction {
  const { schemaVersion, actionId, sourceId, status: actionStatus, expiresAt, failureCode } = action
  return { schemaVersion, actionId, sourceId, status: actionStatus, expiresAt, failureCode }
}

function update(available: boolean): RuntimeUpdate {
  return {
    schemaVersion: 1,
    channel: 'stable',
    status: available ? 'available' : 'up_to_date',
    current: { release: 'gateway-v0.1.12', artifactSha256: `sha256:${'1'.repeat(64)}` },
    available: available ? {
      release: 'gateway-v0.1.13',
      artifactSha256: `sha256:${'2'.repeat(64)}`,
      sourceCommit: '3'.repeat(40),
      classification: {
        kind: 'normal',
        updaterProtocol: 2,
        changes: ['customer_worker_code', 'management_assets'],
        excludes: [
          'access_policies',
          'credentials',
          'dns',
          'durable_object_migrations',
          'mcp_portal_configuration',
          'sources',
          'tool_allowlists',
        ],
      },
      notes: ['Updates the signed management interface.', 'Preserves your configuration and Durable Object state.'],
    } : null,
    rollback: { available: true, release: 'gateway-v0.1.11', artifactSha256: `sha256:${'4'.repeat(64)}`, dataRollback: false },
  }
}

class PreviewGatewayAdminApi implements GatewayAdminApi {
  #sources: ManagedSources
  #team: Team
  #sourceActions: SourceActionSummary[] = []
  #firstToolRead: number | null = null
  #connect: ConnectState | null = null
  readonly #scenario: PreviewScenario

  constructor(scenario: PreviewScenario) {
    this.#scenario = scenario
    this.#sources = structuredClone(scenario === 'empty' ? { ...installedSources, revision: 1, sources: [] } : installedSources)
    if (scenario === 'team-populated') {
      // Synthetic density fixture: long connector names shared through a team.
      this.#sources.sources = [
        'Customer support', 'Application database', 'Operations API (full access)',
        'Product search', 'Operations reporting database', 'Gateway management',
        'Search performance', 'Monitoring dashboards', 'Daily analytics warehouse export',
        'Service health monitor', 'Company knowledge base',
      ].map((label, index) => ({
        id: `source-${(index + 1).toString(16).padStart(16, '0')}`,
        company: 'Northstar', label, url: `https://connector-${index + 1}.example.com/mcp`,
        authMode: 'oauth', onBehalfOfUser: false, enabledTools: ['search', 'fetch'], status: 'installed',
      }))
    }
    if (scenario === 'source-sign-in') {
      this.#sources.sources.push({ id: SIGN_IN_SOURCE_ID, label: 'Customer records', url: 'https://records.example.com/mcp',
        authMode: 'oauth', onBehalfOfUser: false, enabledTools: [], status: 'draft' })
      this.#sourceActions = [{
        schemaVersion: 1, actionId: ACTION_ID, sourceId: SIGN_IN_SOURCE_ID,
        issuedAt: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 540_000).toISOString(),
        status: 'recovery_required', state: 'recovery_required', canCancel: false, canRenew: true,
        failureCode: 'source_connection_required',
        connectionUrl: `https://dash.cloudflare.com/${'1'.repeat(32)}/one/access-controls/ai-controls/mcp-server/edit/mcp-records-example`,
      }]
    } else if (scenario.startsWith('source-') && scenario !== 'source-lifecycle') {
      const state = scenario === 'source-expired' ? 'authorization_expired' : scenario === 'source-recovery' ? 'recovery_required' :
        scenario === 'source-completed' ? 'succeeded' : scenario === 'source-applying' ? 'applying' : 'authorization_required'
      const expired = scenario === 'source-expired' || scenario === 'source-recovery'
      this.#sourceActions = [{
        schemaVersion: 1, actionId: ACTION_ID, sourceId: 'source-2222222222222222',
        issuedAt: new Date(Date.now() - (expired ? 660_000 : 60_000)).toISOString(),
        expiresAt: new Date(Date.now() + (expired ? -60_000 : 540_000)).toISOString(),
        status: state === 'authorization_expired' ? 'authorization_required' : state,
        state, canCancel: state === 'authorization_required' || state === 'authorization_expired',
        canRenew: state === 'recovery_required',
        failureCode: state === 'recovery_required' ? 'source_action_recovery_required' : null,
      }]
      const completedSource = this.#sources.sources.find((source) => source.id === 'source-2222222222222222')
      if (state === 'succeeded' && completedSource) completedSource.status = 'installed'
    }
    const editableTeam = scenario === 'team-editable' || scenario === 'team-populated'
    this.#team = {
      schemaVersion: 1,
      revision: 2,
      editingEnabled: editableTeam,
      editingDisabledReason: editableTeam ? null : scenario === 'team-lifecycle' ? 'lifecycle_action_pending' : 'managed_in_cloudflare',
      managementCredentialConfigured: editableTeam || scenario === 'management-token',
      adminEmails: ['admin@example.com'],
      dashboardAccessAvailable: true,
      members: [
        { email: 'admin@example.com', sourceIds: scenario === 'empty' ? [] : ['source-1111111111111111'] },
        { email: 'analyst@example.com', sourceIds: [] },
      ],
      sources: this.#teamSources(),
      teams: [],
      agents: [],
      agentDrift: null,
      agentCalls: [],
      agentEntrance: { schemaVersion: 1, status: 'off', hostname: null, url: null, suggestedHostname: 'agents.example.com' },
      pendingAction: null,
      proposedMembers: null,
      proposedTeams: null,
      proposedAgents: null,
    }
    if (scenario === 'team-populated') {
      this.#team.adminEmails = ['jordan.rivera+gateway@example.com']
      this.#team.members = [
        { email: 'alex.morgan@example.com', sourceIds: [], dashboardAccess: true },
        { email: 'jordan.rivera+gateway@example.com', sourceIds: [] },
      ]
      this.#team.teams = [{
        id: 'team-0123456789abcdef', name: 'Northstar Development',
        memberEmails: this.#team.members.map(({ email }) => email),
        sourceIds: this.#sources.sources.map(({ id }) => id),
      }]
      // A synthetic agent: preview identifiers only, never a real service token.
      this.#team.agents = this.#appliedAgents([{
        id: 'agent-0123456789abcdef', name: 'Weekly reports', clientId: `${'0'.repeat(32)}.access`,
        tokenId: `${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}`, enabled: true, teamId: 'team-0123456789abcdef',
      }], this.#team.teams)
    }
    if (scenario === 'team-recovery' || scenario === 'team-legacy') {
      this.#team.pendingAction = { schemaVersion: 1, actionId: ACTION_ID, status: scenario === 'team-recovery' ? 'recovery_required' : 'authorization_required', expiresAt: new Date(Date.now() + 600_000).toISOString(), failureCode: scenario === 'team-recovery' ? 'team_action_recovery_required' : null, canCancel: scenario === 'team-legacy' }
      this.#team.proposedMembers = [
        { email: 'admin@example.com', sourceIds: ['source-1111111111111111'] },
        { email: 'analyst@example.com', sourceIds: ['source-1111111111111111'] },
      ]
    }
  }

  async getStatus(): Promise<GatewayStatus> {
    // Keep the development-only loading screen available for visual inspection.
    if (this.#scenario === 'loading') return new Promise<GatewayStatus>(() => {});
    if (this.#scenario === 'error') throw new Error('Synthetic preview error: the gateway could not be reached.')
    return structuredClone(status)
  }

  async getSources(): Promise<ManagedSources> { return structuredClone(this.#sources) }
  async checkSourceConnection(sourceId: string): Promise<SourceConnection> {
    const source = this.#sources.sources.find(candidate => candidate.id === sourceId)
    if (!source || source.status !== 'installed') throw new GatewayApiError(404, 'source_not_found')
    if (this.#scenario === 'connection-reconnect' && source.authMode === 'oauth' && !source.onBehalfOfUser) return {
      schemaVersion: 1, sourceId, state: 'authorization_required', checkedAt: new Date().toISOString(), reason: null,
      reconnectUrl: 'https://dash.cloudflare.com/' + 'a'.repeat(32) + '/one/access-controls/ai-controls/mcp-server/edit/server-synthetic',
    }
    return { schemaVersion: 1, sourceId, state: source.onBehalfOfUser ? 'user_managed' : 'connected',
      checkedAt: source.onBehalfOfUser ? null : new Date().toISOString(), reason: null }
  }
  async getTeam(): Promise<Team> {
    if (this.#scenario === 'error') throw new Error('Synthetic preview error: team access could not be loaded.')
    // Once the Portal's policies are gone, a gateway with a management credential cannot read its Team.
    if (this.#scenario === 'removal-interrupted') throw new GatewayApiError(503, 'team_unavailable')
    const installedIds = this.#sources.sources.filter(source => source.status === 'installed').map(source => source.id).sort()
    this.#team.members = this.#team.members.map(member => member.allSources ? { ...member, sourceIds: installedIds } : member)
    this.#team.teams = this.#team.teams.map(team => team.allSources ? { ...team, sourceIds: installedIds } : team)
    return structuredClone({ ...this.#team, sources: this.#teamSources() })
  }

  // As the gateway answers: an agent's service token reaches only connectors the Portal signs in to itself.
  #teamSources(): Team['sources'] {
    return this.#sources.sources.map(({ id, label, company, enabledTools, status: sourceStatus, onBehalfOfUser }) => {
      const entry: Team['sources'][number] = { id, label: company ? `${company} · ${label}` : label, enabledTools, status: sourceStatus }
      if (sourceStatus === 'installed') entry.agentAccess = id === 'source-616e6b6b616d6370' ? 'management' : onBehalfOfUser ? 'individual_sign_in' : 'available'
      return entry
    })
  }

  // What the gateway records once a save has applied: each enabled agent's token on the connectors it reaches.
  #appliedAgents(agents: AgentGrant[], teams: TeamGrant[]): Team['agents'] {
    const available = new Set(this.#teamSources().filter(source => source.agentAccess === 'available').map(source => source.id))
    return agents.map(agent => {
      const reached = agent.teamId !== undefined ? teams.find(team => team.id === agent.teamId)?.sourceIds ?? [] : agent.sourceIds ?? []
      const lastUsedAt = this.#team.agents?.find(saved => saved.id === agent.id)?.lastUsedAt ?? null
      return { ...agent, appliedSourceIds: agent.enabled ? reached.filter(id => available.has(id)).sort() : [], lastUsedAt }
    })
  }

  async prepareTeamAction(expectedRevision: number, members: TeamMember[], teams?: TeamGrant[], agents?: AgentGrant[]): Promise<TeamActionResult> {
    if (!this.#team.editingEnabled) throw new GatewayApiError(403, this.#team.editingDisabledReason === 'managed_in_cloudflare'
      ? 'team_editing_managed_in_cloudflare'
      : this.#team.editingDisabledReason === 'release_review_required' ? 'team_release_review_required' : 'team_action_conflict')
    if (expectedRevision !== this.#team.revision) throw new GatewayApiError(409, 'team_access_revision_conflict')
    const pending = this.#team.pendingAction
    const continuing = pending && ['authorization_required', 'applying', 'recovery_required'].includes(pending.status)
    if (continuing && (pending.status === 'applying' || JSON.stringify(members) !== JSON.stringify(this.#team.proposedMembers) ||
        (teams !== undefined && JSON.stringify(teams) !== JSON.stringify(this.#team.proposedTeams ?? this.#team.teams)))) throw new GatewayApiError(409, 'team_action_conflict')
    const expiresAt = new Date(Date.now() + 600_000).toISOString()
    const action: TeamActionResult['action'] = { schemaVersion: 1, actionId: ACTION_ID, status: 'succeeded', expiresAt, failureCode: null, canCancel: false }
    this.#team.members = structuredClone(members)
    if (teams !== undefined) this.#team.teams = structuredClone(teams)
    const savedAgents = agents ?? this.#team.agents.map(({ appliedSourceIds: _applied, lastUsedAt: _used, ...agent }) => agent)
    this.#team.agents = this.#appliedAgents(structuredClone(savedAgents), this.#team.teams)
    this.#team.revision += 1
    this.#team.proposedMembers = null
    this.#team.proposedTeams = null
    this.#team.proposedAgents = null
    this.#team.pendingAction = action
    return { schemaVersion: 1, action: structuredClone(action) }
  }

  async getTeamAction(_actionId: string): Promise<TeamAction> {
    if (!this.#team.pendingAction || this.#team.pendingAction.actionId !== _actionId) throw new GatewayApiError(404, 'team_action_invalid')
    return structuredClone(this.#team.pendingAction)
  }

  async cancelTeamAction(actionId: string): Promise<TeamAction> {
    const pending = this.#team.pendingAction
    if (!pending || pending.actionId !== actionId || pending.status !== 'authorization_required' || pending.canCancel !== true) throw new GatewayApiError(409, 'team_action_conflict')
    this.#team.pendingAction = { ...pending, status: 'failed', failureCode: 'team_action_cancelled', canCancel: false }
    this.#team.proposedMembers = null
    return structuredClone(this.#team.pendingAction)
  }
  // Sample examples name this scenario's first installed connector, so none of them looks removed.
  #connectState(): ConnectState {
    const first = this.#sources.sources.find(source => source.status === 'installed')?.id
    this.#connect ??= {
      schemaVersion: 1, revision: 1, updatedAt: '2026-10-20T09:30:00.000Z', updatedBy: 'admin@example.com',
      examples: [
        { id: 'example-0a0a0a0a0a0a', prompt: 'Find our onboarding checklist for new hires and summarize the first week.', answer: 'The checklist’s first-week steps in order, with who owns each one.', sourceIds: first ? [first] : [] },
        { id: 'example-0b0b0b0b0b0b', prompt: 'What can you help me with using our gateway?', sourceIds: [] },
      ],
      page: { status: 'off', failureCode: null },
      managementCredentialConfigured: true,
    }
    return this.#connect
  }

  /** Synthetic, repeatable counts: quieter weekends and the occasional day with more failures. */
  async getAnalytics(days: AnalyticsWindow, status: AnalyticsStatus): Promise<ToolCallAnalytics> {
    if (this.#scenario === 'error') throw new Error('Synthetic preview error: usage numbers could not be loaded.')
    if (!this.#team.managementCredentialConfigured) throw new GatewayApiError(409, 'management_credential_required')
    const today = Math.floor(Date.now() / 86_400_000)
    const dayNumbers = Array.from({ length: days }, (_, index) => today - (days - 1 - index))
    const count = (seed: number, dayNumber: number) => {
      const noise = Math.abs(Math.sin(dayNumber * 12.9898 + seed * 78.233) * 43758.5453) % 1
      const weekday = (dayNumber + 4) % 7
      const calls = Math.round((weekday === 0 || weekday === 6 ? 5 : 26) * (1 + (seed % 3)) * (0.4 + noise))
      return status === 'all' ? calls : Math.round(calls * (noise > 0.85 ? 0.2 : 0.03))
    }
    const sources = this.#sources.sources.filter(source => source.status === 'installed')
      .map((source, index) => ({ sourceId: source.id, counts: dayNumbers.map(dayNumber => (index === 4 ? 0 : count(index + 1, dayNumber))) }))
    return { schemaVersion: 1, status, days: dayNumbers.map(dayNumber => new Date(dayNumber * 86_400_000).toISOString().slice(0, 10)),
      counts: dayNumbers.map((_, day) => sources.reduce((total, source) => total + (source.counts[day] ?? 0), 0)), sources }
  }

  async getConnect(): Promise<ConnectState> {
    if (this.#scenario === 'error') throw new Error('Synthetic preview error: connect pages could not be loaded.')
    return structuredClone({ ...this.#connectState(), managementCredentialConfigured: this.#team.managementCredentialConfigured })
  }

  async saveConnectExamples(expectedRevision: number, examples: ConnectExample[]): Promise<ConnectState> {
    if (expectedRevision !== this.#connectState().revision) throw new GatewayApiError(409, 'connect_examples_revision_conflict')
    const installed = new Set(this.#sources.sources.filter(source => source.status === 'installed').map(source => source.id))
    if (examples.some(example => example.sourceIds.some(id => !installed.has(id)))) throw new GatewayApiError(400, 'connect_examples_invalid')
    this.#connect = { ...this.#connectState(), revision: expectedRevision + 1, examples: structuredClone(examples),
      updatedAt: new Date().toISOString(), updatedBy: 'admin@example.com' }
    return this.getConnect()
  }

  async setConnectPage(enabled: boolean): Promise<ConnectState> {
    if (!this.#team.managementCredentialConfigured) throw new GatewayApiError(409, 'connect_management_credential_missing')
    this.#connect = { ...this.#connectState(), page: { status: enabled ? 'on' : 'off', failureCode: null } }
    return this.getConnect()
  }

  async setAgentEntrance(hostname: string): Promise<AgentEntrance> {
    if (!this.#team.editingEnabled) throw new GatewayApiError(409, 'agent_entrance_busy')
    if (!/^[a-z0-9-]{1,63}\.example\.com$/u.test(hostname)) throw new GatewayApiError(400, 'agent_entrance_hostname_invalid')
    this.#team.agentEntrance = { schemaVersion: 1, status: 'on', hostname, url: `https://${hostname}/api/agents/mcp`, suggestedHostname: 'agents.example.com' }
    return structuredClone(this.#team.agentEntrance)
  }

  async removeAgentEntrance(): Promise<AgentEntrance> {
    this.#team.agentEntrance = { schemaVersion: 1, status: 'off', hostname: null, url: null, suggestedHostname: 'agents.example.com' }
    return structuredClone(this.#team.agentEntrance)
  }

  async getUpdate(): Promise<RuntimeUpdate> { return update(this.#scenario.startsWith('update')) }

  async discoverSource(url: string): Promise<SourceDiscovery> {
    if (url === `${window.location.origin}/api/feedback/mcp`) {
      return { schemaVersion: 1, status: 'authorization_required', endpoint: url, protocolVersion: '2025-11-25', authentication: 'oauth',
        tools: [{ name: 'submit_gateway_feedback' }, { name: 'list_gateway_feedback' }] }
    }
    // A host named `signin.` answers like a source that needs sign-in: a challenge, and no list.
    if (url.startsWith('https://signin.')) {
      return { schemaVersion: 1, status: 'authorization_required', endpoint: url, protocolVersion: '2026-07-28', authentication: 'oauth', tools: [] }
    }
    return {
      schemaVersion: 1,
      status: 'discovered',
      endpoint: url,
      protocolVersion: '2026-07-28',
      authentication: 'none',
      tools: [
        { name: 'search', title: 'Search', description: 'Search company knowledge.', readOnlyHint: true, destructiveHint: false, defaultSelected: true },
        { name: 'fetch_document', title: 'Fetch document', description: 'Retrieve one document by identifier.', readOnlyHint: true, destructiveHint: false, defaultSelected: true },
        { name: 'publish_document', title: 'Publish document', description: 'Publish a changed document.', destructiveHint: true, defaultSelected: false },
      ],
    }
  }

  async getBigQuerySetups() { return { schemaVersion: 1 as const, available: true, setups: [] } }
  async prepareBigQuery(_input: import('./api').BigQuerySetupInput): Promise<import('./api').BigQueryPrepared> {
    throw new GatewayApiError(409, 'preview_only')
  }
  async resumeBigQuery(_actionId: string): Promise<import('./api').BigQueryPrepared> {
    throw new GatewayApiError(409, 'preview_only')
  }

  async removeSource(revision: number, sourceId: string): Promise<ManagedSources> {
    if (revision !== this.#sources.revision) throw new GatewayApiError(409, 'source_conflict')
    this.#sources = { ...this.#sources, revision: revision + 1, sources: this.#sources.sources.filter((source) => source.id !== sourceId) }
    this.#sourceActions = this.#sourceActions.filter((action) => action.sourceId !== sourceId)
    this.#team = { ...this.#team, revision: this.#team.revision + 1,
      sources: this.#team.sources.filter((source) => source.id !== sourceId),
      members: this.#team.members.map((member) => ({ ...member, sourceIds: member.sourceIds.filter((id) => id !== sourceId) })) }
    return structuredClone(this.#sources)
  }

  async saveSourceDraft(revision: number, source: SourceDraftInput): Promise<ManagedSources> {
    if (!this.#sources.installationEnabled) throw new GatewayApiError(409, 'source_addition_paused')
    if (revision !== this.#sources.revision) throw new GatewayApiError(409, 'source_conflict')
    const essentials = source.url === `${window.location.origin}/api/feedback/mcp`
    this.#sources = {
      ...this.#sources,
      revision: this.#sources.revision + 1,
      sources: [...this.#sources.sources, {
        id: essentials ? ESSENTIALS_SOURCE_ID : `source-${(this.#sources.sources.length + 1).toString(16).padStart(16, '0')}`,
        ...structuredClone(source),
        onBehalfOfUser: essentials,
        status: 'draft',
      }],
    }
    return structuredClone(this.#sources)
  }

  async prepareBigQueryRemoval(): Promise<import('./api').BigQueryPrepared> { throw new GatewayApiError(409, 'preview_only') }

  async removeSourceDraft(revision: number, sourceId: string): Promise<ManagedSources> {
    if (revision !== this.#sources.revision) throw new GatewayApiError(409, 'source_conflict')
    const source = this.#sources.sources.find((item) => item.id === sourceId)
    const actions = this.#sourceActions.filter((action) => action.sourceId === sourceId)
    if (!source || source.status !== 'draft' || actions.some((action) => action.state !== 'failed' && !action.canCancel)) {
      throw new GatewayApiError(409, 'source_removal_requires_cleanup')
    }
    this.#sources = { ...this.#sources, revision: revision + 1,
      sources: this.#sources.sources.filter((item) => item.id !== sourceId) }
    this.#sourceActions = this.#sourceActions.filter((action) => action.sourceId !== sourceId)
    return structuredClone(this.#sources)
  }

  async prepareSourceAction(revision: number, sourceId: string, renewActionId?: string): Promise<SourceApplyResult> {
    if (!this.#sources.installationEnabled) throw new GatewayApiError(409, 'source_addition_paused')
    if (revision !== this.#sources.revision || !this.#sources.sources.some((source) => source.id === sourceId && source.status === 'draft')) throw new GatewayApiError(409, 'source_action_conflict', { reason: 'draft_changed' })
    const { blockingAction, actions } = await this.getSourceActions()
    if (renewActionId !== undefined) {
      const action = this.#sourceActions.find((entry) => entry.actionId === renewActionId && entry.sourceId === sourceId)
      if (!action || action.canRenew !== true || blockingAction?.kind !== 'source' || blockingAction.actionId !== renewActionId) throw new GatewayApiError(409, 'source_action_conflict', { reason: 'recovery_required' })
      const signInSource = sourceId === SIGN_IN_SOURCE_ID ? this.#sources.sources.find((source) => source.id === sourceId) : undefined
      if (signInSource) {
        // The gateway resumes with its own credential: it attaches exactly the chosen tools, or keeps waiting for a choice.
        if (signInSource.enabledTools.length === 0) {
          action.failureCode = 'source_tools_required'
          throw new GatewayApiError(409, 'source_tools_required')
        }
        Object.assign(action, { status: 'succeeded', state: 'succeeded', failureCode: null, canCancel: false, canRenew: false })
        delete action.connectionUrl
        signInSource.status = 'installed'
        this.#sources.revision += 1
        return { schemaVersion: 1, actionId: action.actionId, status: 'succeeded', expiresAt: action.expiresAt }
      }
      Object.assign(action, { status: 'authorization_required', state: 'authorization_required',
        issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(), canCancel: false, canRenew: false })
      return { schemaVersion: 1, actionId: action.actionId, status: 'authorization_required', expiresAt: action.expiresAt, handoffUrl: HANDOFF }
    }
    if (blockingAction) throw new GatewayApiError(409, 'source_action_conflict', {
      reason: blockingAction.kind !== 'source' ? 'lifecycle_pending' : actions.some((action) => action.actionId === blockingAction.actionId && action.state === 'recovery_required') ? 'recovery_required' : 'source_pending',
      action: blockingAction,
    })
    const action: SourceActionSummary = {
      schemaVersion: 1, actionId: `action_${(this.#sourceActions.length + 1).toString(16).padStart(32, '0')}`, sourceId,
      issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(),
      status: 'authorization_required', state: 'authorization_required', failureCode: null, canCancel: true,
    }
    this.#sourceActions.push(action)
    return { schemaVersion: 1, actionId: action.actionId, status: 'authorization_required', expiresAt: action.expiresAt, handoffUrl: HANDOFF }
  }

  async getSourceActions(): Promise<SourceActions> {
    for (const action of this.#sourceActions) {
      if (action.state === 'authorization_required' && Date.now() >= Date.parse(action.expiresAt)) action.state = action.canCancel ? 'authorization_expired' : 'recovery_required'
      if (action.state === 'applying' && Date.now() >= Date.parse(action.expiresAt)) action.state = 'recovery_required'
      if (action.state === 'recovery_required') action.canRenew = true
      if (this.#scenario === 'source-late-success' && action.state === 'authorization_required' && Date.now() >= Date.parse(action.issuedAt) + 75_000) {
        action.status = action.state = 'succeeded'
        action.canCancel = false
        const source = this.#sources.sources.find((candidate) => candidate.id === action.sourceId)
        if (source?.status === 'draft') { source.status = 'installed'; this.#sources.revision += 1 }
      }
    }
    const pending = this.#sourceActions.find((action) => action.state !== 'succeeded' && action.state !== 'failed')
    const teamAction = this.#team.pendingAction
    const blockingAction: SourceActions['blockingAction'] = pending ? { kind: 'source', actionId: pending.actionId, sourceId: pending.sourceId } :
      teamAction && !['succeeded', 'failed'].includes(teamAction.status) ? { kind: 'team', actionId: teamAction.actionId } :
      this.#scenario === 'source-lifecycle' ? { kind: 'runtime', actionId: ACTION_ID } :
      this.#scenario === 'removal-interrupted' ? { kind: 'teardown', actionId: ACTION_ID } : null
    return structuredClone({ schemaVersion: 1, actions: this.#sourceActions, blockingAction })
  }

  async getSourceAction(actionId: string): Promise<SourceAction> {
    const current = await this.getSourceActions()
    const action = current.actions.find((candidate) => candidate.actionId === actionId)
    if (!action) throw new GatewayApiError(404, 'source_action_not_found')
    return legacySourceAction(action)
  }

  async cancelSourceAction(actionId: string): Promise<SourceAction> {
    await this.getSourceActions()
    const action = this.#sourceActions.find((candidate) => candidate.actionId === actionId)
    if (!action) throw new GatewayApiError(404, 'source_action_not_found')
    if (!action.canCancel) throw new GatewayApiError(409, 'source_action_conflict', {
      reason: action.state === 'recovery_required' ? 'recovery_required' : 'source_pending',
      action: { kind: 'source', actionId, sourceId: action.sourceId },
    })
    action.status = action.state = 'failed'
    action.failureCode = 'source_action_denied'
    action.canCancel = false
    return legacySourceAction(action)
  }

  #signInAction(actionId: string): SourceActionSummary {
    const action = this.#sourceActions.find((candidate) => candidate.actionId === actionId)
    if (!action) throw new GatewayApiError(404, 'source_action_not_found')
    if (action.sourceId !== SIGN_IN_SOURCE_ID || action.state !== 'recovery_required' || action.connectionUrl === undefined) {
      throw new GatewayApiError(409, 'source_tools_unavailable')
    }
    return action
  }

  async getSourceActionTools(actionId: string): Promise<SourceActionTools> {
    const action = this.#signInAction(actionId)
    // The first reads find the source unconnected; two seconds on, the operator has connected it in Cloudflare.
    this.#firstToolRead ??= Date.now()
    const ready = Date.now() - this.#firstToolRead >= 2_000
    return structuredClone({ schemaVersion: 1, actionId, sourceId: action.sourceId,
      state: ready ? 'ready' : 'connection_required', tools: ready ? SIGN_IN_TOOLS : [] })
  }

  async reconnectSource(): Promise<SourceAuthorization> {
    throw new GatewayApiError(409, 'source_oauth_unavailable')
  }

  async switchSourceToServiceToken(): Promise<ManagedSources> {
    throw new GatewayApiError(409, 'source_switch_unavailable')
  }

  async authorizeSource(): Promise<SourceAuthorization> {
    throw new GatewayApiError(409, 'source_oauth_unavailable')
  }

  async getInstalledSourceTools(sourceId: string): Promise<InstalledSourceTools> {
    const source = this.#sources.sources.find((candidate) => candidate.id === sourceId)
    if (!source || source.status !== 'installed') throw new GatewayApiError(409, 'source_tools_unavailable')
    const tools: InstalledSourceTools['tools'] = source.enabledTools.map((name) => ({
      name, title: null, description: null, readOnlyHint: null, destructiveHint: null, openWorldHint: null,
    }))
    if (!source.enabledTools.includes('preview_export')) {
      tools.push({ name: 'preview_export', title: null, description: 'An additional tool in Cloudflare’s synced list.', readOnlyHint: true, destructiveHint: false, openWorldHint: false })
    }
    return { schemaVersion: 1, sourceId, revision: this.#sources.revision, state: 'ready', tools, allTools: source.allTools === true, enabledTools: [...source.enabledTools], toolMetadata: source.toolMetadata ?? [], pendingTools: null, pendingToolMetadata: null }
  }

  async updateInstalledSourceTools(revision: number, sourceId: string, enabledTools: string[], toolMetadata?: ManagedSources['sources'][number]['toolMetadata'], sharedConnection?: true, allTools?: boolean): Promise<ManagedSources> {
    const source = this.#sources.sources.find((candidate) => candidate.id === sourceId)
    if (!source || source.status !== 'installed') throw new GatewayApiError(409, 'source_tools_unavailable')
    if (revision !== this.#sources.revision) throw new GatewayApiError(409, 'source_conflict')
    if (sharedConnection && sourceId !== 'source-616e6b6b616d6370') throw new GatewayApiError(400, 'source_tools_invalid')
    const chosen = [...new Set(enabledTools)].sort()
    if (chosen.length === 0 || chosen.length > 500) throw new GatewayApiError(400, 'source_tools_invalid')
    const known = new Set((await this.getInstalledSourceTools(sourceId)).tools.map((tool) => tool.name))
    if (chosen.some((name) => !known.has(name))) throw new GatewayApiError(409, 'source_tools_mismatch')
    const metadata = (toolMetadata ?? source.toolMetadata ?? []).filter((entry) => chosen.includes(entry.name))
    if ((allTools !== undefined && allTools !== (source.allTools === true)) || (sharedConnection && source.onBehalfOfUser) || JSON.stringify(metadata) !== JSON.stringify(source.toolMetadata ?? []) || chosen.join('\u0000') !== [...source.enabledTools].sort().join('\u0000')) {
      if (sharedConnection) source.onBehalfOfUser = false
      source.toolMetadata = metadata
      source.enabledTools = chosen
      if (allTools !== undefined) source.allTools = allTools
      this.#sources.revision += 1
    }
    return structuredClone(this.#sources)
  }

  async renameInstalledSource(revision: number, sourceId: string, label: string, company?: string): Promise<ManagedSources> {
    const source = this.#sources.sources.find((candidate) => candidate.id === sourceId)
    if (!source || source.status !== 'installed') throw new GatewayApiError(409, 'source_label_unavailable')
    if (revision !== this.#sources.revision) throw new GatewayApiError(409, 'source_conflict')
    if (label.length < 2 || label.length > 80 || label.trim() !== label) throw new GatewayApiError(400, 'source_label_invalid')
    if (label !== source.label || (company !== undefined && company !== (source.company ?? ''))) {
      source.label = label
      if (company !== undefined) {
        if (company) source.company = company
        else delete source.company
      }
      this.#sources.revision += 1
    }
    return structuredClone(this.#sources)
  }

  async chooseSourceActionTools(actionId: string, revision: number, sourceId: string, enabledTools: string[], allTools?: boolean): Promise<SourceToolChoice> {
    const action = this.#signInAction(actionId)
    const source = this.#sources.sources.find((candidate) => candidate.id === sourceId && candidate.id === action.sourceId)
    if (!source || revision !== this.#sources.revision) throw new GatewayApiError(409, 'source_action_conflict', { reason: 'draft_changed' })
    const chosen = [...new Set(enabledTools)].sort()
    if (chosen.length === 0) throw new GatewayApiError(400, 'source_tools_invalid')
    if (chosen.some((name) => !SIGN_IN_TOOLS.some((tool) => tool.name === name))) throw new GatewayApiError(409, 'source_tools_mismatch')
    source.enabledTools = chosen
    if (allTools !== undefined) source.allTools = allTools
    this.#sources.revision += 1
    action.failureCode = 'source_tools_chosen'
    const result: SourceToolChoice = { schemaVersion: 1, actionId, sourceId, revision: this.#sources.revision, enabledTools: [...chosen] }
    if (source.allTools) result.allTools = true
    return result
  }

  async prepareRuntimeAction(operation: RuntimeOperation, expectedTarget?: RuntimeVersion): Promise<PreparedAction & { operation: RuntimeOperation }> {
    const current = await this.getUpdate()
    const target = operation === 'update' ? current.available : current.rollback.available ? current.rollback : null
    if (expectedTarget && (!target || target.release !== expectedTarget.release || target.artifactSha256 !== expectedTarget.artifactSha256)) throw new GatewayApiError(409, 'runtime_action_conflict')
    return { schemaVersion: 1, actionId: ACTION_ID, operation, status: 'authorization_required', expiresAt: new Date(Date.now() + 600_000).toISOString(), handoffUrl: HANDOFF }
  }

  async getRuntimeAction(_actionId: string): Promise<RuntimeAction> {
    return {
      schemaVersion: 1,
      actionId: ACTION_ID,
      operation: 'update',
      status: this.#scenario === 'update-running' ? 'applying' : this.#scenario === 'update-failed' ? 'recovery_required' : 'succeeded',
      stage: this.#scenario === 'update-running' ? 'verifying_release' : 'activated',
      from: { release: 'gateway-v0.1.12', artifactSha256: `sha256:${'1'.repeat(64)}` },
      to: { release: 'gateway-v0.1.13', artifactSha256: `sha256:${'2'.repeat(64)}` },
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      failureCode: this.#scenario === 'update-failed' ? 'update_failed' : null,
    }
  }

  async prepareTeardownAction(): Promise<PreparedAction> {
    return { schemaVersion: 1, actionId: ACTION_ID, status: 'authorization_required', expiresAt: new Date(Date.now() + 600_000).toISOString(), handoffUrl: HANDOFF }
  }

  async getManagementCredentialStatus(): Promise<ManagementCredentialStatus> {
    return { schemaVersion: 1, managementCredentialConfigured: this.#team.managementCredentialConfigured,
      managementCredentialChoice: this.#team.managementCredentialChoice ?? null }
  }

  async prepareManagementCredentialAction(): Promise<PreparedAction> {
    return { schemaVersion: 1, actionId: ACTION_ID, status: 'authorization_required', expiresAt: new Date(Date.now() + 600_000).toISOString(), handoffUrl: HANDOFF }
  }

  async verifyManagementAccess(): Promise<ManagementVerification> {
    return this.#team.managementCredentialConfigured
      ? { schemaVersion: 1, status: 'verified', token: 'active', portals: 'verified', accessPolicies: 'verified' }
      : { schemaVersion: 1, status: 'missing', token: 'missing', portals: 'not_checked', accessPolicies: 'not_checked' }
  }

  async getTeardownAction(_actionId: string): Promise<TeardownAction> {
    if (this.#scenario === 'removal-interrupted') {
      return { schemaVersion: 1, actionId: ACTION_ID, status: 'recovery_required', expiresAt: new Date(Date.now() - 60_000).toISOString(), failureCode: 'fresh_authorization_required' }
    }
    return { schemaVersion: 1, actionId: ACTION_ID, status: 'applying', expiresAt: new Date(Date.now() + 600_000).toISOString(), failureCode: null }
  }
}

export function isGatewayUiPreview(): boolean {
  return import.meta.env.DEV && import.meta.env.VITE_GATEWAY_UI_PREVIEW === '1'
}

export function createPreviewGatewayAdminApi(): GatewayAdminApi | undefined {
  return isGatewayUiPreview()
    ? new PreviewGatewayAdminApi(scenarioFromLocation())
    : undefined
}
