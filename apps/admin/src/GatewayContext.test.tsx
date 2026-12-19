import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GatewayApiError, SOURCE_ADDITION_PAUSED_MESSAGE, type GatewayAdminApi, type GatewayStatus, type ManagedSources, type RuntimeUpdate, type SourceActions, type SourceActionSummary, type TeamActionResult, type TeardownAction } from './api'
import { GatewayProvider, useGateway } from './GatewayContext'

const status: GatewayStatus = {
  schemaVersion: 1,
  status: 'ready',
  controlPlaneOrigin: 'https://deploy.ankka.ai',
  release: 'gateway-v1.0.0',
  gateway: { name: 'Example Gateway', hostname: 'mcp.example.com', mcpUrl: 'https://mcp.example.com/mcp', capabilityMode: 'read_only', codeMode: 'default_on' },
  source: null,
  access: { administratorCount: 1, memberCount: 2 },
  updatedAt: '2026-08-27T12:00:00.000Z',
}
const sources: ManagedSources = { schemaVersion: 1, revision: 7, applyMode: 'oauth_per_action', installationEnabled: true, sources: [] }
const update: RuntimeUpdate = { schemaVersion: 1, channel: 'stable', status: 'up_to_date', current: { release: 'gateway-v1.0.0', artifactSha256: 'a'.repeat(64) }, available: null, rollback: { available: false } }
const emptyActions: SourceActions = { schemaVersion: 1, actions: [], blockingAction: null }
const pendingAction: SourceActionSummary = {
  schemaVersion: 1, actionId: `action_${'a'.repeat(32)}`, sourceId: 'source-1111111111111111',
  status: 'authorization_required', state: 'authorization_required',
  issuedAt: '2026-08-31T12:00:00.000Z', expiresAt: '2026-08-31T12:15:00.000Z', failureCode: null, canCancel: true,
}
const pendingActions: SourceActions = {
  schemaVersion: 1, actions: [pendingAction],
  blockingAction: { kind: 'source', actionId: pendingAction.actionId, sourceId: pendingAction.sourceId },
}
const installedSources: ManagedSources = {
  ...sources, revision: 8, sources: [{ id: pendingAction.sourceId, label: 'Knowledge', url: 'https://knowledge.example.com/mcp',
    authMode: 'none', onBehalfOfUser: false, enabledTools: ['search'], status: 'installed' }],
}

function api(overrides: Partial<GatewayAdminApi> = {}): GatewayAdminApi {
  return {
    removeSource: vi.fn(), getBigQuerySetups: vi.fn(async () => ({ schemaVersion: 1 as const, available: false, setups: [] })), prepareBigQuery: vi.fn(), resumeBigQuery: vi.fn(),
    getStatus: vi.fn(async () => status),
    checkSourceConnection: vi.fn(), getSources: vi.fn(async () => sources),
    getTeam: vi.fn(), prepareTeamAction: vi.fn(), getTeamAction: vi.fn(), cancelTeamAction: vi.fn(),
    getUpdate: vi.fn(async () => update),
    discoverSource: vi.fn(),
    prepareBigQueryRemoval: vi.fn(), removeSourceDraft: vi.fn(), saveSourceDraft: vi.fn(async () => ({ ...sources, revision: 8 })),
    prepareSourceAction: vi.fn(),
    getSourceActions: vi.fn(async () => emptyActions),
    getSourceAction: vi.fn(),
    cancelSourceAction: vi.fn(), getSourceActionTools: vi.fn(), reconnectSource: vi.fn<GatewayAdminApi['reconnectSource']>(), switchSourceToServiceToken: vi.fn(), authorizeSource: vi.fn<GatewayAdminApi['authorizeSource']>(), chooseSourceActionTools: vi.fn(), getInstalledSourceTools: vi.fn(), updateInstalledSourceTools: vi.fn(), renameInstalledSource: vi.fn(),
    prepareRuntimeAction: vi.fn(),
    getRuntimeAction: vi.fn(),
    prepareTeardownAction: vi.fn(),
    getAnalytics: vi.fn(), getManagementCredentialStatus: vi.fn(), prepareManagementCredentialAction: vi.fn(), setAgentEntrance: vi.fn(), removeAgentEntrance: vi.fn(), verifyManagementAccess: vi.fn(), getConnect: vi.fn(), saveConnectExamples: vi.fn(), setConnectPage: vi.fn(),
    getTeardownAction: vi.fn(),
    ...overrides,
  }
}

