import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import * as v from 'valibot'
import {
  GatewayApiError,
  type ConnectExample,
  type ConnectState,
  type GatewayAdminApi,
  type GatewayStatus,
  HttpGatewayAdminApi,
  SOURCE_ADDITION_PAUSED_MESSAGE,
  type ManagedSources,
  type ManagementCredentialStatus,
  type ManagementVerification,
  type PreparedAction,
  type SourceApplyResult,
  type RuntimeOperation,
  type RuntimeUpdate,
  type SourceActions,
  type SourceDiscovery,
  type SourceDraftInput,
  type Team,
  type TeamAction,
  type TeamActionResult,
  type TeamGrant,
  type AgentGrant,
  type AgentEntrance,
  type TeamMember,
  type TeardownAction,
  validHandoffUrl,
} from './api'

type Notice = { tone: 'neutral' | 'success' | 'warning' | 'error'; message: string } | null
/** A recorded removal that may have deleted resources: still `running` under its authorization, or `interrupted` until a fresh one. */
export type RemovalProgress = 'running' | 'interrupted'

interface GatewayContextValue {
  api: GatewayAdminApi
  status: GatewayStatus | null
  sources: ManagedSources | null
  sourceActions: SourceActions | null
  sourceActionsError: string | null
  isCheckingSourceActions: boolean
  sourceActionsPollingPaused: boolean
  removal: RemovalProgress | null
  update: RuntimeUpdate | null
  isLoading: boolean
  isBusy: boolean
  hasLoaded: boolean
  error: string | null
  sourceNotice: Notice
  updateNotice: Notice
  externalChangeVersion: number
  reload(): Promise<void>
  refreshAfterExternalChange(): Promise<void>
  refreshSources(): Promise<ManagedSources>
  refreshSourceActions(): Promise<SourceActions>
  cancelSourceApply(actionId: string): Promise<void>
  refreshUpdate(): Promise<RuntimeUpdate>
  clearError(): void
  clearSourceNotice(): void
  clearUpdateNotice(): void
  discoverSource(url: string): Promise<SourceDiscovery>
  removeSource(sourceId: string): Promise<void>
  saveSourceDraft(source: SourceDraftInput): Promise<ManagedSources>
  removeSourceDraft(sourceId: string): Promise<void>
  prepareSourceApply(sourceId: string, renewActionId?: string): Promise<SourceApplyResult>
  prepareRuntimeAction(operation: RuntimeOperation): Promise<PreparedAction>
  prepareTeardownAction(): Promise<PreparedAction>
  prepareManagementCredentialAction(): Promise<PreparedAction>
  verifyManagementAccess(): Promise<ManagementVerification>
  getManagementCredentialStatus(): Promise<ManagementCredentialStatus>
  getTeam(): Promise<Team>
  prepareTeamAction(expectedRevision: number, members: TeamMember[], teams?: TeamGrant[], agents?: AgentGrant[]): Promise<TeamActionResult>
  setAgentEntrance(hostname: string): Promise<AgentEntrance>
  removeAgentEntrance(): Promise<AgentEntrance>
  getTeamAction(actionId: string): Promise<TeamAction>
  cancelTeamAction(actionId: string): Promise<TeamAction>
  getConnect(): Promise<ConnectState>
  saveConnectExamples(expectedRevision: number, examples: ConnectExample[]): Promise<ConnectState>
  setConnectPage(enabled: boolean): Promise<ConnectState>
}

interface GatewayProviderProps extends PropsWithChildren {
  api?: GatewayAdminApi
}

const GatewayContext = createContext<GatewayContextValue | null>(null)
const ACTION_ID = /^action_[A-Za-z0-9_-]{32}$/u
const SOURCE_ACTION_POLL_INTERVAL = 5_000
const SOURCE_ACTION_POLL_LIMIT = 60
const SOURCE_ACTION_STATUS_UNAVAILABLE = 'Connector action status is temporarily unavailable. Check status before authorizing another connector.'

