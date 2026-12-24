import { useEffect, useId, useState } from 'react'
import { GatewayApiError, type InstalledSourceTools, type ManagedSource, type ToolMetadata } from '../api'
import { Button } from './Button'
import { syncedHintSummary } from './SourceToolChoice'
import { ToolChecklist } from './ToolChecklist'

export interface InstalledSourceToolsProps {
  source: ManagedSource
  disabled: boolean
  onLoad(sourceId: string): Promise<InstalledSourceTools>
  onRefresh?: ((sourceId: string, revision: number) => Promise<InstalledSourceTools>) | undefined
  onSave(sourceId: string, revision: number, enabledTools: string[], toolMetadata?: ToolMetadata, allTools?: boolean, catalogueDigest?: string): Promise<void>
}

const WAITING = {
  connection_required: 'This connector needs authorization before its tools can be listed. After connecting it in Cloudflare, check again. Nothing changes until you save.',
  service_auth_required: 'Cloudflare Access did not admit this connector’s service token, so its tools cannot be listed. Write a valid token into its server record, then check again. Nothing changes until you save.',
  sync_required: 'Cloudflare has not finished syncing the tools of this connector. In Cloudflare, use Sync capabilities, then check again. Nothing changes until you save.',
  unsupported: 'Cloudflare’s synced list for this connector cannot be offered here. Nothing was changed.',
} satisfies Record<Exclude<InstalledSourceTools['state'], 'ready'>, string>

const CHANGE_LABEL = { new: 'New', changed: 'Changed', unavailable: 'Unavailable' }
const FIELD_LABEL = { title: 'title', description: 'description', inputSchema: 'input schema', outputSchema: 'output schema', annotations: 'annotations' }
const REFRESH_HINT = {
  gateway: 'Refresh tools reads the current list from your gateway.',
  sync: 'Choose Refresh tools to ask Cloudflare to sync this connector and check its list.',
  cached: 'With individual sign-in, refreshing only reads the list Cloudflare has already synced.',
}
const CHECK_ERROR = {
  unavailable: 'Your gateway could not read this connector’s tools.',
  incomplete: 'The connector returned an incomplete tool list.',
  sync_failed: 'Cloudflare could not confirm a fresh sync.',
}

function CatalogueReview({ catalogue }: { catalogue: InstalledSourceTools }) {
  const { review, tools, enabledTools, allTools } = catalogue
  if (!review) return null
  const { checkedAt, reviewedAt, changes, error } = review
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  const allowed = allTools ? tools.length : enabledTools.filter(name => byName.has(name)).length
  const counts = { new: 0, changed: 0, unavailable: 0 }
  for (const change of changes) counts[change.status]++
  return (
    <div className="mb-3 grid gap-2 text-xs leading-5 text-kumo-subtle">
      {error ? <p role="alert" className="text-kumo-danger">{CHECK_ERROR[error]} {checkedAt ? 'Showing the last complete list. ' : ''}Try again before saving.</p> : null}
      {checkedAt ? <p className="font-medium text-kumo-default">{tools.length} available · {allowed} allowed{allTools ? ' · All tools includes future additions' : ''}</p> : null}
      <p>Last successful check {checkedAt ? <time dateTime={checkedAt}>{new Date(checkedAt).toLocaleString()}</time> : 'pending'}. {REFRESH_HINT[review.refresh]}</p>
      {checkedAt && changes.length > 0 ? (
        <details className="rounded-lg border border-kumo-line p-3">
          <summary className="cursor-pointer font-medium text-kumo-default">Review changes · {counts.new} new · {counts.changed} changed · {counts.unavailable} unavailable</summary>
          <p className="mt-2">{reviewedAt ? <>Compared with your review on <time dateTime={reviewedAt}>{new Date(reviewedAt).toLocaleString()}</time>.</> : 'This is your first review. All available tools are marked New.'} {allTools ? 'Your All tools setting allows new tools automatically.' : 'New names never inherit permission from a renamed tool.'}</p>
          {changes.some(change => change.fields.includes('inputSchema') || change.fields.includes('outputSchema')) ? <p className="mt-1">Schema changes can affect which arguments a tool accepts or how your client reads the result.</p> : null}
          <ul className="mt-2 max-h-64 divide-y divide-kumo-line overflow-y-auto" aria-label="Tool changes" tabIndex={0}>
            {changes.map(change => {
              const tool = byName.get(change.name)
              return (
                <li key={change.name} className="break-words py-2">
                  <span className="font-medium text-kumo-default">{CHANGE_LABEL[change.status]}</span> · <code className="break-all">{change.name}</code>
                  {change.fields.length ? <span> · {change.fields.map(field => FIELD_LABEL[field]).join(', ')}</span> : null}
                  {change.previousDescription ? <p>Previously · {change.previousDescription}</p> : null}
                  {tool?.description ? <p>Now · {tool.description}</p> : null}
                </li>
              )
            })}
          </ul>
        </details>
      ) : checkedAt && reviewedAt ? <p>No changes since your last review.</p> : null}
    </div>
  )
}

