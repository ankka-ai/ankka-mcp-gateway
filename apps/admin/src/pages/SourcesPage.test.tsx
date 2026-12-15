import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GatewayApiError, SOURCE_ADDITION_PAUSED_MESSAGE, type GatewayAdminApi, type GatewayStatus, type ManagedSources, type RuntimeUpdate, type SourceActions, type SourceActionSummary, type SourceDiscovery } from '../api'
import { SYNTHETIC_SOURCE_CATALOG } from '../catalog/fixtures'
import { GatewayProvider } from '../GatewayContext'
import { SourcesPage } from './SourcesPage'
import { CONNECTION_CACHE_KEY } from '../components/SourceConnection'

const status: GatewayStatus = {
  schemaVersion: 1, status: 'ready', controlPlaneOrigin: 'https://deploy.ankka.ai', release: 'gateway-v1.0.0',
  gateway: { name: 'Gateway', hostname: 'mcp.example.com', mcpUrl: 'https://mcp.example.com/mcp', capabilityMode: 'read_only', codeMode: 'default_on' },
  source: null, access: { administratorCount: 1, memberCount: 0 }, updatedAt: '2026-08-27T12:00:00.000Z',
}
const sources: ManagedSources = { schemaVersion: 1, revision: 4, applyMode: 'oauth_per_action', installationEnabled: true, sources: [] }
const update: RuntimeUpdate = { schemaVersion: 1, channel: 'stable', status: 'up_to_date', current: { release: 'gateway-v1.0.0', artifactSha256: 'a'.repeat(64) }, available: null, rollback: { available: false } }

const draft = { id: 'source-2222222222222222', label: 'Read-only warehouse', url: 'https://warehouse.example.com/mcp', authMode: 'none' as const, onBehalfOfUser: false, enabledTools: ['datasets.list', 'tables.list', 'tables.get', 'queries.estimate', 'queries.read'], status: 'draft' as const }

function pendingAction(overrides: Partial<SourceActionSummary> = {}): SourceActionSummary {
  return {
    schemaVersion: 1, actionId: `action_${'a'.repeat(32)}`, sourceId: draft.id,
    status: 'authorization_required', state: 'authorization_required', failureCode: null,
    issuedAt: new Date(Date.now() - 120_000).toISOString(), expiresAt: new Date(Date.now() + 480_000).toISOString(),
    canCancel: true, ...overrides,
  }
}

function actionSnapshot(action: SourceActionSummary): SourceActions {
  return { schemaVersion: 1, actions: [action], blockingAction: action.state === 'succeeded' || action.state === 'failed' ? null : { kind: 'source', actionId: action.actionId, sourceId: action.sourceId } }
}

function actionApi(snapshot: SourceActions): GatewayAdminApi {
  return {
    removeSource: vi.fn(), getBigQuerySetups: vi.fn(async () => ({ schemaVersion: 1 as const, available: false, setups: [] })), prepareBigQuery: vi.fn(), resumeBigQuery: vi.fn(),
    getStatus: vi.fn(async () => status), checkSourceConnection: vi.fn(), getSources: vi.fn(async () => ({ ...sources, sources: [draft] })), getUpdate: vi.fn(async () => update),
    getTeam: vi.fn(), prepareTeamAction: vi.fn(), getTeamAction: vi.fn(), cancelTeamAction: vi.fn(),
    discoverSource: vi.fn(), prepareBigQueryRemoval: vi.fn(), removeSourceDraft: vi.fn(), saveSourceDraft: vi.fn(), prepareSourceAction: vi.fn(), getSourceActions: vi.fn(async () => snapshot), getSourceAction: vi.fn(), cancelSourceAction: vi.fn(), getSourceActionTools: vi.fn(), reconnectSource: vi.fn<GatewayAdminApi['reconnectSource']>(), switchSourceToServiceToken: vi.fn(), authorizeSource: vi.fn<GatewayAdminApi['authorizeSource']>(), chooseSourceActionTools: vi.fn(), getInstalledSourceTools: vi.fn(), updateInstalledSourceTools: vi.fn(), renameInstalledSource: vi.fn(),
    prepareRuntimeAction: vi.fn(), getRuntimeAction: vi.fn(), prepareTeardownAction: vi.fn(), getTeardownAction: vi.fn(),
    getAnalytics: vi.fn(), getManagementCredentialStatus: vi.fn(), prepareManagementCredentialAction: vi.fn(), setAgentEntrance: vi.fn(), removeAgentEntrance: vi.fn(), verifyManagementAccess: vi.fn(), getConnect: vi.fn(), saveConnectExamples: vi.fn(), setConnectPage: vi.fn(),
  }
}

