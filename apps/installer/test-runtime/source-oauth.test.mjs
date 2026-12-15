import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { ACCOUNT_ID } from '../../../test/payload-lifecycle.mjs';
import { pausedGateway, sourceUrl } from './paused-source-fixture.mjs';

const origin = 'https://manage.example.com';
const oauthKey = 'ankka-mcp-gateway/source-oauth/v1';
const diagnosticKey = 'ankka-mcp-gateway/source-oauth-diagnostic/v1';
const moduleCode = await build({ entryPoints: [fileURLToPath(new URL('./source-oauth-worker.mjs', import.meta.url))],
  bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022', external: ['cloudflare:workers'] });

async function assertSourceOauthRestart(endpoint, { extraGrant, oauthScopes } = {}) {
  const meta = endpoint === 'https://mcp.facebook.com/ads';
  const gateway = await pausedGateway({ endpoint, publicCatalogue: endpoint === 'https://mcp.gorgias.com/mcp' });
  const scope = oauthScopes?.join(' ') ?? (meta ? 'ads_mcp_management ads_read' : endpoint === sourceUrl ? undefined : 'openid offline tickets:read');
  const directory = await mkdtemp(join(tmpdir(), 'ankka-source-oauth-runtime-'));
  let runtime, exchanges = 0, imports = 0;
  const trace = [];
  const accessToken = randomBytes(32).toString('base64url'), refreshToken = randomBytes(32).toString('base64url');
  const config = meta ? { issuer: 'https://www.facebook.com/ads', authorization_endpoint: 'https://www.facebook.com/v26.0/dialog/oauth',
    token_endpoint: 'https://graph.facebook.com/v26.0/oauth/access_token', registration_endpoint: 'https://mcp.facebook.com/.well-known/register/ads',
    code_challenge_methods_supported: ['S256'] } : { issuer: 'https://identity.example.net', authorization_endpoint: 'https://identity.example.net/authorize',
    token_endpoint: 'https://identity.example.net/token', registration_endpoint: 'https://identity.example.net/register',
    code_challenge_methods_supported: ['S256'] };
  async function outbound(request) {
    const url = new URL(request.url);
    trace.push({ method: request.method, url: url.href });
    if (url.href === endpoint) return new Response(null, { status: 405 });
    if (url.href === `${new URL(endpoint).origin}/.well-known/oauth-protected-resource${new URL(endpoint).pathname}`) {
      const resource = { resource: endpoint, authorization_servers: [config.issuer] };
      if (scope) resource.scopes_supported = [...scope.split(' '), meta ? 'ads_management' : oauthScopes ? 'users:write' : 'tickets:write'];
      return Response.json(resource);
    }
    const issuer = new URL(config.issuer);
    if (url.href === `${issuer.origin}/.well-known/oauth-authorization-server${issuer.pathname === '/' ? '' : issuer.pathname}`) {
      if (meta && request.headers.get('user-agent') !== 'Ankka-MCP-Gateway') return new Response(null, {
        status: 302, headers: { location: 'https://www.facebook.com/unsupportedbrowser' },
      });
      return Response.json(config);
    }
    if (url.href === config.registration_endpoint) {
      assert.equal(meta, false, 'Meta must never attempt dynamic registration');
      return Response.json({ ...await request.json(), client_id: 'synthetic-public-client' });
    }
    if (url.href === config.token_endpoint) {
      if (meta) assert.equal(new URLSearchParams(await request.text()).get('client_id'), '123456789012345');
      exchanges++;
      const tokens = { access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer', expires_in: 60 };
      if (!meta) tokens.scope = scope ?? '';
      return Response.json(tokens);
    }
    if (meta && url.href === 'https://graph.facebook.com/v26.0/me/permissions') {
      assert.equal(request.headers.get('authorization'), `Bearer ${accessToken}`);
      return Response.json({ data: [...scope.split(' '), ...(extraGrant ? [extraGrant] : [])]
        .map((permission) => ({ permission, status: 'granted' })) });
    }
    if (url.origin === 'https://api.cloudflare.com') {
      if (request.method === 'PUT') {
        const imported = JSON.parse((await request.json()).auth_credentials);
        assert.equal(imported.tokens.access_token, accessToken);
        if (scope) {
          assert.equal(imported.tokens.scope, scope);
          assert.equal(imported.registration_info.scope, scope);
          assert.deepEqual(imported.config.scopes_supported, scope.split(' '));
        }
        if (!scope) assert.equal(imported.tokens.scope, undefined);
        imports++;
        return Response.json({ success: true, result: {} });
      }
      if (url.pathname.endsWith('/sync')) return Response.json({ success: true, result: {} });
      assert.equal(url.pathname, `/client/v4/accounts/${ACCOUNT_ID}/access/ai-controls/mcp/servers/${gateway.action.resources[0].provider.id}`);
      return Response.json({ success: true, result: gateway.provider.state.servers.get(gateway.action.resources[0].provider.id) });
    }
    assert.fail('Unexpected outbound destination');
  }
  const textBindings = Object.entries(gateway.env).filter(([key]) => key !== 'ADMIN_STATE');
  function boot() {
    return new Miniflare({ host: '127.0.0.1', port: 0, cf: false, unsafeDevRegistryPath: join(directory, 'registry'), resourcePersistencePath: join(directory, 'storage'),
      workers: [{ config: { name: 'source-oauth-runtime', compatibilityDate: '2026-08-08',
        manifest: { mainModule: 'worker.mjs', modules: { 'worker.mjs': { type: 'esm', contents: moduleCode.outputFiles[0].text } } },
        env: { ...Object.fromEntries(textBindings.map(([key, value]) => [key, { type: 'text', value }])),
          ADMIN_STATE: { type: 'durable-object', worker: 'source-oauth-runtime', exportName: 'SourceOauthState' } },
        exports: { SourceOauthState: { type: 'durable-object', storage: 'sqlite' } } },
      dev: { outboundService: { type: 'fetcher', handler: outbound } } }] });
  }
  const post = (path, body) => runtime.dispatchFetch(`${origin}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    runtime = boot(); await runtime.ready;
    await post('/fixture/seed', Object.fromEntries(await gateway.storage.list()));
    const startInput = { schemaVersion: 1, actionId: gateway.action.actionId,
      sourceId: gateway.source.id, revision: gateway.revision, actorEmail: 'admin@example.com' };
    if (meta) startInput.metaAppId = '123456789012345';
    if (oauthScopes) startInput.oauthScopes = oauthScopes;
    const started = await post('/source-oauth/start', startInput);
    assert.equal(started.status, 200, JSON.stringify({ response: await started.clone().json(), trace }));
    const authorization = new URL((await started.json()).authorizationUrl);
    if (scope) assert.equal(authorization.searchParams.get('scope'), scope);
    const browser = started.headers.get('set-cookie').split(';')[0].split('=')[1];
    await runtime.dispose(); runtime = boot(); await runtime.ready;
    const input = { actorEmail: 'admin@example.com', state: authorization.searchParams.get('state'), browser,
      code: 'synthetic-code', denied: false, issuer: null };
    const callbacks = await Promise.all([post('/source-oauth/callback', input), post('/source-oauth/callback', input)]);
    assert.deepEqual(callbacks.map((response) => response.status).sort(), extraGrant ? [409, 409] : [200, 409]);
    assert.equal(exchanges, 1); assert.equal(imports, extraGrant ? 0 : 1);
    const retained = await (await runtime.dispatchFetch(`${origin}/fixture/state`)).json();
    assert.equal(retained[oauthKey], undefined);
    if (extraGrant) {
      // The replayed callback finds no attempt and records nothing over the refusal.
      assert.deepEqual((await Promise.all(callbacks.map((response) => response.json()))).map((body) => body.error).sort(),
        ['source_oauth_invalid', 'source_oauth_scope_unsupported']);
      const { at, ...diagnostic } = retained[`${diagnosticKey}/${gateway.source.id}`];
      assert.ok(Number.isFinite(Date.parse(at)));
      assert.deepEqual(diagnostic, { stage: 'permission_check', reason: 'scope_unsupported', status: 'failed', httpStatus: 200 });
      assert.ok(!JSON.stringify(retained).includes(extraGrant));
    }
    assert.ok(!JSON.stringify(retained).includes(accessToken)); assert.ok(!JSON.stringify(retained).includes(refreshToken));
  } finally { await runtime?.dispose(); await rm(directory, { recursive: true, force: true }); }
}

for (const endpoint of [sourceUrl, 'https://mcp.gorgias.com/mcp', 'https://mcp.facebook.com/ads']) {
  test(`production source OAuth consumes its SQLite attempt once across callbacks and restart: ${endpoint}`,
    () => assertSourceOauthRestart(endpoint));
}

test('Gorgias preserves only the selected scopes across restart and concurrent callbacks',
  () => assertSourceOauthRestart('https://mcp.gorgias.com/mcp', { oauthScopes: ['openid', 'tickets:read', 'tickets:write'] }));

test('production Meta OAuth records a fixed permission_check diagnostic when the grant exceeds read permissions',
  () => assertSourceOauthRestart('https://mcp.facebook.com/ads', { extraGrant: 'ads_management' }));
