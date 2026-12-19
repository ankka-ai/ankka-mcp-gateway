import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GatewayApiError, type AnalyticsStatus, type AnalyticsWindow, type GatewayAdminApi, type GatewayStatus, type ManagedSources, type RuntimeUpdate, type ToolCallAnalytics } from '../api'
import { GatewayProvider } from '../GatewayContext'
import { AnalyticsPage } from './AnalyticsPage'

const knowledge = 'source-1111111111111111'
const catalogue = 'source-2222222222222222'
const warehouse = 'source-3333333333333333'
const status: GatewayStatus = {
  schemaVersion: 1, status: 'ready', controlPlaneOrigin: 'https://deploy.ankka.ai', release: 'gateway-v1.0.0',
  gateway: { name: 'Example Gateway', hostname: 'mcp.example.com', mcpUrl: 'https://mcp.example.com/mcp', capabilityMode: 'read_only', codeMode: 'default_on' },
  source: null, access: { administratorCount: 1, memberCount: 1 }, updatedAt: '2026-08-27T12:00:00.000Z',
}
const source = (id: string, label: string) => ({ id, label, url: `https://${id}.example.com/mcp`, authMode: 'none' as const,
  onBehalfOfUser: false, enabledTools: ['search'], status: 'installed' as const })
const sources: ManagedSources = { schemaVersion: 1, revision: 1, applyMode: 'oauth_per_action', installationEnabled: true,
  sources: [source(knowledge, 'Company knowledge'), source(catalogue, 'Product catalogue'), source(warehouse, 'Warehouse')] }
const update: RuntimeUpdate = { schemaVersion: 1, channel: 'stable', status: 'up_to_date', current: null, available: null, rollback: { available: false } }
const days = ['2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19']

/** Seven days of calls: the catalogue is the busiest connector and the warehouse read failed. */
function answer(requested: AnalyticsStatus): ToolCallAnalytics {
  const all = requested === 'all'
  return { schemaVersion: 1, status: requested, days,
    counts: all ? [0, 40, 60, 0, 500, 300, 334] : [0, 0, 6, 0, 0, 31, 0],
    sources: [
      { sourceId: knowledge, counts: all ? [0, 10, 20, 0, 100, 50, 54] : [0, 0, 0, 0, 0, 0, 0] },
      { sourceId: catalogue, counts: all ? [0, 30, 40, 0, 400, 250, 280] : [0, 0, 6, 0, 0, 31, 0] },
      { sourceId: warehouse, counts: null },
    ] }
}

function api(overrides: Partial<GatewayAdminApi> = {}): GatewayAdminApi {
  return {
    removeSource: vi.fn(), getBigQuerySetups: vi.fn(async () => ({ schemaVersion: 1 as const, available: false, setups: [] })), prepareBigQuery: vi.fn(), resumeBigQuery: vi.fn(),
    getStatus: vi.fn(async () => status), checkSourceConnection: vi.fn(), getSources: vi.fn(async () => sources), getUpdate: vi.fn(async () => update),
    getTeam: vi.fn(), prepareTeamAction: vi.fn(), getTeamAction: vi.fn(), cancelTeamAction: vi.fn(),
    discoverSource: vi.fn(), prepareBigQueryRemoval: vi.fn(), removeSourceDraft: vi.fn(), saveSourceDraft: vi.fn(), prepareSourceAction: vi.fn(), getSourceActions: vi.fn(async () => ({ schemaVersion: 1 as const, actions: [], blockingAction: null })), getSourceAction: vi.fn(), cancelSourceAction: vi.fn(), getSourceActionTools: vi.fn(), reconnectSource: vi.fn<GatewayAdminApi['reconnectSource']>(), switchSourceToServiceToken: vi.fn(), authorizeSource: vi.fn<GatewayAdminApi['authorizeSource']>(), chooseSourceActionTools: vi.fn(), getInstalledSourceTools: vi.fn(), updateInstalledSourceTools: vi.fn(), renameInstalledSource: vi.fn(),
    prepareRuntimeAction: vi.fn(), getRuntimeAction: vi.fn(), prepareTeardownAction: vi.fn(), getTeardownAction: vi.fn(),
    getManagementCredentialStatus: vi.fn(), prepareManagementCredentialAction: vi.fn(), setAgentEntrance: vi.fn(), removeAgentEntrance: vi.fn(), verifyManagementAccess: vi.fn(),
    getConnect: vi.fn(), saveConnectExamples: vi.fn(), setConnectPage: vi.fn(),
    getAnalytics: vi.fn(async (_days: AnalyticsWindow, requested: AnalyticsStatus) => answer(requested)),
    ...overrides,
  }
}

function renderAnalytics(client = api()) {
  render(<GatewayProvider api={client}><AnalyticsPage /></GatewayProvider>)
  return client
}