/**
 * Review an installed connector’s available tools and save its permission mode.
 * New tools start unselected unless the operator opted into all current and future tools.
 */
export function InstalledSourceToolsEditor({ source, disabled, onLoad, onRefresh, onSave }: InstalledSourceToolsProps) {
  const [open, setOpen] = useState(false)
  const [catalogue, setCatalogue] = useState<InstalledSourceTools | null>(null)
  const [selection, setSelection] = useState<string[]>([])
  const [allTools, setAllTools] = useState(false)
  const [metadata, setMetadata] = useState<ToolMetadata>([])
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [needsRefresh, setNeedsRefresh] = useState(false)
  const pending = catalogue?.pendingTools ?? null
  const refresh = catalogue?.review && !pending ? onRefresh : undefined

  async function load() {
    setLoading(true)
    setError(null)
    try {
      const next = refresh && catalogue ? await refresh(source.id, catalogue.revision) : await onLoad(source.id)
      // A refresh of the same revision must preserve unsaved choices and aliases.
      if (!catalogue || next.revision !== catalogue.revision || pending || next.pendingTools) {
        setSelection(next.pendingTools ?? next.enabledTools)
        setAllTools(next.pendingAllTools ?? next.allTools ?? false)
        setMetadata(next.pendingToolMetadata ?? next.toolMetadata ?? [])
      }
      setCatalogue(next)
      setNeedsRefresh(false)
      setOpen(true)
    } catch (cause) {
      setNeedsRefresh(true)
      // Reload the saved selection before requesting a sync at a new revision.
      if (cause instanceof GatewayApiError && cause.code === 'source_conflict') setCatalogue(null)
      setError(cause instanceof GatewayApiError ? cause.message : 'The gateway request failed. Refresh and try again.')
      setOpen(true)
    } finally {
      setLoading(false)
    }
  }

  const catalogueNames = new Set(catalogue?.tools.map((tool) => tool.name))
  const selected = selection.filter(name => catalogueNames.has(name))
  const selectedNames = new Set(catalogue && !allTools ? selected : [])
  const review = catalogue?.review
  const statusByName = new Map(review?.changes.map(change => [change.name, CHANGE_LABEL[change.status]]))
  const stale = needsRefresh || Boolean(review && (review.error || !review.digest))
  const empty = review && catalogue?.state === 'ready' && catalogue.tools.length === 0 && !pending
  const metadataByName = new Map<string, ToolMetadata[number]>()
  for (const entry of catalogue ? metadata : []) {
    if (!metadataByName.has(entry.name)) metadataByName.set(entry.name, entry)
  }

  async function save() {
    if (!catalogue || stale) return
    const choice = catalogue.pendingTools ?? (allTools ? catalogue.tools.map((tool) => tool.name) : [...selected]).sort()
    const chosen = new Set(choice)
    const selectedMetadata = metadata.filter((entry) => chosen.has(entry.name))
    // All original names are reserved, but only selected tools keep their aliases.
    const aliases = new Map<string, string>()
    for (const { name, alias } of selectedMetadata) {
      if (!alias) continue
      const owner = aliases.get(alias)
      if (!/^[a-zA-Z0-9]+([_-][a-zA-Z0-9]+)*$/.test(alias) || alias.length > 40 ||
          (alias !== name && catalogueNames.has(alias)) || (owner !== undefined && owner !== name)) {
        setError('Use a unique tool name with letters, numbers, underscores or hyphens, up to 40 characters.')
        return
      }
      aliases.set(alias, name)
    }
    setSaving(true)
    setError(null)
    try {
      const overrides = catalogue.pendingToolMetadata ?? selectedMetadata.map((entry) => {
        const result: ToolMetadata[number] = { name: entry.name }
        if (entry.alias) result.alias = entry.alias
        if (entry.description?.trim()) result.description = entry.description.trim()
        return result
      }).filter((entry) => entry.alias || entry.description)
      if (empty && review?.digest) {
        // An empty list can be acknowledged without dropping the saved grants.
        await onSave(source.id, catalogue.revision, catalogue.enabledTools, catalogue.toolMetadata, catalogue.allTools ?? false, review.digest)
      } else if (review?.digest) {
        await onSave(source.id, catalogue.revision, choice, overrides, allTools, review.digest)
      } else {
        await onSave(source.id, catalogue.revision, choice, overrides, allTools)
      }
      setOpen(false)
      setCatalogue(null)
    } catch (cause) {
      if (cause instanceof GatewayApiError && cause.code === 'source_catalogue_changed') setNeedsRefresh(true)
      if (cause instanceof GatewayApiError && cause.code === 'source_conflict') setCatalogue(null)
      setError(cause instanceof GatewayApiError ? cause.message : 'The gateway request failed. Refresh and try again.')
    } finally {
      setSaving(false)
    }
  }

  const busy = disabled || loading || saving
  const missing = catalogue?.state !== 'ready' || stale || empty ? [] : (pending ?? catalogue.enabledTools).filter((name) => !catalogueNames.has(name))
  const builtin = catalogue?.catalogueSource === 'gateway'
  const ready = catalogue?.state === 'ready'
  const canSave = ready && !stale && (empty || (allTools ? catalogue.tools.length > 0 : selected.length > 0)) && (!pending || missing.length === 0)

  return (
    <div className="mt-4">
      <Button type="button" variant="secondary" className="pressable" disabled={busy} loading={loading} onClick={() => void load()}>
        {!open ? 'Edit tools' : refresh ? 'Refresh tools' : 'Check again'}
      </Button>
      {open ? (
        <div className="mt-4">
          {loading ? <p className="text-sm text-kumo-subtle">Reading this connector’s available tools…</p> : null}
          {error ? <p role="alert" className="text-sm text-kumo-danger">{error}</p> : null}
          {catalogue ? (
            <>
              <CatalogueReview catalogue={catalogue} />
              {empty ? <p className="text-sm leading-6 text-kumo-subtle">No tools are available. Marking this list as reviewed keeps your existing permissions if these tools return.</p> : catalogue.state === 'ready' ? (
                <p className="text-sm leading-6 text-kumo-subtle">
                  {review ? null : <>{catalogue.tools.length} tools {builtin ? 'in your installed gateway release' : 'in Cloudflare’s synced list'}. </>}Choose individual tools or allow all current and future tools.
                </p>
              ) : <p className="text-sm leading-6 text-kumo-subtle">{WAITING[catalogue.state]}</p>}
              {ready && catalogue.tools.length > 0 ? <p className="mt-2 text-xs leading-5 text-kumo-subtle">{!builtin
                ? syncedHintSummary(catalogue.tools)
                : !review || source.id === 'source-616e6b6b616d6370'
                ? 'This list comes from your gateway. Saving your selection automatically syncs Gateway Management with Cloudflare when needed.'
                : 'This list comes from your gateway. If Cloudflare has not picked up a new tool, sync the connector in Cloudflare before saving.'}</p> : null}
              {missing.length > 0 ? (
                <p className="mt-3 text-sm leading-6 text-kumo-subtle">
                  {builtin ? 'These previously allowed tools are not in the installed gateway release. Review your selection before saving.' : pending
                    ? 'This tool update is still in progress, and some of its tools are no longer in Cloudflare’s synced list. Sync capabilities in Cloudflare, then check again.'
                    : 'These allowed tools are not in Cloudflare’s synced list. Saving removes them from the allowlist.'}
                  <span className="mt-2 flex flex-wrap gap-2">{missing.map((name) => <code key={name} className="tool-chip break-all">{name}</code>)}</span>
                </p>
              ) : null}
              {ready && !empty ? (
                <div className="mt-4">
                  <ToolChecklist
                    tools={catalogue.tools}
                    statusByName={statusByName}
                    selected={pending ?? selected}
                    onChange={setSelection}
                    allTools={allTools}
                    onAllToolsChange={setAllTools}
                    listLabel={`${source.label} ${builtin ? 'available' : 'synced'} tools`}
                    missingDescription={builtin ? 'This tool has no description in the installed gateway release.' : 'This tool has no description in Cloudflare’s synced list.'}
                    disabled={busy || stale || pending !== null}
                    eventsNotice={!builtin}
                    renderDetails={(tool) => (allTools || selectedNames.has(tool.name)) ? (
                      <ToolPresentation name={tool.name} upstreamDescription={tool.description ?? ''}
                        value={metadataByName.get(tool.name)} disabled={busy || stale || pending !== null}
                        onChange={(entry) => setMetadata((current) => [
                          ...current.filter((item) => item.name !== tool.name), ...(entry ? [entry] : []),
                        ].sort((a, b) => a.name.localeCompare(b.name)))} />
                    ) : null}
                  />
                </div>
              ) : null}
              {review?.digest && !empty && !pending ? <p className="mt-4 text-xs leading-5 text-kumo-subtle">Saving marks this list as reviewed and applies your selection. Team access stays the same.</p> : null}
              {!empty ? <p className="mt-4 text-xs leading-5 text-kumo-subtle">Custom names and descriptions help your client choose tools. Original names still control the allowlist. Reconnect your client after saving to refresh its tool list.</p> : null}
              <Button type="button" variant="primary" className="pressable mt-3" disabled={busy || !canSave} loading={saving} onClick={() => void save()}>
                {pending ? 'Finish tool update' : empty ? 'Mark as reviewed' : 'Save tools'}
              </Button>
            </>
          ) : null}
        </div>
      ) : error ? <p role="alert" className="mt-3 text-sm text-kumo-danger">{error}</p> : null}
    </div>
  )
}