describe('connector installation recovery', () => {
  afterEach(() => {
    cleanup()
    sessionStorage.removeItem(CONNECTION_CACHE_KEY)
  })

  it('passes the latest tool review to the installed connector save', async () => {
    const user = userEvent.setup()
    const api = actionApi({ schemaVersion: 1, actions: [], blockingAction: null })
    const source = { ...draft, status: 'installed' as const, enabledTools: ['datasets.list'] }
    api.getSources = vi.fn(async () => ({ ...sources, sources: [source] }))
    api.checkSourceConnection = vi.fn(async () => ({ schemaVersion: 1 as const, sourceId: source.id, state: 'connected' as const, reason: null, checkedAt: null }))
    const listed = {
      schemaVersion: 1 as const, sourceId: source.id, revision: 4, state: 'ready' as const, pendingTools: null,
      enabledTools: source.enabledTools, tools: [{ name: 'datasets.list' }],
      review: { checkedAt: '2026-10-08T12:00:00.000Z', reviewedAt: null, digest: 'a'.repeat(64), refresh: 'gateway' as const, error: null, changes: [] },
    }
    api.getInstalledSourceTools = vi.fn(async () => listed)
    const digest = 'd'.repeat(64)
    api.refreshInstalledSourceTools = vi.fn(async () => ({ ...listed, review: { ...listed.review, digest } }))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await user.click(await screen.findByRole('button', { name: source.label }))
    await user.click(screen.getByRole('button', { name: 'Edit tools' }))
    expect(api.getInstalledSourceTools).toHaveBeenCalledExactlyOnceWith(source.id)
    await user.click(await screen.findByRole('button', { name: 'Refresh tools' }))
    expect(api.refreshInstalledSourceTools).toHaveBeenCalledExactlyOnceWith(source.id, 4)
    await user.click(screen.getByRole('button', { name: 'Save tools' }))
    expect(api.updateInstalledSourceTools).toHaveBeenCalledExactlyOnceWith(4, source.id, source.enabledTools, [], undefined, false, digest)
  })

  it('reconnects an installed connector through the site, retaining a Cloudflare fallback', async () => {
    const user = userEvent.setup()
    const api = actionApi({ schemaVersion: 1, actions: [], blockingAction: null })
    const source = { ...draft, authMode: 'oauth' as const, status: 'installed' as const }
    const reconnectUrl = 'https://dash.cloudflare.com/' + 'a'.repeat(32) + '/one/access-controls/ai-controls/mcp-server/edit/synthetic-server'
    api.getSources = vi.fn(async () => ({ ...sources, sources: [source] }))
    api.checkSourceConnection = vi.fn(async () => ({ schemaVersion: 1 as const, sourceId: source.id, state: 'authorization_required' as const, reason: null, checkedAt: null, reconnectUrl }))
    api.reconnectSource = vi.fn().mockRejectedValue(new GatewayApiError(409, 'source_oauth_unavailable'))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await user.click(await screen.findByRole('button', { name: `Reconnect ${source.label}` }, { timeout: 5000 }))
    const dialog = screen.getByRole('dialog', { name: `Reconnect ${source.label}` })
    expect(within(dialog).getByRole('link', { name: 'Open in Cloudflare' })).toHaveAttribute('href', reconnectUrl)
    await user.click(within(dialog).getByRole('button', { name: 'Sign in to reconnect' }))
    expect(api.reconnectSource).toHaveBeenCalledExactlyOnceWith(4, source.id)
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Try again, or open it in Cloudflare')
    expect(api.authorizeSource).not.toHaveBeenCalled()
  })

  it('prefills saved Gorgias permissions on reconnect without adding advertised writes', async () => {
    const user = userEvent.setup()
    const api = actionApi({ schemaVersion: 1, actions: [], blockingAction: null })
    const source = { ...draft, label: 'Gorgias', url: 'https://mcp.gorgias.com/mcp', authMode: 'oauth' as const, status: 'installed' as const, enabledTools: ['get_ticket'] }
    api.getSourcePermissions = vi.fn(async () => ({
      schemaVersion: 1 as const, supportedScopes: ['tickets:read', 'tickets:write', 'other:write'], selectedScopes: ['tickets:read', 'tickets:write'],
    }))
    api.getSources = vi.fn(async () => ({ ...sources, sources: [source] }))
    api.checkSourceConnection = vi.fn(async () => ({ schemaVersion: 1 as const, sourceId: source.id, state: 'connected' as const, reason: null, checkedAt: null }))
    api.reconnectSource = vi.fn().mockRejectedValue(new GatewayApiError(409, 'source_oauth_unavailable'))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await user.click(await screen.findByRole('button', { name: 'Sign in again to Gorgias' }, { timeout: 5000 }))
    await user.click(screen.getByRole('button', { name: 'Choose permissions' }))
    expect(api.getSourcePermissions).toHaveBeenCalledExactlyOnceWith(null, 4, source.id)
    const write = await screen.findByRole('checkbox', { name: 'tickets:write' })
    expect(write).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'other:write' })).not.toBeChecked()
    await user.click(write)
    await user.click(screen.getByRole('button', { name: 'Sign in to reconnect' }))
    expect(api.reconnectSource).toHaveBeenCalledExactlyOnceWith(4, source.id, undefined, ['tickets:read'])
    expect(api.updateInstalledSourceTools).not.toHaveBeenCalled()
  })

  it('signs in again to a connected shared connector through the same reconnect dialog', async () => {
    const user = userEvent.setup()
    const api = actionApi({ schemaVersion: 1, actions: [], blockingAction: null })
    const source = { ...draft, authMode: 'oauth' as const, status: 'installed' as const }
    api.getSources = vi.fn(async () => ({ ...sources, sources: [source] }))
    api.checkSourceConnection = vi.fn(async () => ({ schemaVersion: 1 as const, sourceId: source.id, state: 'connected' as const, reason: null, checkedAt: null }))
    api.reconnectSource = vi.fn().mockRejectedValue(new GatewayApiError(409, 'source_oauth_unavailable'))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await user.click(await screen.findByRole('button', { name: `Sign in again to ${source.label}` }, { timeout: 5000 }))
    const dialog = screen.getByRole('dialog', { name: `Reconnect ${source.label}` })
    expect(within(dialog).queryByRole('link', { name: 'Open in Cloudflare' })).not.toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Sign in to reconnect' }))
    expect(api.reconnectSource).toHaveBeenCalledExactlyOnceWith(4, source.id)
  })

  it('adds Gateway Management through normal discovery and connector draft APIs', async () => {
    const user = userEvent.setup()
    const api = actionApi({ schemaVersion: 1, actions: [], blockingAction: null })
    api.getSources = vi.fn(async () => sources)
    api.discoverSource = vi.fn().mockResolvedValue({ schemaVersion: 1, url: `${window.location.origin}/api/mcp`,
      authMode: 'oauth', tools: [{ name: 'save_gateway_team' }, { name: 'get_gateway_status' }] })
    api.saveSourceDraft = vi.fn().mockResolvedValue({ ...sources, revision: 5, sources: [{
      ...draft, id: 'source-616e6b6b616d6370', label: 'Gateway Management', onBehalfOfUser: true,
    }] })
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await user.click(await screen.findByRole('button', { name: 'Add Gateway Management' }))
    await waitFor(() => expect(api.saveSourceDraft).toHaveBeenCalledExactlyOnceWith(4, {
      label: 'Gateway Management', url: `${window.location.origin}/api/mcp`, authMode: 'oauth',
      enabledTools: ['get_gateway_status', 'save_gateway_team'],
    }))
    expect(api.discoverSource).toHaveBeenCalledExactlyOnceWith(`${window.location.origin}/api/mcp`)
    expect(api.prepareSourceAction).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Add Gateway Management' })).not.toBeInTheDocument())
  })

  it('adds Gateway Feedback through normal discovery and connector draft APIs', async () => {
    const user = userEvent.setup()
    const api = actionApi({ schemaVersion: 1, actions: [], blockingAction: null })
    api.getSources = vi.fn(async () => sources)
    api.discoverSource = vi.fn().mockResolvedValue({ schemaVersion: 1, url: `${window.location.origin}/api/feedback/mcp`,
      authMode: 'oauth', tools: [{ name: 'submit_gateway_feedback' }, { name: 'list_gateway_feedback' }] })
    api.saveSourceDraft = vi.fn().mockResolvedValue({ ...sources, revision: 5, sources: [{
      ...draft, id: 'source-666565646261636b', label: 'Gateway Feedback', onBehalfOfUser: true,
    }] })
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await user.click(await screen.findByRole('button', { name: 'Add Gateway Feedback' }))
    await waitFor(() => expect(api.saveSourceDraft).toHaveBeenCalledExactlyOnceWith(4, {
      label: 'Gateway Feedback', url: `${window.location.origin}/api/feedback/mcp`, authMode: 'oauth',
      enabledTools: ['list_gateway_feedback', 'submit_gateway_feedback'],
    }))
    expect(api.discoverSource).toHaveBeenCalledExactlyOnceWith(`${window.location.origin}/api/feedback/mcp`)
    expect(api.prepareSourceAction).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Add Gateway Feedback' })).not.toBeInTheDocument())
  })

  it('adds Start here through normal discovery and connector draft APIs', async () => {
    const user = userEvent.setup()
    const api = actionApi({ schemaVersion: 1, actions: [], blockingAction: null })
    api.getSources = vi.fn(async () => sources)
    api.discoverSource = vi.fn().mockResolvedValue({ schemaVersion: 1, url: `${window.location.origin}/api/guide/mcp`,
      authMode: 'oauth', tools: [{ name: 'get_source_map' }] })
    api.saveSourceDraft = vi.fn().mockResolvedValue({ ...sources, revision: 5, sources: [{
      ...draft, id: 'source-67756964656d6170', label: 'Start here', onBehalfOfUser: true,
    }] })
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await user.click(await screen.findByRole('button', { name: 'Add Start here' }))
    await waitFor(() => expect(api.saveSourceDraft).toHaveBeenCalledExactlyOnceWith(4, {
      label: 'Start here', url: `${window.location.origin}/api/guide/mcp`, authMode: 'oauth', enabledTools: ['get_source_map'],
    }))
    expect(api.discoverSource).toHaveBeenCalledExactlyOnceWith(`${window.location.origin}/api/guide/mcp`)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Add Start here' })).not.toBeInTheDocument())
  })

  it('removes a failed BigQuery setup and its status card without starting another authorization', async () => {
    const user = userEvent.setup()
    const action = pendingAction({ state: 'failed', status: 'failed', canCancel: false,
      failureCode: 'bigquery_google_auth_http_400' })
    let removed = false
    const api = actionApi(actionSnapshot(action))
    api.getSources = vi.fn(async () => ({ ...sources, revision: removed ? 5 : 4,
      installationEnabled: false, sources: removed ? [] : [draft] }))
    api.getSourceActions = vi.fn(async () => removed
      ? { schemaVersion: 1 as const, actions: [], blockingAction: null } : actionSnapshot(action))
    api.getBigQuerySetups = vi.fn(async () => ({ schemaVersion: 1 as const, available: true,
      setups: removed ? [] : [{ sourceId: draft.id, actionId: action.actionId, ready: false,
        credentialRequired: true, recoveryRequired: false }] }))
    api.removeSourceDraft = vi.fn(async () => {
      removed = true
      return api.getSources()
    })
    const page = render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    const card = await screen.findByRole('article', { name: `Installation of ${draft.label}` })
    await user.click(within(card).getByRole('button', { name: 'Remove connector' }))
    await waitFor(() => expect(screen.queryByRole('article')).not.toBeInTheDocument())
    expect(api.removeSourceDraft).toHaveBeenCalledExactlyOnceWith(4, draft.id)
    expect(screen.getByText('Connector removed.')).toBeVisible()
    expect(screen.queryByRole('button', { name: draft.label })).not.toBeInTheDocument()
    expect(api.prepareSourceAction).not.toHaveBeenCalled()
    expect(api.resumeBigQuery).not.toHaveBeenCalled()
    expect(api.cancelSourceAction).not.toHaveBeenCalled()
    page.unmount()
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await screen.findByText('No connectors yet')
    expect(screen.queryByText('BigQuery setup failed')).not.toBeInTheDocument()
  })

  it('offers removal for both an empty failed draft and a bridge waiting for recovery', async () => {
    const user = userEvent.setup()
    const failed = pendingAction({ state: 'failed', status: 'failed', canCancel: false,
      failureCode: 'bigquery_google_query_rejected' })
    const other = { ...draft, id: 'source-3333333333333333', label: 'BigQuery bridge' }
    const recovery = pendingAction({ actionId: `action_${'b'.repeat(32)}`, sourceId: other.id,
      state: 'recovery_required', status: 'recovery_required', canCancel: false, canRenew: true,
      failureCode: 'source_discovery_failed' })
    const api = actionApi({ ...actionSnapshot(recovery), actions: [failed, recovery] })
    api.getSources = vi.fn(async () => ({ ...sources, sources: [draft, other] }))
    api.getBigQuerySetups = vi.fn(async () => ({ schemaVersion: 1 as const, available: true,
      setups: [failed, recovery].map(action => ({ sourceId: action.sourceId, actionId: action.actionId,
        ready: action === recovery, credentialRequired: action === failed, recoveryRequired: false })) }))
    api.removeSourceDraft = vi.fn().mockResolvedValue({ ...sources, revision: 5, sources: [other] })
    api.prepareBigQueryRemoval = vi.fn().mockRejectedValue(new GatewayApiError(409, 'source_removal_unverified'))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    const first = await screen.findByRole('article', { name: `Installation of ${draft.label}` })
    const second = await screen.findByRole('article', { name: `Installation of ${other.label}` })
    await waitFor(() => expect(within(second).getByRole('button', { name: 'Remove connector' })).toBeEnabled())
    expect(within(second).getByText(/no Google key upload is needed/)).toBeVisible()
    await user.click(within(first).getByRole('button', { name: 'Remove connector' }))
    expect(api.removeSourceDraft).toHaveBeenCalledExactlyOnceWith(4, draft.id)
    await user.click(within(second).getByRole('button', { name: 'Remove connector' }))
    await waitFor(() => expect(api.prepareBigQueryRemoval).toHaveBeenCalledExactlyOnceWith(5, other.id))
    expect(api.removeSourceDraft).toHaveBeenCalledTimes(1)
    expect(api.resumeBigQuery).not.toHaveBeenCalled()
    expect(api.prepareSourceAction).not.toHaveBeenCalled()
  })

  it('offers only continued cleanup after an interrupted bridge removal', async () => {
    const user = userEvent.setup()
    const action = pendingAction({ state: 'recovery_required', status: 'recovery_required',
      canCancel: false, canRenew: false, failureCode: 'source_removal_required' })
    const api = actionApi(actionSnapshot(action))
    api.getBigQuerySetups = vi.fn(async () => ({ schemaVersion: 1 as const, available: true,
      setups: [{ sourceId: draft.id, actionId: action.actionId, ready: true,
        credentialRequired: false, recoveryRequired: false }] }))
    api.prepareBigQueryRemoval = vi.fn().mockRejectedValue(new GatewayApiError(409, 'source_removal_unverified'))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await user.click(await screen.findByRole('button', { name: 'Continue removal' }))
    expect(api.prepareBigQueryRemoval).toHaveBeenCalledExactlyOnceWith(4, draft.id)
    expect(screen.queryByRole('button', { name: 'Resume installation' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Continue BigQuery setup' })).not.toBeInTheDocument()
  })

  it('removes an unused draft from its connector details', async () => {
    const user = userEvent.setup()
    const api = actionApi({ schemaVersion: 1, actions: [], blockingAction: null })
    api.removeSourceDraft = vi.fn().mockRejectedValue(new GatewayApiError(409, 'source_conflict'))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await user.click(await screen.findByRole('button', { name: draft.label }))
    await user.click(screen.getByRole('button', { name: 'Remove connector' }))
    await waitFor(() => expect(api.removeSourceDraft).toHaveBeenCalledExactlyOnceWith(4, draft.id))
    expect(screen.getByRole('button', { name: draft.label })).toBeVisible()
  })

  it('discovers slow consent in a fresh page without a return URL and blocks another Apply', async () => {
    const user = userEvent.setup()
    const action = pendingAction()
    const api = actionApi(actionSnapshot(action))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    const card = await screen.findByRole('article', { name: `Installation of ${draft.label}` })
    expect(screen.getByText('Waiting for Cloudflare')).toBeVisible()
    expect(screen.queryByText('Connector installation status')).not.toBeInTheDocument()
    expect(screen.getByRole('table', { name: 'Connector list' })).toContainElement(card)
    expect(within(card).queryByText(`Action: ${action.actionId}`)).not.toBeInTheDocument()
    expect(card.querySelectorAll('time')).toHaveLength(0)
    expect(screen.queryByText('Saved draft')).not.toBeInTheDocument()
    const apply = screen.getByRole('button', { name: 'Install connector' })
    expect(apply).toBeDisabled()
    await user.click(apply)
    expect(api.prepareSourceAction).not.toHaveBeenCalled()
    cleanup()
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await waitFor(() => expect(api.getSourceActions).toHaveBeenCalledTimes(2))
  })

  it('requires server-authorized cancellation before restarting a definitely-unstarted expired attempt', async () => {
    const user = userEvent.setup()
    const action = pendingAction({ state: 'authorization_expired', expiresAt: new Date(Date.now() - 1_000).toISOString() })
    let current = actionSnapshot(action)
    const api = actionApi(current)
    api.getSourceActions = vi.fn(async () => current)
    api.cancelSourceAction = vi.fn(async () => {
      const cancelled = { ...action, state: 'failed' as const, status: 'failed' as const, failureCode: 'source_action_denied', canCancel: false }
      current = actionSnapshot(cancelled)
      return cancelled
    })
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    const card = await screen.findByRole('article', { name: `Installation of ${draft.label}` })
    expect(screen.getByText('Authorization expired before work began')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Install connector' })).toBeDisabled()
    await user.click(within(card).getByRole('button', { name: 'Cancel installation' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Install connector' })).toBeEnabled())
    expect(api.cancelSourceAction).toHaveBeenCalledWith(action.actionId)
    expect(api.prepareSourceAction).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Cancel installation' })).not.toBeInTheDocument()
  })

  it.each(['applying', 'recovery_required'] as const)('never offers restart for %s work, even beyond expiry', async (state) => {
    const action = pendingAction({ state, status: state, canCancel: false, expiresAt: new Date(Date.now() - 1_000).toISOString() })
    const api = actionApi(actionSnapshot(action))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await screen.findByRole('article', { name: `Installation of ${draft.label}` })
    expect(screen.getByText(state === 'applying' ? 'Applying and verifying' : 'Recovery required')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Install connector' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Cancel installation' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Resume installation' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove connector' })).not.toBeInTheDocument()
    expect(screen.queryByText(/nothing changed|start a fresh authorization/i)).not.toBeInTheDocument()
  })

  it('renews only the server-approved recorded action while ordinary Apply remains blocked', async () => {
    const user = userEvent.setup()
    const action = pendingAction({ state: 'recovery_required', status: 'recovery_required', canCancel: false, canRenew: true })
    const api = actionApi(actionSnapshot(action))
    api.prepareSourceAction = vi.fn().mockRejectedValue(new GatewayApiError(409, 'source_action_conflict'))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    const renew = await screen.findByRole('button', { name: 'Resume installation' })
    expect(screen.getByRole('button', { name: 'Install connector' })).toBeDisabled()
    await user.click(renew)
    await waitFor(() => expect(api.prepareSourceAction).toHaveBeenCalledExactlyOnceWith(sources.revision, draft.id, action.actionId))
    expect(api.cancelSourceAction).not.toHaveBeenCalled()
  })

  it('rechecks renewal eligibility after clicking a stale recovery page', async () => {
    const user = userEvent.setup()
    const action = pendingAction({ state: 'recovery_required', status: 'recovery_required', canCancel: false, canRenew: true })
    const api = actionApi(actionSnapshot(action))
    api.getSourceActions = vi.fn().mockResolvedValueOnce(actionSnapshot(action))
      .mockResolvedValue(actionSnapshot({ ...action, canRenew: false }))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await user.click(await screen.findByRole('button', { name: 'Resume installation' }))
    await waitFor(() => expect(api.getSourceActions).toHaveBeenCalledTimes(2))
    expect(api.prepareSourceAction).not.toHaveBeenCalled()
    expect(api.cancelSourceAction).not.toHaveBeenCalled()
  })

  it.each([
    ['source_connection_required', 'Connect your connector'],
    ['source_sync_required', 'Sync connector tools'],
    ['source_tools_mismatch', 'Review connector tools'],
  ])('explains %s and links the recorded connector without offering a new installation', async (failureCode, label) => {
    const connectionUrl = `https://dash.cloudflare.com/${'1'.repeat(32)}/one/access-controls/ai-controls/mcp-server/edit/synthetic-source`
    const action = pendingAction({ state: 'recovery_required', status: 'recovery_required',
      canCancel: false, canRenew: true, failureCode, connectionUrl })
    const api = actionApi(actionSnapshot(action))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    const card = await screen.findByRole('article', { name: `Installation of ${draft.label}` })
    expect(screen.getByText(label)).toBeVisible()
    expect(within(card).getByRole('link', { name: 'Open connector in Cloudflare' })).toHaveAttribute('href', connectionUrl)
    expect(within(card).getByRole('button', { name: 'Resume installation' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Install connector' })).toBeDisabled()
    expect(screen.queryByText('Recovery required')).not.toBeInTheDocument()
    expect(api.prepareSourceAction).not.toHaveBeenCalled()
  })

  it('does not offer cancellation to a different administrator', async () => {
    const api = actionApi(actionSnapshot(pendingAction({ canCancel: false })))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await screen.findByText(/Only the administrator who started/)
    expect(screen.queryByRole('button', { name: 'Cancel installation' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Install connector' })).toBeDisabled()
  })

  it('reconciles a late successful installation on page reload instead of offering a second install', async () => {
    const action = pendingAction()
    let completed = false
    const api = actionApi(actionSnapshot(action))
    api.getSourceActions = vi.fn(async () => actionSnapshot(completed ? { ...action, state: 'succeeded', status: 'succeeded', canCancel: false } : action))
    api.getSources = vi.fn(async (): Promise<ManagedSources> => ({ ...sources, revision: completed ? 5 : 4, sources: [{ ...draft, status: completed ? 'installed' : 'draft' }] }))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await screen.findByRole('article', { name: `Installation of ${draft.label}` })
    completed = true
    cleanup()
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    const sourceRow = await within(await screen.findByRole('table', { name: 'Connector list' }))
      .findByRole('row', { name: new RegExp(`${draft.label} Public Not verified`, 'u') })
    expect(await within(sourceRow).findByText('Not verified')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Install connector' })).not.toBeInTheDocument()
    expect(api.prepareSourceAction).not.toHaveBeenCalled()
  })

  it('names a different pending connector and blocks all draft Apply buttons', async () => {
    const other = { ...draft, id: 'source-3333333333333333', label: 'Company knowledge' }
    const api = actionApi(actionSnapshot(pendingAction({ sourceId: other.id })))
    api.getSources = vi.fn(async () => ({ ...sources, sources: [draft, other] }))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await screen.findByRole('article', { name: `Installation of ${other.label}` })
    for (const button of screen.getAllByRole('button', { name: 'Install connector' })) expect(button).toBeDisabled()
  })

  it('identifies an unrelated lifecycle action without suggesting cancellation', async () => {
    const api = actionApi({ schemaVersion: 1, actions: [], blockingAction: { kind: 'runtime', actionId: `action_${'b'.repeat(32)}` } })
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await screen.findByText(/update or rollback action is blocking/)
    expect(screen.getByRole('button', { name: 'Install connector' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Cancel installation' })).not.toBeInTheDocument()
  })

  it('keeps Apply blocked when status cannot be read and allows a retry on page reload', async () => {
    const api = actionApi({ schemaVersion: 1, actions: [], blockingAction: null })
    api.getSourceActions = vi.fn().mockRejectedValueOnce(new GatewayApiError(503, 'source_actions_unavailable')).mockResolvedValue({ schemaVersion: 1, actions: [], blockingAction: null })
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await screen.findByText(/Applying connectors is disabled until status can be checked/)
    expect(screen.getByRole('button', { name: 'Install connector' })).toBeDisabled()
    cleanup()
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Install connector' })).toBeEnabled())
  })
})

describe('SourcesPage', () => {
  afterEach(() => {
    cleanup()
    sessionStorage.removeItem(CONNECTION_CACHE_KEY)
  })

  it.each([false, true])('disables connector addition and draft application while retaining existing connectors (empty=%s)', async (empty) => {
    const user = userEvent.setup()
    const current: ManagedSources = {
      ...sources, installationEnabled: false,
      sources: empty ? [] : [
        { id: 'source-1111111111111111', label: 'Installed knowledge', url: 'https://knowledge.example.com/mcp', authMode: 'oauth', onBehalfOfUser: false, enabledTools: ['search'], status: 'installed' },
        { id: 'source-2222222222222222', label: 'Retained draft', url: 'https://draft.example.com/mcp', authMode: 'none', onBehalfOfUser: false, enabledTools: ['get_product'], status: 'draft' },
      ],
    }
    const api: GatewayAdminApi = {
      removeSource: vi.fn(), getBigQuerySetups: vi.fn(async () => ({ schemaVersion: 1 as const, available: false, setups: [] })), prepareBigQuery: vi.fn(), resumeBigQuery: vi.fn(),
      getStatus: vi.fn(async () => status), checkSourceConnection: vi.fn(), getSources: vi.fn(async () => current), getUpdate: vi.fn(async () => update),
      getTeam: vi.fn(), prepareTeamAction: vi.fn(), getTeamAction: vi.fn(), cancelTeamAction: vi.fn(),
      discoverSource: vi.fn(), prepareBigQueryRemoval: vi.fn(), removeSourceDraft: vi.fn(), saveSourceDraft: vi.fn(), prepareSourceAction: vi.fn(), getSourceActions: vi.fn(async () => ({ schemaVersion: 1 as const, actions: [], blockingAction: null })), getSourceAction: vi.fn(), cancelSourceAction: vi.fn(), getSourceActionTools: vi.fn(), reconnectSource: vi.fn<GatewayAdminApi['reconnectSource']>(), switchSourceToServiceToken: vi.fn(), authorizeSource: vi.fn<GatewayAdminApi['authorizeSource']>(), chooseSourceActionTools: vi.fn(), getInstalledSourceTools: vi.fn(), updateInstalledSourceTools: vi.fn(), renameInstalledSource: vi.fn(),
      prepareRuntimeAction: vi.fn(), getRuntimeAction: vi.fn(), prepareTeardownAction: vi.fn(), getTeardownAction: vi.fn(),
    getAnalytics: vi.fn(), getManagementCredentialStatus: vi.fn(), prepareManagementCredentialAction: vi.fn(), setAgentEntrance: vi.fn(), removeAgentEntrance: vi.fn(), verifyManagementAccess: vi.fn(), getConnect: vi.fn(), saveConnectExamples: vi.fn(), setConnectPage: vi.fn(),
    }
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    expect(await screen.findByText(`${SOURCE_ADDITION_PAUSED_MESSAGE} Saved drafts are retained but cannot be applied.`)).toBeInTheDocument()
    const add = screen.getByRole('button', { name: 'Add connector' })
    expect(add).toBeDisabled()
    await user.click(add)
    expect(screen.queryByRole('textbox', { name: 'MCP URL' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Install connector' })).not.toBeInTheDocument()
    if (empty) {
      expect(screen.getByRole('button', { name: 'Add your first connector' })).toBeDisabled()
    } else {
      expect(screen.getByText('Installed knowledge')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Installed knowledge' }))
      expect(screen.getByText('Operator-connected OAuth')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Installation unavailable' })).toBeDisabled()
      expect(screen.getByText('search')).toBeVisible()
      expect(screen.getByText('Retained draft')).toBeInTheDocument()
    }
    expect(api.discoverSource).not.toHaveBeenCalled()
    expect(api.saveSourceDraft).not.toHaveBeenCalled()
    expect(api.prepareSourceAction).not.toHaveBeenCalled()
  })

  it.each([true, false])('leads a gateway without its management token to the one way of adding it (empty=%s)', async (empty) => {
    const user = userEvent.setup()
    // jsdom follows a fragment, not a navigation: stand on the operation page so the handoff is observable.
    window.history.replaceState(null, '', '/__ankka/operation')
    const current: ManagedSources = { ...sources, applyMode: 'account_token', installationEnabled: false, sources: empty ? [] : [draft] }
    const prepared = { schemaVersion: 1 as const, actionId: `action_${'m'.repeat(32)}`, status: 'authorization_required' as const, expiresAt: '2030-01-01T00:00:00.000Z', handoffUrl: `${window.location.origin}/__ankka/operation#${'a'.repeat(40)}` }
    const api: GatewayAdminApi = {
      ...actionApi({ schemaVersion: 1, actions: [], blockingAction: null }),
      checkSourceConnection: vi.fn(), getSources: vi.fn(async () => current),
      getTeam: vi.fn(async () => ({
        schemaVersion: 1 as const, revision: 1, editingEnabled: false, editingDisabledReason: 'management_credential_missing' as const,
        managementCredentialConfigured: false, managementCredentialChoice: 'provided' as const, members: [], adminEmails: ['admin@example.com'],
        sources: [], pendingAction: null, proposedMembers: null, teams: [], proposedTeams: null, agents: [], proposedAgents: null, agentDrift: null, agentCalls: [], agentEntrance: null,
      })),
      prepareManagementCredentialAction: vi.fn(async () => prepared),
    }
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    const card = (await screen.findByRole('heading', { name: 'Add your management token' })).closest('section')
    expect(card).toHaveTextContent('Add connectors and manage team access with a Cloudflare API token.')
    expect(card).toHaveTextContent('This token can edit all Access policies in your Cloudflare account. It stays in your gateway and never passes through Ankka.')
    expect(card).toHaveTextContent('Your setup token was not saved. Add it again.')
    expect(screen.getByText('Saved drafts are retained. They can be installed once your gateway has the token.')).toBeVisible()
    // The card replaces the sentence that sent people to Settings; nothing is installable meanwhile.
    expect(screen.queryByRole('link', { name: 'Settings' })).not.toBeInTheDocument()
    expect(screen.queryByText(/Saved drafts are retained but cannot be applied/u)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add connector' })).toBeDisabled()
    if (empty) expect(screen.getByText('Your gateway needs its management token before it can install a connector.')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Add management token' }))
    expect(api.prepareManagementCredentialAction).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(window.location.hash).toBe(`#${'a'.repeat(40)}`))
    window.history.replaceState(null, '', '/')
  })

  it('keeps the token card for a missing token only: a token it cannot read points to Settings, and a gateway that installs asks nothing', async () => {
    const current: ManagedSources = { ...sources, applyMode: 'account_token', installationEnabled: false, sources: [draft] }
    const unreadable: GatewayAdminApi = {
      ...actionApi({ schemaVersion: 1, actions: [], blockingAction: null }),
      checkSourceConnection: vi.fn(), getSources: vi.fn(async () => current), getTeam: vi.fn(async () => { throw new GatewayApiError(503, 'team_unavailable') }),
    }
    render(<GatewayProvider api={unreadable}><SourcesPage /></GatewayProvider>)
    expect(await screen.findByText(/Connector installation needs a working management token\. Check it in/u)).toBeVisible()
    expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings')
    expect(screen.queryByRole('heading', { name: 'Add your management token' })).not.toBeInTheDocument()
    cleanup()

    const installing = actionApi({ schemaVersion: 1, actions: [], blockingAction: null })
    render(<GatewayProvider api={installing}><SourcesPage /></GatewayProvider>)
    expect(await screen.findByRole('button', { name: 'Add connector' })).toBeEnabled()
    expect(installing.getTeam).not.toHaveBeenCalled()
  })

  it('reads its connectors again when the token arrived after the dashboard loaded, instead of calling installation paused', async () => {
    const disabled: ManagedSources = { ...sources, applyMode: 'account_token', installationEnabled: false, sources: [draft] }
    const api: GatewayAdminApi = {
      ...actionApi({ schemaVersion: 1, actions: [], blockingAction: null }),
      checkSourceConnection: vi.fn(), getSources: vi.fn<GatewayAdminApi['getSources']>().mockResolvedValueOnce(disabled).mockResolvedValue({ ...disabled, installationEnabled: true }),
      getTeam: vi.fn(async () => ({
        schemaVersion: 1 as const, revision: 1, editingEnabled: true, editingDisabledReason: null, managementCredentialConfigured: true,
        members: [], adminEmails: ['admin@example.com'], sources: [], pendingAction: null, proposedMembers: null, teams: [], proposedTeams: null,
        agents: [], proposedAgents: null, agentDrift: null, agentCalls: [], agentEntrance: null,
      })),
    }
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add connector' })).toBeEnabled())
    expect(api.getSources).toHaveBeenCalledTimes(2)
    expect(screen.queryByText(/temporarily unavailable/u)).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Add your management token' })).not.toBeInTheDocument()
  })

  it('names an open token change as what connector installation waits for', async () => {
    const pointer = { kind: 'management_credential' as const, actionId: `action_${'m'.repeat(32)}` }
    render(<GatewayProvider api={actionApi({ schemaVersion: 1, actions: [], blockingAction: pointer })}><SourcesPage /></GatewayProvider>)
    expect(await screen.findByText(/A gateway management token action is blocking connector installation\./u)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Install connector' })).toBeDisabled()
  })

  it('shows the protected BigQuery catalogue but blocks connection and keeps all tools unselected', async () => {
    const user = userEvent.setup()
    const saveSourceDraft = vi.fn()
    const api: GatewayAdminApi = {
      removeSource: vi.fn(), getBigQuerySetups: vi.fn(async () => ({ schemaVersion: 1 as const, available: false, setups: [] })), prepareBigQuery: vi.fn(), resumeBigQuery: vi.fn(),
      getStatus: vi.fn(async () => status),
      getTeam: vi.fn(), prepareTeamAction: vi.fn(), getTeamAction: vi.fn(), cancelTeamAction: vi.fn(), checkSourceConnection: vi.fn(), getSources: vi.fn(async () => sources), getUpdate: vi.fn(async () => update),
      discoverSource: vi.fn(async (url): Promise<SourceDiscovery> => ({
        schemaVersion: 1, status: 'authorization_required', endpoint: url, protocolVersion: '2026-07-28',
        authentication: 'oauth', connectionBlock: 'source_google_shared_oauth_unsupported',
        tools: [
          { name: 'execute_sql_readonly', description: 'Synthetic read query.', readOnlyHint: true, defaultSelected: true },
          { name: 'execute_sql', description: 'Synthetic write query.', destructiveHint: true, defaultSelected: false },
        ],
      })),
      prepareBigQueryRemoval: vi.fn(), removeSourceDraft: vi.fn(), saveSourceDraft, prepareSourceAction: vi.fn(), getSourceActions: vi.fn(async () => ({ schemaVersion: 1 as const, actions: [], blockingAction: null })), getSourceAction: vi.fn(), cancelSourceAction: vi.fn(), getSourceActionTools: vi.fn(), reconnectSource: vi.fn<GatewayAdminApi['reconnectSource']>(), switchSourceToServiceToken: vi.fn(), authorizeSource: vi.fn<GatewayAdminApi['authorizeSource']>(), chooseSourceActionTools: vi.fn(), getInstalledSourceTools: vi.fn(), updateInstalledSourceTools: vi.fn(), renameInstalledSource: vi.fn(),
      prepareRuntimeAction: vi.fn(), getRuntimeAction: vi.fn(), prepareTeardownAction: vi.fn(), getTeardownAction: vi.fn(),
    getAnalytics: vi.fn(), getManagementCredentialStatus: vi.fn(), prepareManagementCredentialAction: vi.fn(), setAgentEntrance: vi.fn(), removeAgentEntrance: vi.fn(), verifyManagementAccess: vi.fn(), getConnect: vi.fn(), saveConnectExamples: vi.fn(), setConnectPage: vi.fn(),
    }
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await screen.findByText('No connectors yet')
    expect(screen.queryByText(/roll ?back|provisioning|runtime release|removing your gateway/iu)).not.toBeInTheDocument()
    screen.getByRole('button', { name: 'Add connector' }).focus()
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('menuitem', { name: 'Custom' }))
    expect(screen.getByText(/New connectors start with nobody assigned/)).toBeInTheDocument()
    await user.type(screen.getByLabelText('Connector name'), 'GA4 example')
    await user.type(screen.getByLabelText('MCP URL'), 'https://bigquery.googleapis.com/mcp')
    await user.click(screen.getByRole('button', { name: 'Inspect connector' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('without an admin credential flow')
    expect(screen.getByText('OAuth protected')).toBeInTheDocument()
    expect(screen.queryByText('Public endpoint')).not.toBeInTheDocument()
    expect(screen.queryByText(/Connect this connector as a gateway operator/u)).not.toBeInTheDocument()
    expect(screen.getByText('Synthetic read query.')).toBeInTheDocument()
    for (const checkbox of screen.getAllByRole('checkbox')) expect(checkbox).not.toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Select shown' }))
    expect(screen.getByRole('button', { name: 'Save draft' })).toBeDisabled()
    const form = screen.getByRole('button', { name: 'Save draft' }).closest('form')
    if (!form) throw new Error('Expected connector form')
    fireEvent.submit(form)
    expect(saveSourceDraft).not.toHaveBeenCalled()
    expect(api.prepareSourceAction).not.toHaveBeenCalled()
  })

  it('uses a reviewed catalog entry only as a seed for inspection and exact-tool review', async () => {
    const user = userEvent.setup()
    const preset = SYNTHETIC_SOURCE_CATALOG.sources[0]
    const saveSourceDraft = vi.fn(async () => ({ ...sources, revision: 5 }))
    const prepareSourceAction = vi.fn()
    const api: GatewayAdminApi = {
      removeSource: vi.fn(), getBigQuerySetups: vi.fn(async () => ({ schemaVersion: 1 as const, available: false, setups: [] })), prepareBigQuery: vi.fn(), resumeBigQuery: vi.fn(),
      getStatus: vi.fn(async () => status),
      getTeam: vi.fn(), prepareTeamAction: vi.fn(), getTeamAction: vi.fn(), cancelTeamAction: vi.fn(),
      checkSourceConnection: vi.fn(), getSources: vi.fn(async () => sources),
      getUpdate: vi.fn(async () => update),
      discoverSource: vi.fn(async (url): Promise<SourceDiscovery> => ({
        schemaVersion: 1,
        status: 'authorization_required',
        endpoint: url,
        protocolVersion: '2026-07-28',
        authentication: 'oauth',
        tools: [],
      })),
      prepareBigQueryRemoval: vi.fn(), removeSourceDraft: vi.fn(), saveSourceDraft,
      prepareSourceAction,
      getSourceActions: vi.fn(async () => ({ schemaVersion: 1 as const, actions: [], blockingAction: null })), getSourceAction: vi.fn(), cancelSourceAction: vi.fn(), getSourceActionTools: vi.fn(), reconnectSource: vi.fn<GatewayAdminApi['reconnectSource']>(), switchSourceToServiceToken: vi.fn(), authorizeSource: vi.fn<GatewayAdminApi['authorizeSource']>(), chooseSourceActionTools: vi.fn(), getInstalledSourceTools: vi.fn(), updateInstalledSourceTools: vi.fn(), renameInstalledSource: vi.fn(),
      prepareRuntimeAction: vi.fn(), getRuntimeAction: vi.fn(),
      prepareTeardownAction: vi.fn(), getTeardownAction: vi.fn(),
    getAnalytics: vi.fn(), getManagementCredentialStatus: vi.fn(), prepareManagementCredentialAction: vi.fn(), setAgentEntrance: vi.fn(), removeAgentEntrance: vi.fn(), verifyManagementAccess: vi.fn(), getConnect: vi.fn(), saveConnectExamples: vi.fn(), setConnectPage: vi.fn(),
    }

    render(<GatewayProvider api={api}><SourcesPage catalog={SYNTHETIC_SOURCE_CATALOG} /></GatewayProvider>)
    await screen.findByText('No connectors yet')
    screen.getByRole('button', { name: 'Add connector' }).focus()
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('menuitem', { name: 'Custom' }))

    expect(screen.getByLabelText('MCP URL')).toHaveValue('')
    expect(screen.getByRole('dialog', { name: 'Add custom connector' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Connector library' }))
    expect(screen.getByRole('dialog', { name: 'Connector library' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: `Select ${preset.displayName}` }))

    expect(screen.getByRole('dialog', { name: `Set up ${preset.displayName}` })).toBeVisible()
    expect(screen.queryByRole('dialog', { name: 'Connector library' })).not.toBeInTheDocument()
    expect(screen.getByLabelText('Connector name')).toHaveValue(preset.displayName)
    await user.type(screen.getByLabelText('Company (optional)'), 'Company B')
    expect(screen.getByLabelText('MCP URL')).toHaveValue(preset.implementation.deployment.url)
    expect(screen.getByLabelText('MCP URL')).toHaveAttribute('readonly')
    expect(screen.getByLabelText('Catalog-recommended tools')).toHaveTextContent('properties.list')
    expect(screen.queryByRole('button', { name: 'Save draft' })).not.toBeInTheDocument()

    expect(screen.getByText(/recommendations are preselected when you choose its tools, after you have connected it/u)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Inspect connector' }))
    expect(api.discoverSource).toHaveBeenCalledWith(preset.implementation.deployment.url)
    // A sign-in preset takes the same flow as a custom one: no names are typed or prefilled, and the draft has none.
    expect(await screen.findByText('This connector needs sign-in, so its tools can only be listed after you connect it.')).toBeInTheDocument()
    expect(screen.getByText(/The catalog recommends 2 tools for this connector\. Those that exist in its real list are preselected when you choose\./u)).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Exact tool names' })).not.toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Save draft' }))
    expect(saveSourceDraft).toHaveBeenCalledWith(4, {
      label: preset.displayName,
      company: 'Company B',
      url: preset.implementation.deployment.url,
      authMode: 'oauth',
      enabledTools: [],
    })
    expect(prepareSourceAction).not.toHaveBeenCalled()
  })

  it('rejects a catalog entry when live inspection finds different authentication', async () => {
    const user = userEvent.setup()
    const preset = SYNTHETIC_SOURCE_CATALOG.sources[0]
    const saveSourceDraft = vi.fn()
    const api: GatewayAdminApi = {
      removeSource: vi.fn(), getBigQuerySetups: vi.fn(async () => ({ schemaVersion: 1 as const, available: false, setups: [] })), prepareBigQuery: vi.fn(), resumeBigQuery: vi.fn(),
      getStatus: vi.fn(async () => status),
      getTeam: vi.fn(), prepareTeamAction: vi.fn(), getTeamAction: vi.fn(), cancelTeamAction: vi.fn(),
      checkSourceConnection: vi.fn(), getSources: vi.fn(async () => sources),
      getUpdate: vi.fn(async () => update),
      discoverSource: vi.fn(async (url): Promise<SourceDiscovery> => ({
        schemaVersion: 1,
        status: 'discovered',
        endpoint: url,
        protocolVersion: '2026-07-28',
        authentication: 'none',
        tools: [{ name: 'reports.read', defaultSelected: true }],
      })),
      prepareBigQueryRemoval: vi.fn(), removeSourceDraft: vi.fn(), saveSourceDraft,
      prepareSourceAction: vi.fn(), getSourceActions: vi.fn(async () => ({ schemaVersion: 1 as const, actions: [], blockingAction: null })), getSourceAction: vi.fn(), cancelSourceAction: vi.fn(), getSourceActionTools: vi.fn(), reconnectSource: vi.fn<GatewayAdminApi['reconnectSource']>(), switchSourceToServiceToken: vi.fn(), authorizeSource: vi.fn<GatewayAdminApi['authorizeSource']>(), chooseSourceActionTools: vi.fn(), getInstalledSourceTools: vi.fn(), updateInstalledSourceTools: vi.fn(), renameInstalledSource: vi.fn(),
      prepareRuntimeAction: vi.fn(), getRuntimeAction: vi.fn(),
      prepareTeardownAction: vi.fn(), getTeardownAction: vi.fn(),
    getAnalytics: vi.fn(), getManagementCredentialStatus: vi.fn(), prepareManagementCredentialAction: vi.fn(), setAgentEntrance: vi.fn(), removeAgentEntrance: vi.fn(), verifyManagementAccess: vi.fn(), getConnect: vi.fn(), saveConnectExamples: vi.fn(), setConnectPage: vi.fn(),
    }

    render(<GatewayProvider api={api}><SourcesPage catalog={SYNTHETIC_SOURCE_CATALOG} /></GatewayProvider>)
    await screen.findByText('No connectors yet')
    screen.getByRole('button', { name: 'Add connector' }).focus()
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('menuitem', { name: 'Connector library' }))
    await user.click(screen.getByRole('button', { name: `Select ${preset.displayName}` }))
    await user.click(screen.getByRole('button', { name: 'Inspect connector' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('authentication no longer matches')
    expect(screen.queryByRole('button', { name: 'Save draft' })).not.toBeInTheDocument()
    expect(saveSourceDraft).not.toHaveBeenCalled()
  })

  it('discovers a catalogue and saves the reviewed exact allowlist', async () => {
    const user = userEvent.setup()
    const saveSourceDraft = vi.fn(async () => ({ ...sources, revision: 5 }))
    const api: GatewayAdminApi = {
      removeSource: vi.fn(), getBigQuerySetups: vi.fn(async () => ({ schemaVersion: 1 as const, available: false, setups: [] })), prepareBigQuery: vi.fn(), resumeBigQuery: vi.fn(),
      getStatus: vi.fn(async () => status),
      getTeam: vi.fn(), prepareTeamAction: vi.fn(), getTeamAction: vi.fn(), cancelTeamAction: vi.fn(),
      checkSourceConnection: vi.fn(), getSources: vi.fn(async () => sources),
      getUpdate: vi.fn(async () => update),
      discoverSource: vi.fn(async (url): Promise<SourceDiscovery> => ({
        schemaVersion: 1, status: 'discovered', endpoint: url, protocolVersion: '2026-07-28', authentication: 'none',
        tools: [{ name: 'search', title: 'Search', description: 'Search documents.', readOnlyHint: true, defaultSelected: true }],
      })),
      prepareBigQueryRemoval: vi.fn(), removeSourceDraft: vi.fn(), saveSourceDraft,
      prepareSourceAction: vi.fn(), getSourceActions: vi.fn(async () => ({ schemaVersion: 1 as const, actions: [], blockingAction: null })), getSourceAction: vi.fn(), cancelSourceAction: vi.fn(), getSourceActionTools: vi.fn(), reconnectSource: vi.fn<GatewayAdminApi['reconnectSource']>(), switchSourceToServiceToken: vi.fn(), authorizeSource: vi.fn<GatewayAdminApi['authorizeSource']>(), chooseSourceActionTools: vi.fn(), getInstalledSourceTools: vi.fn(), updateInstalledSourceTools: vi.fn(), renameInstalledSource: vi.fn(),
      prepareRuntimeAction: vi.fn(), getRuntimeAction: vi.fn(),
      prepareTeardownAction: vi.fn(), getTeardownAction: vi.fn(),
    getAnalytics: vi.fn(), getManagementCredentialStatus: vi.fn(), prepareManagementCredentialAction: vi.fn(), setAgentEntrance: vi.fn(), removeAgentEntrance: vi.fn(), verifyManagementAccess: vi.fn(), getConnect: vi.fn(), saveConnectExamples: vi.fn(), setConnectPage: vi.fn(),
    }

    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await screen.findByText('No connectors yet')
    screen.getByRole('button', { name: 'Add connector' }).focus()
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('menuitem', { name: 'Custom' }))
    await user.type(screen.getByLabelText('Connector name'), 'Company knowledge')
    await user.type(screen.getByLabelText('MCP URL'), 'https://knowledge.example.com/mcp')
    await user.click(screen.getByRole('button', { name: 'Inspect connector' }))
    expect(await screen.findByText('Search documents.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save draft' }))

    expect(saveSourceDraft).toHaveBeenCalledWith(4, {
      label: 'Company knowledge',
      url: 'https://knowledge.example.com/mcp',
      authMode: 'none',
      enabledTools: ['search'],
    })
  })

  it('clears a successful inspection when a retry fails', async () => {
    const user = userEvent.setup()
    let inspectionCount = 0
    const saveSourceDraft = vi.fn()
    const discoverSource = vi.fn(async (url): Promise<SourceDiscovery> => {
      inspectionCount += 1
      if (inspectionCount > 1) throw new Error('The connector could not be reached.')
      return {
        schemaVersion: 1,
        status: 'discovered',
        endpoint: url,
        protocolVersion: '2026-07-28',
        authentication: 'none',
        tools: [{ name: 'search', title: 'Search', description: 'Search documents.', defaultSelected: true }],
      }
    })
    const api: GatewayAdminApi = {
      removeSource: vi.fn(), getBigQuerySetups: vi.fn(async () => ({ schemaVersion: 1 as const, available: false, setups: [] })), prepareBigQuery: vi.fn(), resumeBigQuery: vi.fn(),
      getStatus: vi.fn(async () => status),
      getTeam: vi.fn(), prepareTeamAction: vi.fn(), getTeamAction: vi.fn(), cancelTeamAction: vi.fn(),
      checkSourceConnection: vi.fn(), getSources: vi.fn(async () => sources),
      getUpdate: vi.fn(async () => update),
      discoverSource,
      prepareBigQueryRemoval: vi.fn(), removeSourceDraft: vi.fn(), saveSourceDraft,
      prepareSourceAction: vi.fn(), getSourceActions: vi.fn(async () => ({ schemaVersion: 1 as const, actions: [], blockingAction: null })), getSourceAction: vi.fn(), cancelSourceAction: vi.fn(), getSourceActionTools: vi.fn(), reconnectSource: vi.fn<GatewayAdminApi['reconnectSource']>(), switchSourceToServiceToken: vi.fn(), authorizeSource: vi.fn<GatewayAdminApi['authorizeSource']>(), chooseSourceActionTools: vi.fn(), getInstalledSourceTools: vi.fn(), updateInstalledSourceTools: vi.fn(), renameInstalledSource: vi.fn(),
      prepareRuntimeAction: vi.fn(), getRuntimeAction: vi.fn(),
      prepareTeardownAction: vi.fn(), getTeardownAction: vi.fn(),
    getAnalytics: vi.fn(), getManagementCredentialStatus: vi.fn(), prepareManagementCredentialAction: vi.fn(), setAgentEntrance: vi.fn(), removeAgentEntrance: vi.fn(), verifyManagementAccess: vi.fn(), getConnect: vi.fn(), saveConnectExamples: vi.fn(), setConnectPage: vi.fn(),
    }

    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await screen.findByText('No connectors yet')
    screen.getByRole('button', { name: 'Add connector' }).focus()
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('menuitem', { name: 'Custom' }))
    await user.type(screen.getByLabelText('Connector name'), 'Company knowledge')
    await user.type(screen.getByLabelText('MCP URL'), 'https://knowledge.example.com/mcp')
    await user.click(screen.getByRole('button', { name: 'Inspect connector' }))

    expect(await screen.findByText('Search documents.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save draft' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Inspect connector' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('could not be reached')
    expect(screen.queryByText('Search documents.')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save draft' })).not.toBeInTheDocument()
    expect(saveSourceDraft).not.toHaveBeenCalled()
  })

  it('keeps a large tool catalogue filterable and supports bulk exact selection', async () => {
    const toolCount = 228
    const user = userEvent.setup()
    const toolNames = Array.from(
      { length: toolCount },
      (_, index) => `catalogue_read_${String(index).padStart(3, '0')}`,
    )
    const saveSourceDraft = vi.fn(async (): Promise<ManagedSources> => ({
      ...sources,
      revision: 5,
      sources: [{
        id: 'source-0000000000000000',
        label: 'Large read API',
        url: 'https://catalogue-read.example.com/mcp',
        authMode: 'none',
        onBehalfOfUser: false,
        enabledTools: toolNames,
        status: 'draft',
      }],
    }))
    const api: GatewayAdminApi = {
      removeSource: vi.fn(), getBigQuerySetups: vi.fn(async () => ({ schemaVersion: 1 as const, available: false, setups: [] })), prepareBigQuery: vi.fn(), resumeBigQuery: vi.fn(),
      getStatus: vi.fn(async () => status),
      getTeam: vi.fn(), prepareTeamAction: vi.fn(), getTeamAction: vi.fn(), cancelTeamAction: vi.fn(),
      checkSourceConnection: vi.fn(), getSources: vi.fn(async () => sources),
      getUpdate: vi.fn(async () => update),
      discoverSource: vi.fn(async (url): Promise<SourceDiscovery> => ({
        schemaVersion: 1,
        status: 'discovered',
        endpoint: url,
        protocolVersion: '2026-07-28',
        authentication: 'none',
        tools: toolNames.map((name) => ({
          name,
          title: name.replaceAll('_', ' '),
          description: `Synthetic read operation ${name}.`,
          readOnlyHint: true,
          destructiveHint: false,
          defaultSelected: false,
        })),
      })),
      prepareBigQueryRemoval: vi.fn(), removeSourceDraft: vi.fn(), saveSourceDraft,
      prepareSourceAction: vi.fn(), getSourceActions: vi.fn(async () => ({ schemaVersion: 1 as const, actions: [], blockingAction: null })), getSourceAction: vi.fn(), cancelSourceAction: vi.fn(), getSourceActionTools: vi.fn(), reconnectSource: vi.fn<GatewayAdminApi['reconnectSource']>(), switchSourceToServiceToken: vi.fn(), authorizeSource: vi.fn<GatewayAdminApi['authorizeSource']>(), chooseSourceActionTools: vi.fn(), getInstalledSourceTools: vi.fn(), updateInstalledSourceTools: vi.fn(), renameInstalledSource: vi.fn(),
      prepareRuntimeAction: vi.fn(), getRuntimeAction: vi.fn(),
      prepareTeardownAction: vi.fn(), getTeardownAction: vi.fn(),
    getAnalytics: vi.fn(), getManagementCredentialStatus: vi.fn(), prepareManagementCredentialAction: vi.fn(), setAgentEntrance: vi.fn(), removeAgentEntrance: vi.fn(), verifyManagementAccess: vi.fn(), getConnect: vi.fn(), saveConnectExamples: vi.fn(), setConnectPage: vi.fn(),
    }

    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await screen.findByText('No connectors yet')
    screen.getByRole('button', { name: 'Add connector' }).focus()
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('menuitem', { name: 'Custom' }))
    fireEvent.change(screen.getByLabelText('Connector name'), { target: { value: 'Large read API' } })
    fireEvent.change(screen.getByLabelText('MCP URL'), {
      target: { value: 'https://catalogue-read.example.com/mcp' },
    })
    await user.click(screen.getByRole('button', { name: 'Inspect connector' }))

    expect(await screen.findByText(`Showing ${toolCount} of ${toolCount} tools; 0 selected.`)).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Filter tools'), {
      target: { value: `catalogue_read_${String(toolCount - 1).padStart(3, '0')}` },
    })
    expect(screen.getByText(`Showing 1 of ${toolCount} tools; 0 selected.`)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Select shown' }))
    expect(screen.getByText(`Showing 1 of ${toolCount} tools; 1 selected.`)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Clear shown' }))
    expect(screen.getByText(`Showing 1 of ${toolCount} tools; 0 selected.`)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Select shown' }))
    fireEvent.change(screen.getByLabelText('Filter tools'), { target: { value: '' } })
    await user.click(screen.getByRole('button', { name: 'Select shown' }))
    expect(screen.getByText(`Showing ${toolCount} of ${toolCount} tools; ${toolCount} selected.`)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save draft' }))

    expect(saveSourceDraft).toHaveBeenCalledWith(4, {
      label: 'Large read API',
      url: 'https://catalogue-read.example.com/mcp',
      authMode: 'none',
      enabledTools: toolNames,
    })
    const savedSource = await screen.findByRole('button', { name: 'Large read API' })
    expect(savedSource).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText(`${toolCount} tools`)).not.toBeInTheDocument()
    await user.click(savedSource)
    expect(screen.getByText(`${toolCount} tools`)).toBeInTheDocument()
  }, 15_000)

  it('says why a sign-in connector lists no tools and what happens next, and saves it without any', async () => {
    const user = userEvent.setup()
    const saveSourceDraft = vi.fn(async () => ({ ...sources, revision: 5 }))
    const api: GatewayAdminApi = {
      removeSource: vi.fn(), getBigQuerySetups: vi.fn(async () => ({ schemaVersion: 1 as const, available: false, setups: [] })), prepareBigQuery: vi.fn(), resumeBigQuery: vi.fn(),
      getStatus: vi.fn(async () => status),
      getTeam: vi.fn(), prepareTeamAction: vi.fn(), getTeamAction: vi.fn(), cancelTeamAction: vi.fn(),
      checkSourceConnection: vi.fn(), getSources: vi.fn(async () => sources),
      getUpdate: vi.fn(async () => update),
      discoverSource: vi.fn(async (url): Promise<SourceDiscovery> => ({
        schemaVersion: 1,
        status: 'authorization_required',
        endpoint: url,
        protocolVersion: '2026-07-28',
        authentication: 'oauth',
        tools: [],
      })),
      prepareBigQueryRemoval: vi.fn(), removeSourceDraft: vi.fn(), saveSourceDraft,
      prepareSourceAction: vi.fn(), getSourceActions: vi.fn(async () => ({ schemaVersion: 1 as const, actions: [], blockingAction: null })), getSourceAction: vi.fn(), cancelSourceAction: vi.fn(), getSourceActionTools: vi.fn(), reconnectSource: vi.fn<GatewayAdminApi['reconnectSource']>(), switchSourceToServiceToken: vi.fn(), authorizeSource: vi.fn<GatewayAdminApi['authorizeSource']>(), chooseSourceActionTools: vi.fn(), getInstalledSourceTools: vi.fn(), updateInstalledSourceTools: vi.fn(), renameInstalledSource: vi.fn(),
      prepareRuntimeAction: vi.fn(), getRuntimeAction: vi.fn(),
      prepareTeardownAction: vi.fn(), getTeardownAction: vi.fn(),
    getAnalytics: vi.fn(), getManagementCredentialStatus: vi.fn(), prepareManagementCredentialAction: vi.fn(), setAgentEntrance: vi.fn(), removeAgentEntrance: vi.fn(), verifyManagementAccess: vi.fn(), getConnect: vi.fn(), saveConnectExamples: vi.fn(), setConnectPage: vi.fn(),
    }

    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await screen.findByText('No connectors yet')
    screen.getByRole('button', { name: 'Add connector' }).focus()
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('menuitem', { name: 'Custom' }))
    await user.type(screen.getByLabelText('Connector name'), 'Protected read API')
    await user.type(screen.getByLabelText('MCP URL'), 'https://protected.example.com/mcp')
    await user.click(screen.getByRole('button', { name: 'Inspect connector' }))
    expect(await screen.findByText('This connector needs sign-in, so its tools can only be listed after you connect it.')).toBeInTheDocument()
    expect(screen.getByText('OAuth protected')).toBeInTheDocument()
    const next = within(screen.getByLabelText('What happens next')).getAllByRole('listitem').map((item) => item.textContent)
    expect(next).toEqual([
      'Save this draft and install it. The gateway creates the connector with nothing enabled and nobody assigned, and does not attach it to your Portal.',
      'Authorize the connector as a gateway operator. The connection is shared with the team members you later give access; its credential stays in your Cloudflare account.',
      'Come back to this page. It lists the connector’s real tools and you choose which to allow. Only those are attached.',
    ])
    // This gateway has nothing a rollback could restore, so saving decides nothing and says nothing about it.
    expect(screen.queryByText(/no longer roll back/u)).not.toBeInTheDocument()
    expect(screen.queryByText(/catalog recommends/u)).not.toBeInTheDocument()
    // One way, no fallback: no name is ever typed.
    expect(screen.queryByRole('textbox', { name: 'Exact tool names' })).not.toBeInTheDocument()
    expect(screen.queryByText(/One exact tool per line/u)).not.toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.getByText('This draft is saved with no tools. You choose them after connecting the connector.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save draft' }))

    expect(saveSourceDraft).toHaveBeenCalledWith(4, {
      label: 'Protected read API',
      url: 'https://protected.example.com/mcp',
      authMode: 'oauth',
      enabledTools: [],
    })
  })
})

describe('Add BigQuery setup', () => {
  it('switches between setup dialogs and restores focus to Add connector on Escape', async () => {
    const user = userEvent.setup()
    const api = actionApi({ schemaVersion: 1, actions: [], blockingAction: null })
    api.getBigQuerySetups = vi.fn(async () => ({ schemaVersion: 1 as const, available: true, setups: [] }))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    const addConnector = await screen.findByRole('button', { name: 'Add connector' })
    addConnector.focus()
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('menuitem', { name: 'Custom' }))
    const custom = await screen.findByRole('dialog', { name: 'Add custom connector' })
    expect(within(custom).queryByText('Provider setup guides')).not.toBeInTheDocument()
    await user.type(within(custom).getByLabelText('Connector name'), 'My connector')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(addConnector).toHaveFocus()
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('menuitem', { name: 'Custom' }))
    expect(screen.getByLabelText('Connector name')).toHaveValue('My connector')
    await user.click(screen.getByRole('button', { name: 'Connector library' }))
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    await user.click(screen.getByRole('button', { name: 'View Linear connector' }))
    expect(screen.getByRole('dialog', { name: 'Linear' })).toBeVisible()
    expect(screen.getByText('https://mcp.linear.app/mcp/readonly')).toBeVisible()
    expect(api.discoverSource).not.toHaveBeenCalled()
    expect(api.saveSourceDraft).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Connector library' }))
    await user.click(screen.getByRole('button', { name: 'Set up BigQuery' }))
    expect(screen.getByRole('dialog', { name: 'Add BigQuery' })).toBeVisible()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Add BigQuery' })).toHaveFocus())
    await user.click(screen.getByRole('button', { name: 'Close BigQuery setup' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(addConnector).toHaveFocus()
  })

  afterEach(() => {
    cleanup()
    sessionStorage.removeItem(CONNECTION_CACHE_KEY)
  })
  it('shows the retained Google error after a fresh page load and resumes through BigQuery, even with a management token', async () => {
    const user = userEvent.setup()
    const action = pendingAction({ state: 'failed', status: 'failed', canCancel: false,
      failureCode: 'bigquery_google_query_http_403' })
    const api = actionApi(actionSnapshot(action))
    api.getSources = vi.fn(async () => ({ ...sources, applyMode: 'account_token' as const, sources: [draft] }))
    api.getBigQuerySetups = vi.fn(async () => ({ schemaVersion: 1 as const, available: true, setups: [{ sourceId: draft.id,
      actionId: action.actionId, ready: false, credentialRequired: true, recoveryRequired: false }] }))
    api.resumeBigQuery = vi.fn().mockRejectedValue(new GatewayApiError(409, 'bigquery_setup_conflict'))
    const page = render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    expect(await screen.findByText(/connection check failed \(HTTP 403\)/)).toHaveTextContent('BigQuery Job User and MCP User')
    expect(screen.getByText('Error code: bigquery_google_query_http_403')).toBeVisible()
    expect(screen.queryByText('Waiting for Cloudflare')).not.toBeInTheDocument()
    expect(screen.queryByText(/No new Cloudflare consent/)).not.toBeInTheDocument()
    page.unmount()
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await screen.findByRole('article', { name: `Installation of ${draft.label}` })
    expect(screen.getByText('BigQuery setup failed')).toBeVisible()
    await user.click(await screen.findByRole('button', { name: 'Continue BigQuery setup' }))
    await waitFor(() => expect(api.resumeBigQuery).toHaveBeenCalledExactlyOnceWith(action.actionId))
    expect(api.prepareSourceAction).not.toHaveBeenCalled()
  })
  it('explains BigQuery consent separately from ordinary account-token installation', async () => {
    const action = pendingAction()
    const api = actionApi(actionSnapshot(action))
    api.getSources = vi.fn(async () => ({ ...sources, applyMode: 'account_token' as const, sources: [draft] }))
    api.getBigQuerySetups = vi.fn(async () => ({ schemaVersion: 1 as const, available: true, setups: [{ sourceId: draft.id,
      actionId: action.actionId, ready: false, credentialRequired: true, recoveryRequired: false }] }))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    expect(await screen.findByText(/BigQuery bridge setup needs its own Cloudflare approval/)).toBeVisible()
    expect(screen.queryByText(/No new Cloudflare consent/)).not.toBeInTheDocument()
  })
  it('shows bounded Access failure details and keeps an uncertain creation blocked', async () => {
    const action = { ...pendingAction(), state: 'recovery_required' as const, canCancel: false, canRenew: true,
      failureCode: 'bigquery_setup_required' }
    const api = actionApi(actionSnapshot(action))
    api.getBigQuerySetups = vi.fn(async () => ({ schemaVersion: 1 as const, available: true, setups: [{ sourceId: draft.id,
      actionId: action.actionId, ready: false, credentialRequired: true, recoveryRequired: true,
      pendingResource: 'application' as const, failure: { stage: 'application' as const, httpStatus: 403 } }] }))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    expect(await screen.findByText(/Cloudflare did not confirm creation of the Access application/)).toBeInTheDocument()
    expect(screen.getByText('Access application request failed (HTTP 403).')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Continue BigQuery setup' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Resume installation' })).not.toBeInTheDocument()
  })
  it('reviews project and dataset access before Cloudflare approval without collecting a key in the draft', async () => {
    const user = userEvent.setup()
    const api = actionApi({ schemaVersion: 1, actions: [], blockingAction: null })
    api.getSources = vi.fn(async () => sources)
    api.getBigQuerySetups = vi.fn(async () => ({ schemaVersion: 1 as const, available: true, setups: [] }))
    api.prepareBigQuery = vi.fn().mockRejectedValue(new GatewayApiError(409, 'bigquery_setup_conflict'))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    const addConnector = await screen.findByRole('button', { name: 'Add connector' })
    addConnector.focus()
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('menuitem', { name: 'Connector library' }))
    await user.click(await screen.findByRole('button', { name: 'Set up BigQuery' }))
    expect(screen.getByRole('button', { name: 'Continue to Cloudflare' })).toBeDisabled()
    expect(screen.queryByLabelText('Google service-account JSON key')).not.toBeInTheDocument()
    await user.type(screen.getByLabelText('Company (optional)'), 'Company B')
    await user.type(screen.getByLabelText('Query project ID'), 'query-project')
    await user.type(screen.getByLabelText('Datasets to discover'), 'data-project.reporting')
    await user.click(screen.getByRole('checkbox', { name: /dedicated service account/ }))
    await user.click(screen.getByRole('button', { name: 'Continue to Cloudflare' }))
    await waitFor(() => expect(api.prepareBigQuery).toHaveBeenCalledExactlyOnceWith({ revision: 4, label: 'BigQuery', company: 'Company B',
      configuration: { queryProjectId: 'query-project', allowedDatasets: [{ projectId: 'data-project', datasetId: 'reporting' }] }, readOnlyConfirmed: true }))
    expect(await screen.findByRole('alert')).toHaveTextContent('existing BigQuery setup')
    expect(api.prepareSourceAction).not.toHaveBeenCalled()
  })
  it('resumes an unfinished bridge using its recorded BigQuery operation', async () => {
    const user = userEvent.setup()
    const action = pendingAction()
    const api = actionApi(actionSnapshot(action))
    api.getBigQuerySetups = vi.fn(async () => ({ schemaVersion: 1 as const, available: true, setups: [{ sourceId: draft.id,
      actionId: action.actionId, ready: false, credentialRequired: true, recoveryRequired: false }] }))
    api.resumeBigQuery = vi.fn().mockRejectedValue(new GatewayApiError(409, 'bigquery_setup_conflict'))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await user.click(await screen.findByRole('button', { name: 'Continue BigQuery setup' }))
    await waitFor(() => expect(api.resumeBigQuery).toHaveBeenCalledExactlyOnceWith(action.actionId))
    expect(api.prepareSourceAction).not.toHaveBeenCalled()
  })
})

// The gateway reports `installEndsRollbackTo` only while installing a source really ends a rollback: the gateway was
// updated, the earlier release can still be restored, and the first installation here would change that.
describe('the rollback sentence beside the install control', () => {
  afterEach(() => {
    cleanup()
    sessionStorage.removeItem(CONNECTION_CACHE_KEY)
  })
  const idle: SourceActions = { schemaVersion: 1, actions: [], blockingAction: null }
  const sentence = 'After this you can no longer roll back to gateway-v0.9.9.'

  it('says so in plain words directly beside Install connector, and nowhere else', async () => {
    const api = actionApi(idle)
    api.getSources = vi.fn(async () => ({ ...sources, installEndsRollbackTo: 'gateway-v0.9.9', sources: [draft] }))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    const install = await screen.findByRole('button', { name: 'Install connector' })
    expect(install).toHaveAccessibleDescription(sentence)
    expect(screen.getAllByText(sentence)).toHaveLength(1)
    expect(install.parentElement).toContainElement(screen.getByText(sentence))
    expect(screen.queryByText(/provisioning|runtime release|recover any connector action|removing your gateway/iu)).not.toBeInTheDocument()
  })

  it.each([
    ['a fresh install or an older gateway that does not report it', {}],
    ['a gateway whose rollback is already decided or that has nothing to restore', { installEndsRollbackTo: null }],
    ['a gateway that cannot install right now', { installEndsRollbackTo: 'gateway-v0.9.9', installationEnabled: false }],
  ])('stays silent for %s', async (_state, reported) => {
    const api = actionApi(idle)
    api.getSources = vi.fn(async () => ({ ...sources, ...reported, sources: [draft] }))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    const control = await screen.findByRole('button', { name: /Install connector|Installation unavailable/u })
    expect(control).not.toHaveAccessibleDescription()
    expect(screen.queryByText(/roll ?back/iu)).not.toBeInTheDocument()
  })

  it('drops the sentence as soon as the gateway reports that the installation decided it', async () => {
    const user = userEvent.setup()
    const api = actionApi(idle)
    let installed = false
    api.getSources = vi.fn(async (): Promise<ManagedSources> => installed
      ? { ...sources, revision: 5, installEndsRollbackTo: null, sources: [{ ...draft, status: 'installed' }] }
      : { ...sources, installEndsRollbackTo: 'gateway-v0.9.9', sources: [draft] })
    api.prepareSourceAction = vi.fn(async () => {
      installed = true
      return { schemaVersion: 1 as const, actionId: `action_${'c'.repeat(32)}`, status: 'succeeded' as const, expiresAt: new Date(Date.now() + 60_000).toISOString() }
    })
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    expect(await screen.findByText(sentence)).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Install connector' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Install connector' })).not.toBeInTheDocument())
    expect(screen.queryByText(/roll ?back/iu)).not.toBeInTheDocument()
  })

  it('moves to Resume installation while a recorded installation blocks a new one', async () => {
    const action = pendingAction({ state: 'recovery_required', status: 'recovery_required', canCancel: false, canRenew: true })
    const api = actionApi(actionSnapshot(action))
    api.getSources = vi.fn(async () => ({ ...sources, installEndsRollbackTo: 'gateway-v0.9.9', sources: [draft] }))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    const resume = await screen.findByRole('button', { name: 'Resume installation' })
    expect(screen.getAllByText(sentence)).toHaveLength(1)
    expect(resume.parentElement).toContainElement(screen.getByText(sentence))
    expect(screen.getByRole('button', { name: 'Install connector' })).not.toHaveAccessibleDescription()
  })

  it('says the same before a BigQuery setup continues to Cloudflare', async () => {
    const user = userEvent.setup()
    const api = actionApi(idle)
    api.getSources = vi.fn(async () => ({ ...sources, installEndsRollbackTo: 'gateway-v0.9.9' }))
    api.getBigQuerySetups = vi.fn(async () => ({ schemaVersion: 1 as const, available: true, setups: [] }))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    const addConnector = await screen.findByRole('button', { name: 'Add connector' })
    addConnector.focus()
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('menuitem', { name: 'Connector library' }))
    await user.click(await screen.findByRole('button', { name: 'Set up BigQuery' }))
    const proceed = screen.getByRole('button', { name: 'Continue to Cloudflare' })
    expect(proceed.parentElement).toContainElement(screen.getByText(sentence))
  })
})

describe('individual connector removal', () => {
  afterEach(() => {
    cleanup()
    sessionStorage.removeItem(CONNECTION_CACHE_KEY)
  })

  it.each(['source_connection_required', 'source_sync_required', 'source_tools_mismatch', 'source_tools_required', 'source_tools_chosen'])(
    'offers confirmed cleanup for an unfinished source waiting on %s', async (failureCode) => {
      const user = userEvent.setup()
      const action = pendingAction({ state: 'recovery_required', status: 'recovery_required', canCancel: false, canRenew: true, failureCode })
      const api = actionApi(actionSnapshot(action))
      let removed = false
      api.getSources = vi.fn(async () => ({ ...sources, removalEnabled: true, removalCredentialConfigured: true,
        revision: removed ? 5 : 4, sources: removed ? [] : [draft] }))
      api.getSourceActions = vi.fn(async () => removed ? { schemaVersion: 1 as const, actions: [], blockingAction: null } : actionSnapshot(action))
      api.removeSource = vi.fn(async () => { removed = true; return api.getSources() })
      render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
      await user.click(await screen.findByRole('button', { name: 'Remove connector' }))
      expect(api.removeSource).not.toHaveBeenCalled()
      expect(screen.getByText(`Remove “${draft.label}” from your gateway?`)).toBeVisible()
      await user.click(screen.getByRole('button', { name: 'Remove connector' }))
      await screen.findByText('No connectors yet')
      expect(api.removeSource).toHaveBeenCalledExactlyOnceWith(4, draft.id)
      expect(api.removeSourceDraft).not.toHaveBeenCalled()
      expect(api.prepareSourceAction).not.toHaveBeenCalled()
    })

  it('resumes a paused draft cleanup after reloading without offering installation', async () => {
    const user = userEvent.setup()
    const action = pendingAction({ state: 'recovery_required', status: 'recovery_required', canCancel: false, canRenew: false,
      failureCode: 'source_connection_required' })
    const api = actionApi({ schemaVersion: 1, actions: [action],
      blockingAction: { kind: 'source_removal', actionId: `action_${'b'.repeat(32)}`, sourceId: draft.id } })
    api.getSources = vi.fn(async () => ({ ...sources, removalEnabled: true, removalCredentialConfigured: true,
      pendingRemoval: { sourceId: draft.id }, sources: [draft] }))
    api.removeSource = vi.fn(async () => api.getSources())
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await user.click(await screen.findByRole('button', { name: 'Continue removal' }))
    await waitFor(() => expect(api.removeSource).toHaveBeenCalledExactlyOnceWith(4, draft.id))
    expect(screen.queryByRole('button', { name: 'Resume installation' })).not.toBeInTheDocument()
    expect(api.removeSourceDraft).not.toHaveBeenCalled()
  })

  function removalApi() {
    const api = actionApi({ schemaVersion: 1, actions: [], blockingAction: null })
    let current: ManagedSources = { ...sources, removalEnabled: true, removalCredentialConfigured: true,
      pendingRemoval: null, sources: [{ ...draft, status: 'installed' }] }
    api.getSources = vi.fn(async () => current)
    api.removeSource = vi.fn(async (revision, sourceId) => {
      expect(revision).toBe(current.revision)
      current = { ...current, revision: revision + 1, sources: current.sources.filter((source) => source.id !== sourceId) }
      return current
    })
    return { api, setSources(value: Partial<ManagedSources>) { current = { ...current, ...value } } }
  }

  it('requires confirmation and refreshes the connector list after removal', async () => {
    const user = userEvent.setup()
    const { api } = removalApi()
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await user.click(await screen.findByRole('button', { name: draft.label }))
    const label = 'Remove connector'
    await user.click(screen.getByRole('button', { name: label }))
    expect(api.removeSource).not.toHaveBeenCalled()
    expect(screen.getByText(`Remove “${draft.label}” from your gateway?`)).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(api.removeSource).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: label }))
    await user.click(screen.getByRole('button', { name: label }))
    await screen.findByText('No connectors yet')
    expect(api.removeSource).toHaveBeenCalledExactlyOnceWith(sources.revision, draft.id)
    expect(screen.getByText('Connector removed from your gateway. Its upstream service and data are unchanged.')).toBeVisible()
  })

  it('offers confirmed removal instead of sign-in when Cloudflare cannot find the server', async () => {
    const user = userEvent.setup()
    const { api, setSources } = removalApi()
    setSources({ sources: [{ ...draft, authMode: 'oauth', status: 'installed' }] })
    api.checkSourceConnection = vi.fn<GatewayAdminApi['checkSourceConnection']>().mockResolvedValue({
      schemaVersion: 1, sourceId: draft.id, state: 'unknown', reason: 'source_missing', checkedAt: null,
    })
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    expect(await screen.findByText('Missing in Cloudflare')).toBeVisible()
    await user.click(screen.getByRole('button', { name: draft.label }))
    expect(screen.getByText(/add the connector again and review/)).toBeVisible()
    expect(screen.queryByRole('button', { name: /Reconnect|Sign in again|Switch to service token|Edit tools|Save details/ })).not.toBeInTheDocument()
    const allowed = within(screen.getByRole('region', { name: `${draft.label} allowed tools` }))
    for (const name of draft.enabledTools) expect(allowed.getByText(name)).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Remove connector' }))
    expect(api.removeSource).not.toHaveBeenCalled()
    expect(screen.getByText(/Removal clears the saved settings and Team assignments/)).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Remove connector' }))
    expect(api.removeSource).toHaveBeenCalledExactlyOnceWith(sources.revision, draft.id)
    expect(await screen.findByText('No connectors yet')).toBeVisible()
  })

  it('opens saved removal progress on a fresh page and resumes it', async () => {
    const user = userEvent.setup()
    const { api, setSources } = removalApi()
    setSources({ pendingRemoval: { sourceId: draft.id } })
    api.getSourceActions = vi.fn<GatewayAdminApi['getSourceActions']>(async () => ({ schemaVersion: 1, actions: [],
      blockingAction: { kind: 'source_removal', actionId: `action_${'b'.repeat(32)}`, sourceId: draft.id } }))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await user.click(await screen.findByRole('button', { name: 'Continue removal' }))
    await waitFor(() => expect(api.removeSource).toHaveBeenCalledExactlyOnceWith(sources.revision, draft.id))
  })

  it('keeps the connector visible and shows recovery after an uncertain response', async () => {
    const user = userEvent.setup()
    const { api, setSources } = removalApi()
    api.removeSource = vi.fn(async () => {
      setSources({ pendingRemoval: { sourceId: draft.id } })
      throw new GatewayApiError(409, 'source_removal_recovery_required')
    })
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await user.click(await screen.findByRole('button', { name: draft.label }))
    await user.click(screen.getByRole('button', { name: 'Remove connector' }))
    await user.click(screen.getByRole('button', { name: 'Remove connector' }))
    await screen.findByRole('button', { name: 'Continue removal' })
    expect(screen.getByRole('alert')).toHaveTextContent('Removal could not be confirmed')
    expect(screen.getByRole('button', { name: draft.label })).toBeVisible()
    expect(api.removeSource).toHaveBeenCalledTimes(1)
  })

  it.each(['older-runtime', 'no-token', 'managed-bigquery', 'other-action'])('explains or disables removal when unavailable: %s', async (reason) => {
    const user = userEvent.setup()
    const { api, setSources } = removalApi()
    if (reason === 'older-runtime') setSources({ removalEnabled: false })
    if (reason === 'no-token') setSources({ removalCredentialConfigured: false })
    if (reason === 'managed-bigquery') api.getBigQuerySetups = vi.fn<GatewayAdminApi['getBigQuerySetups']>(async () => ({ schemaVersion: 1, available: true,
      setups: [{ sourceId: draft.id, actionId: `action_${'b'.repeat(32)}`, ready: true, credentialRequired: false, recoveryRequired: false }] }))
    if (reason === 'other-action') api.getSourceActions = vi.fn<GatewayAdminApi['getSourceActions']>(async () => ({ schemaVersion: 1, actions: [],
      blockingAction: { kind: 'team', actionId: `action_${'b'.repeat(32)}` } }))
    render(<GatewayProvider api={api}><SourcesPage /></GatewayProvider>)
    await user.click(await screen.findByRole('button', { name: draft.label }))
    if (reason === 'other-action') expect(screen.getByRole('button', { name: 'Remove connector' })).toBeDisabled()
    else expect(screen.queryByRole('button', { name: 'Remove connector' })).not.toBeInTheDocument()
    if (reason === 'no-token') expect(screen.getByText(/Add a management token in/u)).toBeVisible()
    if (reason === 'managed-bigquery') expect(screen.getByText(/Individual removal of managed BigQuery bridges/u)).toBeVisible()
    expect(api.removeSource).not.toHaveBeenCalled()
  })
})