function Probe() {
  const { hasLoaded, isLoading, status: current, sources: currentSources } = useGateway()
  return <div><span>{isLoading ? 'loading' : 'settled'}</span><span>{hasLoaded ? 'loaded' : 'not loaded'}</span><span>{current?.gateway.name ?? 'no gateway'}</span><span>{currentSources?.sources.length ?? 0} connectors</span></div>
}

function SaveProbe() {
  const { saveSourceDraft, sources: current } = useGateway()
  return <div><span>{current?.revision ?? 'no revision'}</span><button type="button" onClick={() => void saveSourceDraft({ label: 'Knowledge', url: 'https://knowledge.example.com/mcp', authMode: 'none', enabledTools: ['search'] })}>Save</button></div>
}

function ExternalRefreshProbe() {
  const { refreshAfterExternalChange, error } = useGateway()
  return <div><button type="button" onClick={() => { void refreshAfterExternalChange() }}>External refresh</button><span>{error}</span></div>
}

function PausedSourceProbe() {
  const { saveSourceDraft, prepareSourceApply, sourceNotice, error, hasLoaded } = useGateway()
  return <div>
    <span>{hasLoaded ? 'ready' : 'loading'}</span><span>{sourceNotice?.message}</span><span>{error}</span>
    <button type="button" onClick={() => { void saveSourceDraft({ label: 'Knowledge', url: 'https://knowledge.example.com/mcp', authMode: 'none', enabledTools: ['search'] }).catch(() => {}) }}>Save blocked draft</button>
    <button type="button" onClick={() => { void prepareSourceApply('source-1111111111111111').catch(() => {}) }}>Prepare blocked connector</button>
  </div>
}

function TeamSaveProbe() {
  const { prepareTeamAction } = useGateway()
  const [result, setResult] = useState('unsaved')
  return <div>
    <span>{result}</span>
    <button type="button" onClick={() => {
      void prepareTeamAction(7, [{ email: 'admin@example.com', sourceIds: [] }]).then((value) => setResult(value.action.status)).catch(() => setResult('failed'))
    }}>Save Team</button>
  </div>
}

function SourceActionsProbe() {
  const { sourceActions, sourceActionsError, isCheckingSourceActions, sourceActionsPollingPaused,
    refreshSourceActions, prepareSourceApply, cancelSourceApply, sources: currentSources, error } = useGateway()
  return <div>
    <span>{sourceActions?.blockingAction?.actionId ?? 'no blocker'}</span>
    <span>{sourceActions?.actions[0]?.state ?? 'no action'}</span>
    <span>{sourceActions?.actions[0]?.canCancel ? 'can cancel' : 'cannot cancel'}</span>
    <span>{isCheckingSourceActions ? 'checking' : 'not checking'}</span>
    <span>{sourceActionsPollingPaused ? 'polling paused' : 'polling active'}</span>
    <span>{currentSources?.sources[0]?.status ?? 'no installed connector'}</span>
    <span>{sourceActionsError}</span><span>{error}</span>
    <button type="button" onClick={() => { void refreshSourceActions().catch(() => {}) }}>Check status</button>
    <button type="button" onClick={() => { void prepareSourceApply(pendingAction.sourceId).catch(() => {}) }}>Prepare connector</button>
    <button type="button" onClick={() => { void cancelSourceApply(pendingAction.actionId).catch(() => {}) }}>Cancel authorization</button>
  </div>
}

function RemovalProbe() {
  const { removal, refreshSourceActions, sourceActionsError } = useGateway()
  return <div>
    <span>{removal ?? 'no removal'}</span><span>{sourceActionsError}</span>
    <button type="button" onClick={() => { void refreshSourceActions().catch(() => {}) }}>Check status</button>
  </div>
}

function RuntimeNoticeProbe() {
  const { updateNotice } = useGateway()
  return <span>{updateNotice?.message}</span>
}

