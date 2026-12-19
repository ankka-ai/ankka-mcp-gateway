import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ANALYTICS_WINDOWS, GatewayApiError, type AnalyticsWindow, type ManagedSource, type ToolCallAnalytics } from '../api'
import { Button } from '../components/Button'
import { DashboardSkeleton } from '../components/DashboardSkeleton'
import { PageHeader } from '../components/PageHeader'
import { SourceIcon } from '../components/SourceIcon'
import { ToolCallChart, formatCount, type DayCalls } from '../components/ToolCallChart'
import { useGateway } from '../GatewayContext'

const TITLE = 'Analytics'
const DESCRIPTION = 'Tool calls through your gateway, counted by Cloudflare.'
const PORTAL_DOCS = 'https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/'

interface Loaded { span: AnalyticsWindow; all: ToolCallAnalytics; failed: ToolCallAnalytics }
interface Failure { code: string | null; message: string }
interface ConnectorRow { sourceId: string; label: string; source: ManagedSource | null; calls: number | null; failed: number | null }

const sum = (counts: number[]) => counts.reduce((total, count) => total + count, 0)

/** A share of calls as text: one decimal below ten percent, where a whole number would hide the difference. */
function share(part: number, whole: number): string {
  const percent = (part / whole) * 100
  return `${percent > 0 && percent < 10 ? percent.toFixed(1) : Math.round(percent)}%`
}

function Tile({ label, value, note }: { label: string; value: string; note: string }) {
  return <div className="surface-card p-5">
    <p className="text-sm text-kumo-subtle">{label}</p>
    <p className="mt-2 text-3xl font-semibold leading-none tracking-tight text-kumo-strong">{value}</p>
    <p className="mt-2 text-xs text-kumo-subtle">{note}</p>
  </div>
}

