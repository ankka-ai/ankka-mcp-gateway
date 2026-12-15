import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { InstalledSourceToolsEditor } from './InstalledSourceTools'
import { GatewayApiError, type InstalledSourceTools, type ManagedSource } from '../api'

afterEach(cleanup)
const source: ManagedSource = { id: 'source-1111111111111111', label: 'Catalogue', url: 'https://catalogue.example.com/mcp', authMode: 'none', onBehalfOfUser: false, enabledTools: ['lookup'], status: 'installed' }
const catalogue: InstalledSourceTools = { schemaVersion: 1, sourceId: source.id, revision: 4, state: 'ready', enabledTools: ['lookup'], pendingTools: null,
  tools: [{ name: 'lookup', title: null, description: 'Find a record.', readOnlyHint: true, destructiveHint: false, openWorldHint: false }] }

it('saves presentation overrides with the original routing name', async () => {
  const user = userEvent.setup()
  const onSave = vi.fn(async () => {})
  render(<InstalledSourceToolsEditor source={source} disabled={false} onLoad={async () => catalogue} onSave={onSave} />)
  await user.click(screen.getByRole('button', { name: 'Edit tools' }))
  await user.click(screen.getByText('Customize name and description'))
  await user.type(screen.getByRole('textbox', { name: 'Name shown to your client' }), 'catalog_lookup')
  await user.type(screen.getByRole('textbox', { name: 'Description shown to your client' }), 'Find a product by SKU.')
  await user.click(screen.getByRole('button', { name: 'Save tools' }))
  expect(onSave).toHaveBeenLastCalledWith(source.id, 4, ['lookup'], [{ name: 'lookup', alias: 'catalog_lookup', description: 'Find a product by SKU.' }], false)
})

it('reloads pending metadata and prevents edits while finishing a lost update', async () => {
  const user = userEvent.setup()
  const onSave = vi.fn(async () => {})
  const metadata = [{ name: 'lookup', alias: 'catalog_lookup' }]
  render(<InstalledSourceToolsEditor source={source} disabled={false} onLoad={async () => ({ ...catalogue, pendingTools: ['lookup'], pendingToolMetadata: metadata })} onSave={onSave} />)
  await user.click(screen.getByRole('button', { name: 'Edit tools' }))
  await user.click(screen.getByText('Custom name and description'))
  expect(screen.getByRole('textbox', { name: 'Name shown to your client' })).toBeDisabled()
  await user.click(screen.getByRole('button', { name: 'Finish tool update' }))
  expect(onSave).toHaveBeenLastCalledWith(source.id, 4, ['lookup'], metadata, false)
})

it('resets saved metadata while keeping the allowlist', async () => {
  const user = userEvent.setup()
  const onSave = vi.fn(async () => {})
  render(<InstalledSourceToolsEditor source={source} disabled={false} onLoad={async () => ({ ...catalogue, toolMetadata: [{ name: 'lookup', alias: 'catalog_lookup' }] })} onSave={onSave} />)
  await user.click(screen.getByRole('button', { name: 'Edit tools' }))
  await user.click(screen.getByText('Custom name and description'))
  await user.click(screen.getByRole('button', { name: 'Reset to upstream values' }))
  await user.click(screen.getByRole('button', { name: 'Save tools' }))
  expect(onSave).toHaveBeenLastCalledWith(source.id, 4, ['lookup'], [], false)
})

const twoTools: InstalledSourceTools = { ...catalogue, toolMetadata: [{ name: 'lookup', alias: 'catalog_lookup' }],
  tools: [...catalogue.tools, { name: 'lookup_other', title: null, description: 'Find another record.', readOnlyHint: true, destructiveHint: false, openWorldHint: false }] }

it.each([
  { conflict: 'a selected alias', alias: 'catalog_lookup', enabledTools: ['lookup', 'lookup_other'] },
  { conflict: 'an unselected original name', alias: 'lookup', enabledTools: ['lookup_other'] },
])('rejects an alias that matches $conflict before saving', async ({ alias, enabledTools }) => {
  const user = userEvent.setup()
  const onSave = vi.fn(async () => {})
  render(<InstalledSourceToolsEditor source={source} disabled={false} onLoad={async () => ({ ...twoTools, enabledTools })} onSave={onSave} />)
  await user.click(screen.getByRole('button', { name: 'Edit tools' }))
  await user.click(screen.getByText('Customize name and description'))
  await user.type(screen.getByPlaceholderText('lookup_other'), alias)
  await user.click(screen.getByRole('button', { name: 'Save tools' }))
  expect(screen.getByRole('alert')).toHaveTextContent('Use a unique tool name')
  expect(onSave).not.toHaveBeenCalled()
})