function errorMessage(cause: Error | null): string {
  return cause?.message ?? 'The gateway request failed.'
}

function unavailableUpdate(): RuntimeUpdate {
  return {
    schemaVersion: 1,
    channel: 'stable',
    status: 'unavailable',
    current: null,
    available: null,
    rollback: { available: false },
  }
}

/** Null until the gateway has begun deleting: a reviewed plan, or an attempt that ended before its first deletion, removes nothing. */
function removalProgress(action: TeardownAction, now: number): RemovalProgress | null {
  if (action.status === 'applying' && Date.parse(action.expiresAt) > now) return 'running'
  return ['applying', 'gateway_removed', 'recovery_required'].includes(action.status) ? 'interrupted' : null
}

function removeResultParameter(name: string) {
  const url = new URL(window.location.href)
  url.searchParams.delete(name)
  window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
}

export function GatewayProvider({ children, api }: GatewayProviderProps) {
  const apiRef = useRef<GatewayAdminApi>(api ?? new HttpGatewayAdminApi())
  const [status, setStatus] = useState<GatewayStatus | null>(null)
  const [sources, setSources] = useState<ManagedSources | null>(null)
  const [sourceActions, setSourceActions] = useState<SourceActions | null>(null)
  const [sourceActionsError, setSourceActionsError] = useState<string | null>(null)
  const [isCheckingSourceActions, setIsCheckingSourceActions] = useState(false)
  const [sourceActionsPollingPaused, setSourceActionsPollingPaused] = useState(false)
  const [removal, setRemoval] = useState<RemovalProgress | null>(null)
  const [update, setUpdate] = useState<RuntimeUpdate | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [busyCount, setBusyCount] = useState(0)
  const [hasLoaded, setHasLoaded] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sourceNotice, setSourceNotice] = useState<Notice>(null)
  const [updateNotice, setUpdateNotice] = useState<Notice>(null)
  const [externalChangeVersion, setExternalChangeVersion] = useState(0)
  const mounted = useRef(true)
  const sourceActionRead = useRef(0)
  const reconciledSourceActions = useRef(new Set<string>())

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; sourceActionRead.current += 1 }
  }, [])

  const runBusy = useCallback(async <T,>(operation: () => Promise<T>): Promise<T> => {
    setBusyCount((count) => count + 1)
    setError(null)
    try { return await operation() }
    catch (requestError) {
      const parsed = v.safeParse(v.instance(Error), requestError)
      setError(errorMessage(parsed.success ? parsed.output : null))
      throw requestError
    } finally { setBusyCount((count) => Math.max(0, count - 1)) }
  }, [])

  const refreshSources = useCallback(async () => {
    const next = await apiRef.current.getSources()
    setSources((current) => current && current.revision > next.revision ? current : next)
    return next
  }, [])

  const observedSourceRemoval = useRef<string | null>(null)
  const refreshSourceActions = useCallback(async (): Promise<SourceActions> => {
    const read = ++sourceActionRead.current
    setIsCheckingSourceActions(true)
    try {
      const next = await apiRef.current.getSourceActions()
      if (!mounted.current || read !== sourceActionRead.current) return next
      setSourceActions(next)
      const blocker = next.blockingAction
      const sourceRemovalId = blocker?.kind === 'source_removal' ? blocker.actionId : null
      if (sourceRemovalId || observedSourceRemoval.current) await refreshSources()
      if (!mounted.current || read !== sourceActionRead.current) return next
      observedSourceRemoval.current = sourceRemovalId
      // The installation's own record outlives the journal: a removal that has begun deleting stays offered for
      // continuation after its interrupted attempt was replaced, or expired, in the journal.
      const begun: RemovalProgress | null = next.removalStarted === true ? 'interrupted' : null
      if (blocker?.kind !== 'teardown') setRemoval(begun)
      else {
        // The pointer says a removal is recorded; its status says whether an attempt is running right now.
        try {
          const recorded = await apiRef.current.getTeardownAction(blocker.actionId)
          if (mounted.current && read === sourceActionRead.current) setRemoval(removalProgress(recorded, Date.now()) ?? begun)
        } catch { /* An unreadable action keeps the last known answer. */ }
      }
      const completed = next.actions.filter((action) => action.state === 'succeeded' && !reconciledSourceActions.current.has(action.actionId))
      if (completed.length > 0) {
        await refreshSources()
        for (const action of completed) reconciledSourceActions.current.add(action.actionId)
      }
      if (mounted.current && read === sourceActionRead.current) setSourceActionsError(null)
      return next
    } catch {
      if (mounted.current && read === sourceActionRead.current) setSourceActionsError(SOURCE_ACTION_STATUS_UNAVAILABLE)
      throw new Error(SOURCE_ACTION_STATUS_UNAVAILABLE)
    } finally {
      if (mounted.current && read === sourceActionRead.current) setIsCheckingSourceActions(false)
    }
  }, [refreshSources])

  const cancelSourceApply = useCallback((actionId: string) => runBusy(async () => {
    try {
      await apiRef.current.cancelSourceAction(actionId)
    } catch (cause) {
      throw cause instanceof GatewayApiError ? cause : new Error('Cancellation could not be confirmed. Check status before starting another authorization.')
    } finally {
      await refreshSourceActions().catch(() => {})
    }
  }), [refreshSourceActions, runBusy])

  const getManagementCredentialStatus = useCallback(() => apiRef.current.getManagementCredentialStatus(), [])
  const getTeam = useCallback(() => apiRef.current.getTeam(), [])
  // Not a busy action: the page that asks shows its own progress, and a failed check is an answer, not a page error.
  const verifyManagementAccess = useCallback(() => apiRef.current.verifyManagementAccess(), [])
  const getTeamAction = useCallback((actionId: string) => apiRef.current.getTeamAction(actionId), [])
  // The connect page shows its own progress and errors; none of these is a page-wide busy action.
  const getConnect = useCallback(() => apiRef.current.getConnect(), [])
  const saveConnectExamples = useCallback((expectedRevision: number, examples: ConnectExample[]) =>
    apiRef.current.saveConnectExamples(expectedRevision, examples), [])
  const setConnectPage = useCallback((enabled: boolean) => apiRef.current.setConnectPage(enabled), [])

  const refreshUpdate = useCallback(async () => {
    try {
      const next = await apiRef.current.getUpdate()
      setUpdate(next)
      return next
    } catch {
      const next = unavailableUpdate()
      setUpdate(next)
      return next
    }
  }, [])

  const reload = useCallback(async () => {
    setIsLoading(true)
    setError(null)
    const actionRefresh = refreshSourceActions().catch(() => {})
    try {
      const [nextStatus, nextSources] = await Promise.all([
        apiRef.current.getStatus(),
        apiRef.current.getSources(),
      ])
      setStatus(nextStatus)
      setSources((current) => current && current.revision > nextSources.revision ? current : nextSources)
      setHasLoaded(true)
      await refreshUpdate()
    } catch (requestError) {
      const parsed = v.safeParse(v.instance(Error), requestError)
      setError(errorMessage(parsed.success ? parsed.output : null))
    } finally {
      await actionRefresh
      setIsLoading(false)
    }
  }, [refreshSourceActions, refreshUpdate])

  const refreshAfterExternalChange = useCallback(async () => {
    setExternalChangeVersion((version) => version + 1)
    await reload()
  }, [reload])

  useEffect(() => { void reload() }, [reload])

  useEffect(() => {
    const check = () => { void refreshSourceActions().catch(() => {}) }
    const checkVisible = () => { if (document.visibilityState === 'visible') check() }
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', checkVisible)
    return () => {
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', checkVisible)
    }
  }, [refreshSourceActions])

  const sourceActionPollingKey = sourceActions?.blockingAction
    ? `${sourceActions.blockingAction.kind}:${sourceActions.blockingAction.actionId}`
    : null
  useEffect(() => {
    setSourceActionsPollingPaused(false)
    if (!sourceActionPollingKey) return
    let active = true
    let attempts = 0
    let timer: number | undefined
    const check = async () => {
      await refreshSourceActions().catch(() => {})
      if (!active) return
      attempts += 1
      if (attempts >= SOURCE_ACTION_POLL_LIMIT) {
        setSourceActionsPollingPaused(true)
        return
      }
      timer = window.setTimeout(() => { void check() }, SOURCE_ACTION_POLL_INTERVAL)
    }
    timer = window.setTimeout(() => { void check() }, SOURCE_ACTION_POLL_INTERVAL)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [sourceActionPollingKey, refreshSourceActions])

  useEffect(() => {
    const url = new URL(window.location.href)
    const removal = url.searchParams.get('sourceRemovalResult')
    if (removal !== null) {
      for (const parameter of ['sourceRemoval', 'sourceRemovalResult', 'sourceRemovalReason']) removeResultParameter(parameter)
      setSourceNotice(removal === 'applied' ? { tone: 'success', message: 'Connector and BigQuery bridge removed.' }
        : removal === 'revocation_unconfirmed' ? { tone: 'neutral', message: 'Connector and BigQuery bridge removed. The temporary Cloudflare approval could not be confirmed revoked; review your active OAuth grants in Cloudflare.' }
          : { tone: 'neutral', message: 'BigQuery removal did not finish. Its cleanup records are saved. Use Continue removal to authorize another attempt.' })
    }
    const actionId = url.searchParams.get('sourceAction')
    const result = url.searchParams.get('sourceActionResult')
    const rawReason = url.searchParams.get('sourceActionReason')
    const reason = rawReason !== null && /^[a-z][a-z0-9_]{0,120}$/u.test(rawReason) ? rawReason : null
    const denied = result === 'denied'
    if (url.searchParams.has('sourceActionResult')) removeResultParameter('sourceActionResult')
    if (url.searchParams.has('sourceActionReason')) removeResultParameter('sourceActionReason')
    if (denied && actionId && ACTION_ID.test(actionId)) {
      // The authenticated endpoint checks again that provisioning has not started.
      void cancelSourceApply(actionId).catch(() => {})
    }
    if (result === 'failed' && ['apply_source_connection_required', 'apply_source_sync_required', 'apply_source_tools_mismatch'].includes(reason ?? '')) {
      setSourceNotice({ tone: 'neutral', message: 'Your connector resources are saved. Complete the connection step below, then renew consent to finish installation.' })
    } else if (result === 'failed') {
      setSourceNotice({ tone: 'neutral', message: `Cloudflare approved the request, but your gateway could not complete the installation${reason === null ? '' : ` (${reason})`}. Check the action status below before authorizing again.` })
    } else if (result === 'revocation_unconfirmed') {
      setSourceNotice({ tone: 'neutral', message: 'The connector was installed, but the temporary Cloudflare permission could not be confirmed revoked. Review active OAuth grants in your Cloudflare profile.' })
    }
  }, [cancelSourceApply])

  useEffect(() => {
    const actionId = new URL(window.location.href).searchParams.get('sourceAction')
    if (actionId && ACTION_ID.test(actionId) && sources?.installationEnabled === false) {
      setSourceNotice({ tone: 'neutral', message: SOURCE_ADDITION_PAUSED_MESSAGE })
    }
  }, [sources?.installationEnabled])

  useEffect(() => {
    let active = true
    const url = new URL(window.location.href)
    const runtimeActionId = url.searchParams.get('runtimeAction')

    const delay = () => new Promise<void>((resolve) => window.setTimeout(resolve, 1500))
    // The gateway names what stopped an update it ran itself, next to the result.
    const rawReason = url.searchParams.get('runtimeActionReason')
    const returnReason = rawReason !== null && /^[a-z][a-z0-9_]{0,120}$/u.test(rawReason) ? rawReason : null
    const pollRuntime = async (actionId: string) => {
      if (url.searchParams.has('runtimeActionResult')) removeResultParameter('runtimeActionResult')
      if (url.searchParams.has('runtimeActionReason')) removeResultParameter('runtimeActionReason')
      while (active) {
        try {
          const action = await apiRef.current.getRuntimeAction(actionId)
          if (!active) return
          if (action.status === 'succeeded') {
            setUpdateNotice({
              tone: 'success',
              message: action.operation === 'rollback'
                ? 'Rollback verified. Durable Object data was preserved.'
                : 'Update activated and health-checked. Durable Object data was preserved.',
            })
            await reload()
            return
          }
          if (Date.parse(action.expiresAt) <= Date.now()) {
            setUpdateNotice({ tone: 'error', message: 'The one-time authorization expired. Start a fresh runtime action.' })
            return
          }
          if (action.status === 'recovery_required' && action.failureCode === 'runtime_update_unconfirmed') {
            setUpdateNotice({ tone: 'neutral', message: 'Cloudflare is taking longer to activate the new runtime. Still checking…' })
            await delay()
            continue
          }
          if (action.status === 'failed' || action.status === 'recovery_required') {
            const cause = action.failureCode ?? returnReason
            setUpdateNotice({
              tone: 'error',
              message: `The runtime action did not converge${cause === null ? '' : ` (${cause})`}. ${action.status === 'recovery_required' ? 'Review the Worker versions in Cloudflare before authorizing again.' : 'Start a fresh authorization.'}`,
            })
            return
          }
          setUpdateNotice({
            tone: 'neutral',
            message: action.status === 'applying'
              ? action.journalPending === true
                ? `${action.to.release} is live. Your gateway is still recording the ${action.operation}…`
                : action.stage === 'assets_uploaded'
                ? 'Assets uploaded. Waiting for the new runtime to activate and confirm the update…'
                : `Runtime action in progress: ${(action.stage ?? 'authorized').replaceAll('_', ' ')}…`
              : 'Waiting for Cloudflare authorization…',
          })
        } catch {
          setUpdateNotice({ tone: 'error', message: 'The runtime action status is temporarily unavailable.' })
          return
        }
        await delay()
      }
    }

    if (runtimeActionId && ACTION_ID.test(runtimeActionId)) void pollRuntime(runtimeActionId)
    return () => { active = false }
  }, [reload])

  const value = useMemo<GatewayContextValue>(() => ({
    api: apiRef.current,
    status,
    sources,
    sourceActions,
    sourceActionsError,
    isCheckingSourceActions,
    sourceActionsPollingPaused,
    removal,
    update,
    isLoading,
    isBusy: busyCount > 0,
    hasLoaded,
    error,
    sourceNotice,
    updateNotice,
    externalChangeVersion,
    reload,
    refreshAfterExternalChange,
    refreshSources,
    refreshSourceActions,
    cancelSourceApply,
    refreshUpdate,
    clearError: () => setError(null),
    clearSourceNotice: () => setSourceNotice(null),
    clearUpdateNotice: () => setUpdateNotice(null),
    discoverSource: (url) => runBusy(() => apiRef.current.discoverSource(url)),
    saveSourceDraft: (source) => runBusy(async () => {
      const current = sources ?? await refreshSources()
      if (current.installationEnabled !== true) throw new GatewayApiError(409, 'source_addition_paused')
      const next = await apiRef.current.saveSourceDraft(current.revision, source)
      setSources((current) => current && current.revision > next.revision ? current : next)
      setSourceNotice({ tone: 'success', message: 'Draft saved inside your gateway. The live Portal was not changed.' })
      return next
    }),
    removeSourceDraft: (sourceId) => runBusy(async () => {
      const current = sources ?? await refreshSources()
      try {
        const next = await apiRef.current.removeSourceDraft(current.revision, sourceId)
        setSources((current) => current && current.revision > next.revision ? current : next)
        setSourceActions((current) => current ? { ...current,
          actions: current.actions.filter((action) => action.sourceId !== sourceId),
          blockingAction: current.blockingAction?.kind === 'source' && current.blockingAction.sourceId === sourceId
            ? null : current.blockingAction } : current)
        setSourceNotice({ tone: 'success', message: 'Connector removed.' })
      } finally {
        await Promise.all([refreshSources().catch(() => {}), refreshSourceActions().catch(() => {})])
      }
    }),
    removeSource: (sourceId) => runBusy(async () => {
      const current = sources ?? await refreshSources()
      const source = current.sources.find((entry) => entry.id === sourceId)
      try {
        const next = await apiRef.current.removeSource(current.revision, sourceId)
        setSources((current) => current && current.revision > next.revision ? current : next)
        setSourceNotice({ tone: 'success', message: source?.status === 'draft' ? 'Draft deleted.' : 'Connector removed from your gateway. Its upstream service and data are unchanged.' })
        setExternalChangeVersion((version) => version + 1)
      } finally {
        await refreshSources().catch(() => {})
        await refreshSourceActions().catch(() => {})
      }
    }),
    prepareSourceApply: (sourceId, renewActionId) => runBusy(async () => {
      const current = sources ?? await refreshSources()
      if (current.installationEnabled !== true) throw new GatewayApiError(409, 'source_addition_paused')
      const actions = await refreshSourceActions()
      const renewal = renewActionId === undefined ? null : actions.actions.find((action) =>
        action.actionId === renewActionId && action.sourceId === sourceId && action.canRenew === true)
      if (renewActionId !== undefined && (!renewal || actions.blockingAction?.kind !== 'source' ||
          actions.blockingAction.actionId !== renewActionId)) {
        throw new GatewayApiError(409, 'source_action_conflict', { reason: 'recovery_required' })
      }
      if (actions.blockingAction && !renewal) {
        const action = actions.blockingAction
        const summary = actions.actions.find((candidate) => candidate.actionId === action.actionId)
        throw new GatewayApiError(409, 'source_action_conflict', {
          reason: summary?.state === 'recovery_required' ? 'recovery_required' : action.kind === 'source' ? 'source_pending' : 'lifecycle_pending',
          action,
        })
      }
      let actionConfirmed = false
      try {
        const trustedStatus = status ?? await apiRef.current.getStatus()
        if (status === null) setStatus(trustedStatus)
        const prepared = renewActionId === undefined
          ? await apiRef.current.prepareSourceAction(current.revision, sourceId)
          : await apiRef.current.prepareSourceAction(current.revision, sourceId, renewActionId)
        if (prepared.status === 'succeeded') {
          const refreshed = await refreshSources()
          // A stale draft still needs the normal reconciliation when the journal reports success.
          if (refreshed.sources.some((source) => source.id === sourceId && source.status === 'installed')) {
            reconciledSourceActions.current.add(prepared.actionId)
          }
          const latest = await refreshSourceActions()
          actionConfirmed = latest.actions.some((action) =>
            action.actionId === prepared.actionId && action.sourceId === sourceId && action.state === 'succeeded')
          return prepared
        }
        const handoffUrl = validHandoffUrl(prepared.handoffUrl, window.location.origin)
        if (!handoffUrl) throw new Error('The authorization link could not be verified.')
        return { ...prepared, handoffUrl }
      } catch (cause) {
        await refreshSources().catch(() => {})
        throw cause instanceof GatewayApiError ? cause : new Error('Connector authorization could not be confirmed. Check status before trying again.')
      } finally {
        if (!actionConfirmed) await refreshSourceActions().catch(() => {})
      }
    }),
    prepareRuntimeAction: (operation) => runBusy(async () => {
      const trustedStatus = status ?? await apiRef.current.getStatus()
      if (status === null) setStatus(trustedStatus)
      const prepared = await apiRef.current.prepareRuntimeAction(operation)
      const handoffUrl = validHandoffUrl(prepared.handoffUrl, window.location.origin)
      if (!handoffUrl) throw new Error('The authorization link could not be verified.')
      return { ...prepared, handoffUrl }
    }),
    // No status read: the handoff is checked against this page's origin, and an interrupted removal must stay reachable when status is not.
    prepareTeardownAction: () => runBusy(async () => {
      const prepared = await apiRef.current.prepareTeardownAction()
      const handoffUrl = validHandoffUrl(prepared.handoffUrl, window.location.origin)
      if (!handoffUrl) throw new Error('The teardown handoff could not be verified.')
      return { ...prepared, handoffUrl }
    }),
    // The handoff is this gateway's own operation page; the token itself is pasted there, never here.
    prepareManagementCredentialAction: () => runBusy(async () => {
      const prepared = await apiRef.current.prepareManagementCredentialAction()
      const handoffUrl = validHandoffUrl(prepared.handoffUrl, window.location.origin)
      if (!handoffUrl) throw new Error('The authorization link could not be verified.')
      return { ...prepared, handoffUrl }
    }),
    verifyManagementAccess,
    getManagementCredentialStatus,
    getTeam,
    getTeamAction,
    getConnect,
    saveConnectExamples,
    setConnectPage,
    prepareTeamAction: (expectedRevision, members, teams, agents) => runBusy(async () => {
      try {
        return await (agents !== undefined
          ? apiRef.current.prepareTeamAction(expectedRevision, members, teams, agents)
          : teams === undefined
            ? apiRef.current.prepareTeamAction(expectedRevision, members)
            : apiRef.current.prepareTeamAction(expectedRevision, members, teams))
      } catch (cause) {
        throw cause instanceof GatewayApiError ? cause : new GatewayApiError(502, 'team_prepare_failed')
      }
    }),
    setAgentEntrance: (hostname) => runBusy(async () => {
      try { return await apiRef.current.setAgentEntrance(hostname) }
      catch (cause) { throw cause instanceof GatewayApiError ? cause : new GatewayApiError(502, 'agent_entrance_unconfirmed') }
    }),
    removeAgentEntrance: () => runBusy(async () => {
      try { return await apiRef.current.removeAgentEntrance() }
      catch (cause) { throw cause instanceof GatewayApiError ? cause : new GatewayApiError(502, 'agent_entrance_unconfirmed') }
    }),
    cancelTeamAction: (actionId) => runBusy(async () => {
      try { return await apiRef.current.cancelTeamAction(actionId) }
      catch (cause) {
        throw cause instanceof GatewayApiError ? cause : new GatewayApiError(502, 'team_cancel_failed')
      }
    }),
  }), [
    busyCount, error, hasLoaded, isLoading, refreshSources, refreshUpdate, reload, runBusy,
    sourceNotice, sources, status, update, updateNotice, getManagementCredentialStatus, getTeam, getTeamAction, verifyManagementAccess,
    getConnect, saveConnectExamples, setConnectPage,
    externalChangeVersion, refreshAfterExternalChange,
    sourceActions, sourceActionsError, isCheckingSourceActions, sourceActionsPollingPaused,
    refreshSourceActions, cancelSourceApply, removal,
  ])

  return <GatewayContext.Provider value={value}>{children}</GatewayContext.Provider>
}

export function useGateway(): GatewayContextValue {
  const context = useContext(GatewayContext)
  if (!context) throw new Error('useGateway must be used inside GatewayProvider')
  return context
}