export function AnalyticsPage() {
  const { api, sources } = useGateway()
  const [span, setSpan] = useState<AnalyticsWindow>(30)
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [loading, setLoading] = useState(true)
  const [failure, setFailure] = useState<Failure | null>(null)
  const latest = useRef(0)

  const load = useCallback(async (days: AnalyticsWindow) => {
    const request = ++latest.current
    setLoading(true)
    setFailure(null)
    try {
      // One request per status, so each stays within a single Worker invocation's Cloudflare calls.
      const [all, failed] = await Promise.all([api.getAnalytics(days, 'all'), api.getAnalytics(days, 'error')])
      if (request === latest.current) setLoaded({ span: days, all, failed })
    } catch (cause) {
      if (request !== latest.current) return
      setFailure(cause instanceof GatewayApiError ? { code: cause.code, message: cause.message }
        : { code: null, message: 'Usage numbers could not be loaded.' })
    } finally {
      if (request === latest.current) setLoading(false)
    }
  }, [api])

  useEffect(() => { void load(span) }, [load, span])

  const view = useMemo(() => {
    if (!loaded) return null
    const { all, failed } = loaded
    // The two reads can straddle midnight UTC, so failed calls are matched by day, not by position.
    const failedByDay = new Map(failed.days.map((day, index) => [day, failed.counts[index] ?? 0]))
    const days: DayCalls[] = all.days.map((day, index) => {
      const calls = all.counts[index] ?? 0
      return { day, calls, failed: Math.min(calls, failedByDay.get(day) ?? 0) }
    })
    const failedBySource = new Map(failed.sources.map(entry => [entry.sourceId, entry.counts]))
    const rows: ConnectorRow[] = all.sources.map(entry => {
      const source = sources?.sources.find(candidate => candidate.id === entry.sourceId) ?? null
      const calls = entry.counts ? sum(entry.counts) : null
      const failedCounts = failedBySource.get(entry.sourceId) ?? null
      return { sourceId: entry.sourceId, label: source?.label ?? 'Removed connector', source, calls,
        failed: calls === null || !failedCounts ? null : Math.min(calls, sum(failedCounts)) }
    }).sort((left, right) => (right.calls ?? -1) - (left.calls ?? -1) || left.label.localeCompare(right.label))
    return { days, rows, calls: sum(days.map(entry => entry.calls)), failed: sum(days.map(entry => entry.failed)),
      busiest: Math.max(1, ...rows.map(row => row.calls ?? 0)) }
  }, [loaded, sources])

  const range = <div role="group" aria-label="Time range" className="inline-flex rounded-lg border border-kumo-line bg-kumo-control p-0.5">
    {ANALYTICS_WINDOWS.map(option => <button key={option} type="button" aria-pressed={span === option}
      className={`pressable rounded-md px-3 py-1.5 text-sm ${span === option ? 'bg-kumo-fill font-medium text-kumo-strong' : 'text-kumo-subtle hover:text-kumo-default'}`}
      onClick={() => setSpan(option)}>
      {option} days
    </button>)}
  </div>

  if (!view || !loaded) {
    if (loading) return <div><PageHeader title={TITLE} description={DESCRIPTION} action={range} /><DashboardSkeleton page="analytics" showHeader={false} /></div>
    return <div>
      <PageHeader title={TITLE} description={DESCRIPTION} action={range} />
      {failure?.code === 'management_credential_required'
        ? <p role="status" className="notice-banner notice-warning mt-6">Your gateway reads these numbers from Cloudflare with its management token. Add or renew the token in Settings.</p>
        : <p role="alert" className="notice-banner notice-error mt-6">{failure?.message ?? 'Usage numbers could not be loaded.'}</p>}
      <Button variant="secondary" className="mt-3" onClick={() => void load(span)}>Try again</Button>
    </div>
  }

  const used = view.rows.filter(row => (row.calls ?? 0) > 0).length
  return (
    <div>
      <PageHeader title={TITLE} description={DESCRIPTION} action={range} />
      {failure ? <p role="alert" className="notice-banner notice-error mt-6">{failure.message}</p> : null}

      {/* A range change keeps the last numbers in place until the new ones arrive. */}
      <div className={`mt-7 space-y-6 transition-opacity ${loading ? 'opacity-50' : ''}`} aria-busy={loading}>
        <div className="grid gap-4 sm:grid-cols-3">
          <Tile label="Tool calls" value={formatCount(view.calls)} note={`Last ${loaded.span} days`} />
          <Tile label="Failed calls" value={formatCount(view.failed)}
            note={view.calls > 0 ? `${share(view.failed, view.calls)} of all calls` : 'No calls to fail'} />
          <Tile label="Connectors used" value={formatCount(used)} note={`Of ${view.rows.length} installed`} />
        </div>

        <section className="surface-card p-5 sm:p-6" aria-label="Tool calls per day">
          {view.calls > 0 ? <ToolCallChart days={view.days} /> : <div className="py-10 text-center">
            <p className="text-sm font-medium text-kumo-strong">No tool calls in the last {loaded.span} days</p>
            <p className="mt-1 text-sm text-kumo-subtle">Calls show up here once someone uses a connector through your gateway.</p>
          </div>}
        </section>

        {view.rows.length > 0 ? <section aria-labelledby="analytics-connectors-title">
          <h2 id="analytics-connectors-title" className="text-base font-semibold text-subheading">By connector</h2>
          <div className="surface-card mt-3 px-5 sm:px-6">
            <table aria-labelledby="analytics-connectors-title" className="w-full table-fixed border-collapse text-sm">
              <thead>
                <tr className="text-left text-xs font-medium text-kumo-subtle">
                  <th scope="col" className="py-3 pr-4 font-medium">Connector</th>
                  <th scope="col" className="hidden w-2/5 py-3 pr-4 font-medium sm:table-cell"><span className="sr-only">Share of the busiest connector</span></th>
                  <th scope="col" className="w-16 py-3 pr-4 text-right font-medium sm:w-20">Calls</th>
                  <th scope="col" className="w-14 py-3 text-right font-medium sm:w-28">Failed</th>
                </tr>
              </thead>
              <tbody>
                {view.rows.map(row => <tr key={row.sourceId} className="border-t border-kumo-line/70">
                  <th scope="row" className="py-3 pr-4 text-left font-normal">
                    <span className="flex min-w-0 items-center gap-3">
                      {row.source ? <SourceIcon source={row.source} /> : null}
                      <span className={`min-w-0 truncate ${row.calls ? 'font-medium text-kumo-strong' : 'text-kumo-subtle'}`}>{row.label}</span>
                    </span>
                  </th>
                  <td className="hidden py-3 pr-4 sm:table-cell">
                    {row.calls ? <span aria-hidden="true" className="block h-2 min-w-0.5 rounded-r-[4px] bg-chart-calls" style={{ width: `${(row.calls / view.busiest) * 100}%` }} /> : null}
                  </td>
                  {row.calls === null
                    ? <td colSpan={2} className="py-3 text-right text-kumo-subtle">Cloudflare did not answer</td>
                    : <>
                      <td className={`py-3 pr-4 text-right tabular-nums ${row.calls ? 'text-kumo-strong' : 'text-kumo-inactive'}`}>{formatCount(row.calls)}</td>
                      <td className="whitespace-nowrap py-3 text-right tabular-nums text-kumo-subtle">
                        {row.failed === null ? '—' : row.failed === 0 ? '0' : <>
                          <span className="text-kumo-default">{formatCount(row.failed)}</span><span className="hidden sm:inline"> · {share(row.failed, row.calls)}</span>
                        </>}
                      </td>
                    </>}
                </tr>)}
              </tbody>
            </table>
          </div>
        </section> : null}

        <p className="max-w-[75ch] text-xs leading-5 text-kumo-subtle">
          Cloudflare counts these calls for your gateway’s MCP Portal and connectors, by UTC day. They are totals only: no people and no tool names.
          Each single call, with its tool, status and duration, is in your <a className="underline underline-offset-2 hover:text-kumo-default" href={PORTAL_DOCS} target="_blank" rel="noopener noreferrer">MCP Portal’s logs in Cloudflare</a>.
        </p>
      </div>
    </div>
  )
}
