import { Button } from './Button'
import { DisclosureTrigger } from './Disclosure'
import { SourceIcon } from './SourceIcon'
import { InstalledSourceName, InstalledSourceToolsEditor, type InstalledSourceToolsProps } from './InstalledSourceTools'
import { SourceRemoval } from './SourceRemoval'
import { ESSENTIALS_SOURCE_ID, GatewayApiError, RETIRED_GUIDE_ID } from '../api'
import { ConnectionDetails, ConnectionStatus, useSourceConnections } from './SourceConnection'
import { ServiceTokenSwitchPanel } from './ServiceToken'
import { MagnifyingGlass } from '@phosphor-icons/react'
import { Fragment, type ReactNode, useId, useState } from 'react'
import type { ManagedSource, ServiceTokenSwitch, ServiceTokenSwitchOperation, SourceConnection } from '../api'

// Gateway-hosted sources (agent-authored API sources and Gateway Essentials) sign each person in individually.
const gatewayHostedSource = (id: string) => id === ESSENTIALS_SOURCE_ID || id === RETIRED_GUIDE_ID || /^source-a9[a-f0-9]{14}$/u.test(id)

const filters = [
  { value: 'all', label: 'All' },
  { value: 'connected', label: 'Connected' },
  { value: 'attention', label: 'Needs attention' },
] as const

interface SourceListProps {
  sources: ManagedSource[]
  connectionRevision?: number
  onCheckConnection?(sourceId: string, signal: AbortSignal): Promise<SourceConnection>
  installationEnabled: boolean
  authorizeDisabled?: boolean
  isBusy: boolean
  installationDetails?(sourceId: string): ReactNode
  draftLabel?(sourceId: string): string
  /** One sentence to read before installing, shown directly beside each install control; nothing when null. */
  installNote?: string | null
  removalEnabled?: boolean | undefined
  removalDisabled?: boolean
  removalCredentialConfigured?: boolean | undefined
  pendingRemovalSourceId?: string | undefined
  managedBigQuerySourceIds?: string[] | undefined
  removalNote?: string | null
  onRemove?(sourceId: string): Promise<void>
  onRefresh?(): Promise<void>
  onAuthorize(sourceId: string): void
  onReconnect?(sourceId: string, reconnectUrl?: string): void
  onShareManagement?(): Promise<void>
  canRemove?(sourceId: string): boolean
  removeDisabled?: boolean
  onRemoveDraft?(sourceId: string): void
  onLoadSourceTools?: InstalledSourceToolsProps['onLoad']
  onRefreshSourceTools?: InstalledSourceToolsProps['onRefresh']
  onSaveSourceTools?: InstalledSourceToolsProps['onSave']
  onRenameSource?(sourceId: string, label: string, company?: string): Promise<void>
  sourceToolsDisabled?: boolean
  /** An open switch to an Access service token, as the gateway's journal records it. */
  tokenSwitch?: ServiceTokenSwitch | null | undefined
  onTokenSwitch?(sourceId: string, operation: ServiceTokenSwitchOperation): Promise<void>
}

