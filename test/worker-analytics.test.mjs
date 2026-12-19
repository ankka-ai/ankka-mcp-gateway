import assert from 'node:assert/strict';
import test from 'node:test';
import worker, { AdminState } from '../payload/worker/index.js';
import { ACCOUNT_ID, cloudflareProvider, installReadyGateway, withProviderFetch } from './payload-lifecycle.mjs';

// Tool-call analytics: the gateway reads Cloudflare's daily counts for its own
// Portal and servers with the management token. Every provider is synthetic.
const ADMIN = 'admin@example.com';
const ORIGIN = 'https://manage.example.com';
const SOURCES_KEY = 'ankka-mcp-gateway/management-sources/v1';
const CONTROL_KEY = 'ankka-mcp-gateway/management-control/v1';
const ANALYTICS = `/client/v4/accounts/${ACCOUNT_ID}/access/ai-controls/mcp/analytics`;
const DAY_MS = 86_400_000;
const envelope = (result, status = 200) => Response.json({ success: status < 300, errors: [], messages: [], result }, { status });
const day = (ago) => new Date(Math.floor(Date.now() / DAY_MS) * DAY_MS - ago * DAY_MS).toISOString().slice(0, 10);

/** The real Worker over the fake provider; `answer` is what Cloudflare says to each analytics read. */
async function fixture(run) {
  let answer = () => envelope({ series: [], total: 0 });
  const provider = cloudflareProvider({ onRequest({ record }) {
    if (record.pathname === `/client/v4/accounts/${ACCOUNT_ID}/tokens/verify`) return envelope({ status: 'active' });
    return record.pathname.startsWith(`${ANALYTICS}/`) ? answer(record) : undefined;
  } });
  const gateway = await installReadyGateway({ provider });
  gateway.env.ANKKA_MANAGEMENT_TOKEN = 'synthetic-account-management-token-never-store';
  const namespace = gateway.env.ADMIN_STATE;
  const instances = new Map();
  gateway.env.ADMIN_STATE = { ...namespace, get(name) {
    if (!instances.has(name)) instances.set(name, new AdminState({ storage: gateway.objects.get(name).storage }, gateway.env));
    return { fetch: (request) => instances.get(name).fetch(request) };
  } };
  const keys = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', keys.publicKey);
  const kid = `synthetic-analytics-key-${crypto.randomUUID()}`;
  async function api(path, { method = 'GET', email = ADMIN } = {}) {
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${encode({ alg: 'RS256', kid, typ: 'JWT' })}.${encode({
      iss: gateway.env.CF_ACCESS_ISSUER, aud: [gateway.env.CF_ACCESS_AUD], email, nbf: now - 1, exp: now + 300 })}`;
    const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(unsigned));
    return worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers: { 'cf-access-authenticated-user-email': email, origin: ORIGIN,
      'cf-access-jwt-assertion': `${unsigned}.${Buffer.from(signature).toString('base64url')}` } }), gateway.env);
  }
  const network = (request) => (request.url === `${gateway.env.CF_ACCESS_ISSUER}/cdn-cgi/access/certs`
    ? Response.json({ keys: [{ ...jwk, kid, alg: 'RS256', use: 'sig' }] }) : provider.fetch(request));
  const storage = gateway.objects.get('v1:management').storage;
  const reads = () => provider.state.requests.filter((entry) => entry.pathname.startsWith(`${ANALYTICS}/`));
  return withProviderFetch(network, () => run({ ...gateway, provider, api, storage, reads, answer(next) { answer = next; } }));
}

/** The installed connectors with the Cloudflare server each one owns, as the gateway recorded them. */
function installedServers(gateway) {
  const control = gateway.storage.snapshot(CONTROL_KEY);
  return gateway.storage.snapshot(SOURCES_KEY).sources.filter((source) => source.status === 'installed').map((source) => ({
    sourceId: source.id, serverId: control.sourceOwnership.find((entry) => entry.sourceId === source.id).resources[0].provider.id }));
}

test('analytics reads one status for the Portal and every installed connector, and fills the days without calls', () => fixture(async (gateway) => {
  const servers = installedServers(gateway);
  assert.ok(servers.length >= 1, 'a ready gateway has an installed connector');
  const portalId = gateway.storage.snapshot(CONTROL_KEY).portal.id;
  // Cloudflare leaves out days without calls and may include the partial day that opens its trailing window.
  gateway.answer((record) => envelope({ granularity: 'daily', aggregate: false, tz: 'utc', response_status: 'all',
    series: record.pathname.includes('/portals/')
      ? [{ day: day(7), count: 99 }, { day: day(5), count: 12 }, { day: day(0), count: 3 }]
      : [{ day: day(5), count: 4 }],
    total: 0 }));
  const response = await gateway.api('/api/analytics?days=7&status=all');
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json();
  assert.deepEqual(body, { schemaVersion: 1, status: 'all',
    days: [6, 5, 4, 3, 2, 1, 0].map(day),
    counts: [0, 12, 0, 0, 0, 0, 3],
    sources: servers.map(({ sourceId }) => ({ sourceId, counts: [0, 4, 0, 0, 0, 0, 0] })) });
  const reads = gateway.reads();
  assert.deepEqual(reads.map((entry) => entry.pathname).sort(), [
    `${ANALYTICS}/portals/${portalId}/tool-calls/timeseries`,
    ...servers.map(({ serverId }) => `${ANALYTICS}/servers/${serverId}/tool-calls/timeseries`)].sort());
  for (const entry of reads) {
    assert.equal(entry.method, 'GET');
    assert.equal(entry.search, '?granularity=daily&days=7&tz=utc&response_status=all');
  }
}));

test('analytics asks Cloudflare for failed calls with the error status', () => fixture(async (gateway) => {
  const response = await gateway.api('/api/analytics?days=30&status=error');
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.status, 'error');
  assert.equal(body.days.length, 30);
  assert.deepEqual(body.counts, Array(30).fill(0));
  assert.ok(gateway.reads().every((entry) => entry.search === '?granularity=daily&days=30&tz=utc&response_status=error'));
}));

test('analytics keeps the Portal counts when one connector read fails', () => fixture(async (gateway) => {
  gateway.answer((record) => (record.pathname.includes('/servers/') ? envelope(null, 500) : envelope({ series: [{ day: day(1), count: 2 }] })));
  const body = await (await gateway.api('/api/analytics?days=7&status=all')).json();
  assert.deepEqual(body.counts, [0, 0, 0, 0, 0, 2, 0]);
  assert.ok(body.sources.length >= 1);
  assert.ok(body.sources.every((source) => source.counts === null));
}));

test('analytics refuses without reading Cloudflare when the request or the token is not usable', () => fixture(async (gateway) => {
  for (const query of ['', '?days=7', '?days=14&status=all', '?days=7&status=success', '?days=7abc&status=all']) {
    const invalid = await gateway.api(`/api/analytics${query}`);
    assert.equal(invalid.status, 400, query);
    assert.equal((await invalid.json()).error, 'analytics_invalid');
  }
  const posted = await gateway.api('/api/analytics?days=7&status=all', { method: 'POST' });
  assert.equal(posted.status, 405);
  delete gateway.env.ANKKA_MANAGEMENT_TOKEN;
  const tokenless = await gateway.api('/api/analytics?days=7&status=all');
  assert.equal(tokenless.status, 409);
  assert.equal((await tokenless.json()).error, 'management_credential_required');
  assert.equal(gateway.reads().length, 0);
}));

test('analytics reports a refused token and an unreadable answer without passing provider text on', () => fixture(async (gateway) => {
  gateway.answer(() => Response.json({ success: false, errors: [{ code: 10000, message: 'synthetic-private-detail' }], result: null }, { status: 403 }));
  const refused = await gateway.api('/api/analytics?days=7&status=all');
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { schemaVersion: 1, error: 'management_credential_required' });
  gateway.answer(() => envelope({ series: [{ day: day(1), count: 'many' }] }));
  const unreadable = await gateway.api('/api/analytics?days=7&status=all');
  assert.equal(unreadable.status, 502);
  assert.deepEqual(await unreadable.json(), { schemaVersion: 1, error: 'analytics_unavailable' });
}));