it('can reuse an alias from a tool removed from the selection', async () => {
  const user = userEvent.setup()
  const onSave = vi.fn(async () => {})
  render(<InstalledSourceToolsEditor source={source} disabled={false} onLoad={async () => twoTools} onSave={onSave} />)
  await user.click(screen.getByRole('button', { name: 'Edit tools' }))
  await user.click(screen.getByRole('checkbox', { name: /^lookuplookup/u }))
  await user.click(screen.getByRole('checkbox', { name: /^lookup_otherlookup_other/u }))
  await user.click(screen.getByText('Customize name and description'))
  await user.type(screen.getByRole('textbox', { name: 'Name shown to your client' }), 'catalog_lookup')
  await user.click(screen.getByRole('button', { name: 'Save tools' }))
  expect(onSave).toHaveBeenLastCalledWith(source.id, 4, ['lookup_other'], [{ name: 'lookup_other', alias: 'catalog_lookup' }], false)
})

it('opts into future tools explicitly and shows newly discovered tools as allowed when reopened', async () => {
  const user = userEvent.setup()
  const onSave = vi.fn(async () => {})
  const nextTool = { name: 'future_lookup', title: null, description: 'Added later.', readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  const onLoad = vi.fn().mockResolvedValueOnce(catalogue).mockResolvedValue({ ...catalogue, allTools: true, tools: [...catalogue.tools, nextTool] })
  render(<InstalledSourceToolsEditor source={source} disabled={false} onLoad={onLoad} onSave={onSave} />)
  await user.click(screen.getByRole('button', { name: 'Edit tools' }))
  const all = screen.getByRole('checkbox', { name: /All tools, including future additions/ })
  expect(all).not.toBeChecked()
  await user.click(all)
  await user.click(screen.getByRole('button', { name: 'Save tools' }))
  expect(onSave).toHaveBeenLastCalledWith(source.id, 4, ['lookup'], [], true)
  await user.click(screen.getByRole('button', { name: 'Edit tools' }))
  expect(screen.getByRole('checkbox', { name: /future_lookupfuture_lookup/ })).toBeChecked()
  expect(screen.getByRole('checkbox', { name: /future_lookupfuture_lookup/ })).toBeDisabled()
  await user.click(screen.getByRole('checkbox', { name: /All tools, including future additions/ }))
  await user.click(screen.getByRole('button', { name: 'Save tools' }))
  expect(onSave).toHaveBeenLastCalledWith(source.id, 4, ['lookup'], [], false)
})

const review: NonNullable<InstalledSourceTools['review']> = {
  checkedAt: '2026-10-08T12:00:00.000Z', reviewedAt: '2026-10-07T12:00:00.000Z',
  digest: 'a'.repeat(64), refresh: 'sync', error: null, changes: [
    { name: 'lookup_other', status: 'new', fields: [] },
    { name: 'lookup', status: 'changed', fields: ['description', 'inputSchema', 'outputSchema', 'annotations'], previousDescription: 'Find the first record.' },
    { name: 'old_lookup', status: 'unavailable', fields: [], previousDescription: 'Find by old name.' },
  ],
}

it('shows the changed fields and previous descriptions, then preserves choices and aliases through a refresh', async () => {
  const user = userEvent.setup()
  const onSave = vi.fn()
  const digest = 'b'.repeat(64)
  const onRefresh = vi.fn(async () => ({ ...twoTools, review: { ...review, digest } }))
  render(<InstalledSourceToolsEditor source={source} disabled={false} onLoad={async () => ({ ...twoTools, review })} onRefresh={onRefresh} onSave={onSave} />)
  await user.click(screen.getByRole('button', { name: 'Edit tools' }))
  expect(onRefresh).not.toHaveBeenCalled()
  expect(screen.getByText('2 available · 1 allowed')).toBeVisible()
  expect(screen.getByText(/Last successful check/).querySelector('time')).toHaveAttribute('datetime', review.checkedAt)
  await user.click(screen.getByText(/Review changes · 1 new · 1 changed · 1 unavailable/))
  const changes = screen.getByRole('list', { name: 'Tool changes' })
  expect(changes).toHaveTextContent('description, input schema, output schema, annotations')
  expect(changes).toHaveTextContent('Previously · Find the first record.')
  expect(changes).toHaveTextContent('Now · Find a record.')
  expect(changes).toHaveTextContent('old_lookup')
  expect(screen.queryByRole('checkbox', { name: /old_lookup/ })).not.toBeInTheDocument()
  const added = screen.getByRole('checkbox', { name: /lookup_other.*New/ })
  expect(added).not.toBeChecked()
  await user.click(added)
  await user.click(screen.getByText('Custom name and description'))
  await user.type(screen.getByPlaceholderText('lookup'), '_new')
  await user.click(screen.getByRole('button', { name: 'Refresh tools' }))
  expect(onRefresh).toHaveBeenCalledExactlyOnceWith(source.id, 4)
  expect(screen.getByRole('checkbox', { name: /lookup_other/ })).toBeChecked()
  await user.click(screen.getByRole('button', { name: 'Save tools' }))
  expect(onSave).toHaveBeenCalledExactlyOnceWith(source.id, 4, ['lookup', 'lookup_other'], [{ name: 'lookup', alias: 'catalog_lookup_new' }], false, digest)
})

it('keeps the last complete list visible after an incomplete refresh and blocks stale reviews', async () => {
  const user = userEvent.setup()
  const onSave = vi.fn().mockRejectedValueOnce(new GatewayApiError(409, 'source_catalogue_changed'))
  const current = { ...twoTools, review, allTools: true }
  const onRefresh = vi.fn().mockResolvedValueOnce({ ...current, review: { ...review, digest: null, error: 'incomplete' } }).mockResolvedValue(current)
  render(<InstalledSourceToolsEditor source={source} disabled={false} onLoad={async () => current} onRefresh={onRefresh} onSave={onSave} />)
  await user.click(screen.getByRole('button', { name: 'Edit tools' }))
  const refresh = screen.getByRole('button', { name: 'Refresh tools' })
  await user.click(refresh)
  expect(screen.getByRole('alert')).toHaveTextContent('Showing the last complete list')
  expect(screen.getByRole('checkbox', { name: /lookup_other/ })).toBeChecked()
  expect(screen.getByRole('button', { name: 'Save tools' })).toBeDisabled()
  await user.click(refresh)
  await user.click(screen.getByRole('button', { name: 'Save tools' }))
  expect(onSave).toHaveBeenCalledExactlyOnceWith(source.id, 4, ['lookup', 'lookup_other'], twoTools.toolMetadata, true, review.digest)
  expect(screen.getByRole('alert')).toHaveTextContent('The tool list changed')
  expect(screen.getByRole('button', { name: 'Save tools' })).toBeDisabled()
})

it('reloads the saved selection after a revision conflict instead of repeating a stale refresh', async () => {
  const user = userEvent.setup()
  const onLoad = vi.fn().mockResolvedValueOnce({ ...twoTools, review })
    .mockResolvedValue({ ...twoTools, review, revision: 5, enabledTools: ['lookup_other'] })
  const onRefresh = vi.fn().mockRejectedValueOnce(new GatewayApiError(409, 'source_conflict'))
  render(<InstalledSourceToolsEditor source={source} disabled={false} onLoad={onLoad} onRefresh={onRefresh} onSave={vi.fn()} />)
  await user.click(screen.getByRole('button', { name: 'Edit tools' }))
  await user.click(screen.getByRole('button', { name: 'Refresh tools' }))
  expect(screen.getByRole('alert')).toHaveTextContent('another tab')
  await user.click(screen.getByRole('button', { name: 'Check again' }))
  expect(onRefresh).toHaveBeenCalledTimes(1)
  expect(onLoad).toHaveBeenCalledTimes(2)
  expect(screen.getByRole('checkbox', { name: /lookup_other/ })).toBeChecked()
})

it('can acknowledge an empty complete catalogue without deleting grants or aliases', async () => {
  const user = userEvent.setup()
  const onSave = vi.fn()
  const empty: InstalledSourceTools = { ...twoTools, tools: [], review: { ...review, refresh: 'cached', changes: [
    { name: 'lookup', status: 'unavailable', fields: [] },
  ] } }
  render(<InstalledSourceToolsEditor source={source} disabled={false} onLoad={async () => empty} onSave={onSave} />)
  await user.click(screen.getByRole('button', { name: 'Edit tools' }))
  expect(screen.getByText(/only reads the list Cloudflare has already synced/)).toBeVisible()
  expect(screen.getByText(/keeps your existing permissions/)).toBeVisible()
  expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Mark as reviewed' }))
  expect(onSave).toHaveBeenCalledExactlyOnceWith(source.id, 4, ['lookup'], twoTools.toolMetadata, false, review.digest)
})