export function SourceList({ sources, connectionRevision, onCheckConnection, installationEnabled, authorizeDisabled = false, isBusy, installationDetails, draftLabel, installNote = null, onAuthorize, onReconnect, onShareManagement, removalEnabled, removalDisabled, removalCredentialConfigured, pendingRemovalSourceId, managedBigQuerySourceIds = [], removalNote = null, onRemove, onRefresh, canRemove, removeDisabled = false, onRemoveDraft, onLoadSourceTools, onRefreshSourceTools, onSaveSourceTools, onRenameSource, sourceToolsDisabled = false, tokenSwitch = null, onTokenSwitch }: SourceListProps) {
  const [sharing, setSharing] = useState(false)
  const [shareError, setShareError] = useState<string | null>(null)
  async function shareManagement() {
    setSharing(true)
    setShareError(null)
    try { await onShareManagement?.() }
    catch (error) { setShareError(error instanceof GatewayApiError ? error.message : 'The connection could not be changed. Try again to resume.') }
    finally { setSharing(false) }
  }
  const [filter, setFilter] = useState<(typeof filters)[number]['value']>('all')
  const [search, setSearch] = useState('')
  const [expanded, setExpanded] = useState<string | null>(null)
  const detailsId = useId()
  const { results: connections, recheck, checking } = useSourceConnections(
    sources.filter(source => source.status === 'installed' && source.id !== pendingRemovalSourceId).map(source => source.id).sort().join(','),
    onCheckConnection, connectionRevision,
  )
  const query = search.trim().toLocaleLowerCase()
  const visibleSources = sources.filter((source) => (
    (filter === 'all' || (filter === 'connected' ? connections[source.id]?.state === 'connected'
      : source.status === 'draft' || !['connected', 'waiting', 'checking', 'user_managed'].includes(connections[source.id]?.state ?? 'unknown')))
    && (!query || `${source.company ?? ''} ${source.label}`.toLocaleLowerCase().includes(query) || source.url.toLocaleLowerCase().includes(query))
  ))

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex gap-1" role="group" aria-label="Filter connectors">
          {filters.map(({ value, label }) => (
            <Button
              key={value}
              type="button"
              variant={filter === value ? 'secondary' : 'ghost'}
              className="pressable"
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
            >
              {label}
            </Button>
          ))}
        </div>
        <label className="flex w-full items-center gap-2 rounded-lg bg-kumo-tint/55 px-3 sm:w-56">
          <MagnifyingGlass aria-hidden="true" size={16} className="shrink-0 text-kumo-subtle" />
          <input
            type="search"
            aria-label="Search connectors"
            placeholder="Search connectors"
            className="min-h-10 min-w-0 w-full rounded-sm bg-transparent text-base text-kumo-default placeholder:text-kumo-subtle sm:min-h-9 sm:text-sm"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
      </div>

      {onCheckConnection ? <div className="mb-3 flex items-center justify-end gap-3">
        <Button variant="secondary" disabled={checking || isBusy} onClick={recheck}>Check connections</Button>
      </div> : null}

      <table className="w-full table-fixed border-collapse text-left text-sm" aria-label="Connector list">
        <thead className="text-kumo-subtle">
          <tr className="border-b border-kumo-line">
            <th scope="col" className="w-[55%] px-3 py-3 font-normal sm:w-[45%]">Connector</th>
            <th scope="col" className="hidden w-[25%] px-3 py-3 font-normal sm:table-cell">Authentication</th>
            <th scope="col" className="px-3 py-3 font-normal">Connection</th>
          </tr>
        </thead>
        <tbody>
          {visibleSources.map((source) => {
            const retiredGuide = source.id === RETIRED_GUIDE_ID
            const installation = installationDetails?.(source.id)
            const missing = connections[source.id]?.reason === 'source_missing'
            const isExpanded = expanded === source.id || pendingRemovalSourceId === source.id || tokenSwitch?.sourceId === source.id
            const sourceDetailsId = `${detailsId}-${source.id}`
            const connection = source.authMode === 'oauth'
              ? source.onBehalfOfUser ? source.id === 'source-616e6b6b616d6370' ? 'Individual sign-in (previous setup)' : gatewayHostedSource(source.id) ? 'Individual sign-in' : 'Legacy user-bound OAuth' : 'Operator-connected OAuth'
              : source.authMode === 'access_service_token' ? 'Cloudflare Access service token' : 'Public'
            // A shared sign-in to an endpoint behind your own Access application can move to a service token.
            // Gateway Management does the same with a token your gateway creates itself, and can renew it afterwards.
            const managementSource = source.id === 'source-616e6b6b616d6370'
            const switchable = !missing && source.status === 'installed' && !source.onBehalfOfUser && !gatewayHostedSource(source.id) &&
              (source.authMode === 'oauth' || (managementSource && source.authMode === 'access_service_token'))

            return (
              <Fragment key={source.id}>
                <tr className={`border-b border-kumo-line/70 hover:bg-kumo-tint/40 ${isExpanded ? 'bg-kumo-tint/40' : ''}`}>
                  <th scope="row" className="px-3 py-2 text-left font-medium">
                    <DisclosureTrigger
                      className="min-h-12"
                      aria-expanded={isExpanded}
                      aria-controls={isExpanded ? sourceDetailsId : undefined}
                      onClick={() => setExpanded(isExpanded ? null : source.id)}
                    >
                      <SourceIcon key={`${source.id}:${source.url}`} source={source} />
                      <span className="min-w-0 flex-1 break-words">{source.company ? `${source.company} · ${source.label}` : source.label}</span>
                    </DisclosureTrigger>
                  </th>
                  <td className="hidden px-3 py-3 text-kumo-subtle sm:table-cell">
                    {source.authMode === 'oauth' ? source.onBehalfOfUser ? source.id === 'source-616e6b6b616d6370' || gatewayHostedSource(source.id) ? 'OAuth' : 'Legacy OAuth' : 'OAuth'
                      : source.authMode === 'access_service_token' ? 'Service token' : 'Public'}
                  </td>
                  <td className="px-3 py-3">
                    {pendingRemovalSourceId === source.id ? <span className="text-warning-strong">Removal started</span> : retiredGuide ? <span>Retired</span> : source.status === 'installed' ? (
                      <ConnectionStatus result={connections[source.id]} label={source.label} disabled={isBusy || sourceToolsDisabled}
                        onReconnect={!missing && source.authMode === 'oauth' && !source.onBehalfOfUser && onReconnect
                          ? () => { const result = connections[source.id]; onReconnect(source.id, result && 'reconnectUrl' in result ? result.reconnectUrl : undefined) } : undefined} />
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="inline-flex items-center rounded-full bg-warning/10 px-2.5 py-1 text-xs font-medium text-warning-strong">{draftLabel?.(source.id) ?? 'Incomplete'}</span>
                        <Button
                          type="button"
                          variant="secondary"
                          className="pressable h-auto min-h-9 max-w-full whitespace-normal py-1.5"
                          disabled={!installationEnabled || authorizeDisabled}
                          loading={isBusy}
                          aria-describedby={installationEnabled && installNote ? `${sourceDetailsId}-install-note` : undefined}
                          onClick={() => onAuthorize(source.id)}
                        >
                          {installationEnabled ? 'Install connector' : 'Installation unavailable'}
                        </Button>
                        {installationEnabled && installNote ? (
                          <p id={`${sourceDetailsId}-install-note`} className="basis-full text-xs leading-5 text-kumo-subtle">{installNote}</p>
                        ) : null}
                      </div>
                    )}
                  </td>
                </tr>
                {installation ? (
                  <tr className="border-b border-kumo-line/70">
                    <td colSpan={3} className="px-5 py-4 sm:pl-14">{installation}</td>
                  </tr>
                ) : null}
                {isExpanded ? (
                  <tr id={sourceDetailsId} className="border-b border-kumo-line/70 bg-kumo-tint/40">
                    <td colSpan={3} className="px-5 py-5 sm:pl-14">
                      <p className="text-xs text-kumo-subtle">{connection}</p>
                      {!retiredGuide && source.status === 'installed' ? <ConnectionDetails result={connections[source.id]} gatewayToken={managementSource} /> : null}
                      {!missing && source.id === 'source-616e6b6b616d6370' && source.status === 'installed' && source.onBehalfOfUser && onShareManagement ? <div className="mt-3">
                        <p className="text-sm text-kumo-subtle">Use one operator connection for your team. Team assignments and selected tools stay the same.</p>
                        <Button variant="secondary" className="mt-2" disabled={isBusy || sourceToolsDisabled || sharing} loading={sharing} onClick={() => void shareManagement()}>Use shared connection</Button>
                        {shareError ? <p role="alert" className="mt-2 text-sm text-danger">{shareError}</p> : null}
                      </div> : null}
                      <code className="mt-2 block select-all break-all text-xs text-kumo-default">{source.url}</code>
                      {source.id === ESSENTIALS_SOURCE_ID ? <p className="mt-3 text-sm text-kumo-subtle">Gateway Essentials includes the Start Here skill for everyone assigned to this connector. Edit the source map with set_gateway_guide on Gateway Management.</p> : null}
                      {retiredGuide ? <p className="mt-3 text-sm text-kumo-subtle">Start Here is now a skill in Gateway Essentials. Verify that your team can read the skill there before removing this connector. Your source map stays saved.</p> : <>
                        <p className="mt-4 text-xs font-medium text-kumo-subtle">{source.allTools ? 'All tools, including future additions' : source.enabledTools.length === 0
                          // Only a sign-in source can be saved without tools: its real list exists once it is connected.
                          ? 'No tools chosen yet. Nothing is enabled; you choose from the connector’s real list after connecting it.'
                          : `${source.enabledTools.length} tool${source.enabledTools.length === 1 ? '' : 's'}`}</p>
                        <div className="mt-2 flex max-h-52 flex-wrap gap-2 overflow-y-auto pr-1" role="region" aria-label={`${source.label} allowed tools`} tabIndex={0}>
                          {!source.allTools && source.enabledTools.map((tool) => <code key={tool} className="tool-chip break-all">{tool}</code>)}
                        </div>
                      </>}
                      {source.status === 'draft' && canRemove?.(source.id) && onRemoveDraft ? (
                        <Button variant="secondary-destructive" className="pressable mt-4" disabled={isBusy || removeDisabled}
                          onClick={() => onRemoveDraft(source.id)}>Remove connector</Button>
                      ) : null}
                      {!retiredGuide && source.status === 'installed' && !missing && onRenameSource ? (
                        <InstalledSourceName source={source} disabled={isBusy || sourceToolsDisabled} onRename={onRenameSource} />
                      ) : null}
                      {!retiredGuide && source.status === 'installed' && !missing && onLoadSourceTools && onSaveSourceTools ? (
                        <InstalledSourceToolsEditor
                          source={source}
                          disabled={isBusy || sourceToolsDisabled}
                          onLoad={onLoadSourceTools}
                          onRefresh={onRefreshSourceTools}
                          onSave={onSaveSourceTools}
                        />
                      ) : null}
                      {onTokenSwitch && (switchable || tokenSwitch?.sourceId === source.id) ? (
                        <ServiceTokenSwitchPanel source={source} tokenSwitch={tokenSwitch ?? null}
                          disabled={isBusy || (sourceToolsDisabled && tokenSwitch?.sourceId !== source.id)} onSwitch={onTokenSwitch} />
                      ) : null}
                      {source.status === 'installed' && removalEnabled && onRemove && onRefresh ? <SourceRemoval
                        source={source}
                        missing={missing}
                        pending={pendingRemovalSourceId === source.id}
                        disabled={isBusy || Boolean(removalDisabled) || (pendingRemovalSourceId !== undefined && pendingRemovalSourceId !== source.id)}
                        credentialConfigured={removalCredentialConfigured === true}
                        managedBigQuery={managedBigQuerySourceIds.includes(source.id)}
                        rollbackNote={removalNote}
                        onRemove={onRemove}
                        onRefresh={onRefresh}
                      /> : null}
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            )
          })}
          {visibleSources.length === 0 ? (
            <tr><td colSpan={3} className="px-3 py-10 text-center text-kumo-subtle">{query ? 'No matching connectors.' : filter === 'connected' ? 'No verified connections.' : filter === 'attention' ? 'No connectors need attention.' : 'No connectors yet.'}</td></tr>
          ) : null}
        </tbody>
      </table>
    </div>
  )
}