function tile(label: string): HTMLElement {
  const card = screen.getByText(label).parentElement
  if (!card) throw new Error(`${label} is not inside a tile`)
  return card
}

describe('AnalyticsPage', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks() })

  it('totals the last 30 days and ranks connectors by their calls', async () => {
    const client = renderAnalytics()
    expect(await screen.findByText('1,234')).toBeVisible()
    expect(client.getAnalytics).toHaveBeenCalledWith(30, 'all')
    expect(client.getAnalytics).toHaveBeenCalledWith(30, 'error')
    expect(within(tile('Tool calls')).getByText('1,234')).toBeVisible()
    expect(within(tile('Failed calls')).getByText('37')).toBeVisible()
    expect(within(tile('Failed calls')).getByText('3.0% of all calls')).toBeVisible()
    expect(within(tile('Connectors used')).getByText('2')).toBeVisible()
    expect(within(tile('Connectors used')).getByText('Of 3 installed')).toBeVisible()

    const [catalogueRow, knowledgeRow, warehouseRow, ...others] = within(screen.getByRole('table', { name: 'By connector' })).getAllByRole('row').slice(1)
    if (!catalogueRow || !knowledgeRow || !warehouseRow) throw new Error('three connector rows expected')
    expect(others).toHaveLength(0)
    expect(within(catalogueRow).getByRole('rowheader', { name: 'Product catalogue' })).toBeVisible()
    expect(within(knowledgeRow).getByRole('rowheader', { name: 'Company knowledge' })).toBeVisible()
    expect(within(warehouseRow).getByRole('rowheader', { name: 'Warehouse' })).toBeVisible()
    expect(within(catalogueRow).getByText('1,000')).toBeVisible()
    expect(catalogueRow).toHaveTextContent('37 · 3.7%')
    expect(within(knowledgeRow).getByText('234')).toBeVisible()
    expect(warehouseRow).toHaveTextContent('Cloudflare did not answer')
  })

  it('reads one day from the chart with the arrow keys and keeps every day in a table', async () => {
    const user = userEvent.setup()
    renderAnalytics()
    const chart = await screen.findByRole('group', { name: /Tool calls per day/ })
    chart.focus()
    expect(await screen.findByRole('status')).toHaveTextContent('Sat, Dec 19334 completed0 failed')
    await user.keyboard('{ArrowLeft}')
    expect(screen.getByRole('status')).toHaveTextContent('Fri, Dec 18269 completed31 failed')
    await user.keyboard('{Home}')
    expect(screen.getByRole('status')).toHaveTextContent('Sun, Dec 130 completed0 failed')
    const daily = screen.getByRole('table', { name: 'Tool calls per day' })
    expect(within(daily).getAllByRole('row')).toHaveLength(8)
    expect(within(daily).getByRole('row', { name: 'Tue, Dec 15 54 6' })).toBeInTheDocument()
  })

  it('reads another range on request and keeps the shown numbers until it arrives', async () => {
    const user = userEvent.setup()
    let release: (value: ToolCallAnalytics) => void = () => {}
    const client = renderAnalytics()
    await screen.findByText('1,234')
    vi.mocked(client.getAnalytics).mockImplementation((_days, requested) => (requested === 'all'
      ? new Promise<ToolCallAnalytics>(resolve => { release = resolve }) : Promise.resolve(answer('error'))))
    await user.click(screen.getByRole('button', { name: '7 days' }))
    expect(screen.getByRole('button', { name: '7 days' })).toHaveAttribute('aria-pressed', 'true')
    expect(client.getAnalytics).toHaveBeenCalledWith(7, 'all')
    expect(screen.getByText('1,234')).toBeVisible()
    release({ ...answer('all'), counts: [0, 0, 0, 0, 0, 0, 0], sources: [] })
    expect(await screen.findByText('No tool calls in the last 7 days')).toBeVisible()
    expect(screen.queryByText('By connector')).not.toBeInTheDocument()
  })

  it('points to Settings when the management token is missing, and retries on request', async () => {
    const user = userEvent.setup()
    const getAnalytics = vi.fn<GatewayAdminApi['getAnalytics']>(async () => { throw new GatewayApiError(409, 'management_credential_required') })
    renderAnalytics(api({ getAnalytics }))
    expect(await screen.findByText(/Add or renew the token in Settings/)).toBeVisible()
    getAnalytics.mockImplementation(async (_days, requested) => answer(requested))
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('1,234')).toBeVisible()
  })

  it('reports a failed read in plain words', async () => {
    renderAnalytics(api({ getAnalytics: vi.fn(async () => { throw new GatewayApiError(502, 'analytics_unavailable') }) }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Cloudflare did not return usage numbers. Try again in a moment.'))
  })
})
