import { useEffect, useState } from 'react'
import { Input } from '@cloudflare/kumo'
import { GatewayApiError, type SourcePermissions } from '../api'
import { useGateway } from '../GatewayContext'
import { Button } from './Button'
import { Checkbox } from './Checkbox'

function GorgiasPermissions({ permissions, disabled, onChange }: {
  permissions: SourcePermissions; disabled: boolean; onChange: (selected: string[]) => void
}) {
  const { supportedScopes, selectedScopes } = permissions
  const groups = [
    { label: 'Read', scopes: supportedScopes.filter(scope => scope.endsWith(':read')) },
    { label: 'Write', scopes: supportedScopes.filter(scope => scope.endsWith(':write')) },
    { label: 'Other', scopes: supportedScopes.filter(scope => !scope.endsWith(':read') && !scope.endsWith(':write')) },
  ]
  return <section className="mb-4 max-w-2xl" aria-label="Gorgias permissions">
    <h4 className="text-sm font-semibold text-kumo-strong">Gorgias permissions</h4>
    <p className="mt-2 text-sm leading-6 text-kumo-subtle">Choose what the shared connection can do in Gorgias. Your team can use only the tools you allow in the gateway.</p>
    <p className="mt-1 text-sm leading-6 text-kumo-default">Write access can send customer replies or change settings. The <code>account:write</code> permission can change account ownership.</p>
    <div className="mt-3 grid max-h-80 gap-3 overflow-y-auto rounded-lg border border-kumo-line p-3 sm:grid-cols-2">
      {groups.map(({ label, scopes }) => scopes.length > 0 && <fieldset className="min-w-0" key={label}>
        <legend className="mb-1 text-xs font-semibold text-kumo-subtle">{label}</legend>
        {scopes.map(scope => <label key={scope} className="flex min-h-9 items-center gap-2">
          <Checkbox checked={selectedScopes.includes(scope)} disabled={disabled} onChange={event => {
            const checked = event.target.checked
            onChange(supportedScopes.filter(name => name === scope ? checked : selectedScopes.includes(name)))
          }} />
          <code className="min-w-0 break-all text-xs">{scope}</code>
        </label>)}
      </fieldset>)}
    </div>
    <p role="status" className="mt-2 text-xs text-kumo-subtle">{selectedScopes.length === 0 ? 'Choose at least one permission to continue.' : `${selectedScopes.length} of ${supportedScopes.length} permissions selected`}</p>
  </section>
}

