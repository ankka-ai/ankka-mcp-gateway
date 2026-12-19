import { useState, type KeyboardEvent } from 'react'

export interface DayCalls {
  /** A UTC calendar day, YYYY-MM-DD. */
  day: string
  calls: number
  failed: number
}

const fullCount = new Intl.NumberFormat('en')
const compactCount = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
const shortDay = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' })
const longDay = new Intl.DateTimeFormat('en', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
const utcDate = (day: string) => new Date(`${day}T00:00:00Z`)

export function formatCount(value: number): string {
  return fullCount.format(value)
}

/** Gridline values from zero: steps of 1, 2 or 5 times a power of ten, five lines at most. */
function axisTicks(max: number): number[] {
  const rough = Math.max(max, 4) / 4
  const magnitude = 10 ** Math.floor(Math.log10(rough))
  const step = [1, 2, 5, 10].map(multiple => multiple * magnitude).find(candidate => candidate >= rough) ?? 10 * magnitude
  const count = Math.ceil(Math.max(max, 1) / step)
  return Array.from({ length: count + 1 }, (_, index) => index * step)
}

function LegendKey({ className, label }: { className: string; label: string }) {
  return <span className="inline-flex items-center gap-1.5">
    <span aria-hidden="true" className={`size-2.5 rounded-[2px] ${className}`} />
    {label}
  </span>
}

/** Daily tool calls as stacked columns: completed below, failed on top. Hover or arrow keys read one day; a table carries the same numbers. */
export function ToolCallChart({ days }: { days: DayCalls[] }) {
  const [active, setActive] = useState<number | null>(null)
  const ticks = axisTicks(Math.max(...days.map(entry => entry.calls)))
  const top = ticks.at(-1) ?? 1
  const tickLabel = (value: number) => (top >= 10_000 ? compactCount.format(value) : fullCount.format(value))
  const labelEvery = days.length <= 7 ? 1 : Math.ceil(days.length / 6)
  const last = days.length - 1
  const current = active === null ? null : days[active] ?? null
  const centre = (index: number) => `${((index + 0.5) / days.length) * 100}%`

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const from = active ?? last
    const next = event.key === 'ArrowLeft' ? Math.max(0, from - 1)
      : event.key === 'ArrowRight' ? Math.min(last, active === null ? last : from + 1)
        : event.key === 'Home' ? 0 : event.key === 'End' ? last : null
    if (event.key === 'Escape') setActive(null)
    if (next === null) return
    event.preventDefault()
    setActive(next)
  }

  return (
    <figure className="m-0">
      <figcaption className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <span className="text-sm font-medium text-kumo-strong">Tool calls per day</span>
        <span className="flex items-center gap-4 text-xs text-kumo-subtle">
          <LegendKey className="bg-chart-calls" label="Completed" />
          <LegendKey className="bg-chart-failed" label="Failed" />
        </span>
      </figcaption>

      <div className="mt-5 flex">
        <div aria-hidden="true" className="relative h-48 w-10 shrink-0 text-right text-xs tabular-nums text-kumo-inactive">
          {ticks.map(tick => <span key={tick} className="absolute right-2 translate-y-1/2 leading-none" style={{ bottom: `${(tick / top) * 100}%` }}>{tickLabel(tick)}</span>)}
        </div>
        <div className="min-w-0 flex-1">
          <div
            role="group"
            tabIndex={0}
            aria-label="Tool calls per day. Use the left and right arrow keys to read each day."
            className="relative h-48 rounded-sm"
            onKeyDown={onKeyDown}
            onFocus={() => setActive(index => index ?? last)}
            onBlur={() => setActive(null)}
            onPointerLeave={() => setActive(null)}
          >
            {ticks.map(tick => <span key={tick} aria-hidden="true" className="absolute inset-x-0 border-t border-kumo-hairline" style={{ bottom: `${(tick / top) * 100}%` }} />)}
            <div className="absolute inset-0 flex items-stretch">
              {days.map((entry, index) => {
                const completed = entry.calls - entry.failed
                return (
                  <div key={entry.day} data-day={entry.day}
                    className={`flex min-w-0 flex-1 flex-col items-center justify-end ${active === index ? 'bg-white/[0.06]' : ''}`}
                    onPointerMove={() => setActive(index)}>
                    <div aria-hidden="true" className="flex h-full w-[72%] min-w-[min(100%,3px)] max-w-6 flex-col justify-end">
                      {entry.failed > 0 ? <span className={`block min-h-0.5 rounded-t-[4px] bg-chart-failed ${completed > 0 ? 'mb-0.5' : ''}`} style={{ height: `${(entry.failed / top) * 100}%` }} /> : null}
                      {completed > 0 ? <span className={`block min-h-0.5 bg-chart-calls ${entry.failed > 0 ? '' : 'rounded-t-[4px]'}`} style={{ height: `${(completed / top) * 100}%` }} /> : null}
                    </div>
                  </div>
                )
              })}
            </div>
            {current && active !== null ? (
              <div role="status" className="pointer-events-none absolute bottom-full z-10 mb-2 whitespace-nowrap rounded-lg border border-kumo-line bg-kumo-elevated px-3 py-2 text-xs shadow-lg"
                style={{ left: centre(active), transform: `translateX(${active < days.length * 0.2 ? '-12%' : active > days.length * 0.8 ? '-88%' : '-50%'})` }}>
                <p className="text-kumo-subtle">{longDay.format(utcDate(current.day))}</p>
                <p className="mt-1 flex items-center gap-2">
                  <span aria-hidden="true" className="h-0.5 w-3 rounded-full bg-chart-calls" />
                  <span className="font-semibold tabular-nums text-kumo-strong">{formatCount(current.calls - current.failed)}</span>{' '}
                  <span className="text-kumo-subtle">completed</span>
                </p>
                <p className="mt-0.5 flex items-center gap-2">
                  <span aria-hidden="true" className="h-0.5 w-3 rounded-full bg-chart-failed" />
                  <span className="font-semibold tabular-nums text-kumo-strong">{formatCount(current.failed)}</span>{' '}
                  <span className="text-kumo-subtle">failed</span>
                </p>
              </div>
            ) : null}
          </div>
          <div aria-hidden="true" className="relative mt-2 h-4 text-xs text-kumo-inactive">
            {days.map((entry, index) => ((last - index) % labelEvery === 0
              ? <span key={entry.day} className={`absolute whitespace-nowrap leading-none ${((last - index) / labelEvery) % 2 === 1 ? 'hidden sm:inline' : ''}`}
                style={index === last ? { right: 0 } : index === 0 ? { left: 0 } : { left: centre(index), transform: 'translateX(-50%)' }}>
                {shortDay.format(utcDate(entry.day))}
              </span>
              : null))}
          </div>
        </div>
      </div>

      <table className="sr-only">
        <caption>Tool calls per day</caption>
        <thead><tr><th scope="col">Day</th><th scope="col">Completed</th><th scope="col">Failed</th></tr></thead>
        <tbody>
          {days.map(entry => <tr key={entry.day}>
            <th scope="row">{longDay.format(utcDate(entry.day))}</th><td>{entry.calls - entry.failed}</td><td>{entry.failed}</td>
          </tr>)}
        </tbody>
      </table>
    </figure>
  )
}