describe('GatewayProvider', () => {
  afterEach(() => { cleanup(); vi.useRealTimers(); window.history.replaceState(null, '', '/') })
  it.each(['applied', 'failed'])('reports a bridge removal return separately from installation (%s)', async (result) => {
    window.history.replaceState(null, '', `/sources?sourceRemoval=${pendingAction.actionId}&sourceRemovalResult=${result}`)
    const service = api()
    render(<GatewayProvider api={service}><PausedSourceProbe /></GatewayProvider>)
    await screen.findByText(result === 'applied' ? 'Connector and BigQuery bridge removed.'
      : 'BigQuery removal did not finish. Its cleanup records are saved. Use Continue removal to authorize another attempt.')
    expect(window.location.search).toBe('')
    expect(service.cancelSourceAction).not.toHaveBeenCalled()
    expect(service.prepareSourceAction).not.toHaveBeenCalled()
  })

  it('keeps checking an unconfirmed handover and refreshes the dashboard when it completes', async () => {
    vi.useFakeTimers()
    const action = { schemaVersion: 1 as const, actionId: pendingAction.actionId, operation: 'update' as const,
      status: 'applying' as const, stage: 'assets_uploaded', failureCode: null,
      from: { release: 'gateway-v1.0.0', artifactSha256: 'a'.repeat(64) },
      to: { release: 'gateway-v1.0.1', artifactSha256: 'b'.repeat(64) },
      expiresAt: new Date(Date.now() + 60_000).toISOString() }
    window.history.replaceState(null, '', `/settings?runtimeAction=${action.actionId}`)
    const getRuntimeAction = vi.fn<GatewayAdminApi['getRuntimeAction']>()
      .mockResolvedValueOnce(action)
      .mockResolvedValueOnce({ ...action, status: 'recovery_required', failureCode: 'runtime_update_unconfirmed' })
      .mockResolvedValue({ ...action, status: 'succeeded', stage: 'health_verified' })
    const service = api({ getRuntimeAction })
    render(<GatewayProvider api={service}><RuntimeNoticeProbe /></GatewayProvider>)
    await act(async () => {})
    expect(screen.getByText('Assets uploaded. Waiting for the new runtime to activate and confirm the update…')).toBeVisible()
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    expect(screen.getByText('Cloudflare is taking longer to activate the new runtime. Still checking…')).toBeVisible()
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    expect(screen.getByText('Update activated and health-checked. Durable Object data was preserved.')).toBeVisible()
    expect(service.getStatus).toHaveBeenCalledTimes(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect(getRuntimeAction).toHaveBeenCalledTimes(3)
  })

  it('says the target is live while the gateway is still recording the update', async () => {
    vi.useFakeTimers()
    const action = { schemaVersion: 1 as const, actionId: pendingAction.actionId, operation: 'update' as const,
      status: 'applying' as const, stage: 'assets_uploaded', failureCode: null,
      from: { release: 'gateway-v1.0.0', artifactSha256: 'a'.repeat(64) },
      to: { release: 'gateway-v1.0.1', artifactSha256: 'b'.repeat(64) },
      expiresAt: new Date(Date.now() + 60_000).toISOString(), servingRelease: 'gateway-v1.0.1', journalPending: true }
    window.history.replaceState(null, '', `/settings?runtimeAction=${action.actionId}`)
    const getRuntimeAction = vi.fn<GatewayAdminApi['getRuntimeAction']>()
      .mockResolvedValueOnce(action)
      .mockResolvedValue({ ...action, status: 'succeeded', stage: 'health_verified', journalPending: false })
    render(<GatewayProvider api={api({ getRuntimeAction })}><RuntimeNoticeProbe /></GatewayProvider>)
    await act(async () => {})
    expect(screen.getByText('gateway-v1.0.1 is live. Your gateway is still recording the update…')).toBeVisible()
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    expect(screen.getByText('Update activated and health-checked. Durable Object data was preserved.')).toBeVisible()
  })

  it('stops waiting for an unconfirmed handover when the authorization expires', async () => {
    vi.useFakeTimers()
    window.history.replaceState(null, '', `/settings?runtimeAction=${pendingAction.actionId}`)
    const getRuntimeAction = vi.fn<GatewayAdminApi['getRuntimeAction']>().mockResolvedValue({
      schemaVersion: 1, actionId: pendingAction.actionId, operation: 'update',
      status: 'recovery_required', stage: 'assets_uploaded', failureCode: 'runtime_update_unconfirmed',
      from: { release: 'gateway-v1.0.0', artifactSha256: 'a'.repeat(64) },
      to: { release: 'gateway-v1.0.1', artifactSha256: 'b'.repeat(64) },
      expiresAt: new Date(Date.now() + 1500).toISOString(),
    })
    render(<GatewayProvider api={api({ getRuntimeAction })}><RuntimeNoticeProbe /></GatewayProvider>)
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    expect(screen.getByText('The one-time authorization expired. Start a fresh runtime action.')).toBeVisible()
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(getRuntimeAction).toHaveBeenCalledTimes(2)
  })

  it('hydrates the production status, connector, and update contracts', async () => {
    const client = api()
    render(<GatewayProvider api={client}><Probe /></GatewayProvider>)
    expect(screen.getByText('loading')).toBeInTheDocument()
    expect(await screen.findByText('Example Gateway')).toBeInTheDocument()
    expect(screen.getByText('loaded')).toBeInTheDocument()
    expect(screen.getByText('0 connectors')).toBeInTheDocument()
    expect(client.getStatus).toHaveBeenCalledTimes(1)
    expect(client.getSources).toHaveBeenCalledTimes(1)
    expect(client.getUpdate).toHaveBeenCalledTimes(1)
    expect(client.getSourceActions).toHaveBeenCalledTimes(1)
  })

  it('saves against the hydrated customer-owned connector revision', async () => {
    const user = userEvent.setup()
    const saveSourceDraft = vi.fn(async () => ({ ...sources, revision: 8 }))
    render(<GatewayProvider api={api({ saveSourceDraft })}><SaveProbe /></GatewayProvider>)
    expect(await screen.findByText('7')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('8')).toBeInTheDocument()
    expect(saveSourceDraft).toHaveBeenCalledWith(7, expect.objectContaining({ label: 'Knowledge' }))
  })

  it('does not replace a newer saved connector revision with an older delayed reload', async () => {
    const user = userEvent.setup()
    let resolveRead: (value: ManagedSources) => void = () => { throw new Error('Read not initialized') }
    const staleRead = new Promise<ManagedSources>((resolve) => { resolveRead = resolve })
    const getSources = vi.fn<GatewayAdminApi['getSources']>().mockResolvedValueOnce(sources).mockImplementationOnce(() => staleRead)
    const client = api({ getSources })
    render(<GatewayProvider api={client}><SaveProbe /><ExternalRefreshProbe /></GatewayProvider>)
    await screen.findByText('7')
    await user.click(screen.getByRole('button', { name: 'External refresh' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText('8')
    await act(async () => { resolveRead(sources) })
    expect(screen.getByText('8')).toBeVisible()
    expect(screen.queryByText('7')).not.toBeInTheDocument()
    expect(client.saveSourceDraft).toHaveBeenCalledTimes(1)
  })

  it('surfaces an observational refresh failure in the existing dashboard error state', async () => {
    const user = userEvent.setup()
    const client = api({ checkSourceConnection: vi.fn(), getSources: vi.fn<GatewayAdminApi['getSources']>().mockResolvedValueOnce(sources).mockRejectedValueOnce(new Error('Saved connectors could not be refreshed.')) })
    render(<GatewayProvider api={client}><Probe /><ExternalRefreshProbe /></GatewayProvider>)
    await screen.findByText('loaded')
    await user.click(screen.getByRole('button', { name: 'External refresh' }))
    expect(await screen.findByText('Saved connectors could not be refreshed.')).toBeVisible()
    expect(client.saveSourceDraft).not.toHaveBeenCalled()
  })

  it('saves Team locally without requiring a control-plane origin or hosted authorization', async () => {
    const user = userEvent.setup()
    const prepareTeamAction = vi.fn(async (): Promise<TeamActionResult> => ({ schemaVersion: 1, action: {
      schemaVersion: 1, actionId: `action_${'a'.repeat(32)}`, status: 'succeeded', expiresAt: '2030-01-01T00:00:00.000Z', failureCode: null, canCancel: false,
    } }))
    const client = api({ removeSource: vi.fn(), getBigQuerySetups: vi.fn(async () => ({ schemaVersion: 1 as const, available: false, setups: [] })), prepareBigQuery: vi.fn(), resumeBigQuery: vi.fn(),
    getStatus: vi.fn().mockRejectedValue(new Error('Status unavailable')), prepareTeamAction })
    render(<GatewayProvider api={client}><Probe /><TeamSaveProbe /></GatewayProvider>)
    await screen.findByText('settled')
    await user.click(screen.getByRole('button', { name: 'Save Team' }))
    expect(await screen.findByText('succeeded')).toBeInTheDocument()
    expect(prepareTeamAction).toHaveBeenCalledExactlyOnceWith(7, [{ email: 'admin@example.com', sourceIds: [] }])
    expect(client.getStatus).toHaveBeenCalledTimes(1)
    expect(client.prepareSourceAction).not.toHaveBeenCalled()
    expect(client.prepareRuntimeAction).not.toHaveBeenCalled()
  })

  it('blocks programmatic draft save and authorization before either API request when connector addition is paused', async () => {
    const user = userEvent.setup()
    const client = api({ checkSourceConnection: vi.fn(), getSources: vi.fn(async () => ({ ...sources, installationEnabled: false })) })
    render(<GatewayProvider api={client}><PausedSourceProbe /></GatewayProvider>)
    await screen.findByText('ready')
    await user.click(screen.getByRole('button', { name: 'Save blocked draft' }))
    expect(await screen.findByText(SOURCE_ADDITION_PAUSED_MESSAGE)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Prepare blocked connector' }))
    expect(client.saveSourceDraft).not.toHaveBeenCalled()
    expect(client.prepareSourceAction).not.toHaveBeenCalled()
  })

  it('explains the pause for a retained callback without telling people to authorize again', async () => {
    const actionId = `action_${'a'.repeat(32)}`
    window.history.replaceState(null, '', `/sources?sourceAction=${actionId}`)
    const client = api({
      checkSourceConnection: vi.fn(), getSources: vi.fn(async () => ({ ...sources, installationEnabled: false })),
      getSourceActions: vi.fn(async () => pendingActions),
    })
    render(<GatewayProvider api={client}><PausedSourceProbe /></GatewayProvider>)
    expect(await screen.findByText(SOURCE_ADDITION_PAUSED_MESSAGE)).toBeInTheDocument()
    expect(client.getSourceActions).toHaveBeenCalledTimes(1)
    expect(client.getSourceAction).not.toHaveBeenCalled()
    expect(client.prepareSourceAction).not.toHaveBeenCalled()
  })

  it('rediscovers slow consent without a callback URL after remount and rejects duplicate preparation', async () => {
    const client = api({ getSourceActions: vi.fn(async () => pendingActions) })
    const firstTab = render(<GatewayProvider api={client}><SourceActionsProbe /></GatewayProvider>)
    await screen.findByText('authorization_required')
    expect(screen.getByText(pendingAction.actionId)).toBeVisible()
    firstTab.unmount()
    render(<GatewayProvider api={client}><SourceActionsProbe /></GatewayProvider>)
    await screen.findByText('authorization_required')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Prepare connector' })) })
    expect(screen.getByText(/A connector installation is already pending/)).toBeVisible()
    expect(client.prepareSourceAction).not.toHaveBeenCalled()
    expect(client.getSourceAction).not.toHaveBeenCalled()
    expect(client.getSourceActions).toHaveBeenCalledTimes(3)
  })

  it('discovers preparation in another tab when focus returns, and removes listeners on unmount', async () => {
    const getSourceActions = vi.fn<GatewayAdminApi['getSourceActions']>()
      .mockResolvedValueOnce(emptyActions).mockResolvedValue(pendingActions)
    const mounted = render(<GatewayProvider api={api({ getSourceActions })}><SourceActionsProbe /></GatewayProvider>)
    await screen.findByText('not checking')
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(screen.getByText('authorization_required')).toBeVisible()
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(getSourceActions).toHaveBeenCalledTimes(3)
    mounted.unmount()
    window.dispatchEvent(new Event('focus'))
    document.dispatchEvent(new Event('visibilitychange'))
    expect(getSourceActions).toHaveBeenCalledTimes(3)
  })

  it('bounds automatic status checks without rearming on each response, and keeps manual checks available', async () => {
    vi.useFakeTimers()
    const client = api({ getSourceActions: vi.fn(async () => ({ ...pendingActions })) })
    const mounted = render(<GatewayProvider api={client}><SourceActionsProbe /></GatewayProvider>)
    await act(async () => {})
    expect(client.getSourceActions).toHaveBeenCalledTimes(1)
    for (let index = 0; index < 60; index += 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    }
    expect(client.getSourceActions).toHaveBeenCalledTimes(61)
    expect(screen.getByText('polling paused')).toBeVisible()
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(client.getSourceActions).toHaveBeenCalledTimes(61)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check status' })) })
    expect(client.getSourceActions).toHaveBeenCalledTimes(62)
    expect(screen.getByText('polling paused')).toBeVisible()
    mounted.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not schedule another poll after an in-flight read completes following unmount', async () => {
    vi.useFakeTimers()
    let finishRead: (value: SourceActions) => void = () => { throw new Error('Read not initialized') }
    const delayedRead = new Promise<SourceActions>((resolve) => { finishRead = resolve })
    const getSourceActions = vi.fn<GatewayAdminApi['getSourceActions']>()
      .mockResolvedValueOnce(pendingActions).mockImplementationOnce(() => delayedRead)
    const mounted = render(<GatewayProvider api={api({ getSourceActions })}><SourceActionsProbe /></GatewayProvider>)
    await act(async () => {})
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    mounted.unmount()
    await act(async () => { finishRead(pendingActions); await vi.advanceTimersByTimeAsync(30_000) })
    expect(getSourceActions).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reconciles late success into installed connectors and stops polling', async () => {
    vi.useFakeTimers()
    const succeeded: SourceActions = { ...pendingActions, blockingAction: null, actions: [{ ...pendingAction, state: 'succeeded', status: 'succeeded', canCancel: false }] }
    const client = api({
      getSourceActions: vi.fn<GatewayAdminApi['getSourceActions']>()
        .mockResolvedValueOnce(pendingActions)
        .mockResolvedValueOnce({ ...pendingActions, actions: [{ ...pendingAction, state: 'applying', status: 'applying', canCancel: false }] })
        .mockResolvedValue(succeeded),
      checkSourceConnection: vi.fn(), getSources: vi.fn<GatewayAdminApi['getSources']>().mockResolvedValueOnce(sources).mockResolvedValue(installedSources),
    })
    render(<GatewayProvider api={client}><SourceActionsProbe /></GatewayProvider>)
    await act(async () => {})
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect(screen.getByText('applying')).toBeVisible()
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect(screen.getByText('succeeded')).toBeVisible()
    expect(screen.getByText('installed')).toBeVisible()
    expect(screen.getByText('no blocker')).toBeVisible()
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(client.getSourceActions).toHaveBeenCalledTimes(3)
    expect(client.getSources).toHaveBeenCalledTimes(2)
  })

  it('does not let an older delayed action read replace a newer observed completion', async () => {
    let finishRead: (value: SourceActions) => void = () => { throw new Error('Read not initialized') }
    const delayedRead = new Promise<SourceActions>((resolve) => { finishRead = resolve })
    const succeeded: SourceActions = { ...pendingActions, blockingAction: null, actions: [{ ...pendingAction, state: 'succeeded', status: 'succeeded', canCancel: false }] }
    const getSourceActions = vi.fn<GatewayAdminApi['getSourceActions']>()
      .mockResolvedValueOnce(pendingActions).mockImplementationOnce(() => delayedRead).mockResolvedValueOnce(succeeded)
    render(<GatewayProvider api={api({ getSourceActions })}><SourceActionsProbe /></GatewayProvider>)
    await screen.findByText('authorization_required')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check status' })) })
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(screen.getByText('succeeded')).toBeVisible()
    await act(async () => { finishRead(pendingActions) })
    expect(screen.getByText('succeeded')).toBeVisible()
    expect(screen.getByText('no blocker')).toBeVisible()
  })

  it.each([
    { state: 'authorization_expired' as const, status: 'authorization_required' as const, canCancel: true },
    { state: 'recovery_required' as const, status: 'applying' as const, canCancel: false },
    { state: 'recovery_required' as const, status: 'failed' as const, canCancel: false },
  ])('preserves server expiry and recovery decisions for $state / $status without automatic cancellation', async (decision) => {
    const client = api({ getSourceActions: vi.fn(async () => ({ ...pendingActions, actions: [{ ...pendingAction, ...decision, expiresAt: '2020-01-01T00:00:00.000Z' }] })) })
    render(<GatewayProvider api={client}><SourceActionsProbe /></GatewayProvider>)
    await screen.findByText(decision.state)
    expect(screen.getByText(pendingAction.actionId)).toBeVisible()
    expect(screen.getByText(decision.canCancel ? 'can cancel' : 'cannot cancel')).toBeVisible()
    expect(client.cancelSourceAction).not.toHaveBeenCalled()
    expect(client.prepareSourceAction).not.toHaveBeenCalled()
  })

  it('cancels only through the authenticated endpoint, refreshes its result, and does not start a new action', async () => {
    const client = api({
      getSourceActions: vi.fn<GatewayAdminApi['getSourceActions']>().mockResolvedValueOnce(pendingActions).mockResolvedValue(emptyActions),
      cancelSourceAction: vi.fn(async () => ({ ...pendingAction, status: 'failed' as const })),
    })
    render(<GatewayProvider api={client}><SourceActionsProbe /></GatewayProvider>)
    await screen.findByText('authorization_required')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel authorization' })) })
    expect(client.cancelSourceAction).toHaveBeenCalledExactlyOnceWith(pendingAction.actionId)
    expect(screen.getByText('no blocker')).toBeVisible()
    expect(client.prepareSourceAction).not.toHaveBeenCalled()
  })

  it('keeps the pending journal when cancellation races with execution, including a denied callback', async () => {
    window.history.replaceState(null, '', `/sources?sourceAction=${pendingAction.actionId}&sourceActionResult=denied`)
    const applying: SourceActions = { ...pendingActions, actions: [{ ...pendingAction, state: 'applying', status: 'applying', canCancel: false }] }
    const client = api({
      getSourceActions: vi.fn(async () => applying),
      cancelSourceAction: vi.fn().mockRejectedValue(new GatewayApiError(409, 'source_action_recovery_required')),
    })
    render(<GatewayProvider api={client}><SourceActionsProbe /></GatewayProvider>)
    await screen.findByText(/Connector provisioning may have started/)
    expect(screen.getByText('applying')).toBeVisible()
    expect(screen.getByText(pendingAction.actionId)).toBeVisible()
    expect(client.cancelSourceAction).toHaveBeenCalledExactlyOnceWith(pendingAction.actionId)
    expect(client.prepareSourceAction).not.toHaveBeenCalled()
    expect(window.location.search).not.toContain('sourceActionResult')
  })

  it('refreshes collection state after preparation without storing the one-time handoff', async () => {
    const client = api({
      getSourceActions: vi.fn<GatewayAdminApi['getSourceActions']>().mockResolvedValueOnce(emptyActions).mockResolvedValueOnce(emptyActions).mockResolvedValue(pendingActions),
      prepareSourceAction: vi.fn(async () => ({ schemaVersion: 1 as const, actionId: pendingAction.actionId, status: 'authorization_required' as const,
        expiresAt: pendingAction.expiresAt, handoffUrl: `${window.location.origin}/__ankka/operation#${'synthetic'.repeat(8)}` })),
    })
    render(<GatewayProvider api={client}><SourceActionsProbe /></GatewayProvider>)
    await screen.findByText('not checking')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Prepare connector' })) })
    expect(screen.getByText('authorization_required')).toBeVisible()
    expect(client.prepareSourceAction).toHaveBeenCalledExactlyOnceWith(7, pendingAction.sourceId)
    expect(client.getSourceActions).toHaveBeenCalledTimes(3)
    expect(window.location.hash).toBe('')
  })

  it.each([
    { result: 'confirmed', sourceReads: 2, actionReads: 3 },
    { result: 'stale draft', sourceReads: 3, actionReads: 3 },
    { result: 'pending action', sourceReads: 2, actionReads: 4 },
    { result: 'failed action read', sourceReads: 3, actionReads: 4 },
  ])('reconciles an immediate installation and retries unconfirmed reads ($result)', async ({ result, sourceReads, actionReads }) => {
    const succeeded: SourceActions = { ...emptyActions, actions: [{ ...pendingAction, state: 'succeeded', status: 'succeeded', canCancel: false }] }
    const draft: ManagedSources = { ...sources, sources: installedSources.sources.map((source) => ({ ...source, status: 'draft' as const })) }
    const getSources = vi.fn<GatewayAdminApi['getSources']>().mockResolvedValueOnce(draft).mockResolvedValue(installedSources)
    const getSourceActions = vi.fn<GatewayAdminApi['getSourceActions']>()
      .mockResolvedValueOnce(emptyActions).mockResolvedValueOnce(emptyActions).mockResolvedValue(succeeded)
    if (result === 'stale draft') getSources.mockResolvedValueOnce(draft)
    if (result === 'pending action') getSourceActions.mockResolvedValueOnce(pendingActions)
    if (result === 'failed action read') getSourceActions.mockRejectedValueOnce(new Error('Action read failed'))
    const client = api({
      getSources, getSourceActions,
      prepareSourceAction: vi.fn<GatewayAdminApi['prepareSourceAction']>().mockResolvedValue({
        schemaVersion: 1, actionId: pendingAction.actionId, status: 'succeeded', expiresAt: pendingAction.expiresAt,
      }),
    })
    render(<GatewayProvider api={client}><SourceActionsProbe /></GatewayProvider>)
    await screen.findByText('draft')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Prepare connector' })) })
    expect(screen.getByText('installed')).toBeVisible()
    expect(screen.getByText('succeeded')).toBeVisible()
    const error = screen.queryByText(/Connector authorization could not be confirmed/)
    if (result === 'failed action read') expect(error).toBeVisible()
    else expect(error).toBeNull()
    expect(client.prepareSourceAction).toHaveBeenCalledTimes(1)
    // Counts include the initial load and the preflight action check.
    expect(getSources).toHaveBeenCalledTimes(sourceReads)
    expect(getSourceActions).toHaveBeenCalledTimes(actionReads)
  })

  it('preserves the precise stale-draft error while refreshing connectors and actions after a conflict', async () => {
    const client = api({
      checkSourceConnection: vi.fn(), getSources: vi.fn<GatewayAdminApi['getSources']>().mockResolvedValueOnce(sources).mockResolvedValue({ ...sources, revision: 9 }),
      prepareSourceAction: vi.fn().mockRejectedValue(new GatewayApiError(409, 'source_action_conflict', { reason: 'draft_changed' })),
    })
    render(<GatewayProvider api={client}><SourceActionsProbe /></GatewayProvider>)
    await screen.findByText('not checking')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Prepare connector' })) })
    expect(screen.getByText(/The saved connector draft changed/)).toBeVisible()
    expect(client.getSources).toHaveBeenCalledTimes(2)
    expect(client.getSourceActions).toHaveBeenCalledTimes(3)
  })

  it('fails closed on unavailable status, retains a known blocker, and never displays a raw exception', async () => {
    const client = api({ getSourceActions: vi.fn<GatewayAdminApi['getSourceActions']>()
      .mockResolvedValueOnce(pendingActions).mockRejectedValue(new Error('synthetic-private-provider-error')) })
    render(<GatewayProvider api={client}><SourceActionsProbe /></GatewayProvider>)
    await screen.findByText('authorization_required')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check status' })) })
    expect(screen.getByText(/Connector action status is temporarily unavailable/)).toBeVisible()
    expect(screen.getByText(pendingAction.actionId)).toBeVisible()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Prepare connector' })) })
    expect(client.prepareSourceAction).not.toHaveBeenCalled()
    expect(screen.queryByText('synthetic-private-provider-error')).not.toBeInTheDocument()
  })

  it('discovers connector actions after an external WebMCP change', async () => {
    const client = api({ getSourceActions: vi.fn<GatewayAdminApi['getSourceActions']>()
      .mockResolvedValueOnce(emptyActions).mockResolvedValue(pendingActions) })
    render(<GatewayProvider api={client}><SourceActionsProbe /><ExternalRefreshProbe /></GatewayProvider>)
    await screen.findByText('not checking')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'External refresh' })) })
    expect(screen.getByText('authorization_required')).toBeVisible()
    expect(client.getSourceActions).toHaveBeenCalledTimes(2)
  })

  it('follows a recorded removal through each status check, keeps the last answer over an unreadable one, and clears it with the record', async () => {
    const removalRecorded: SourceActions = { schemaVersion: 1, actions: [], blockingAction: { kind: 'teardown', actionId: pendingAction.actionId } }
    const recorded: TeardownAction = { schemaVersion: 1, actionId: pendingAction.actionId, status: 'applying', expiresAt: '2999-01-01T00:00:00.000Z', failureCode: null }
    const client = api({
      getSourceActions: vi.fn<GatewayAdminApi['getSourceActions']>()
        .mockResolvedValueOnce(removalRecorded).mockResolvedValueOnce(removalRecorded).mockResolvedValueOnce(removalRecorded).mockResolvedValue(emptyActions),
      getTeardownAction: vi.fn<GatewayAdminApi['getTeardownAction']>()
        .mockResolvedValueOnce(recorded)
        .mockResolvedValueOnce({ ...recorded, status: 'recovery_required', failureCode: 'fresh_authorization_required' })
        .mockRejectedValue(new GatewayApiError(503, 'teardown_actions_unavailable')),
    })
    render(<GatewayProvider api={client}><RemovalProbe /></GatewayProvider>)
    expect(await screen.findByText('running')).toBeVisible()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check status' })) })
    expect(screen.getByText('interrupted')).toBeVisible()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check status' })) })
    expect(screen.getByText('interrupted')).toBeVisible()
    expect(screen.queryByText(/temporarily unavailable/u)).not.toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check status' })) })
    expect(screen.getByText('no removal')).toBeVisible()
    expect(client.getTeardownAction).toHaveBeenCalledTimes(3)
  })

  it('keeps offering the way back from the installation record once the journal has forgotten the interrupted removal', async () => {
    // A later authorization replaced the interrupted attempt and waits, then expires: the journal first names only
    // a reviewed plan, then nothing, while the installation's own record still says that deletion began.
    const replaced: SourceActions = { schemaVersion: 1, actions: [], blockingAction: { kind: 'teardown', actionId: pendingAction.actionId }, removalStarted: true }
    const waiting: TeardownAction = { schemaVersion: 1, actionId: pendingAction.actionId, status: 'authorization_required', expiresAt: '2999-01-01T00:00:00.000Z', failureCode: null }
    const client = api({
      getSourceActions: vi.fn<GatewayAdminApi['getSourceActions']>()
        .mockResolvedValueOnce(replaced)
        .mockResolvedValueOnce({ ...emptyActions, removalStarted: true })
        .mockResolvedValue({ ...emptyActions, removalStarted: false }),
      getTeardownAction: vi.fn<GatewayAdminApi['getTeardownAction']>().mockResolvedValue(waiting),
    })
    render(<GatewayProvider api={client}><RemovalProbe /></GatewayProvider>)
    expect(await screen.findByText('interrupted')).toBeVisible()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check status' })) })
    expect(screen.getByText('interrupted')).toBeVisible()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check status' })) })
    expect(screen.getByText('no removal')).toBeVisible()
  })
})
