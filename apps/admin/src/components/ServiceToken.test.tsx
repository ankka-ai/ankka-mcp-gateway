import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ManagedSource, ServiceTokenSwitch } from '../api'
import { ServiceTokenSwitchPanel } from './ServiceToken'

const management: ManagedSource = {
  id: 'source-616e6b6b616d6370', label: 'Gateway Management', url: 'https://manage.example.com/api/mcp',
  authMode: 'oauth', onBehalfOfUser: false, enabledTools: ['get_gateway_status'], status: 'installed',
}
const pending: ServiceTokenSwitch = {
  sourceId: management.id, phase: 'credential', reason: 'source_credential_settling', canRollback: true, managed: true,
  credentialTarget: { accountId: '1'.repeat(32), serverId: 'mcp-source-616e6b6b616d-7442b31a' },
}

afterEach(() => { cleanup(); vi.useRealTimers() })

describe('Gateway Management service token', () => {
  it('starts with one button and never shows a command to write a token', async () => {
    const onSwitch = vi.fn(async () => {})
    render(<ServiceTokenSwitchPanel source={management} tokenSwitch={null} disabled={false} onSwitch={onSwitch} />)
    expect(screen.getByText(/never stores or shows the secret/)).toBeInTheDocument()
    expect(screen.queryByText(/CF_ACCESS_CLIENT_SECRET/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Keep connected' }))
    await waitFor(() => expect(onSwitch).toHaveBeenCalledWith(management.id, 'start'))
  })

  it('continues by itself while Cloudflare connects, and stops after a failure', async () => {
    vi.useFakeTimers()
    const onSwitch = vi.fn(async () => { throw new Error('synthetic') })
    render(<ServiceTokenSwitchPanel source={management} tokenSwitch={pending} disabled={false} onSwitch={onSwitch} />)
    expect(screen.getByRole('status')).toHaveTextContent('waiting for Cloudflare to connect')
    expect(screen.queryByText(/CF_ACCESS_CLIENT_SECRET/)).not.toBeInTheDocument()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(onSwitch).toHaveBeenCalledTimes(1)
    expect(onSwitch).toHaveBeenCalledWith(management.id, 'continue')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(onSwitch).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled()
  })

  it('offers renewal once the token is in use', async () => {
    const onSwitch = vi.fn(async () => {})
    render(<ServiceTokenSwitchPanel source={{ ...management, authMode: 'access_service_token' }} tokenSwitch={null} disabled={false} onSwitch={onSwitch} />)
    expect(screen.queryByRole('button', { name: 'Keep connected' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Renew token' }))
    await waitFor(() => expect(onSwitch).toHaveBeenCalledWith(management.id, 'renew'))
  })
})