function nameIsValid(value: string, minimum = 2): boolean {
  if (value.length < minimum || value.length > 80 || value.trim() !== value) return false
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 31 || code === 127) return false
  }
  return true
}

/** Rename an installed connector. The URL, tools, and who can use it stay as they are. */
export function InstalledSourceName({ source, disabled, onRename }: {
  source: ManagedSource
  disabled: boolean
  onRename(sourceId: string, label: string, company?: string): Promise<void>
}) {
  const inputId = useId()
  const [name, setName] = useState(source.label)
  const [company, setCompany] = useState(source.company ?? '')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  useEffect(() => { setName(source.label) }, [source.label])
  useEffect(() => { setCompany(source.company ?? '') }, [source.company])
  const companyValid = nameIsValid(company, 0)
  const unchanged = name === source.label && company === (source.company ?? '')
  const busy = disabled || saving

  async function save() {
    if (!nameIsValid(name) || !companyValid || unchanged) return
    setSaving(true)
    setError(null)
    try {
      await onRename(source.id, name, company)
    } catch (cause) {
      setError(cause instanceof GatewayApiError ? cause.message : 'The gateway request failed. Refresh and try again.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="mt-4">
      <label className="block text-xs font-medium text-kumo-subtle" htmlFor={inputId}>Name
        <input id={inputId} className="text-input mt-2 block w-full max-w-md" value={name} maxLength={80} disabled={busy}
          onChange={(event) => { setName(event.target.value); setError(null) }} />
      </label>
      <label className="mt-4 block text-xs font-medium text-kumo-subtle" htmlFor={`${inputId}-company`}>Company (optional)
        <input id={`${inputId}-company`} className="text-input mt-2 block w-full max-w-md" value={company} maxLength={80} disabled={busy}
          onChange={(event) => { setCompany(event.target.value); setError(null) }} />
      </label>
      <p className="mt-2 text-xs leading-5 text-kumo-subtle">Helps your LLM choose the right company’s data. Shown in connector discovery and tool descriptions. Reconnect your client after saving.</p>
      <p className="mt-2 text-xs leading-5 text-kumo-subtle">Discovery name: <span className="font-medium text-kumo-default">{company ? `${company} · ${name}` : name}</span></p>
      {error ? <p role="alert" className="mt-2 text-sm text-kumo-danger">{error}</p> : null}
      <Button type="button" variant="secondary" className="pressable mt-3" disabled={busy || unchanged || !nameIsValid(name) || !companyValid} loading={saving} onClick={() => void save()}>Save details</Button>
    </div>
  )
}

function ToolPresentation({ name, upstreamDescription, value, disabled, onChange }: {
  name: string
  upstreamDescription: string
  value: ToolMetadata[number] | undefined
  disabled: boolean
  onChange(value: ToolMetadata[number] | null): void
}) {
  const id = useId()
  function change(field: 'alias' | 'description', next: string) {
    const entry = { ...value, name, [field]: next }
    if (!entry.alias) delete entry.alias
    if (!entry.description) delete entry.description
    onChange(entry.alias || entry.description ? entry : null)
  }
  return (
    <details className="mt-2 rounded-lg border border-kumo-line p-3">
      <summary className="cursor-pointer text-xs font-medium text-kumo-default">{value ? 'Custom name and description' : 'Customize name and description'}</summary>
      <div className="mt-3 grid gap-3">
        <label htmlFor={`${id}-alias`} className="text-xs text-kumo-subtle">Name shown to your client
          <input id={`${id}-alias`} className="text-input mt-1.5 w-full" placeholder={name} value={value?.alias ?? ''}
            maxLength={40} disabled={disabled} onChange={(event) => change('alias', event.target.value)} />
        </label>
        <label htmlFor={`${id}-description`} className="text-xs text-kumo-subtle">Description shown to your client
          <textarea id={`${id}-description`} className="text-input mt-1.5 min-h-28 w-full" placeholder={upstreamDescription || 'Use the upstream description'}
            maxLength={2000} value={value?.description ?? ''} disabled={disabled}
            onChange={(event) => change('description', event.target.value)} />
        </label>
        <p className="text-xs leading-5 text-kumo-subtle">Original tool: <code>{name}</code>. Leave either field empty to use its upstream value.</p>
        {value ? <Button type="button" variant="secondary" disabled={disabled} onClick={() => onChange(null)}>Reset to upstream values</Button> : null}
      </div>
    </details>
  )
}