export function SourceAuthorization({ actionId, sourceId, sourceUrl, revision, disabled, savedMetaAppId }: {
  actionId: string | null; sourceId: string; sourceUrl: string; revision: number; disabled: boolean
  savedMetaAppId?: string | undefined
}) {
  const { api } = useGateway()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [callbackBlocked, setCallbackBlocked] = useState(false)
  const [metaAppId, setMetaAppId] = useState(savedMetaAppId ?? '')
  const [permissions, setPermissions] = useState<SourcePermissions | null>(null)
  const gorgias = sourceUrl === 'https://mcp.gorgias.com/mcp'
  const meta = sourceUrl === 'https://mcp.facebook.com/ads'
  const validMetaAppId = /^[1-9][0-9]{0,31}$/u.test(metaAppId.trim())
  const needsPreview = gorgias && permissions === null
  async function choosePermissions() {
    setPending(true)
    setError(null)
    try {
      if (!api.getSourcePermissions) throw new Error()
      setPermissions(await api.getSourcePermissions(actionId, revision, sourceId))
    } catch {
      setError('Your gateway could not load Gorgias permissions. Choose permissions again to retry.')
    } finally {
      setPending(false)
    }
  }
  async function authorize() {
    if (gorgias && !permissions?.selectedScopes.length) return
    setPending(true)
    setError(null)
    setCallbackBlocked(false)
    try {
      const options: [metaAppId?: string | undefined, oauthScopes?: string[]] = meta
        ? [metaAppId.trim()]
        : gorgias && permissions ? [undefined, permissions.selectedScopes] : []
      const result = actionId === null
        ? await api.reconnectSource(revision, sourceId, ...options)
        : await api.authorizeSource(actionId, revision, sourceId, ...options)
      window.location.assign(result.authorizationUrl)
    } catch (failure) {
      setCallbackBlocked(failure instanceof GatewayApiError && failure.code === 'source_oauth_redirect_not_allowed')
      setError(meta && failure instanceof GatewayApiError && failure.code === 'source_oauth_unavailable'
        ? 'Your gateway could not start Meta authorization. Try again.'
        : failure instanceof GatewayApiError ? failure.message : 'Authorization could not start. Try again.')
      setPending(false)
    }
  }
  return <div className="mt-3">
    {gorgias && permissions ? <GorgiasPermissions permissions={permissions} disabled={disabled || pending} onChange={selectedScopes => {
      setPermissions({ ...permissions, selectedScopes })
      setError(null)
    }} /> : null}
    {meta ? <div className="mb-4 max-w-xl space-y-3">
      <p className="text-sm leading-6 text-kumo-subtle">Meta requires your own developer app. Add the <strong>Create &amp; manage ads with ads MCP server</strong> use case, then register this callback in Facebook Login for Business:</p>
      <code className="block break-all text-xs">{window.location.origin}/__ankka/source-oauth/callback</code>
      <Input label="Meta App ID" value={metaAppId} maxLength={32} inputMode="numeric" autoComplete="off" disabled={disabled || pending} onChange={(event) => setMetaAppId(event.target.value)} />
      <p className="text-xs leading-5 text-kumo-subtle">{savedMetaAppId && metaAppId.trim() === savedMetaAppId ? 'This is the App ID from this connector’s last sign-in. ' : ''}Use the public App ID, not an app secret or access token. Your gateway requests reporting permissions only.</p>
      <a className="inline-block text-sm underline underline-offset-4" href="https://developers.facebook.com/documentation/ads-commerce/ads-ai-connectors/ads-mcp-server/ads-mcp-server-get-started" target="_blank" rel="noreferrer">Meta app setup guide</a>
    </div> : null}
    {needsPreview ? <Button variant="primary" className="pressable" disabled={disabled || pending} onClick={() => void choosePermissions()}>
      {pending ? 'Loading permissions…' : 'Choose permissions'}
    </Button> : <Button variant="primary" className="pressable" disabled={disabled || pending || (meta && !validMetaAppId) || permissions?.selectedScopes.length === 0} onClick={() => void authorize()}>
      {pending ? 'Opening authorization…' : actionId === null ? 'Sign in to reconnect' : 'Authorize connector'}
    </Button>}
    {sourceId === 'source-616e6b6b616d6370' ? <p className="mt-2 text-xs leading-5 text-kumo-subtle">Sign in with your gateway identity to connect Gateway Management. Each person assigned this connector uses their own sign-in.</p> : null}
    {error ? <p role="alert" className="mt-2 text-sm text-kumo-danger">{error}</p> : null}
    {!meta ? <details className="mt-3 text-sm text-kumo-subtle" open={callbackBlocked || undefined}>
      <summary className="cursor-pointer">OAuth callback setup</summary>
      <p className="mt-2 leading-6">If your provider restricts redirect URLs, allow this exact callback in the upstream application’s OAuth settings:</p>
      <code className="mt-2 block break-all text-xs">{window.location.origin}/__ankka/source-oauth/callback</code>
      <p className="mt-2 leading-6">For Cloudflare Access, open the application protecting the connector’s hostname and update its Managed OAuth settings. Keep its existing callback URLs. Then start authorization again.</p>
    </details> : null}
  </div>
}

const RESULTS = new Map([
  ['reconnected', 'Connector authorized again. Checking its connection now.'],
  ['reconnect_sync_pending', 'Connector authorized again. Cloudflare is still syncing its tools. Check the connection again shortly.'],
  ['connected', 'Connector authorized. Check its tools below, then choose which to allow.'],
  ['sync_pending', 'Connector authorized. Cloudflare is still syncing its tools. Use Check again below; if syncing does not complete, open the connector in Cloudflare.'],
  ['cancelled', 'Connector authorization was cancelled. You can try again when you are ready.'],
  ['failed', 'Connector authorization could not be completed. Start again from your connector, or use the Cloudflare link for manual setup.'],
])

export function SourceAuthorizationResult() {
  const [result] = useState(() => new URL(window.location.href).searchParams.get('source_oauth'))
  useEffect(() => {
    if (result === null) return
    const url = new URL(window.location.href)
    url.searchParams.delete('source_oauth')
    window.history.replaceState(window.history.state, '', url)
  }, [result])
  const message = result === null ? undefined : RESULTS.get(result)
  return message ? <p role="status" className="notice-banner mt-6">{message}</p> : null
}
