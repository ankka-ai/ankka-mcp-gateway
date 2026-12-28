import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import { managedSourceHash, parseSourceSave, safeManagementSources } from '../payload/worker/index.js';
import * as v from 'valibot';

import { APPROVED_CLOUDFLARE_CONTRACT } from '../apps/installer/scripts/sign-gateway-release.mjs';
import { HttpGatewayAdminApi } from '../apps/admin/src/api.ts';
import worker, { AdminState, agentBearer, planTeamAccessChange, prepareCurrentGatewayTeardown, verifyAccess } from '../payload/worker/index.js';
import { addHistoricalInstalledSource } from './historical-source-fixture.mjs';
import {
  ACCOUNT_ID,
  BOOTSTRAP_NONCE,
  ZONE_ID,
  canonicalJson,
  cloudflareProvider,
  installReadyGateway,
  portalOnlyClaim,
  prefixedSha256,
  withProviderFetch,
} from './payload-lifecycle.mjs';

// Exercise the real Worker against synthetic Cloudflare resource state.
// Current account-token management and retained source actions share the
// receipt ownership, recovery and lifecycle invariants.
const ADMIN = 'admin@example.com';
const OWNER = 'owner@example.com';
const MEMBER = 'member@example.com';
const NEW_PERSON = 'new-person@example.com';
const TEAM_KEY = 'ankka-mcp-gateway/team-access/v1';
const UPDATES_KEY = 'ankka-mcp-gateway/runtime-updates/v1';
const TEARDOWNS_KEY = 'ankka-mcp-gateway/teardown-actions/v1';
const SOURCES_KEY = 'ankka-mcp-gateway/management-sources/v1';
const SOURCE_ACTIONS_KEY = 'ankka-mcp-gateway/source-actions/v1';
const MANAGEMENT_ORIGIN = 'https://manage.example.com';
const SYNTHETIC_GRANT = 'synthetic-legacy-installer-grant-never-store';
const API_APPS = `/client/v4/zones/${ZONE_ID}/access/apps`;
const NEW_SOURCE_URL = 'https://catalog.example.net/mcp';
const SERVICE_CLIENT = `${'c'.repeat(32)}.access`;
const OTHER_CLIENT = `${'d'.repeat(32)}.access`;

function envelope(result, status = 200) {
  return Response.json({ success: status >= 200 && status < 300, errors: [], messages: [], result }, { status });
}

// Extend the existing explicit resource fake locally: permission updates change
// only an existing policy below its existing application, never create a target.
function teamProvider() {
  let hook;
  const groups = new Map();
  let groupSerial = 0;
  let dropCreate = false;
  const groupRoot = `/client/v4/accounts/${ACCOUNT_ID}/access/groups`;
  // Workers custom domains, as the agent entrance attaches its hostname.
  const domains = new Map();
  let domainSerial = 0;
  const domainRoot = `/client/v4/accounts/${ACCOUNT_ID}/workers/domains`;
  const storeGroup = (id, body) => {
    const stored = {
      id, account_id: ACCOUNT_ID, name: body.name,
      include: structuredClone(body.include),
      exclude: structuredClone(body.exclude ?? []),
      require: structuredClone(body.require ?? []),
    };
    groups.set(id, stored);
    return stored;
  };
  const provider = cloudflareProvider({
    async onRequest(context) {
      const intercepted = await hook?.(context);
      if (intercepted instanceof Response) return intercepted;
      const { record, state } = context;
      if (record.pathname === groupRoot || record.pathname.startsWith(`${groupRoot}/`)) {
        if (record.pathname === groupRoot && record.method === 'GET') return envelope([...groups.values()]);
        if (record.pathname === groupRoot && record.method === 'POST') {
          const stored = storeGroup(`synthetic-access-group-${groupSerial += 1}`, record.body);
          if (dropCreate) {
            dropCreate = false;
            return Response.json({ success: false, errors: [], messages: [], result: null }, { status: 500 });
          }
          return envelope(stored);
        }
        const groupId = decodeURIComponent(record.pathname.slice(groupRoot.length + 1));
        if (!groupId.includes('/')) {
          if (record.method === 'GET') return groups.has(groupId) ? envelope(groups.get(groupId)) : envelope(null, 404);
          if (record.method === 'PUT') return groups.has(groupId) ? envelope(storeGroup(groupId, record.body)) : envelope(null, 404);
          if (record.method === 'DELETE') {
            if (!groups.delete(groupId)) return envelope(null, 404);
            return new Response(null, { status: 204 });
          }
        }
      }
      if (record.pathname === domainRoot) {
        if (record.method === 'GET') {
          const hostname = new URLSearchParams(record.search).get('hostname');
          return envelope([...domains.values()].filter((domain) => hostname === null || domain.hostname === hostname));
        }
        if (record.method === 'PUT') {
          const existing = [...domains.values()].find((domain) => domain.hostname === record.body.hostname);
          if (existing && existing.service !== record.body.service) {
            return Response.json({ success: false, errors: [{ code: 100117, message: 'Hostname already in use' }] }, { status: 409 });
          }
          const stored = existing ?? { id: `synthetic-domain-${domainSerial += 1}`, hostname: record.body.hostname,
            service: record.body.service, zone_id: record.body.zone_id, zone_name: 'example.com', environment: record.body.environment };
          domains.set(stored.id, stored);
          return envelope(stored);
        }
      }
      if (record.pathname.startsWith(`${domainRoot}/`)) {
        const domainId = decodeURIComponent(record.pathname.slice(domainRoot.length + 1));
        if (record.method === 'GET') return domains.has(domainId) ? envelope(domains.get(domainId)) : envelope(null, 404);
        if (record.method === 'DELETE') return domains.delete(domainId) ? envelope(null) : envelope(null, 404);
      }
      if (record.pathname === `/client/v4/accounts/${ACCOUNT_ID}/tokens/verify`) return envelope({ status: 'active' });
      if (record.method === 'POST' && record.pathname.endsWith('/access/apps')) {
        const destinations = record.body.destinations ?? [];
        const pathDomain = [record.body.domain, ...destinations.filter((entry) => entry.type === 'public').map((entry) => entry.uri)]
          .some((domain) => domain?.includes('/'));
        if ((record.body.type === 'mcp' && pathDomain) ||
            (record.body.type === 'self_hosted' && destinations.some((entry) => entry.type === 'via_mcp_server_portal'))) {
          return Response.json({ success: false, errors: [{ code: 12130, message: 'Invalid application destinations' }] }, { status: 400 });
        }
      }
      const appPath = record.pathname.startsWith(`${API_APPS}/`) ? API_APPS : `/client/v4/accounts/${ACCOUNT_ID}/access/apps`;
      if (record.method !== 'PUT' || !record.pathname.startsWith(`${appPath}/`)) return undefined;
      const [appId, segment, policyId, extra] = record.pathname.slice(appPath.length + 1).split('/');
      assert.equal(segment, 'policies');
      assert.equal(extra, undefined);
      const policies = state.policies.get(appId);
      const index = policies?.findIndex((policy) => policy.id === policyId) ?? -1;
      if (index < 0) return envelope(null, 404);
      policies[index] = { id: policyId, ...structuredClone(record.body) };
      return envelope(policies[index]);
    },
  });
  return {
    ...provider,
    groups,
    domains,
    hook(next) { hook = next; },
    dropNextGroupCreate() { dropCreate = true; },
    puts() { return provider.requests.filter(({ method }) => method === 'PUT'); },
  };
}

// One RSA key pair for the file: generating it for every fixture took about a
// third of this file's runtime. Each fixture still publishes its own key id.
let accessKeyPair;
function accessSigningKeys() {
  accessKeyPair ??= crypto.subtle.generateKey({
    name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
  }, true, ['sign', 'verify']);
  return accessKeyPair;
}

async function fixture(run, claimInput) {
  const provider = teamProvider();
  const options = { provider };
  if (claimInput) options.claimInput = claimInput;
  const gateway = await installReadyGateway(options);
  gateway.env.ANKKA_MANAGEMENT_TOKEN = 'synthetic-account-management-token-never-store';
  // Real Durable Object instances retain their operation queue. The shared
  // sequential lifecycle fixture recreates instances; retain them here so
  // concurrent API regressions exercise the actual runtime serialization.
  const namespace = gateway.env.ADMIN_STATE;
  const instances = new Map();
  // Arrival order at the management object, for tests that sequence concurrent requests.
  const adminRequests = [];
  gateway.env.ADMIN_STATE = {
    ...namespace,
    get(name) {
      if (!instances.has(name)) {
        const entry = gateway.objects.get(name);
        assert.ok(entry);
        instances.set(name, new AdminState({ storage: entry.storage }, gateway.env));
      }
      return { fetch: (request) => {
        if (name === 'v1:management') adminRequests.push(`${request.method} ${new URL(request.url).pathname}`);
        return instances.get(name).fetch(request);
      } };
    },
  };
  const keys = await accessSigningKeys();
  const jwk = await crypto.subtle.exportKey('jwk', keys.publicKey);
  const kid = `synthetic-team-regression-key-${crypto.randomUUID()}`;
  async function headers(email = ADMIN, audience = gateway.env.CF_ACCESS_AUD) {
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${encode({ alg: 'RS256', kid, typ: 'JWT' })}.${encode({
      iss: gateway.env.CF_ACCESS_ISSUER, aud: [audience],
      email, nbf: now - 1, exp: now + 300,
    })}`;
    const signed = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(unsigned));
    return {
      'cf-access-authenticated-user-email': email,
      'cf-access-jwt-assertion': `${unsigned}.${Buffer.from(signed).toString('base64url')}`,
      'content-type': 'application/json', origin: MANAGEMENT_ORIGIN,
    };
  }
  /** A service-token assertion: no email claim, no identity header, the exact client identity in `common_name`. */
  async function serviceHeaders({ clientId = SERVICE_CLIENT, aud = gateway.env.CF_ACCESS_AUD, email, identityHeader } = {}) {
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: gateway.env.CF_ACCESS_ISSUER, aud: [aud], type: 'app', common_name: clientId, sub: '', nbf: now - 1, exp: now + 300 };
    if (email !== undefined) claims.email = email;
    const unsigned = `${encode({ alg: 'RS256', kid, typ: 'JWT' })}.${encode(claims)}`;
    const signed = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(unsigned));
    const result = { 'cf-access-jwt-assertion': `${unsigned}.${Buffer.from(signed).toString('base64url')}`, 'content-type': 'application/json', origin: MANAGEMENT_ORIGIN };
    if (identityHeader !== undefined) result['cf-access-authenticated-user-email'] = identityHeader;
    return result;
  }
  async function serviceApi(path, { method = 'GET', body, token = {} } = {}) {
    const init = { method, headers: await serviceHeaders(token) };
    if (body !== undefined) init.body = canonicalJson(body);
    return worker.fetch(new Request(`${MANAGEMENT_ORIGIN}${path}`, init), gateway.env);
  }
  async function api(path, { method = 'GET', body, email = ADMIN, extraHeaders = {}, currentTeardown = false } = {}) {
    const init = {
      method, headers: { ...await headers(email), ...extraHeaders },
    };
    if (body !== undefined) init.body = canonicalJson(body);
    const request = new Request(`${MANAGEMENT_ORIGIN}${path}`, init);
    return currentTeardown ? prepareCurrentGatewayTeardown(request, gateway.env) : worker.fetch(request, gateway.env);
  }
  async function view() {
    const response = await api('/api/team');
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }
  // A draft exists only in the browser until one authenticated Save request.
  async function draft(input) { return { input }; }
  async function apply(prepared, overrides = {}, action = 'access') {
    if (prepared.input) return api('/api/team-actions', { method: 'POST', body: prepared.input });
    const { claim } = prepared;
    const input = {
      schemaVersion: 1, actionId: claim.actionId,
      actionKey: claim.actionKey, actorEmail: claim.actorEmail, accountId: claim.accountId,
      issuedAt: Date.now(), expiresAt: claim.expiresAt,
      cloudflareAccessToken: SYNTHETIC_GRANT,
    };
    if (action !== null) input.action = action;
    Object.assign(input, overrides);
    const body = canonicalJson(input);
    const signature = `sha256=${createHmac('sha256', Buffer.from(claim.actionKey, 'base64url')).update(body).digest('hex')}`;
    return worker.fetch(new Request('https://ankka-gateway-test.tenant.workers.dev/__ankka/source-action', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-ankka-source-action-signature': signature }, body,
    }), gateway.env);
  }
  async function teardown() {
    const response = await api('/api/teardown-actions', { method: 'POST', body: { schemaVersion: 1 } });
    assert.equal(response.status, 200, await response.clone().text());
    const prepared = await response.json();
    const claim = JSON.parse(Buffer.from(new URL(prepared.handoffUrl).hash.slice(1), 'base64url').toString('utf8'));
    return async (command, requestId) => {
      const input = {
        schemaVersion: 1, command, actionId: claim.actionId, actionKey: claim.actionKey,
        actorEmail: claim.actorEmail, accountId: claim.accountId, installationId: claim.installationId,
        issuedAt: Date.now(), expiresAt: claim.expiresAt,
      };
      if (requestId !== undefined) {
        input.requestId = requestId;
        input.cloudflareAccessToken = SYNTHETIC_GRANT;
      }
      const body = canonicalJson(input);
      const signature = `sha256=${createHmac('sha256', Buffer.from(claim.actionKey, 'base64url')).update(body).digest('hex')}`;
      return worker.fetch(new Request('https://ankka-gateway-test.tenant.workers.dev/__ankka/teardown-action', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-ankka-teardown-action-signature': signature }, body,
      }), gateway.env);
    };
  }
  async function currentTeardown(seed = 4) {
    const actionKey = Buffer.alloc(32, seed).toString('base64url');
    const issuedAt = Date.now();
    const input = {
      schemaVersion: 1, actionId: `action_${String.fromCharCode(65 + seed).repeat(32)}`,
      actionKeyHash: await prefixedSha256(actionKey), actorEmail: ADMIN,
      installationId: gateway.readyReceipt.installationId,
      issuedAt, expiresAt: issuedAt + 600_000,
    };
    const stub = gateway.env.ADMIN_STATE.get(gateway.env.ADMIN_STATE.idFromName('v1:management'));
    const prepared = await stub.fetch(new Request('https://admin-state.invalid/teardown-actions/prepare-current', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: canonicalJson(input),
    }));
    return {
      prepared,
      async send(command, requestId = 'F'.repeat(22), legacy = false) {
        const claim = {
          schemaVersion: 1, command, actionId: input.actionId, actionKey,
          actorEmail: ADMIN, accountId: ACCOUNT_ID, installationId: input.installationId,
          issuedAt: Date.now(), expiresAt: input.expiresAt,
        };
        if (command === 'apply') Object.assign(claim, { requestId, cloudflareAccessToken: SYNTHETIC_GRANT });
        const body = canonicalJson(claim);
        const signature = `sha256=${createHmac('sha256', Buffer.from(actionKey, 'base64url')).update(body).digest('hex')}`;
        return stub.fetch(new Request(`https://admin-state.invalid/teardown-actions/${command}${legacy ? '' : '-current'}`, {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-ankka-teardown-action-signature': signature }, body,
        }));
      },
    };
  }
  const managementStorage = gateway.objects.get('v1:management').storage;
  let sourceRequestHook;
  let networkHook;
  const network = async (request) => {
    const hooked = await networkHook?.(request);
    if (hooked instanceof Response) return hooked;
    if (request.url === `${gateway.env.CF_ACCESS_ISSUER}/cdn-cgi/access/certs`) {
      return Response.json({ keys: [{ ...jwk, kid, alg: 'RS256', use: 'sig' }] });
    }
    if (request.url.startsWith('https://catalog.example.net/.well-known/oauth-protected-resource')) {
      return new Response(null, { status: 404 });
    }
    if ([NEW_SOURCE_URL, 'https://catalog.example.net/mcp-b'].includes(request.url)) {
      await sourceRequestHook?.(request);
      const message = await request.json();
      if (message.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: message.id, result: {
        protocolVersion: '2026-07-28', capabilities: { tools: {} }, serverInfo: { name: 'Synthetic source', version: '1' },
      } });
      if (message.method === 'notifications/initialized') return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: '2.0', id: message.id, result: { tools: [{
        name: 'company_lookup', description: 'Read synthetic reference records.', inputSchema: { type: 'object' },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      }] } });
    }
    return provider.fetch(request);
  };
  return withProviderFetch(network, () => run({ ...gateway, api, serviceApi, view, draft, apply, teardown, currentTeardown,
    headers, serviceHeaders, managementStorage, adminRequests,
    onSourceRequest(hook) { sourceRequestHook = hook; },
    onNetwork(hook) { networkHook = hook; },
    reloadManagement() { instances.delete('v1:management'); },
  }));
}

function changedRequest(view) {
  return {
    schemaVersion: 1, expectedRevision: view.revision,
    members: [
      { email: ADMIN, sourceIds: [] },
      { email: OWNER, sourceIds: [] },
      { email: NEW_PERSON, sourceIds: [view.sources[0].id] },
    ],
  };
}

function app(gateway, type = 'mcp') {
  const result = [...gateway.provider.state.apps.values()].find((value) => value.type === type);
  assert.ok(result);
  return result;
}

function policy(gateway, type = 'mcp') {
  return gateway.provider.state.policies.get(app(gateway, type).id)[0];
}

function addManualPolicies(gateway) {
  const added = new Map();
  for (const [applicationId, policies] of gateway.provider.state.policies) {
    const manual = ['allow', 'non_identity', 'deny', 'bypass'].map((decision) => ({
      id: `${applicationId}-manual-${decision}`, name: policies[0].name, decision,
      include: decision === 'non_identity'
        ? [{ service_token: { token_id: 'synthetic-benchmark-service-token' } }]
        : [{ email: { email: 'external-only@example.com' } }],
      exclude: [], require: [],
    }));
    // Even a same-named rule ahead of ours must not be adopted or modified.
    policies.unshift(...manual);
    added.set(applicationId, structuredClone(manual));
  }
  return added;
}

function assertManualPoliciesUnchanged(gateway, manual, baseline) {
  for (const [applicationId, expected] of manual) {
    const ids = new Set(expected.map(({ id }) => id));
    assert.deepEqual(gateway.provider.state.policies.get(applicationId).filter(({ id }) => ids.has(id)), expected);
    assert.ok(gateway.provider.requests.slice(baseline).filter(({ method }) => method !== 'GET')
      .every(({ pathname }) => !ids.has(pathname.split('/').at(-1))));
  }
}

function assertNoMutation(provider, baseline) {
  assert.deepEqual(provider.requests.slice(baseline).filter(({ method }) => method !== 'GET'), []);
}

async function prepareNewSource(gateway, extra = {}) {
  const current = await (await gateway.api('/api/sources')).json();
  const savedResponse = await gateway.api('/api/sources', { method: 'PUT', body: {
    schemaVersion: 1, revision: current.revision,
    source: { label: 'Additional source', url: NEW_SOURCE_URL, authMode: 'none', enabledTools: ['company_lookup'], ...extra },
  } });
  assert.equal(savedResponse.status, 200, await savedResponse.clone().text());
  const sources = await savedResponse.json();
  assert.equal(sources.installationEnabled, true);
  const source = sources.sources.find((candidate) => candidate.url === (extra.url ?? NEW_SOURCE_URL));
  return { source, sources, ...await authorizeNewSource(gateway, source.id, sources.revision) };
}

// Build a retained pre-upgrade action to keep exercising the existing relay,
// journal, cancellation and lifecycle recovery paths independently of new setup.
async function authorizeNewSource(gateway, sourceId, revision, renewActionId = null) {
  const source = gateway.managementStorage.snapshot(SOURCES_KEY).sources.find((item) => item.id === sourceId);
  const claim = { actionId: renewActionId ?? `action_${Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString('base64url')}`,
    actionKey: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url'), actorEmail: ADMIN, accountId: ACCOUNT_ID, expiresAt: Date.now() + 600_000 };
  const response = await gateway.env.ADMIN_STATE.get('v1:management').fetch(new Request(`https://admin-state.invalid/source-actions${renewActionId ? `/${renewActionId}/renew` : ''}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: canonicalJson({ schemaVersion: 1,
      actionId: claim.actionId, sourceId, sourceRevision: revision, actorEmail: ADMIN,
      issuedAt: claim.expiresAt - 600_000, expiresAt: claim.expiresAt,
      actionKeyHash: await prefixedSha256(claim.actionKey), sourceHash: await managedSourceHash(source),
    }),
  }));
  assert.equal(response.status, 200, await response.clone().text());
  return { claim };
}

// A previously issued, unexpired source-installation handoff can survive a
// runtime upgrade. Model that historical journal directly without enabling a
// current preparation route or altering any original resource/receipt authority.
async function historicalPreparedSource(gateway, status = 'authorization_required') {
  const current = gateway.managementStorage.snapshot(SOURCES_KEY);
  const source = { id: 'source-4444444444444444', label: 'Additional source', url: NEW_SOURCE_URL,
    authMode: 'none', onBehalfOfUser: false, enabledTools: ['company_lookup'], status: 'draft' };
  const sources = { ...current, revision: current.revision + 1, sources: [...current.sources, source] };
  const claim = { actionId: `action_${'L'.repeat(32)}`, actionKey: BOOTSTRAP_NONCE,
    actorEmail: ADMIN, accountId: ACCOUNT_ID, expiresAt: Date.now() + 600_000 };
  const action = { schemaVersion: 1, actionId: claim.actionId, sourceId: source.id,
    sourceRevision: sources.revision, actorEmail: ADMIN, issuedAt: Date.now(), expiresAt: claim.expiresAt,
    actionKeyHash: await prefixedSha256(claim.actionKey), sourceHash: await prefixedSha256({
      id: source.id, label: source.label, url: source.url, authMode: source.authMode,
      onBehalfOfUser: source.onBehalfOfUser, enabledTools: source.enabledTools,
    }), status: 'authorization_required', resources: [], pending: status === 'recovery_required'
      ? { kind: 'mcp_server', phase: 'send_armed', provider: null } : null,
    portalUpdate: null, failureCode: status === 'recovery_required' ? 'source_action_recovery_required' : null };
  await gateway.managementStorage.put(SOURCES_KEY, sources);
  if (status !== null) {
    await gateway.managementStorage.put(SOURCE_ACTIONS_KEY, { schemaVersion: 1, revision: 2, actions: [action] });
  }
  return { source, sources, claim, action };
}

// Reconstruct a v16 retained proposal with its original exact planner hash.
// This models stored migration state, not an available preparation endpoint.
async function historicalPreparedTeam(gateway, input) {
  const view = await gateway.view();
  const sources = gateway.managementStorage.snapshot(SOURCES_KEY);
  const control = gateway.managementStorage.snapshot('ankka-mcp-gateway/management-control/v1');
  const target = (applicationId, policyId) => ({ applicationId, policyId,
    policyName: gateway.provider.state.policies.get(applicationId).find(({ id }) => id === policyId).name });
  const portal = policy(gateway, 'mcp_portal');
  const plan = planTeamAccessChange(input, {
    revision: view.revision, adminEmails: view.adminEmails, currentMembers: view.members,
    sources: view.sources.map(({ status, agentAccess: _agentAccess, agentToolPrefix: _prefix, ...source }) => ({ ...source, installed: status === 'installed' })),
    portalTarget: target(app(gateway, 'mcp_portal').id, portal.id),
    sourceTargets: control.sourceOwnership.map(({ sourceId, resources }) => ({ sourceId,
      ...target(resources[2].provider.parentId, resources[2].provider.id) })),
  });
  const claim = { actionId: `action_${'K'.repeat(32)}`, actionKey: BOOTSTRAP_NONCE,
    actorEmail: ADMIN, accountId: ACCOUNT_ID, expiresAt: Date.now() + 600_000 };
  const action = { schemaVersion: 1, actionId: claim.actionId, actorEmail: ADMIN,
    issuedAt: Date.now(), expiresAt: claim.expiresAt, actionKeyHash: await prefixedSha256(claim.actionKey),
    status: 'authorization_required', failureCode: null,
    request: { ...input, members: plan.nextState.members }, sourceRevision: sources.revision,
    planHash: await prefixedSha256({ plan, sourceRevision: sources.revision }), journal: [] };
  await gateway.managementStorage.put(TEAM_KEY, { ...gateway.managementStorage.snapshot(TEAM_KEY), pendingAction: action });
  return { claim, authorization: { actionId: action.actionId } };
}

async function runtimeAction(gateway, { operation = 'rollback', release = 'gateway-v0.0.9' } = {}) {
  const to = { release, artifactSha256: `sha256:${'8'.repeat(64)}`, versionId: '00000000-0000-4000-8000-000000000008' };
  await gateway.managementStorage.put(UPDATES_KEY, {
    schemaVersion: 1, revision: 1, actions: [],
    current: { release: gateway.env.ANKKA_GATEWAY_RELEASE,
      artifactSha256: gateway.env.ANKKA_GATEWAY_RELEASE_SHA256,
      versionId: '00000000-0000-4000-8000-000000000009' },
    previous: to,
  });
  const issuedAt = Date.now();
  const expiresAt = issuedAt + 600_000;
  const actionId = `action_${'R'.repeat(32)}`;
  const stub = gateway.env.ADMIN_STATE.get('v1:management');
  const prepare = () => stub.fetch(new Request('https://admin-state.invalid/runtime-updates', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: canonicalJson({ actionId, actionKeyHash, actorEmail: ADMIN, issuedAt, expiresAt, operation, to }),
  }));
  const actionKeyHash = await prefixedSha256(BOOTSTRAP_NONCE);
  const begin = () => {
    const body = canonicalJson({ schemaVersion: 1, command: 'begin', actionId, actionKey: BOOTSTRAP_NONCE,
      issuedAt: Date.now(), expiresAt, operation });
    const signature = `sha256=${createHmac('sha256', Buffer.from(BOOTSTRAP_NONCE, 'base64url')).update(body).digest('hex')}`;
    return stub.fetch(new Request('https://admin-state.invalid/runtime-updates/control', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-ankka-runtime-action-signature': signature }, body,
    }));
  };
  return { prepare, begin };
}

test('Team API requires matching administrator identity, same origin, exact schema and current revision', async () => fixture(async (gateway) => {
  const { api, env, provider } = gateway;
  const initial = await gateway.view();
  const input = changedRequest(initial);
  const baseline = provider.requests.length;
  const anonymous = await worker.fetch(new Request(`${MANAGEMENT_ORIGIN}/api/team-actions`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: MANAGEMENT_ORIGIN }, body: canonicalJson(input),
  }), env);
  assert.equal(anonymous.status, 401);
  assert.equal((await api('/api/team-actions', { method: 'POST', body: input, email: MEMBER })).status, 401);
  assert.equal((await api('/api/team-actions', {
    method: 'POST', body: input, extraHeaders: { 'cf-access-authenticated-user-email': OWNER },
  })).status, 401);
  assert.equal((await api('/api/team-actions', {
    method: 'POST', body: input, extraHeaders: { origin: 'https://foreign.example.com' },
  })).status, 403);
  for (const malformed of [
    { ...input, expectedRevision: initial.revision + 1 },
    { ...input, members: input.members.filter(({ email }) => email !== OWNER) },
    { ...input, members: [...input.members, { email: ' ADMIN@EXAMPLE.COM ', sourceIds: [] }] },
    { ...input, members: [{ email: ADMIN, sourceIds: ['uninstalled-source'] }, { email: OWNER, sourceIds: [] }] },
    { ...input, members: input.members.map((member) => ({ ...member, role: 'admin' })) },
    { ...input, cloudflareAccessToken: SYNTHETIC_GRANT },
  ]) {
    const response = await api('/api/team-actions', { method: 'POST', body: malformed });
    assert.ok([400, 409].includes(response.status), await response.clone().text());
    assert.doesNotMatch(await response.text(), /new-person@example\.com|synthetic-team-action-grant/u);
  }
  delete env.ANKKA_MANAGEMENT_TOKEN;
  const valid = await api('/api/team-actions', { method: 'POST', body: input });
  assert.equal(valid.status, 409);
  assert.deepEqual(await valid.json(), { schemaVersion: 1, error: 'team_action_conflict' });
  assertNoMutation(provider, baseline);
}));

test('missing management credential leaves Team read-only without provider writes', async () => fixture(async (gateway) => {
  delete gateway.env.ANKKA_MANAGEMENT_TOKEN;
  const view = await gateway.view();
  const before = canonicalJson(gateway.managementStorage.snapshot(TEAM_KEY));
  assert.equal(view.editingEnabled, false);
  assert.equal(view.editingDisabledReason, 'management_credential_missing');
  assert.equal(view.managementCredentialConfigured, false);
  assert.equal(Object.hasOwn(gateway.env, 'ANKKA_TEAM_MANAGEMENT_TOKEN'), false);
  const baseline = gateway.provider.requests.length;
  const response = await gateway.api('/api/team-actions', {
    method: 'POST',
    body: changedRequest(view),
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { schemaVersion: 1, error: 'team_action_conflict' });
  assertNoMutation(gateway.provider, baseline);
  assert.equal(canonicalJson(gateway.managementStorage.snapshot(TEAM_KEY)), before);
}));

test('all legacy Team relays are retired, including valid and altered signed grants', async () => fixture(async (gateway) => {
  const prepared = await historicalPreparedTeam(gateway, changedRequest(await gateway.view()));
  const baseline = gateway.provider.requests.length;
  for (const override of [
    {}, { accountId: '9'.repeat(32) }, { actorEmail: MEMBER }, { actionKey: 'A'.repeat(43) },
    { action: 'install' }, { members: [{ email: NEW_PERSON, sourceIds: [] }] },
  ]) {
    const response = await gateway.apply(prepared, override);
    assert.ok(response.status >= 400, await response.clone().text());
  }
  assertNoMutation(gateway.provider, baseline);
}));

test('pristine legacy teardown keeps its existing exact receipt-backed path', async () => fixture(async (gateway) => {
  const send = await gateway.teardown();
  const proof = await send('prove');
  assert.equal(proof.status, 200, await proof.clone().text());
  const authority = await proof.json();
  assert.equal(canonicalJson(authority.authority.root.receipt), canonicalJson(gateway.readyReceipt));
  const removed = await send('apply', 'T'.repeat(22));
  assert.equal(removed.status, 200, await removed.clone().text());
  assert.equal(gateway.provider.liveResourceCount(), 0);
}));

test('historical day-two ownership cannot alias another source application or policy parent during teardown', async () => fixture(async (gateway) => {
  await addHistoricalInstalledSource(gateway);
  await addHistoricalInstalledSource(gateway, { label: 'Other historical source', url: 'https://other.example.net/mcp' });
  const key = 'ankka-mcp-gateway/management-control/v1';
  const originalReceipt = canonicalJson(gateway.storage.snapshot());
  const control = gateway.managementStorage.snapshot(key);
  const [first, second] = control.sourceOwnership.slice(-2);
  second.resources[1].provider.id = first.resources[1].provider.id;
  second.resources[2].provider.parentId = first.resources[1].provider.id;
  await gateway.managementStorage.put(key, control);
  const baseline = gateway.provider.requests.length;
  const response = await gateway.api('/api/teardown-actions', { method: 'POST', body: { schemaVersion: 1 } });
  assert.equal(response.status, 409);
  assertNoMutation(gateway.provider, baseline);
  assert.equal(gateway.provider.deletes().length, 0);
  assert.equal(canonicalJson(gateway.storage.snapshot()), originalReceipt);
}));

test('historical day-two policy drift blocks every teardown deletion in the primary runtime', async () => fixture(async (gateway) => {
  const added = await addHistoricalInstalledSource(gateway);
  const send = await gateway.teardown();
  added.policy.include = [{ email: { email: 'unowned@example.com' } }];
  const proof = await send('prove');
  assert.equal(proof.status, 200, await proof.clone().text());
  const baseline = gateway.provider.requests.length;
  const result = await send('apply', 'Q'.repeat(22));
  assert.equal(result.status, 409);
  assertNoMutation(gateway.provider, baseline);
  assert.equal(gateway.provider.deletes().length, 0);
  assert.equal(gateway.provider.liveResourceCount(), 10);
}));

for (const drift of ['root Portal application alias', 'desired hash mismatch']) {
  test(`historical day-two ${drift} invalidates previously prepared primary teardown authority`, async () => fixture(async (gateway) => {
    const added = await addHistoricalInstalledSource(gateway);
    const send = await gateway.teardown();
    const valid = await send('prove');
    assert.equal(valid.status, 200, await valid.clone().text());
    const key = 'ankka-mcp-gateway/management-control/v1';
    const control = gateway.managementStorage.snapshot(key);
    const owned = control.sourceOwnership.find(({ sourceId }) => sourceId === added.source.id);
    if (drift === 'root Portal application alias') {
      const portalApplicationId = app(gateway, 'mcp_portal').id;
      owned.resources[1].provider.id = portalApplicationId;
      owned.resources[2].provider.parentId = portalApplicationId;
    } else {
      owned.resources[0].desiredHash = `sha256:${'0'.repeat(64)}`;
    }
    await gateway.managementStorage.put(key, control);
    const baseline = gateway.provider.requests.length;
    const proof = await send('prove');
    assert.equal(proof.status, 409);
    const result = await send('apply', 'Q'.repeat(22));
    assert.equal(result.status, 409);
    assertNoMutation(gateway.provider, baseline);
    assert.equal(gateway.provider.deletes().length, 0);
    assert.equal(gateway.provider.liveResourceCount(), 10);
  }));
}

test('pristine historical two-source additions retain exact primary-runtime teardown order without native Team state', async () => fixture(async (gateway) => {
  const first = await addHistoricalInstalledSource(gateway);
  const second = await addHistoricalInstalledSource(gateway, {
    label: 'Historical shared OAuth source', url: 'https://other.example.net/mcp', authMode: 'oauth',
  });
  assert.equal(gateway.managementStorage.snapshot(TEAM_KEY), undefined);
  assert.equal(gateway.provider.liveResourceCount(), 13);
  const send = await gateway.teardown();
  const proof = await send('prove');
  assert.equal(proof.status, 200, await proof.clone().text());
  const response = await send('apply', 'Q'.repeat(22));
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).removedResourceCount, 13);
  assert.equal(gateway.provider.liveResourceCount(), 0);
  const expectedExtraIds = [first, second].sort((left, right) => right.source.id.localeCompare(left.source.id))
    .flatMap(({ resources }) => [...resources].reverse().map(({ provider }) => provider.id));
  assert.deepEqual(gateway.provider.deletes().slice(0, 6).map(({ pathname }) => pathname.split('/').at(-1)), expectedExtraIds);
}));

// New source provisioning has a distinct empty initial audience. It must not
// inherit the original receipt audience or change existing saved assignments.
for (const mode of ['member', 'team']) {
  test(`all MCPs ${mode} consent automatically grants a newly installed source and survives a live read`, async () => fixture(async (gateway) => {
    const before = await gateway.view();
    const request = { schemaVersion: 1, expectedRevision: before.revision,
      members: before.members.map(member => mode === 'member' && member.email === ADMIN ? { ...member, allSources: true } : member),
      teams: mode === 'team' ? [{ id: 'team-1111111111111111', name: 'All connectors', memberEmails: [NEW_PERSON], sourceIds: [], allSources: true }] : [],
    };
    const saved = await gateway.api('/api/team-actions', { method: 'POST', body: request });
    assert.equal(saved.status, 200, await saved.clone().text());
    const prepared = await prepareNewSource(gateway);
    const applied = await gateway.apply(prepared, {}, null);
    assert.equal(applied.status, 200, await applied.clone().text());
    const after = await gateway.view();
    const consent = mode === 'member' ? after.members.find(member => member.email === ADMIN) : after.teams[0];
    assert.equal(consent.allSources, true);
    assert.ok(consent.sourceIds.includes(prepared.source.id));
    const sourcePolicy = sourceAccessPolicy(gateway, prepared.source.id);
    assert.equal(sourcePolicy.decision, 'allow');
    if (mode === 'member') assert.ok(sourcePolicy.include.some(rule => rule.email?.email === ADMIN));
    else assert.ok(ruleGroups(sourcePolicy).includes([...gateway.provider.groups.values()][0].id));
    assert.deepEqual(after.sources.find(source => source.id === prepared.source.id).enabledTools, ['company_lookup']);
    const selected = { ...consent };
    delete selected.allSources;
    const disabled = await gateway.api('/api/team-actions', { method: 'POST', body: { schemaVersion: 1, expectedRevision: after.revision,
      members: mode === 'member' ? after.members.map(member => member.email === ADMIN ? selected : member) : after.members,
      teams: mode === 'team' ? [selected] : after.teams,
    } });
    assert.equal(disabled.status, 200, await disabled.clone().text());
    const final = await gateway.view();
    assert.equal((mode === 'member' ? final.members.find(member => member.email === ADMIN) : final.teams[0]).allSources, undefined);
    const later = await prepareNewSource(gateway, { url: 'https://catalog.example.net/mcp-b' });
    const laterApplied = await gateway.apply(later, {}, null);
    assert.equal(laterApplied.status, 200, await laterApplied.clone().text());
    assert.equal(sourceAccessPolicy(gateway, later.source.id).decision, 'deny');
  }));
}

test('all MCPs consent covers a new native connector but does not grant dashboard administration', async () => fixture(async (gateway) => {
  const before = await gateway.view();
  const saved = await gateway.api('/api/team-actions', { method: 'POST', body: { schemaVersion: 1, expectedRevision: before.revision,
    members: before.members, teams: [{ id: 'team-1111111111111111', name: 'All connectors', memberEmails: [MEMBER], sourceIds: [], allSources: true }],
  } });
  assert.equal(saved.status, 200, await saved.clone().text());
  const { source } = await installManagementSource(gateway);
  const after = await gateway.view();
  assert.ok(after.teams[0].sourceIds.includes(source.id));
  assert.equal(after.teams[0].allSources, true);
  const call = await managementRpc(gateway, 'tools/call', { name: 'get_gateway_status', arguments: {} }, { email: MEMBER });
  assert.equal(call.response.status, 200);
  assert.notEqual(after.members.find(member => member.email === MEMBER)?.dashboardAccess, true);
}));

test('all MCPs mode pins the runtime even when current policy selections do not change', async () => fixture(async (gateway) => {
  const before = await gateway.view();
  const saved = await gateway.api('/api/team-actions', { method: 'POST', body: { schemaVersion: 1, expectedRevision: before.revision,
    members: before.members.map(member => member.email === ADMIN ? { ...member, allSources: true } : member),
  } });
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal(gateway.managementStorage.snapshot(TEAM_KEY).minimumRuntimeRelease, gateway.env.ANKKA_GATEWAY_RELEASE);
}));

test('all MCPs source policy update resumes after a committed write loses its response', async () => fixture(async (gateway) => {
  const before = await gateway.view();
  const saved = await gateway.api('/api/team-actions', { method: 'POST', body: { schemaVersion: 1, expectedRevision: before.revision,
    members: before.members.map(member => ({ ...member, allSources: member.email === ADMIN })),
  } });
  assert.equal(saved.status, 200, await saved.clone().text());
  const prepared = await prepareNewSource(gateway);
  let dropped = false;
  gateway.provider.hook(async ({ record, state }) => {
    if (!dropped && record.method === 'PUT' && record.pathname.includes('/policies/')) {
      dropped = true;
      const [appId, , policyId] = record.pathname.split('/access/apps/')[1].split('/');
      const policies = state.policies.get(appId);
      const index = policies.findIndex(policy => policy.id === policyId);
      policies[index] = { ...record.body, id: policyId };
      return new Response('Synthetic lost response', { status: 503 });
    }
  });
  const first = await gateway.apply(prepared, {}, null);
  assert.equal(first.status, 409, await first.clone().text());
  gateway.provider.hook(null);
  await expireSourceAction(gateway, prepared.claim.actionId);
  const resumed = await gateway.api(`/api/source-actions/${prepared.claim.actionId}/renew`, { method: 'POST', body: {
    schemaVersion: 1, revision: prepared.sources.revision, sourceId: prepared.source.id,
  } });
  assert.equal(resumed.status, 200, await resumed.clone().text());
  const after = await gateway.view();
  assert.ok(after.members.find(member => member.email === ADMIN).sourceIds.includes(prepared.source.id));
}));

for (const initialState of ['before first Team view', 'after Team view']) {
  test(`new source starts denied ${initialState} without changing existing grants or receipts`, async () => fixture(async (gateway) => {
    assert.equal(gateway.managementStorage.snapshot(TEAM_KEY), undefined);
    if (initialState !== 'before first Team view') await gateway.view();
    const publicSources = await (await gateway.api('/api/sources')).json();
    assert.equal(publicSources.installationEnabled, true);
    assert.equal(Object.hasOwn(gateway.managementStorage.snapshot(SOURCES_KEY), 'installationEnabled'), false);
    const originalPolicies = new Map([...gateway.provider.state.policies].map(([id, policies]) => [id, canonicalJson(policies)]));
    const originalMappings = structuredClone(gateway.provider.state.portal.servers);
    const originalReceipt = canonicalJson(gateway.storage.snapshot());
    const originalTeam = gateway.managementStorage.snapshot(TEAM_KEY);
    const baseline = gateway.provider.requests.length;
    const prepared = await prepareNewSource(gateway);
    assertNoMutation(gateway.provider, baseline);
    assert.deepEqual(gateway.managementStorage.snapshot(TEAM_KEY), originalTeam, 'draft and review do not arm a floor');
    const applied = await gateway.apply(prepared, {}, null);
    assert.equal(applied.status, 200, await applied.clone().text());
    const team = await gateway.view();
    assert.equal(team.sources.find((source) => source.id === prepared.source.id).status, 'installed');
    assert.equal(team.members.some((member) => member.sourceIds.includes(prepared.source.id)), false);
    if (originalTeam) {
      assert.deepEqual(team.members, originalTeam.members);
      assert.equal(team.revision, originalTeam.revision);
    }
    const ownership = gateway.managementStorage.snapshot('ankka-mcp-gateway/management-control/v1')
      .sourceOwnership.find((entry) => entry.sourceId === prepared.source.id);
    const newPolicy = gateway.provider.state.policies.get(ownership.resources[1].provider.id);
    assert.equal(newPolicy.length, 1);
    assert.deepEqual(newPolicy[0].include, [{ everyone: {} }]);
    assert.equal(newPolicy[0].decision, 'deny');
    assert.equal(ownership.resources[2].identityHash, await prefixedSha256({ emails: [] }));
    const retainedTeam = gateway.managementStorage.snapshot(TEAM_KEY);
    assert.equal(retainedTeam.teardownDisabled, true);
    assert.equal(retainedTeam.minimumRuntimeRelease, gateway.env.ANKKA_GATEWAY_RELEASE);
    for (const [id, policies] of originalPolicies) assert.equal(canonicalJson(gateway.provider.state.policies.get(id)), policies);
    assert.deepEqual(gateway.provider.state.portal.servers.filter((mapping) => mapping.server_id !== ownership.resources[0].provider.id), originalMappings);
    assert.equal(canonicalJson(gateway.storage.snapshot()), originalReceipt);
    assert.equal(gateway.provider.liveResourceCount(), 10);
    const next = { schemaVersion: 1, expectedRevision: team.revision,
      members: team.members.map((member) => member.email === ADMIN
        ? { ...member, sourceIds: [...member.sourceIds, prepared.source.id] } : member) };
    delete gateway.env.ANKKA_MANAGEMENT_TOKEN;
    const denied = await gateway.api('/api/team-actions', { method: 'POST', body: next });
    assert.equal(denied.status, 409);
    assert.deepEqual(await denied.json(), { schemaVersion: 1, error: 'team_action_conflict' });
    assert.deepEqual(gateway.provider.state.policies.get(ownership.resources[1].provider.id)[0].include,
      [{ everyone: {} }]);
  }));
}

for (const status of ['authorization_required', 'recovery_required']) {
  test(`a legacy ${status} source handoff cannot resume an old Allow policy`, async () => fixture(async (gateway) => {
    const originalReceipt = canonicalJson(gateway.storage.snapshot());
    const prepared = await historicalPreparedSource(gateway, status);
    const originalPolicies = canonicalJson([...gateway.provider.state.policies]);
    const originalMappings = canonicalJson(gateway.provider.state.portal.servers);
    const baseline = gateway.provider.requests.length;
    const storageWrites = gateway.managementStorage.writes.length;
    const originalActions = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY);
    const originalSources = gateway.managementStorage.snapshot(SOURCES_KEY);
    const renewal = await gateway.api('/api/source-actions', { method: 'POST', body: {
      schemaVersion: 1, revision: prepared.sources.revision, sourceId: prepared.source.id,
    } });
    assert.equal(renewal.status, 409);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await gateway.apply(prepared, {}, null);
      assert.equal(response.status, 409);
      assert.equal((await response.json()).error, 'source_action_legacy_policy');
    }
    const wrongKey = await gateway.apply({ ...prepared, claim: { ...prepared.claim, actionKey: 'Z'.repeat(43) } }, {}, null);
    assert.equal(wrongKey.status, 400);
    assert.deepEqual(gateway.provider.requests.slice(baseline).map(({ pathname }) => pathname), [`/client/v4/accounts/${ACCOUNT_ID}/tokens/verify`]);
    assert.equal(gateway.managementStorage.writes.length, storageWrites);
    assert.deepEqual(gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY), originalActions);
    assert.deepEqual(gateway.managementStorage.snapshot(SOURCES_KEY), originalSources);
    assert.equal(canonicalJson([...gateway.provider.state.policies]), originalPolicies);
    assert.equal(canonicalJson(gateway.provider.state.portal.servers), originalMappings);
    assert.equal(canonicalJson(gateway.storage.snapshot()), originalReceipt);
    assert.equal(Object.hasOwn(gateway.env, 'ANKKA_TEAM_MANAGEMENT_TOKEN'), false);
  }));
}

test('source installation preserves administrator and same-origin authorization', async () => fixture(async (gateway) => {
  const baseline = gateway.provider.requests.length;
  const sources = await (await gateway.api('/api/sources')).json();
  for (const path of ['/api/sources', '/api/source-actions']) {
    const method = path === '/api/sources' ? 'PUT' : 'POST';
    const body = { schemaVersion: 1, revision: sources.revision };
    const anonymous = await worker.fetch(new Request(`${MANAGEMENT_ORIGIN}${path}`, {
      method, headers: { 'content-type': 'application/json', origin: MANAGEMENT_ORIGIN }, body: canonicalJson(body),
    }), gateway.env);
    assert.equal(anonymous.status, 401);
    assert.equal((await gateway.api(path, { method, body, email: MEMBER })).status, 401);
    assert.equal((await gateway.api(path, { method, body, extraHeaders: { origin: 'https://other.example.com' } })).status, 403);
  }
  assert.equal(gateway.provider.requests.length, baseline);
}));

test('slow consent is discoverable after reload and repeated Apply points to the same source action', async () => fixture(async (gateway) => {
  const prepared = await prepareNewSource(gateway);
  const retained = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY);
  const baseline = gateway.provider.requests.length;
  let sourceRequests = 0;
  gateway.onSourceRequest(() => { sourceRequests += 1; });
  const pointer = { kind: 'source', actionId: prepared.claim.actionId, sourceId: prepared.source.id };
  for (let tab = 0; tab < 2; tab += 1) {
    gateway.reloadManagement();
    const response = await gateway.api('/api/source-actions');
    assert.equal(response.status, 200);
    const snapshot = await response.json();
    assert.deepEqual(snapshot.blockingAction, pointer);
    assert.equal(snapshot.actions.length, 1);
    const action = snapshot.actions[0];
    assert.equal(action.state, 'authorization_required');
    assert.equal(action.canCancel, true);
    assert.equal(action.issuedAt, new Date(retained.actions[0].issuedAt).toISOString());
    assert.equal(action.expiresAt, new Date(prepared.claim.expiresAt).toISOString());
    assert.doesNotMatch(canonicalJson(snapshot), /actionKey|actorEmail|accountId|provider|resources|sourceHash|cloudflareAccessToken|handoffUrl|catalog\.example/iu);
    const duplicate = await gateway.api('/api/source-actions', { method: 'POST', body: {
      schemaVersion: 1, revision: prepared.sources.revision, sourceId: prepared.source.id,
    } });
    assert.equal(duplicate.status, 409);
    assert.deepEqual(await duplicate.json(), { schemaVersion: 1, error: 'source_action_conflict',
      reason: 'source_pending', action: pointer });
  }
  assert.deepEqual(gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY), retained);
  assert.equal(sourceRequests, 0, 'duplicate preparation stops before remote discovery');
  assertNoMutation(gateway.provider, baseline);
  const otherAdmin = await (await gateway.api('/api/source-actions', { email: OWNER })).json();
  assert.equal(otherAdmin.actions[0].canCancel, false);
  assert.equal((await gateway.api(`/api/source-actions/${prepared.claim.actionId}`, { method: 'DELETE', email: OWNER })).status, 409);
  assert.equal((await gateway.api('/api/source-actions', { email: MEMBER })).status, 401);
  assert.equal((await worker.fetch(new Request(`${MANAGEMENT_ORIGIN}/api/source-actions`), gateway.env)).status, 401);
  assert.equal((await gateway.api('/api/source-actions', {
    extraHeaders: { 'cf-access-authenticated-user-email': OWNER },
  })).status, 401);
  assert.equal((await gateway.api(`/api/source-actions/${prepared.claim.actionId}`, {
    method: 'DELETE', extraHeaders: { origin: 'https://other.example.com' },
  })).status, 403);
  assert.equal((await gateway.api(`/api/source-actions/${prepared.claim.actionId}`, { method: 'DELETE' })).status, 200);
  assert.equal((await gateway.apply(prepared, {}, null)).status, 400, 'cancellation wins before execution claims');
  assertNoMutation(gateway.provider, baseline);
}));

test('an expired proven-unstarted source action requires owner cancellation before a fresh authorization', async () => fixture(async (gateway) => {
  const prepared = await prepareNewSource(gateway);
  const saved = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY);
  const now = Date.now();
  await gateway.managementStorage.put(SOURCE_ACTIONS_KEY, { ...saved,
    actions: saved.actions.map((action) => ({ ...action, issuedAt: now - 700_000, expiresAt: now - 100_000 })) });
  const snapshot = await (await gateway.api('/api/source-actions')).json();
  assert.equal(snapshot.actions[0].state, 'authorization_expired');
  assert.equal(snapshot.actions[0].canCancel, true);
  assert.equal(snapshot.blockingAction.actionId, prepared.claim.actionId);
  const repeat = await gateway.api('/api/source-actions', { method: 'POST', body: {
    schemaVersion: 1, revision: prepared.sources.revision, sourceId: prepared.source.id,
  } });
  assert.equal(repeat.status, 409);
  assert.equal((await repeat.json()).reason, 'source_pending');
  const cancelled = await gateway.api(`/api/source-actions/${prepared.claim.actionId}`, { method: 'DELETE' });
  assert.equal(cancelled.status, 200);
  assert.equal((await cancelled.json()).status, 'failed');
  assert.equal((await (await gateway.api('/api/source-actions')).json()).blockingAction, null);
  const next = await authorizeNewSource(gateway, prepared.source.id, prepared.sources.revision);
  assert.notEqual(next.claim.actionId, prepared.claim.actionId);
  const baseline = gateway.provider.requests.length;
  assert.equal((await gateway.apply(prepared, {}, null)).status, 400, 'old callback cannot execute after cancellation');
  assertNoMutation(gateway.provider, baseline);
}));

test('expired armed, partial, failed-with-evidence and unknown execution states remain protected', async () => fixture(async (gateway) => {
  const prepared = await prepareNewSource(gateway);
  assert.equal((await gateway.apply(prepared, {}, null)).status, 200);
  const saved = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY);
  const complete = saved.actions[0];
  const now = Date.now();
  const expired = { ...complete, issuedAt: now - 700_000, expiresAt: now - 100_000,
    resources: [], pending: null, portalUpdate: null };
  const cases = [
    { ...expired, status: 'authorization_required', pending: { kind: 'mcp_server', phase: 'send_armed', provider: null } },
    { ...expired, status: 'failed', pending: { kind: 'mcp_server', phase: 'submitted', provider: complete.resources[0].provider } },
    { ...expired, status: 'recovery_required', resources: complete.resources.slice(0, 1) },
    { ...expired, status: 'applying' },
    { ...expired, status: 'applying', resources: complete.resources,
      portalUpdate: { phase: 'submitted', desiredHash: `sha256:${'8'.repeat(64)}` } },
  ];
  for (const action of cases) {
    const retained = { ...saved, actions: [action] };
    await gateway.managementStorage.put(SOURCE_ACTIONS_KEY, retained);
    const before = gateway.managementStorage.writes.length;
    const baseline = gateway.provider.requests.length;
    const snapshot = await (await gateway.api('/api/source-actions')).json();
    assert.equal(snapshot.actions[0].state, 'recovery_required');
    assert.equal(snapshot.actions[0].canCancel, false);
    assert.equal(snapshot.blockingAction.actionId, action.actionId);
    for (const [path, options] of [
      [`/api/source-actions/${action.actionId}`, { method: 'DELETE' }],
      ['/api/source-actions', { method: 'POST', body: {
        schemaVersion: 1, revision: prepared.sources.revision, sourceId: prepared.source.id,
      } }],
    ]) {
      const response = await gateway.api(path, options);
      assert.equal(response.status, 409);
      assert.equal((await response.json()).reason, 'recovery_required');
    }
    assert.deepEqual(gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY), retained);
    assert.equal(gateway.managementStorage.writes.length, before);
    assertNoMutation(gateway.provider, baseline);
  }
}));

test('source execution claims before remote discovery, stays observable and wins a cancellation race safely', async () => fixture(async (gateway) => {
  const prepared = await prepareNewSource(gateway);
  let release;
  let entered;
  const held = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { entered = resolve; });
  gateway.onSourceRequest(async () => { entered(); await held; });
  const execution = gateway.apply(prepared, {}, null);
  await started;
  try {
    const snapshot = await (await gateway.api('/api/source-actions')).json();
    assert.equal(snapshot.actions[0].state, 'applying');
    assert.equal(snapshot.actions[0].canCancel, false);
    assert.equal((await gateway.api('/api/status')).status, 200);
    const during = await (await gateway.api('/api/sources')).json();
    assert.equal(during.sources.find((source) => source.id === prepared.source.id).status, 'draft');
    assert.equal((await (await gateway.api(`/api/source-actions/${prepared.claim.actionId}`)).json()).status, 'applying');
    const duplicate = await gateway.api('/api/source-actions', { method: 'POST', body: {
      schemaVersion: 1, revision: prepared.sources.revision, sourceId: prepared.source.id,
    } });
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).reason, 'source_pending');
    const cancellation = gateway.api(`/api/source-actions/${prepared.claim.actionId}`, { method: 'DELETE' });
    release();
    assert.equal((await execution).status, 200);
    assert.equal((await cancellation).status, 409);
    const completed = await (await gateway.api('/api/source-actions')).json();
    assert.equal(completed.actions[0].state, 'succeeded');
    assert.equal(completed.actions[0].canCancel, false);
    assert.equal(completed.blockingAction, null);
    const sources = await (await gateway.api('/api/sources')).json();
    assert.equal(sources.sources.find((source) => source.id === prepared.source.id).status, 'installed');
    assert.doesNotMatch(canonicalJson(gateway.managementStorage.writes), /synthetic-legacy-installer-grant-never-store|cloudflareAccessToken/iu);
  } finally { release(); }
}));

test('a stale source draft revision has its own conflict and creates no authorization', async () => fixture(async (gateway) => {
  const prepared = await prepareNewSource(gateway);
  assert.equal((await gateway.api(`/api/source-actions/${prepared.claim.actionId}`, { method: 'DELETE' })).status, 200);
  const saved = await gateway.api('/api/sources', { method: 'PUT', body: {
    schemaVersion: 1, revision: prepared.sources.revision,
    source: { label: 'Updated source label', url: NEW_SOURCE_URL, authMode: 'none', enabledTools: ['company_lookup'] },
  } });
  assert.equal(saved.status, 200);
  const retained = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY);
  const stale = await gateway.api('/api/source-actions', { method: 'POST', body: {
    schemaVersion: 1, revision: prepared.sources.revision, sourceId: prepared.source.id,
  } });
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { schemaVersion: 1, error: 'source_action_conflict', reason: 'draft_changed' });
  assert.deepEqual(gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY), retained);
}));

test('invalid source journal state cannot be presented as idle or replaced', async () => fixture(async (gateway) => {
  const prepared = await prepareNewSource(gateway);
  const saved = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY);
  const invalid = { ...saved, actions: [{ ...saved.actions[0], pending: { phase: 'unknown' } }] };
  await gateway.managementStorage.put(SOURCE_ACTIONS_KEY, invalid);
  const baseline = gateway.provider.requests.length;
  for (const options of [{}, { method: 'POST', body: {
    schemaVersion: 1, revision: prepared.sources.revision, sourceId: prepared.source.id,
  } }]) {
    const response = await gateway.api('/api/source-actions', options);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { schemaVersion: 1, error: 'source_actions_unavailable' });
  }
  assert.deepEqual(gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY), invalid);
  assertNoMutation(gateway.provider, baseline);
}));

for (const kind of ['source', 'runtime', 'teardown', 'team']) {
  test(`source preparation identifies an unrelated ${kind} action`, async () => fixture(async (gateway) => {
    const prepared = await prepareNewSource(gateway);
    if (kind !== 'source') {
      assert.equal((await gateway.api(`/api/source-actions/${prepared.claim.actionId}`, { method: 'DELETE' })).status, 200);
      if (kind === 'runtime') assert.equal((await (await runtimeAction(gateway)).prepare()).status, 200);
      if (kind === 'teardown') await gateway.teardown();
      if (kind === 'team') await historicalPreparedTeam(gateway, changedRequest(await gateway.view()));
    }
    const response = await gateway.api('/api/source-actions', { method: 'POST', body: {
      schemaVersion: 1, revision: prepared.sources.revision, sourceId: 'source-5555555555555555',
    } });
    assert.equal(response.status, 409);
    const conflict = await response.json();
    assert.equal(conflict.reason, kind === 'source' ? 'source_pending' : 'lifecycle_pending');
    assert.equal(conflict.action.kind, kind);
    const snapshot = await (await gateway.api('/api/source-actions')).json();
    assert.deepEqual(snapshot.blockingAction, conflict.action);
  }));
}

test('a fresh empty Portal can install its first source without implicitly granting it to anyone', async () => fixture(async (gateway) => {
  const prepared = await prepareNewSource(gateway);
  assert.equal(gateway.managementStorage.snapshot(TEAM_KEY), undefined);
  const response = await gateway.apply(prepared, {}, null);
  assert.equal(response.status, 200, await response.clone().text());
  const team = await gateway.view();
  assert.equal(team.sources.length, 1);
  assert.equal(team.members.every((member) => member.sourceIds.length === 0), true);
  assert.equal(gateway.provider.state.portal.servers[0].on_behalf, false);
  assert.equal(gateway.provider.state.portal.servers[0].default_disabled, true);
}, await portalOnlyClaim()));

async function expireSourceAction(gateway, actionId) {
  const state = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY);
  const now = Date.now();
  await gateway.managementStorage.put(SOURCE_ACTIONS_KEY, { ...state,
    actions: state.actions.map((action) => {
      if (action.actionId !== actionId) return action;
      const expired = { ...action, issuedAt: now - 700_000, expiresAt: now - 100_000 };
      if (action.renewedAt !== undefined) expired.renewedAt = expired.issuedAt;
      return expired;
    }),
  });
}

for (const [message, label] of [
  ['servers[0].server_id is required: synthetic-private-value', 'field_server_id'],
  ['Not valid ID format: synthetic-private-value', 'id_format'],
  ['synthetic-private-value', null],
]) {
  test(`portal rejection exposes only a fixed validation label (${label ?? 'none'})`, async () => fixture(async (gateway) => {
    const prepared = await prepareNewSource(gateway);
    const beforePortal = structuredClone(gateway.provider.state.portal);
    gateway.provider.hook(({ record }) => {
      if (record.method !== 'PUT' || !record.pathname.includes('/mcp/portals/')) return undefined;
      return Response.json({ success: false, errors: [{ code: 7001, message }] }, { status: 400 });
    });
    const response = await gateway.apply(prepared, {}, null);
    assert.equal(response.status, 409);
    const result = await response.json();
    assert.equal(result.detail, `portal_update_blocked_http_400_code_7001${label ? `_${label}` : ''}`);
    assert.equal(JSON.stringify(result).includes('synthetic-private-value'), false);
    const retained = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY);
    assert.equal(JSON.stringify(retained).includes('synthetic-private-value'), false);
    assert.equal(retained.actions.at(-1).resources.length, 3);
    assert.deepEqual(gateway.provider.state.portal, beforePortal);
  }));
}

async function renewPreparedSource(gateway, prepared) {
  const { claim } = await authorizeNewSource(gateway, prepared.source.id, prepared.sources.revision, prepared.claim.actionId);
  assert.equal(claim.actionId, prepared.claim.actionId);
  assert.notEqual(claim.actionKey, prepared.claim.actionKey);
  return { ...prepared, claim };
}

for (const [authentication, status, tools, failureCode] of [
  ['required', 'waiting', [], 'source_connection_required'],
  ['stale', 'stale', [], 'source_connection_required'],
  ['connected', 'waiting', [], 'source_sync_required'],
  ['connected', 'error', [], 'source_sync_required'],
  ['connected', 'ready', [{ name: 'other_tool' }], 'source_tools_mismatch'],
]) {
  test(`source waits for ${authentication}/${status} before attaching exact tools`, async () => fixture(async (gateway) => {
    const prepared = await prepareNewSource(gateway);
    const beforePortal = structuredClone(gateway.provider.state.portal);
    gateway.provider.hook(({ record, state }) => {
      if (record.method !== 'POST' || !record.pathname.endsWith('/mcp/servers')) return undefined;
      const server = { ...record.body, authentication_status: authentication, status, tools,
        error: 'synthetic-private-provider-detail',
      };
      state.servers.set(server.id, server);
      return envelope(server);
    });
    const response = await gateway.apply(prepared, {}, null);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, failureCode);
    const retained = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY).actions.at(-1);
    assert.equal(retained.resources.length, 3);
    assert.equal(retained.pending, null);
    assert.equal(retained.portalUpdate, null);
    assert.equal(JSON.stringify(retained).includes('synthetic-private'), false);
    assert.deepEqual(gateway.provider.state.portal, beforePortal);
    const policyResource = retained.resources[2];
    const policies = gateway.provider.state.policies.get(policyResource.provider.parentId);
    assert.equal(policies.length, 1);
    assert.equal(policies[0].decision, 'deny');
    assert.deepEqual(policies[0].include, [{ everyone: {} }]);
    const snapshot = (await (await gateway.api('/api/source-actions')).json()).actions.at(-1);
    assert.equal(snapshot.canRenew, true, 'a completed connection pause can renew before expiry');
    assert.equal(snapshot.canCancel, false);
    assert.equal(snapshot.connectionUrl,
      `https://dash.cloudflare.com/${ACCOUNT_ID}/one/access-controls/ai-controls/mcp-server/edit/${retained.resources[0].provider.id}`);
    const otherAdmin = (await (await gateway.api('/api/source-actions', { email: OWNER })).json()).actions.at(-1);
    assert.equal(otherAdmin.canRenew, false);
    const renewed = await renewPreparedSource(gateway, prepared);
    assert.equal((await gateway.apply(prepared, { expiresAt: renewed.claim.expiresAt }, null)).status, 400);
    const server = gateway.provider.state.servers.get(retained.resources[0].provider.id);
    Object.assign(server, { authentication_status: 'connected', status: 'ready',
      tools: prepared.source.enabledTools.map((name) => ({ name })),
    });
    gateway.provider.hook(undefined);
    const baseline = gateway.provider.requests.length;
    const result = await gateway.apply(renewed, {}, null);
    assert.equal(result.status, 200, await result.clone().text());
    const mutations = gateway.provider.requests.slice(baseline).filter(({ method }) => method !== 'GET');
    assert.equal(mutations.length, 1);
    assert.equal(mutations[0].method, 'PUT');
    assert.equal(mutations[0].body.servers.at(-1).default_disabled, true);
    assert.deepEqual(gateway.provider.state.policies.get(policyResource.provider.parentId), policies);
    assert.equal((await gateway.view()).members.some((member) => member.sourceIds.includes(prepared.source.id)), false);
  }));
}

for (const portalCommitted of [false, true]) {
  test(`renewed source consent reconciles retained portal work without recreating resources (committed: ${portalCommitted})`, async () => fixture(async (gateway) => {
    const prepared = await prepareNewSource(gateway);
    gateway.provider.hook(({ record, state }) => {
      if (record.method !== 'PUT' || !record.pathname.includes('/mcp/portals/')) return undefined;
      if (portalCommitted) state.portal = { id: state.portal.id, ...record.body };
      return envelope(null, 503);
    });
    assert.equal((await gateway.apply(prepared, {}, null)).status, 409);
    const path = `/api/source-actions/${prepared.claim.actionId}/renew`;
    const options = { method: 'POST', body: { schemaVersion: 1, revision: prepared.sources.revision, sourceId: prepared.source.id } };
    assert.equal((await gateway.api(path, options)).status, 409, 'unexpired work cannot renew');
    await expireSourceAction(gateway, prepared.claim.actionId);
    const before = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY).actions.at(-1);
    assert.equal(before.resources.length, 3);
    assert.equal((await (await gateway.api('/api/source-actions')).json()).actions.at(-1).canRenew, true);
    assert.equal((await gateway.api(path, { ...options, email: MEMBER })).status, 401);
    assert.equal((await gateway.api(path, { ...options, extraHeaders: { origin: 'https://other.example.com' } })).status, 403);
    assert.equal((await gateway.api(path, { ...options, body: { ...options.body, revision: 999 } })).status, 409);
    gateway.provider.hook(undefined);
    const baseline = gateway.provider.requests.length;
    const renewed = await renewPreparedSource(gateway, prepared);
    const retained = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY).actions.at(-1);
    for (const field of ['resources', 'pending', 'portalUpdate', 'sourceHash', 'sourceRevision', 'failureCode']) {
      assert.deepEqual(retained[field], before[field], field);
    }
    assertNoMutation(gateway.provider, baseline);
    const pending = (await (await gateway.api('/api/source-actions')).json()).actions.at(-1);
    assert.equal(pending.state, 'authorization_required');
    assert.equal(pending.canCancel, false);
    assert.equal(pending.canRenew, false);
    assert.equal((await gateway.api(path, options)).status, 409, 'one renewal per consent window');
    assert.equal((await gateway.api(`/api/source-actions/${retained.actionId}`, { method: 'DELETE' })).status, 409);
    assert.equal((await gateway.apply(prepared, { expiresAt: renewed.claim.expiresAt }, null)).status, 400, 'old key is revoked');
    const result = await gateway.apply(renewed, {}, null);
    assert.equal(result.status, 200, await result.clone().text());
    assert.equal((await result.json()).status, 'succeeded');
    const mutations = gateway.provider.requests.slice(baseline).filter((request) => request.method !== 'GET');
    assert.equal(mutations.length, portalCommitted ? 0 : 1);
    if (!portalCommitted) {
      assert.equal(mutations[0].method, 'PUT');
      assert.equal(mutations[0].body.servers.some((mapping) => mapping.id === retained.resources[0].provider.id), true);
      assert.equal(mutations[0].body.servers.every((mapping) => mapping.server_id === mapping.id), true);
    }
    assert.equal((await gateway.view()).members.some((member) => member.sourceIds.includes(prepared.source.id)), false);
    assert.equal(gateway.managementStorage.snapshot(TEAM_KEY).teardownDisabled, true);
  }));
}

test('after its window another management operator takes over a recorded installation and resumes it', async () => fixture(async (gateway) => {
  const prepared = await prepareNewSource(gateway);
  gateway.provider.hook(({ record }) => record.method === 'PUT' && record.pathname.includes('/mcp/portals/')
    ? envelope(null, 503) : undefined);
  assert.equal((await gateway.apply(prepared, {}, null)).status, 409);
  const path = `/api/source-actions/${prepared.claim.actionId}/renew`;
  const options = { method: 'POST', email: OWNER, body: { schemaVersion: 1, revision: prepared.sources.revision, sourceId: prepared.source.id } };
  // While the starter's window is open, nobody else can renew it.
  assert.equal((await (await gateway.api('/api/source-actions', { email: OWNER })).json()).actions.at(-1).canRenew, false);
  assert.equal((await gateway.api(path, options)).status, 409);
  await expireSourceAction(gateway, prepared.claim.actionId);
  gateway.provider.hook(undefined);
  assert.equal((await (await gateway.api('/api/source-actions', { email: OWNER })).json()).actions.at(-1).canRenew, true);
  const before = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY).actions.at(-1);
  const response = await gateway.api(path, options);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).status, 'succeeded');
  const after = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY).actions.at(-1);
  assert.equal(after.actionId, before.actionId);
  assert.equal(after.actorEmail, OWNER);
  assert.notEqual(before.actorEmail, OWNER);
  assert.equal(after.status, 'succeeded');
}));

for (const accountLookup of ['absent', 'unavailable', 'foreign']) {
  test(`an unconfirmed Access application creation resumes only after the account listing settles it (${accountLookup})`, async () => fixture(async (gateway) => {
    const prepared = await prepareNewSource(gateway);
    gateway.provider.hook(({ record }) => record.method === 'POST' && record.pathname === API_APPS
      ? envelope(null, 503) : undefined);
    assert.equal((await gateway.apply(prepared, {}, null)).status, 409);
    await expireSourceAction(gateway, prepared.claim.actionId);
    const retained = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY);
    assert.deepEqual(retained.actions.at(-1).pending, { kind: 'source_access_application', phase: 'send_armed', provider: null });
    // The zone listing cannot show a hostname-less application, so renewal is
    // allowed and the resume itself must list the whole account first.
    assert.equal((await (await gateway.api('/api/source-actions')).json()).actions.at(-1).canRenew, true);
    const accountPath = `/client/v4/accounts/${ACCOUNT_ID}/access/apps`;
    gateway.provider.hook(({ record }) => {
      if (record.method !== 'GET' || record.pathname !== accountPath || accountLookup === 'absent') return undefined;
      if (accountLookup === 'unavailable') return envelope(null, 403);
      const attempt = gateway.provider.requests.findLast((entry) => entry.method === 'POST' && entry.pathname === API_APPS);
      return envelope([{ ...attempt.body, id: 'synthetic-foreign-app', destinations: [] }]);
    });
    const baseline = gateway.provider.requests.length;
    const response = await gateway.api(`/api/source-actions/${prepared.claim.actionId}/renew`, {
      method: 'POST', body: { schemaVersion: 1, revision: prepared.sources.revision, sourceId: prepared.source.id },
    });
    const requests = gateway.provider.requests.slice(baseline);
    const listed = requests.findIndex((entry) => entry.method === 'GET' && entry.pathname === accountPath);
    assert.ok(listed >= 0, 'the account listing is read');
    const action = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY).actions.at(-1);
    if (accountLookup === 'absent') {
      assert.equal(response.status, 200, await response.clone().text());
      const created = requests.findIndex((entry) => entry.method === 'POST' && entry.pathname === API_APPS);
      assert.ok(created > listed, 'created only after the listing proved it absent');
      assert.equal(action.status, 'succeeded');
      assert.equal(action.resources.length, 3);
    } else {
      assert.equal(response.status, 409);
      assertNoMutation(gateway.provider, baseline);
      assert.deepEqual(action.pending, { kind: 'source_access_application', phase: 'send_armed', provider: null });
      assert.equal(action.resources.length, retained.actions.at(-1).resources.length);
    }
  }));
}

test('Gateway Management passes on the fixed provider detail of a refused resume, never provider text', async () => fixture(async (gateway) => {
  await installManagementSource(gateway, ['list_mcp_source_actions', 'list_mcp_sources', 'resume_mcp_source']);
  const reject = () => gateway.provider.hook(({ record }) => record.method === 'POST' && record.pathname === API_APPS
    ? Response.json({ success: false, messages: [], result: null,
      errors: [{ code: 12131, message: 'destinations: synthetic-private-provider-text' }] }, { status: 400 })
    : undefined);
  reject();
  const prepared = await prepareNewSource(gateway);
  assert.equal((await gateway.apply(prepared, {}, null)).status, 409);
  await expireSourceAction(gateway, prepared.claim.actionId);
  const sources = (await managementRpc(gateway, 'tools/call', { name: 'list_mcp_sources', arguments: {} })).body.result.structuredContent.result;
  const resumed = await managementRpc(gateway, 'tools/call', { name: 'resume_mcp_source', arguments: {
    revision: sources.revision, sourceId: prepared.source.id, actionId: prepared.claim.actionId } });
  const result = resumed.body.result.structuredContent;
  assert.equal(result.ok, false);
  assert.deepEqual(result.error, { code: 'source_action_recovery_required',
    detail: 'source_access_application_create_blocked_http_400_code_12131_field_destinations' });
  assert.equal(JSON.stringify(resumed.body).includes('synthetic-private'), false);
}));

test('concurrent token renewals complete one action without exposing a handoff', async () => fixture(async (gateway) => {
  const prepared = await prepareNewSource(gateway);
  gateway.provider.hook(({ record }) => record.method === 'PUT' && record.pathname.includes('/mcp/portals/')
    ? envelope(null, 503) : undefined);
  assert.equal((await gateway.apply(prepared, {}, null)).status, 409);
  await expireSourceAction(gateway, prepared.claim.actionId);
  gateway.provider.hook(undefined);
  const responses = await Promise.all([0, 1].map(() => gateway.api(`/api/source-actions/${prepared.claim.actionId}/renew`, {
    method: 'POST', body: { schemaVersion: 1, revision: prepared.sources.revision, sourceId: prepared.source.id },
  })));
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
  const renewed = await responses.find((response) => response.status === 200).json();
  assert.equal(renewed.status, 'succeeded');
  assert.equal(renewed.actionId, prepared.claim.actionId);
  assert.equal(Object.hasOwn(renewed, 'handoffUrl'), false);
}));

for (const createdBeforeFailure of [false, true]) {
  test(`source create uncertainty preserves its journal and floor (provider committed: ${createdBeforeFailure})`, async () => fixture(async (gateway) => {
    const prepared = await prepareNewSource(gateway);
    const originalReceipt = canonicalJson(gateway.storage.snapshot());
    const originalMappings = structuredClone(gateway.provider.state.portal.servers);
    gateway.provider.hook(({ record, state }) => {
      if (record.method !== 'POST' || !record.pathname.endsWith('/mcp/servers')) return undefined;
      const team = gateway.managementStorage.snapshot(TEAM_KEY);
      assert.equal(team.teardownDisabled, true, 'floor must be durable before potential creation');
      assert.equal(team.minimumRuntimeRelease, gateway.env.ANKKA_GATEWAY_RELEASE);
      if (createdBeforeFailure) state.servers.set(record.body.id, { ...record.body, status: 'ready',
        tools: record.body.updated_tools.map(({ name }) => ({ name })),
      });
      return envelope(null, 503);
    });
    const response = await gateway.apply(prepared, {}, null);
    assert.equal(response.status, 409);
    const retained = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY).actions.at(-1);
    assert.equal(retained.status, 'recovery_required');
    assert.equal(retained.initialPolicyVersion, 2);
    assert.deepEqual(retained.pending, { kind: 'mcp_server', phase: 'send_armed', provider: null });
    const cancelled = await gateway.api(`/api/source-actions/${retained.actionId}`, { method: 'DELETE' });
    assert.equal(cancelled.status, 409);
    assert.deepEqual(gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY).actions.at(-1), retained);
    assert.deepEqual(gateway.provider.state.portal.servers, originalMappings);
    assert.equal(canonicalJson(gateway.storage.snapshot()), originalReceipt);
    gateway.provider.hook(undefined);
    const baseline = gateway.provider.requests.length;
    const renewal = await gateway.api('/api/source-actions', { method: 'POST', body: {
      schemaVersion: 1, revision: prepared.sources.revision, sourceId: prepared.source.id,
    } });
    assert.equal(renewal.status, 409);
    assert.equal((await renewal.json()).reason, 'recovery_required');
    assert.deepEqual(gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY).actions.at(-1), retained);
    assertNoMutation(gateway.provider, baseline);
    assert.equal((await gateway.view()).members.some((member) => member.sourceIds.includes(prepared.source.id)), false);
    await expireSourceAction(gateway, prepared.claim.actionId);
    const renewed = await renewPreparedSource(gateway, prepared);
    const resumed = await gateway.apply(renewed, {}, null);
    assert.equal(resumed.status, 200, await resumed.clone().text());
    const serverCreates = gateway.provider.requests.slice(baseline).filter((request) =>
      request.method === 'POST' && request.pathname.endsWith('/mcp/servers'));
    assert.equal(serverCreates.length, createdBeforeFailure ? 0 : 1);
  }));
}

for (const committedBeforeInterruption of [false, true]) {
  test(`source finalization is all-or-nothing across ownership, installed status and journal (committed: ${committedBeforeInterruption})`, async () => fixture(async (gateway) => {
    const prepared = await prepareNewSource(gateway);
    const controlKey = 'ankka-mcp-gateway/management-control/v1';
    const originalControl = gateway.managementStorage.snapshot(controlKey);
    const originalSources = gateway.managementStorage.snapshot(SOURCES_KEY);
    const originalPut = gateway.managementStorage.put;
    let interrupted = false;
    gateway.managementStorage.put = async (key, value) => {
      if (Object.hasOwn(key, SOURCES_KEY)) {
        assert.deepEqual(Object.keys(key).sort(), [controlKey, SOURCES_KEY, SOURCE_ACTIONS_KEY, TEAM_KEY].sort());
        const completed = key[SOURCE_ACTIONS_KEY].actions.find((action) => action.actionId === prepared.claim.actionId);
        assert.equal(completed.status, 'succeeded');
        assert.equal(key[SOURCES_KEY].sources.find((source) => source.id === prepared.source.id).status, 'installed');
        assert.deepEqual(key[controlKey].sourceOwnership.find((entry) => entry.sourceId === prepared.source.id).resources,
          completed.resources);
        interrupted = true;
        if (committedBeforeInterruption) await originalPut(key);
        throw new Error('synthetic local commit interruption');
      }
      return originalPut(key, value);
    };
    const response = await gateway.apply(prepared, {}, null);
    assert.equal(response.status, 503);
    assert.equal(interrupted, true);
    gateway.managementStorage.put = originalPut;
    const state = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY);
    const action = state.actions.find((entry) => entry.actionId === prepared.claim.actionId);
    const baseline = gateway.provider.requests.length;
    if (committedBeforeInterruption) {
      assert.equal(action.status, 'succeeded');
      const refreshed = await gateway.api(`/api/source-actions/${action.actionId}`);
      assert.equal((await refreshed.json()).status, 'succeeded');
    } else {
      assert.deepEqual(gateway.managementStorage.snapshot(controlKey), originalControl);
      assert.deepEqual(gateway.managementStorage.snapshot(SOURCES_KEY), originalSources);
      assert.equal(action.status, 'applying');
      assert.equal(action.resources.length, 3);
      assert.equal(action.portalUpdate.phase, 'submitted');
      // Expiry does not establish whether the provider or final local commit
      // completed. Preserve the journal without minting a replacement action.
      const now = Date.now();
      await gateway.managementStorage.put(SOURCE_ACTIONS_KEY, { ...state,
        actions: state.actions.map((entry) => entry.actionId === action.actionId
          ? { ...entry, issuedAt: now - 700_000, expiresAt: now - 100_000 } : entry) });
      const retained = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY);
      const renewal = await gateway.api('/api/source-actions', { method: 'POST', body: {
        schemaVersion: 1, revision: prepared.sources.revision, sourceId: prepared.source.id,
      } });
      assert.equal(renewal.status, 409);
      assert.equal((await renewal.json()).reason, 'recovery_required');
      assert.deepEqual(gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY), retained);
    }
    assertNoMutation(gateway.provider, baseline);
    if (!committedBeforeInterruption) {
      assert.equal((await gateway.api('/api/team')).status, 503, 'uncertain portal ownership cannot be presented as a verified live view');
      delete gateway.env.ANKKA_MANAGEMENT_TOKEN;
    }
    const team = await gateway.view();
    assert.equal(team.sources.find((source) => source.id === prepared.source.id).status,
      committedBeforeInterruption ? 'installed' : 'draft');
    assert.equal(team.members.some((member) => member.sourceIds.includes(prepared.source.id)), false);
    assert.equal(gateway.managementStorage.snapshot(TEAM_KEY).teardownDisabled, true);
  }));
}

for (const decision of ['allow', 'bypass']) {
  test(`new source cannot be mapped when its native application has a competing ${decision} policy`, async () => fixture(async (gateway) => {
    const prepared = await prepareNewSource(gateway);
    const originalMappings = structuredClone(gateway.provider.state.portal.servers);
    gateway.provider.hook(({ record, state }) => {
      if (record.method !== 'GET' || !record.pathname.endsWith('/policies')) return undefined;
      const id = record.pathname.split('/').at(-2);
      const policies = state.policies.get(id);
      if (policies?.length === 1 && policies[0].decision === 'deny') {
        policies.push({ id: 'foreign-policy', name: 'Unrelated policy', decision, include: [{ everyone: {} }], exclude: [], require: [] });
      }
      return undefined;
    });
    const response = await gateway.apply(prepared, {}, null);
    assert.equal(response.status, 409);
    assert.deepEqual(gateway.provider.state.portal.servers, originalMappings);
    assert.equal(gateway.provider.puts().length, 0);
  }));
}

test('new source checks the exact Portal baseline before its first mapping PUT', async () => fixture(async (gateway) => {
  const prepared = await prepareNewSource(gateway);
  gateway.provider.state.portal.servers.push({ server_id: 'foreign-server', default_disabled: true,
    on_behalf: false, updated_tools: [{ name: 'foreign_read', enabled: true }] });
  const mappings = structuredClone(gateway.provider.state.portal.servers);
  const response = await gateway.apply(prepared, {}, null);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, 'portal_drift');
  assert.equal(gateway.provider.puts().length, 0);
  assert.deepEqual(gateway.provider.state.portal.servers, mappings);
}));

test('stale source revisions stop provisioning before any mutation', async () => fixture(async (gateway) => {
  const prepared = await prepareNewSource(gateway);
  const saved = gateway.managementStorage.snapshot(SOURCES_KEY);
  await gateway.managementStorage.put(SOURCES_KEY, { ...saved, revision: saved.revision + 1 });
  const baseline = gateway.provider.requests.length;
  const response = await gateway.apply(prepared, {}, null);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, 'source_action_conflict');
  assertNoMutation(gateway.provider, baseline);
  assert.equal(gateway.managementStorage.snapshot(TEAM_KEY), undefined);
}));

test('another prepared lifecycle action stops source provisioning before its first mutation', async () => fixture(async (gateway) => {
  const prepared = await prepareNewSource(gateway);
  await gateway.teardown();
  const baseline = gateway.provider.requests.length;
  const response = await gateway.apply(prepared, {}, null);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, 'source_action_conflict');
  assertNoMutation(gateway.provider, baseline);
  assert.equal(gateway.managementStorage.snapshot(TEAM_KEY), undefined);
}));

for (const status of ['authorization_required', 'failed', 'recovery_required']) {
  test(`an expired other ${status} source journal is retained and blocks new preparation`, async () => fixture(async (gateway) => {
    const prepared = await prepareNewSource(gateway);
    const saved = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY);
    const now = Date.now();
    const uncertain = { ...saved.actions[0], actionId: `action_${'X'.repeat(32)}`,
      sourceId: 'source-5555555555555555', issuedAt: now - 700_000, expiresAt: now - 100_000,
      status, pending: { kind: 'mcp_server', phase: 'send_armed', provider: null } };
    const retained = { ...saved, actions: [...saved.actions, uncertain] };
    await gateway.managementStorage.put(SOURCE_ACTIONS_KEY, retained);
    const baseline = gateway.provider.requests.length;
    const writes = gateway.managementStorage.writes.length;
    const response = await gateway.api('/api/source-actions', { method: 'POST', body: {
      schemaVersion: 1, revision: prepared.sources.revision, sourceId: prepared.source.id,
    } });
    assert.equal(response.status, 409);
    assert.deepEqual(gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY), retained);
    assert.equal(gateway.managementStorage.writes.length, writes);
    assertNoMutation(gateway.provider, baseline);
    assert.equal(gateway.managementStorage.snapshot(TEAM_KEY), undefined);
  }));
}

for (const [field, value] of [
  ['id', 'foreign-portal'], ['name', 'Unrelated Portal'], ['hostname', 'other.example.com'],
  ['description', 'foreign-marker'], ['code_mode', 'default_off'], ['secure_web_gateway', true],
  ['servers', null],
]) {
  test(`an empty Portal with malformed ${field} cannot be overwritten during first-source installation`, async () => fixture(async (gateway) => {
    const prepared = await prepareNewSource(gateway);
    gateway.provider.hook(({ record, state }) => record.method === 'GET' &&
      record.pathname.endsWith(`/mcp/portals/${state.portal.id}`)
      ? envelope({ ...state.portal, [field]: value }) : undefined);
    const response = await gateway.apply(prepared, {}, null);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, 'portal_drift');
    assert.equal(gateway.provider.puts().length, 0);
    assert.equal(gateway.provider.state.portal.servers, undefined);
  }, await portalOnlyClaim()));
}

test('new receipt hashes cannot be relabeled as legacy authority to grant access', async () => fixture(async (gateway) => {
  const prepared = await prepareNewSource(gateway);
  const installed = await gateway.apply(prepared, {}, null);
  assert.equal(installed.status, 200);
  const team = await gateway.view();
  const controlKey = 'ankka-mcp-gateway/management-control/v1';
  const control = gateway.managementStorage.snapshot(controlKey);
  const ownership = control.sourceOwnership.find((entry) => entry.sourceId === prepared.source.id);
  ownership.resources[2].identityHash = await prefixedSha256({ emails: control.audienceEmails });
  await gateway.managementStorage.put(controlKey, control);
  const baseline = gateway.provider.requests.length;
  const response = await gateway.apply(await gateway.draft({ schemaVersion: 1, expectedRevision: team.revision,
    members: team.members.map((member) => member.email === ADMIN
      ? { ...member, sourceIds: [...member.sourceIds, prepared.source.id] } : member),
  }));
  assert.equal(response.status, 409);
  assert.deepEqual(gateway.provider.requests.slice(baseline).map(({ pathname }) => pathname), [`/client/v4/accounts/${ACCOUNT_ID}/tokens/verify`]);
}));

test('restoring Team from legacy and native source receipts never grants a new source or loses its compatibility floor', async () => fixture(async (gateway) => {
  const prepared = await prepareNewSource(gateway);
  const response = await gateway.apply(prepared, {}, null);
  assert.equal(response.status, 200);
  // Model a restored source/ownership snapshot with no saved Team record.
  await gateway.managementStorage.put(TEAM_KEY, undefined);
  const baseline = gateway.provider.requests.length;
  const team = await gateway.view();
  assert.equal(team.members.some((member) => member.sourceIds.includes(prepared.source.id)), false);
  const legacySource = team.sources.find((source) => source.id !== prepared.source.id);
  assert.ok(team.members.some((member) => member.sourceIds.includes(legacySource.id)));
  assert.equal(gateway.managementStorage.snapshot(TEAM_KEY).minimumRuntimeRelease, gateway.env.ANKKA_GATEWAY_RELEASE);
  assert.equal(gateway.managementStorage.snapshot(TEAM_KEY).teardownDisabled, true);
  assertNoMutation(gateway.provider, baseline);
}));

test('an unstarted old source handoff can be cancelled but an old armed journal remains untouched', async () => {
  for (const phase of ['authorization_required', 'recovery_required']) await fixture(async (gateway) => {
    const prepared = await historicalPreparedSource(gateway, phase);
    const before = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY);
    const cancelled = await gateway.api(`/api/source-actions/${prepared.claim.actionId}`, { method: 'DELETE' });
    assert.equal(cancelled.status, phase === 'authorization_required' ? 200 : 409);
    if (phase === 'recovery_required') assert.deepEqual(gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY), before);
    else {
      const next = await authorizeNewSource(gateway, prepared.source.id, prepared.sources.revision);
      assert.notEqual(next.claim.actionId, prepared.claim.actionId);
      assert.equal(gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY).actions.at(-1).initialPolicyVersion, 2);
    }
  });
});

test('a previously authorized teardown cannot prove or execute after native permission exclusion is recorded', async () => fixture(async (gateway) => {
  const send = await gateway.teardown();
  await gateway.view();
  const originalReceipt = canonicalJson(gateway.readyReceipt);
  // Model a retained authorization presented after a separately durable native
  // mutation boundary. The exclusion must be enforced at execution, not just
  // by hiding or disabling the fresh handoff UI.
  await gateway.managementStorage.put(TEAM_KEY, {
    ...gateway.managementStorage.snapshot(TEAM_KEY),
    minimumRuntimeRelease: gateway.env.ANKKA_GATEWAY_RELEASE, teardownDisabled: true,
  });
  const baseline = gateway.provider.requests.length;
  for (const [command, requestId] of [['prove', undefined], ['apply', 'U'.repeat(22)]]) {
    const response = await send(command, requestId);
    assert.equal(response.status, 409, await response.clone().text());
  }
  assertNoMutation(gateway.provider, baseline);
  assert.equal(gateway.provider.deletes().length, 0);
  assert.equal(canonicalJson(gateway.storage.snapshot()), originalReceipt);
}));

test('an unstarted legacy Team proposal can be cancelled while an armed journal remains protected', async () => fixture(async (gateway) => {
  const input = changedRequest(await gateway.view());
  const first = await historicalPreparedTeam(gateway, input);
  const firstPath = `/api/team-actions/${first.authorization.actionId}`;
  const status = await gateway.api(firstPath);
  assert.equal((await status.json()).canCancel, true);
  const foreignActor = await gateway.api(firstPath, { method: 'DELETE', body: {}, email: OWNER });
  assert.equal(foreignActor.status, 409);
  const cancelled = await gateway.api(firstPath, { method: 'DELETE', body: {} });
  assert.equal(cancelled.status, 200, await cancelled.clone().text());
  assert.equal((await cancelled.json()).status, 'failed');
  const stale = await gateway.apply(first);
  assert.equal(stale.status, 410);
  assert.equal(gateway.provider.puts().length, 0);

  const second = await historicalPreparedTeam(gateway, input);
  const retained = gateway.managementStorage.snapshot(TEAM_KEY);
  retained.pendingAction.status = 'recovery_required';
  retained.pendingAction.failureCode = 'team_action_recovery_required';
  retained.pendingAction.journal = [{ policyId: 'm'.repeat(32), phase: 'send_armed' }];
  await gateway.managementStorage.put(TEAM_KEY, retained);
  const secondPath = `/api/team-actions/${second.authorization.actionId}`;
  const pending = await gateway.api(secondPath);
  assert.equal((await pending.json()).canCancel, false);
  const before = canonicalJson(gateway.managementStorage.snapshot(TEAM_KEY));
  const rejected = await gateway.api(secondPath, { method: 'DELETE', body: {} });
  assert.equal(rejected.status, 409);
  assert.equal(canonicalJson(gateway.managementStorage.snapshot(TEAM_KEY)), before);
}));

test('rollback authorized before a native mutation cannot begin below the subsequently recorded floor', async () => fixture(async (gateway) => {
  await gateway.view();
  const rollback = await runtimeAction(gateway);
  const prepared = await rollback.prepare();
  assert.equal(prepared.status, 200, await prepared.clone().text());
  await gateway.managementStorage.put(TEAM_KEY, {
    ...gateway.managementStorage.snapshot(TEAM_KEY),
    minimumRuntimeRelease: gateway.env.ANKKA_GATEWAY_RELEASE, teardownDisabled: true,
  });
  const before = canonicalJson(gateway.managementStorage.snapshot(UPDATES_KEY));
  const begun = await rollback.begin();
  assert.equal(begun.status, 409, await begun.clone().text());
  assert.equal(canonicalJson(gateway.managementStorage.snapshot(UPDATES_KEY)), before);
}));

test('a retained proposal resumes locally but its old OAuth relay stays retired', async () => fixture(async (gateway) => {
  const input = changedRequest(await gateway.view());
  const legacy = await historicalPreparedTeam(gateway, input);
  const before = canonicalJson(gateway.managementStorage.snapshot(TEAM_KEY));
  const baseline = gateway.provider.requests.length;
  const stale = await gateway.apply(legacy);
  assert.equal(stale.status, 410);
  assertNoMutation(gateway.provider, baseline);
  assert.equal(canonicalJson(gateway.managementStorage.snapshot(TEAM_KEY)), before);
  const applied = await gateway.api('/api/team-actions', { method: 'POST', body: input });
  assert.equal(applied.status, 200, await applied.clone().text());
  assert.equal((await applied.json()).action.status, 'succeeded');
  assert.ok(gateway.provider.puts().length > 0);
}));

for (const assignment of ['deny', 'members']) {
  test(`current teardown removes a native source with ${assignment} while retaining its immutable ownership receipt`, async () => fixture(async (gateway) => {
    const prepared = await prepareNewSource(gateway);
    assert.equal((await gateway.apply(prepared, {}, null)).status, 200);
    const original = structuredClone(gateway.readyReceipt);
    const ownership = gateway.managementStorage.snapshot('ankka-mcp-gateway/management-control/v1').sourceOwnership
      .find((entry) => entry.sourceId === prepared.source.id);
    const policy = gateway.provider.state.policies.get(ownership.resources[1].provider.id)[0];
    if (assignment === 'members') Object.assign(policy, {
      decision: 'allow', include: [{ email: { email: MEMBER } }],
    });
    const teardown = await gateway.currentTeardown();
    assert.equal(teardown.prepared.status, 200, await teardown.prepared.clone().text());
    assert.equal((await teardown.send('prove', undefined, true)).status, 409, 'old routes cannot widen their matcher');
    const proof = await teardown.send('prove');
    assert.equal(proof.status, 200, await proof.clone().text());
    const result = await teardown.send('apply');
    assert.equal(result.status, 200, await result.clone().text());
    const completion = await result.json();
    assert.equal(completion.removedResourceCount, 7);
    assert.equal(completion.readyReceiptChecksum, original.checksum);
    assert.equal(completion.dependencyResourcesHash, gateway.storage.snapshot().teardown.resourcesHash);
    assert.deepEqual((await proof.json()).receiptResourceKinds, ['access_application', 'access_policy', 'dns_record', 'mcp_portal', 'mcp_server']);
    assert.equal(gateway.provider.liveResourceCount(), 0);
    assert.deepEqual(gateway.storage.snapshot().receipt, original);
    const order = gateway.provider.deletes().map(({ pathname }) => pathname);
    assert.ok(order.findIndex((path) => path.includes('/mcp/portals/')) < order.findIndex((path) => path.includes('/mcp/servers/')));
    const deletes = order.length;
    assert.equal((await teardown.send('apply', 'G'.repeat(22))).status, 200);
    assert.equal(gateway.provider.deletes().length, deletes);
    assert.equal(gateway.managementStorage.snapshot(TEAM_KEY).minimumRuntimeRelease, gateway.env.ANKKA_GATEWAY_RELEASE);
    assert.doesNotMatch(JSON.stringify(gateway.managementStorage.writes), /synthetic-legacy-installer-grant-never-store/);
  }, await portalOnlyClaim()));
}

test('current teardown retains a completed BigQuery bridge until its resources have a compatible removal path', async () => fixture(async (gateway) => {
  const prepared = await prepareNewSource(gateway);
  assert.equal((await gateway.apply(prepared, {}, null)).status, 200);
  const saved = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY);
  const action = saved.actions.find((entry) => entry.actionId === prepared.claim.actionId);
  assert.equal(action.status, 'succeeded');
  action.bigquerySetupStarted = true;
  await gateway.managementStorage.put(SOURCE_ACTIONS_KEY, saved);
  const teardown = await gateway.currentTeardown();
  assert.equal(teardown.prepared.status, 409);
  assert.equal(gateway.provider.deletes().length, 0);
}, await portalOnlyClaim()));

for (const change of ['foreign policy', 'renamed policy', 'different destination', 'different receipt hash', 'shared server']) {
  test(`current teardown rejects ${change} before deleting any resource`, async () => fixture(async (gateway) => {
    const prepared = await prepareNewSource(gateway);
    assert.equal((await gateway.apply(prepared, {}, null)).status, 200);
    const key = 'ankka-mcp-gateway/management-control/v1';
    const control = gateway.managementStorage.snapshot(key);
    const ownership = control.sourceOwnership.find((entry) => entry.sourceId === prepared.source.id);
    const application = gateway.provider.state.apps.get(ownership.resources[1].provider.id);
    const policies = gateway.provider.state.policies.get(application.id);
    const teardown = await gateway.currentTeardown();
    assert.equal(teardown.prepared.status, 200);
    assert.equal((await teardown.send('prove')).status, 200);
    if (change === 'foreign policy') policies.push({ ...policies[0], id: 'foreign-policy', name: 'Unrelated policy' });
    if (change === 'renamed policy') policies[0].name = 'Unrelated policy';
    if (change === 'different destination') application.destinations[0].mcp_server_id = 'foreign-server';
    if (change === 'shared server') {
      gateway.provider.hook(({ record, state }) => {
        if (record.method !== 'GET') return undefined;
        if (record.pathname.endsWith('/mcp/portals')) return envelope([state.portal, { id: 'foreign-portal' }]);
        if (record.pathname.endsWith('/mcp/portals/foreign-portal')) return envelope({
          id: 'foreign-portal', servers: [{ id: ownership.resources[0].provider.id }],
        });
        return undefined;
      });
    }
    if (change === 'different receipt hash') {
      ownership.resources[0].desiredHash = `sha256:${'0'.repeat(64)}`;
      await gateway.managementStorage.put(key, control);
    }
    assert.equal((await teardown.send('apply')).status, 409);
    assert.equal(gateway.provider.deletes().length, 0);
  }, await portalOnlyClaim()));
}


// Exercise the first, middle and final deletion; the executor suite covers each resource family.
for (const lostDelete of [0, 3, 6]) {
  test(`current teardown renews consent and resumes after losing deletion ${lostDelete + 1}'s response`, async (context) => fixture(async (gateway) => {
    const prepared = await prepareNewSource(gateway);
    assert.equal((await gateway.apply(prepared, {}, null)).status, 200);
    const first = await gateway.currentTeardown();
    assert.equal(first.prepared.status, 200);
    assert.equal((await first.send('prove')).status, 200);
    let deletes = 0;
    gateway.provider.hook(({ record, state }) => {
      if (record.method !== 'DELETE' || deletes++ !== lostDelete) return undefined;
      const path = record.pathname;
      const id = path.split('/').at(-1);
      if (path.includes('/dns_records/')) state.dns = null;
      else if (path.includes('/mcp/portals/')) state.portal = null;
      else if (path.includes('/mcp/servers/')) { state.servers.delete(id); state.server = null; }
      else if (path.includes('/policies/')) {
        const applicationId = path.split('/').at(-3);
        state.policies.set(applicationId, state.policies.get(applicationId).filter((policy) => policy.id !== id));
      } else { state.apps.delete(id); state.policies.delete(id); }
      return envelope(null, 503);
    });
    assert.equal((await first.send('apply')).status, 409);
    assert.equal(gateway.storage.snapshot().teardown.pending.phase, 'send_armed');
    const later = Date.now() + 600_001;
    context.mock.method(Date, 'now', () => later);
    gateway.provider.hook(undefined);
    const second = await gateway.currentTeardown(6);
    assert.equal(second.prepared.status, 200, await second.prepared.clone().text());
    assert.equal((await first.send('apply')).status, 409, 'the old action key cannot resume a renewed action');
    assert.equal((await second.send('prove')).status, 200);
    const result = await second.send('apply', 'H'.repeat(22));
    assert.equal(result.status, 200, await result.clone().text());
    assert.equal(gateway.provider.liveResourceCount(), 0);
    const deletedPaths = gateway.provider.deletes().map(({ pathname }) => pathname);
    assert.equal(deletedPaths.length, 7);
    assert.equal(new Set(deletedPaths).size, 7, 'verified absence must not resend the lost delete');
  }, await portalOnlyClaim()));
}


test('current teardown routes have no public HTTP entry point', async () => fixture(async (gateway) => {
  const baseline = gateway.provider.requests.length;
  for (const path of ['/teardown-actions/prepare-current', '/teardown-actions/prove-current',
    '/teardown-actions/apply-current', '/teardown-actions/settle-current', '/teardown-root/apply-current', '/teardown-root/status-current',
    '/teardown-root/settle-current']) {
    const response = await worker.fetch(new Request(`${MANAGEMENT_ORIGIN}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    }), gateway.env);
    assert.equal(response.status, 404);
  }
  assert.equal(gateway.provider.requests.length, baseline);
}));


test('the final gateway prepare export verifies Access and hands off to its own removal review', async () => fixture(async (gateway) => {
  const baseline = gateway.provider.deletes().length;
  const denied = await gateway.api('/api/teardown-actions', { method: 'POST', body: { schemaVersion: 1 }, email: NEW_PERSON, currentTeardown: true });
  assert.equal(denied.status, 401);
  const foreign = await gateway.api('/api/teardown-actions', { method: 'POST', body: { schemaVersion: 1 }, extraHeaders: { origin: 'https://foreign.example' }, currentTeardown: true });
  assert.equal(foreign.status, 403);
  const prepared = await gateway.api('/api/teardown-actions', { method: 'POST', body: { schemaVersion: 1 }, currentTeardown: true });
  assert.equal(prepared.status, 200, await prepared.clone().text());
  const target = new URL((await prepared.json()).handoffUrl);
  assert.equal(target.origin, MANAGEMENT_ORIGIN);
  assert.equal(target.pathname, '/__ankka/operation/teardown');
  assert.equal(target.search, '');
  assert.equal(gateway.provider.deletes().length, baseline);
}));

test('settling an interrupted current teardown permits immediate fresh consent without erasing progress', async () => fixture(async (gateway) => {
  const first = await gateway.currentTeardown();
  assert.equal((await first.send('prove')).status, 200);
  gateway.provider.hook(({ record }) => record.method === 'DELETE' ? envelope(null, 503) : undefined);
  assert.equal((await first.send('apply')).status, 409);
  const pending = structuredClone(gateway.storage.snapshot().teardown);
  assert.equal((await first.send('settle')).status, 200);
  assert.equal((await first.send('apply')).status, 409);
  const second = await gateway.currentTeardown(6);
  assert.equal(second.prepared.status, 200, await second.prepared.clone().text());
  assert.deepEqual(gateway.storage.snapshot().teardown, pending);
  gateway.provider.hook(undefined);
  assert.equal((await second.send('prove')).status, 200);
  assert.equal((await second.send('apply', 'H'.repeat(22))).status, 200);
  assert.equal(gateway.provider.liveResourceCount(), 0);
}));


test('declining current teardown before deletion releases lifecycle locks without changing resources', async () => fixture(async (gateway) => {
  const first = await gateway.currentTeardown();
  assert.equal((await first.send('prove')).status, 200);
  assert.notEqual((await (await gateway.api('/api/source-actions')).json()).blockingAction, null);
  const before = structuredClone(gateway.storage.snapshot());
  const settled = await first.send('settle');
  assert.equal(settled.status, 200);
  assert.equal((await settled.json()).status, 'failed');
  assert.equal((await (await gateway.api('/api/source-actions')).json()).blockingAction, null);
  assert.deepEqual(gateway.storage.snapshot(), before);
  assert.equal(gateway.provider.deletes().length, 0);
  assert.equal((await first.send('apply')).status, 409);
}));

test('declining current teardown after an apply that deleted nothing releases lifecycle locks and restores the root', async () => fixture(async (gateway) => {
  const before = structuredClone(gateway.storage.snapshot());
  // A rule the receipt-owned matcher does not accept stops the apply at its ownership check.
  const { provider: locator } = gateway.readyReceipt.resources.find((resource) => resource.kind === 'portal_access_policy');
  const policy = gateway.provider.state.policies.get(locator.parentId).find((entry) => entry.id === locator.id);
  policy.require = [{ geo: { country_code: 'FI' } }];
  const first = await gateway.currentTeardown();
  assert.equal(first.prepared.status, 200, await first.prepared.clone().text());
  assert.equal((await first.send('prove')).status, 200);
  const baseline = gateway.provider.requests.length;
  const applied = await first.send('apply');
  assert.equal(applied.status, 409);
  assert.equal((await applied.json()).error, 'teardown_action_recovery_required');
  assert.deepEqual([...new Set(gateway.provider.requests.slice(baseline).map(({ method }) => method))], ['GET']);
  const { status, teardown } = gateway.storage.snapshot();
  assert.deepEqual([status, teardown.removedKeys, teardown.pending], ['tearing_down', [], null]);
  assert.notEqual((await (await gateway.api('/api/source-actions')).json()).blockingAction, null);

  const settled = await first.send('settle');
  assert.equal(settled.status, 200, await settled.clone().text());
  const outcome = await settled.json();
  assert.deepEqual([outcome.status, outcome.failureCode], ['failed', 'fresh_authorization_required']);
  const actions = await (await gateway.api('/api/source-actions')).json();
  assert.deepEqual([actions.blockingAction, actions.removalStarted], [null, false]);
  assert.deepEqual(gateway.storage.snapshot(), before, 'the installation is back at its ready receipt');
  assert.equal((await first.send('apply')).status, 409);
  assert.equal(gateway.provider.deletes().length, 0);

  // Nothing holds the gateway any more: once the rule is corrected, Team saves and a fresh removal completes.
  policy.require = [];
  const view = await gateway.view();
  assert.deepEqual([view.editingEnabled, view.editingDisabledReason], [true, null]);
  const saved = await gateway.api('/api/team-actions', { method: 'POST', body: changedRequest(view) });
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal((await saved.json()).action.status, 'succeeded');
  const second = await gateway.currentTeardown(6);
  assert.equal(second.prepared.status, 200, await second.prepared.clone().text());
  assert.equal((await second.send('prove')).status, 200);
  assert.equal((await second.send('apply', 'H'.repeat(22))).status, 200);
  assert.equal(gateway.provider.liveResourceCount(), 0);
}));


test('abandoning current consent expires its unstarted lifecycle lock without changing the root', async (context) => fixture(async (gateway) => {
  const first = await gateway.currentTeardown();
  const before = structuredClone(gateway.storage.snapshot());
  assert.equal((await first.send('prove')).status, 200);
  const later = Date.now() + 600_001;
  context.mock.method(Date, 'now', () => later);
  assert.equal((await (await gateway.api('/api/source-actions')).json()).blockingAction, null);
  assert.deepEqual(gateway.storage.snapshot(), before);
  assert.equal((await first.send('apply')).status, 409);
  assert.equal(gateway.provider.deletes().length, 0);
}));

const MANAGEMENT_TOKEN = 'synthetic-account-management-token-never-store';

for (const embedded of [true, false]) {
  test(`Team reads and saves only receipt-owned policies with manual rules present (embedded: ${embedded})`, async () => fixture(async (gateway) => {
    const before = await gateway.view();
    const manual = addManualPolicies(gateway);
    if (!embedded) gateway.provider.hook(({ record, state }) =>
      record.method === 'GET' && record.pathname.endsWith('/access/apps') ? envelope([...state.apps.values()]) : undefined);
    const baseline = gateway.provider.requests.length;
    const view = await gateway.view();
    assert.ok(view.observedAt);
    assert.equal(view.editingEnabled, true);
    assert.equal(view.revision, before.revision);
    assert.deepEqual(view.members, before.members);
    const response = await gateway.api('/api/team-actions', { method: 'POST', body: changedRequest(view) });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).action.status, 'succeeded');
    const after = await gateway.view();
    assert.ok(after.members.some(({ email }) => email === NEW_PERSON));
    assert.ok(!JSON.stringify(after).includes('external-only@example.com'));
    assertManualPoliciesUnchanged(gateway, manual, baseline);
    assert.equal(gateway.provider.requests.slice(baseline).filter(({ method }) => method === 'PUT').length, 2);
  }));
}

for (const type of ['mcp_portal', 'mcp']) {
  for (const change of ['missing', 'duplicate', 'altered']) {
    test(`Team refuses a ${change} owned ${type} policy despite same-named manual rules`, async () => fixture(async (gateway) => {
      const before = await gateway.view();
      const owned = policy(gateway, type);
      addManualPolicies(gateway);
      const policies = gateway.provider.state.policies.get(app(gateway, type).id);
      if (change === 'missing') policies.splice(policies.indexOf(owned), 1);
      if (change === 'duplicate') policies.push(structuredClone(owned));
      if (change === 'altered') owned.require = [{ everyone: {} }];
      const baseline = gateway.provider.requests.length;
      const unavailable = await gateway.api('/api/team');
      assert.equal(unavailable.status, 503);
      const expected = {
        schemaVersion: 1, error: 'team_unavailable',
        reason: change === 'altered' ? 'team_managed_policy_changed' : 'team_managed_policy_missing',
        policyKind: type === 'mcp_portal' ? 'portal' : 'source',
      };
      if (type === 'mcp') expected.sourceId = before.sources[0].id;
      assert.deepEqual(await unavailable.json(), expected);
      assert.equal((await gateway.api('/api/team-actions', { method: 'POST', body: changedRequest(before) })).status, 409);
      assertNoMutation(gateway.provider, baseline);
    }));
  }
}

// Empty and multi-source graphs cover both shapes and the constant read count.
for (const sourceCount of [0, 5]) {
  test(`Team reads its live policy graph from one overlapped round of reads (${sourceCount} sources)`, async () => fixture(async (gateway) => {
    for (let index = 1; index < sourceCount; index += 1) {
      await addHistoricalInstalledSource(gateway, { label: `Extra source ${index}`, url: `https://source-${index}.example.net/mcp` });
    }
    const network = globalThis.fetch;
    let certReads = 0;
    globalThis.fetch = async (request) => {
      if (request.url.endsWith('/cdn-cgi/access/certs')) certReads += 1;
      return network(request);
    };
    let active = 0;
    let peak = 0;
    gateway.provider.hook(async ({ record }) => {
      assert.equal(record.method, 'GET');
      active += 1;
      peak = Math.max(peak, active);
      await nextTurn();
      active -= 1;
    });
    const baseline = gateway.provider.requests.length;
    try {
      const before = await gateway.view();
      const after = await gateway.view();
      assert.equal(before.sources.length, sourceCount);
      assert.deepEqual(after.members, before.members);
      assert.ok(before.observedAt && after.observedAt);
      assert.equal(active, 0, 'all reads settle before responding');
      assert.equal(peak, 3, 'the application list, Portal and token reads overlap');
      assert.equal(certReads, 1, 'repeat requests reuse the public signing keys');
      const calls = gateway.provider.requests.slice(baseline);
      assert.equal(calls.length, 2 * 3, 'every load reads the complete live policy graph from the application list');
      assert.equal(calls.filter(({ pathname }) => /\/access\/apps\/[^/]+/u.test(pathname)).length, 0, 'no per-application reads');
      assert.equal(calls.filter(({ pathname }) => pathname.endsWith('/tokens/verify')).length, 2, 'management credentials are never cached');
    } finally { globalThis.fetch = network; }
  }, sourceCount === 0 ? await portalOnlyClaim() : undefined));
}

test('Team checks its token alongside the application list and Portal read', async () => fixture(async (gateway) => {
  let otherInitialReads = 0;
  gateway.provider.hook(async ({ record }) => {
    if (record.pathname.endsWith('/tokens/verify')) {
      await nextTurn();
      assert.equal(otherInitialReads, 2, 'the initial reads do not wait for token verification');
    } else if (record.pathname.endsWith('/access/apps') || record.pathname.includes('/mcp/portals/')) {
      otherInitialReads += 1;
    }
  });
  assert.ok((await gateway.view()).observedAt);
}));

test('an invalid token drains initial reads without reconciling external membership', async () => fixture(async (gateway) => {
  await gateway.view();
  const before = gateway.managementStorage.snapshot(TEAM_KEY);
  policy(gateway, 'mcp_portal').include.push({ email: { email: NEW_PERSON } });
  let active = 0;
  const paths = [];
  gateway.provider.hook(async ({ record }) => {
    paths.push(record.pathname);
    active += 1;
    await nextTurn();
    active -= 1;
    if (record.pathname.endsWith('/tokens/verify')) return envelope({ status: 'disabled' });
  });
  const response = await gateway.api('/api/team');
  assert.equal(response.status, 503);
  assert.equal(active, 0);
  assert.equal(paths.length, 3);
  assert.deepEqual(gateway.managementStorage.snapshot(TEAM_KEY), before);
  assert.equal(gateway.provider.puts().length, 0);
}));

test('Team reads each owned team group alongside its first reads', async () => fixture(async (gateway) => {
  await addHistoricalInstalledSource(gateway);
  const before = await gateway.view();
  const [first, second] = before.sources.filter(({ status }) => status === 'installed').map(({ id }) => id);
  const teams = [
    { id: FINANCE_TEAM, name: 'Finance', memberEmails: [NEW_PERSON], sourceIds: [first] },
    { id: LEGAL_TEAM, name: 'Legal', memberEmails: [MEMBER], sourceIds: [second] },
  ];
  const saved = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: before.revision, members: before.members, teams,
  } });
  assert.equal(saved.status, 200, await saved.clone().text());
  let active = 0;
  let peak = 0;
  gateway.provider.hook(async () => {
    active += 1;
    peak = Math.max(peak, active);
    await nextTurn();
    active -= 1;
  });
  const baseline = gateway.provider.requests.length;
  const view = await gateway.view();
  assert.ok(view.observedAt);
  assert.deepEqual(view.teams, teams);
  const calls = gateway.provider.requests.slice(baseline);
  assert.equal(calls.length, 5);
  assert.equal(calls.filter(({ pathname }) => pathname.includes('/access/groups/')).length, 2);
  assert.equal(peak, 5, 'group reads overlap the application list, Portal and token reads');
  assert.equal(active, 0, 'all reads settle before responding');
}));

test('Team reads each application directly when the application list omits its policies', async () => fixture(async (gateway) => {
  const before = await gateway.view();
  gateway.provider.hook(async ({ record, state }) => {
    if (record.method === 'GET' && record.pathname.endsWith('/access/apps')) return envelope([...state.apps.values()]);
  });
  const baseline = gateway.provider.requests.length;
  const view = await gateway.view();
  assert.ok(view.observedAt);
  assert.deepEqual(view.members, before.members);
  const calls = gateway.provider.requests.slice(baseline);
  assert.equal(calls.length, 3 + 2 * 2, 'the Portal and the source are each read with their policies');
  assert.equal(calls.filter(({ pathname }) => pathname.endsWith('/policies')).length, 2);
}));

test('a failed Team read waits for every outstanding read and never returns a partial roster', async () => fixture(async (gateway) => {
  const before = await gateway.view();
  const team = { id: FINANCE_TEAM, name: 'Finance', memberEmails: [NEW_PERSON], sourceIds: [installedSourceId(before)] };
  const saved = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: before.revision, members: before.members, teams: [team],
  } });
  assert.equal(saved.status, 200, await saved.clone().text());
  const stored = gateway.managementStorage.snapshot(TEAM_KEY);
  const writes = gateway.provider.puts().length;
  let active = 0;
  let peak = 0;
  gateway.provider.hook(async ({ record }) => {
    active += 1;
    peak = Math.max(peak, active);
    try {
      await nextTurn();
      if (record.pathname.endsWith('/access/apps')) return envelope({ message: 'synthetic-provider-secret-must-not-be-returned' }, 403);
      await nextTurn();
    } finally { active -= 1; }
  });
  const response = await gateway.api('/api/team');
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { schemaVersion: 1, error: 'team_unavailable', reason: 'team_applications_unavailable' });
  assert.equal(peak, 4, 'the Portal, token and group reads were outstanding when the list failed');
  assert.equal(active, 0, 'every outstanding read settles before responding');
  assert.deepEqual(gateway.managementStorage.snapshot(TEAM_KEY), stored);
  assert.equal(gateway.provider.puts().length, writes);
}));

test('a free verification slot starts another source while an earlier source is still pending', async () => fixture(async (gateway) => {
  await addHistoricalInstalledSource(gateway);
  const before = await gateway.view();
  const slowId = app(gateway, 'mcp_portal').id;
  let releaseSlow;
  const slow = new Promise((resolve) => { releaseSlow = resolve; });
  let slowFinished = false;
  let advancedWhilePending = false;
  const applications = new Set();
  // A broken fixed-batch implementation must eventually unblock and fail the
  // assertion, rather than leave the test's simulated provider request hanging.
  const deadline = setTimeout(() => releaseSlow(), 1000);
  gateway.provider.hook(async ({ record, state }) => {
    // Without policies in the list, verification reads each application directly.
    if (record.method === 'GET' && record.pathname.endsWith('/access/apps')) return envelope([...state.apps.values()]);
    if (record.pathname.endsWith(`/access/apps/${slowId}/policies`)) {
      await slow;
      slowFinished = true;
    } else if (record.method === 'GET' && /\/access\/apps\/[^/]+$/u.test(record.pathname) && !applications.has(record.pathname)) {
      // Later verifications read the same applications again; decide on the first read of the third.
      applications.add(record.pathname);
      if (applications.size === 3) {
        advancedWhilePending = !slowFinished;
        releaseSlow();
      }
    }
  });
  try {
    const response = await gateway.api('/api/team-actions', { method: 'POST', body: changedRequest(before) });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(advancedWhilePending, true);
  } finally { clearTimeout(deadline); releaseSlow(); }
}));

test('a failed parallel verification drains outstanding reads and writes nothing', async () => fixture(async (gateway) => {
  const before = await gateway.view();
  let active = 0;
  gateway.provider.hook(async ({ record, state }) => {
    if (record.method === 'GET' && record.pathname.endsWith('/access/apps')) return envelope([...state.apps.values()]);
    if (!record.pathname.endsWith('/policies')) return;
    active += 1;
    await nextTurn();
    active -= 1;
    return envelope(null, 403);
  });
  const response = await gateway.api('/api/team-actions', { method: 'POST', body: changedRequest(before) });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { schemaVersion: 1, error: 'team_management_credential_invalid' });
  assert.equal(active, 0);
  assert.equal(gateway.provider.puts().length, 0);
}));

test('account token reads live Team policies and applies a change without OAuth', async () => fixture(async (gateway) => {
  gateway.env.ANKKA_MANAGEMENT_TOKEN = MANAGEMENT_TOKEN;
  const before = await gateway.view();
  assert.equal(before.editingEnabled, true);
  assert.ok(before.observedAt);
  const response = await gateway.api('/api/team-actions', { method: 'POST', body: changedRequest(before) });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).action.status, 'succeeded');
  const after = await gateway.view();
  assert.ok(after.members.some(({ email }) => email === NEW_PERSON));
  assert.doesNotMatch(JSON.stringify([...await gateway.managementStorage.list()]), /synthetic-account-management-token/);
  assert.doesNotMatch(canonicalJson(after), /synthetic-account-management-token|handoffUrl/);
}));

async function sevenSourceTeamRequest(gateway) {
  for (let index = 1; index < 7; index += 1) {
    await addHistoricalInstalledSource(gateway, { label: `Source ${index}`, url: `https://source-${index}.example.net/mcp` });
  }
  const before = await gateway.view();
  return { schemaVersion: 1, expectedRevision: before.revision,
    members: [...before.members, { email: NEW_PERSON, sourceIds: before.sources.map(({ id }) => id) }] };
}

test('a seven-source Team save reads the list and Portal together and drains them before each serial write', async () => fixture(async (gateway) => {
  const input = await sevenSourceTeamRequest(gateway);
  let active = 0;
  let peak = 0;
  gateway.provider.hook(async ({ record }) => {
    assert.ok(!record.pathname.includes('/mcp/servers'), 'saving access never loads upstream tool catalogues');
    if (record.method === 'PUT') {
      assert.equal(active, 0, 'ownership reads settle before a policy write');
      return;
    }
    active += 1;
    peak = Math.max(peak, active);
    await nextTurn();
    active -= 1;
  });
  const baseline = gateway.provider.requests.length;
  const response = await gateway.api('/api/team-actions', { method: 'POST', body: input });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(active, 0);
  assert.equal(peak, 2, 'the application list and Portal reads overlap');
  assert.equal(gateway.provider.puts().length, 8, 'one Portal policy and seven source policies');
  const reads = gateway.provider.requests.slice(baseline).filter(({ method }) => method === 'GET');
  assert.equal(reads.filter(({ pathname }) => /\/access\/apps\/[^/]+/u.test(pathname)).length, 0, 'no per-application reads');
  assert.equal(reads.length, 1 + 2 + 4 * 8 + 2, 'the token, then one list and Portal read around the save and before and after each write');
}));

test('Team resumes a bounded seven-source save without spending every attempt on completed policies', async (context) => fixture(async (gateway) => {
  const input = await sevenSourceTeamRequest(gateway);
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  let deadline;
  let reads;
  context.mock.method(AbortSignal, 'timeout', (milliseconds) => {
    if (milliseconds !== 60_000) return timeout(milliseconds);
    deadline = new AbortController();
    reads = 0;
    return deadline.signal;
  });
  gateway.provider.hook(async ({ request, record }) => {
    // Deterministic slow-provider budget: every attempt can afford the full
    // ownership graph and three changes, but not all eight. Abort only reads,
    // so every successful PUT must be recognized rather than sent again.
    if (record.method === 'GET' && deadline && ++reads > 15) deadline.abort();
    await nextTurn();
    request.signal.throwIfAborted();
  });
  let completed = false;
  let previousWrites = 0;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    deadline = null;
    const response = await gateway.api('/api/team-actions', { method: 'POST', body: input });
    const result = await response.json();
    if (response.status === 200) { completed = true; break; }
    assert.equal(response.status, 409);
    assert.equal(result.error, 'team_action_recovery_required', 'deadline expiry is not reported as policy drift');
    const writes = gateway.provider.puts().length;
    assert.ok(writes > previousWrites, 'each interrupted attempt makes forward progress');
    previousWrites = writes;
    gateway.reloadManagement();
  }
  assert.equal(completed, true, 'repeated bounded attempts converge');
  const writes = gateway.provider.puts();
  assert.equal(writes.length, 8);
  assert.equal(new Set(writes.map(({ pathname }) => pathname)).size, 8, 'verified and lost-response writes are not replayed');
  assert.equal(gateway.managementStorage.snapshot(TEAM_KEY).pendingAction.status, 'succeeded');
}));

test('a retry rejects drift on an already verified Team policy before changing another target', async () => fixture(async (gateway) => {
  const input = await sevenSourceTeamRequest(gateway);
  let writes = 0;
  gateway.provider.hook(({ record }) => record.method === 'PUT' && ++writes === 2 ? envelope(null, 503) : undefined);
  assert.equal((await gateway.api('/api/team-actions', { method: 'POST', body: input })).status, 409);
  const completed = gateway.managementStorage.snapshot(TEAM_KEY).pendingAction.journal.find(({ phase }) => phase === 'verified');
  assert.ok(completed);
  const live = [...gateway.provider.state.policies.values()].flat().find(({ id }) => id === completed.policyId);
  live.include.push({ email: { email: 'external-change@example.com' } });
  gateway.provider.hook(undefined);
  const baseline = gateway.provider.requests.length;
  const response = await gateway.api('/api/team-actions', { method: 'POST', body: input });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, 'team_policy_drift');
  assertNoMutation(gateway.provider, baseline);
}));

test('live Team reads reconcile external membership and invalidate stale revisions', async () => fixture(async (gateway) => {
  gateway.env.ANKKA_MANAGEMENT_TOKEN = MANAGEMENT_TOKEN;
  const before = await gateway.view();
  policy(gateway, 'mcp_portal').include.push({ email: { email: NEW_PERSON } });
  const after = await gateway.view();
  assert.ok(after.revision > before.revision);
  assert.ok(after.members.some(({ email }) => email === NEW_PERSON));
  const baseline = gateway.provider.requests.length;
  const response = await gateway.api('/api/team-actions', { method: 'POST', body: changedRequest(before) });
  assert.equal(response.status, 409);
  assertNoMutation(gateway.provider, baseline);
}));

test('rejected management credential performs no writes and replacement restores reads', async () => fixture(async (gateway) => {
  gateway.env.ANKKA_MANAGEMENT_TOKEN = MANAGEMENT_TOKEN;
  gateway.provider.hook(({ record }) => record.pathname.endsWith('/tokens/verify') ? envelope(null, 403) : undefined);
  const baseline = gateway.provider.requests.length;
  assert.equal((await gateway.api('/api/team')).status, 503);
  assert.equal((await gateway.api('/api/source-actions', { method: 'POST', body: {} })).status, 409);
  assertNoMutation(gateway.provider, baseline);
  gateway.env.ANKKA_MANAGEMENT_TOKEN = 'synthetic-replacement-account-token';
  gateway.provider.hook(undefined);
  assert.ok((await gateway.view()).observedAt);
}));

for (const committed of [false, true]) {
  test(`Team resumes a lost policy-write response without losing its journal (committed: ${committed})`, async () => fixture(async (gateway) => {
    const before = await gateway.view();
    const input = changedRequest(before);
    gateway.provider.hook(({ record, state }) => {
      if (record.method !== 'PUT' || !record.pathname.includes('/policies/')) return undefined;
      if (committed) {
        const parts = record.pathname.split('/');
        state.policies.set(parts.at(-3), [{ id: parts.at(-1), ...record.body }]);
      }
      return envelope(null, 503);
    });
    assert.equal((await gateway.api('/api/team-actions', { method: 'POST', body: input })).status, 409);
    const retained = gateway.managementStorage.snapshot(TEAM_KEY);
    assert.equal(retained.pendingAction.status, 'recovery_required');
    assert.equal(retained.pendingAction.journal[0].phase, 'send_armed');
    gateway.provider.hook(undefined);
    const live = await gateway.view();
    if (!committed) assert.ok(live.observedAt);
    else assert.equal(live.observedAt, null, 'partial policy graph is not presented as a complete live membership snapshot');
    const response = await gateway.api('/api/team-actions', { method: 'POST', body: input });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).action.status, 'succeeded');
  }));
}

test('new source applies with the account token, stays default-deny and exposes no consent URL', async () => fixture(async (gateway) => {
  const current = await (await gateway.api('/api/sources')).json();
  const saved = await gateway.api('/api/sources', { method: 'PUT', body: { schemaVersion: 1, revision: current.revision,
    source: { label: 'Additional source', url: NEW_SOURCE_URL, authMode: 'none', enabledTools: ['company_lookup'] },
  } });
  assert.equal(saved.status, 200);
  const sources = await saved.json();
  const source = sources.sources.find((item) => item.url === NEW_SOURCE_URL);
  const response = await gateway.api('/api/source-actions', { method: 'POST', body: { schemaVersion: 1, revision: sources.revision, sourceId: source.id } });
  assert.equal(response.status, 200, await response.clone().text());
  const result = await response.json();
  assert.equal(result.status, 'succeeded');
  assert.equal(Object.hasOwn(result, 'handoffUrl'), false);
  const team = await gateway.view();
  assert.equal(team.members.some((member) => member.sourceIds.includes(source.id)), false);
  for (const object of gateway.objects.values()) {
    assert.doesNotMatch(JSON.stringify([...await object.storage.list()]), /synthetic-account-management-token/);
  }
}));

test('the configured service identity performs the management exercise over the protected routes and is denied everywhere else', async () => {
  await fixture(async (gateway) => {
    gateway.env.ANKKA_SERVICE_CLIENT_ID = SERVICE_CLIENT;
    const status = await gateway.serviceApi('/api/status');
    assert.equal(status.status, 200, await status.clone().text());
    assert.deepEqual((await status.json()).serviceIdentity, { clientId: SERVICE_CLIENT });
    assert.equal((await (await gateway.api('/api/status')).json()).serviceIdentity.clientId, SERVICE_CLIENT);
    assert.equal((await gateway.serviceApi('/api/update')).status, 200);
    const discovered = await gateway.serviceApi('/api/sources/discover', { method: 'POST', body: { url: NEW_SOURCE_URL } });
    assert.equal(discovered.status, 200, await discovered.clone().text());
    const current = await (await gateway.serviceApi('/api/sources')).json();
    const saved = await gateway.serviceApi('/api/sources', { method: 'PUT', body: {
      schemaVersion: 1, revision: current.revision,
      source: { label: 'Automation source', url: NEW_SOURCE_URL, authMode: 'none', enabledTools: ['company_lookup'] },
    } });
    assert.equal(saved.status, 200, await saved.clone().text());
    const drafted = (await saved.json());
    const draft = drafted.sources.find((source) => source.url === NEW_SOURCE_URL);
    const applied = await gateway.serviceApi('/api/source-actions', { method: 'POST', body: { schemaVersion: 1, revision: drafted.revision, sourceId: draft.id } });
    assert.equal(applied.status, 200, await applied.clone().text());
    const action = await applied.json();
    assert.equal(action.status, 'succeeded');
    const readBack = await (await gateway.serviceApi(`/api/source-actions/${action.actionId}`)).json();
    assert.equal(readBack.actorKind, 'service');
    assert.equal(readBack.status, 'succeeded');
    const listed = await (await gateway.serviceApi('/api/source-actions')).json();
    assert.equal(listed.actions.find((entry) => entry.actionId === action.actionId).actorKind, 'service');
    const team = await (await gateway.serviceApi('/api/team')).json();
    assert.equal(team.schemaVersion, 1);
    const granted = await gateway.serviceApi('/api/team-actions', { method: 'POST', body: {
      schemaVersion: 1, expectedRevision: team.revision,
      members: [...team.members, { email: NEW_PERSON, sourceIds: [draft.id] }],
    } });
    assert.equal(granted.status, 200, await granted.clone().text());
    const grant = await granted.json();
    assert.equal(grant.action.status, 'succeeded');
    assert.equal(grant.action.actorKind, 'service');
    const after = await (await gateway.serviceApi('/api/team')).json();
    assert.ok(after.members.some((member) => member.email === NEW_PERSON && member.sourceIds.includes(draft.id)));
    // Default deny: update and teardown action creation and source action cancellation stay human.
    for (const [path, method, body] of [
      ['/api/update-actions', 'POST', { schemaVersion: 1 }], ['/api/teardown-actions', 'POST', { schemaVersion: 1 }],
      [`/api/source-actions/${action.actionId}`, 'DELETE', undefined], ['/api/update-actions/action_' + 'A'.repeat(32), 'GET', undefined],
    ]) {
      const denied = await gateway.serviceApi(path, { method, body });
      assert.equal(denied.status, 403, `${method} ${path}`);
      assert.equal((await denied.json()).error, 'service_operation_denied');
    }
    // A human administrator still acts on those routes.
    assert.notEqual((await gateway.api('/api/update-actions/action_' + 'A'.repeat(32))).status, 403);
  });
});

test('service tokens are refused for an unapproved identity, a wrong audience, a mixed identity, and when no identity is configured', async () => {
  await fixture(async (gateway) => {
    gateway.env.ANKKA_SERVICE_CLIENT_ID = SERVICE_CLIENT;
    const refused = async (token, label) => {
      const response = await gateway.serviceApi('/api/status', { token });
      assert.equal(response.status, 401, label);
      assert.equal((await response.json()).error, 'access_required', label);
    };
    await refused({ clientId: OTHER_CLIENT }, 'unapproved identity');
    await refused({ aud: 'another-application-audience' }, 'wrong audience');
    await refused({ identityHeader: ADMIN }, 'identity header on a service token');
    await refused({ email: ADMIN }, 'email claim without identity header');
    await refused({ email: NEW_PERSON, identityHeader: NEW_PERSON }, 'email claim for a non-administrator');
    delete gateway.env.ANKKA_SERVICE_CLIENT_ID;
    await refused({}, 'service access not configured');
    const unconfigured = await gateway.api('/api/status');
    assert.equal(unconfigured.status, 200, 'administrators unaffected');
    assert.equal((await unconfigured.json()).serviceIdentity, null);
    // A malformed opt-in fails closed for everyone rather than widening access.
    gateway.env.ANKKA_SERVICE_CLIENT_ID = 'not-a-client-id';
    assert.equal((await gateway.serviceApi('/api/status')).status, 401);
    assert.equal((await gateway.api('/api/status')).status, 401);
  });
});

// The dashboard ships in the same release as this Worker and checks every answer against strict schemas of its own.
// Its real client runs here against the real Worker, so a field added on one side only fails in this suite and not in
// a customer's browser: gateway-v0.1.64 shipped a dashboard that refused `/api/status` for its new `serviceIdentity`.
async function dashboardClient(gateway, run) {
  const network = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    if (!v.is(v.string(), input) || !input.startsWith('/')) return network(input, init);
    // The compiled gateway answers this one route with the current-policy preparation.
    const options = { method: init.method ?? 'GET', currentTeardown: init.method === 'POST' && input === '/api/teardown-actions' };
    if (init.body !== undefined) options.body = JSON.parse(init.body);
    return gateway.api(input, options);
  };
  try { return await run(new HttpGatewayAdminApi()); } finally { globalThis.fetch = network; }
}

test('the dashboard can save and reload a Gateway Management draft through its strict API client', async () => fixture(async (gateway) => {
  await dashboardClient(gateway, async (dashboard) => {
    const current = await dashboard.getSources();
    const discovery = await dashboard.discoverSource(`${MANAGEMENT_ORIGIN}/api/mcp`);
    const saved = await dashboard.saveSourceDraft(current.revision, {
      label: 'Gateway Management', url: discovery.endpoint, authMode: 'oauth',
      enabledTools: discovery.tools.map((tool) => tool.name),
    });
    assert.equal(saved.sources.find((source) => source.id === MANAGEMENT_ID).onBehalfOfUser, false);
    assert.deepEqual(await dashboard.getSources(), saved);
    assert.equal((await dashboard.getStatus()).status, 'ready');
    assert.equal(gateway.managementStorage.snapshot(SOURCES_KEY).sources.find((source) => source.id === MANAGEMENT_ID).initialManager, ADMIN);
  });
}));

test('the dashboard client accepts every answer the gateway gives an administrator', async () => fixture(async (gateway) => {
  await dashboardClient(gateway, async (dashboard) => {
    assert.equal((await dashboard.getStatus()).serviceIdentity, null);
    assert.equal((await dashboard.getUpdate()).schemaVersion, 1);
    assert.deepEqual((await dashboard.getSourceActions()).actions, []);

    const discovered = await dashboard.discoverSource(NEW_SOURCE_URL);
    assert.ok(discovered.tools.some((tool) => tool.name === 'company_lookup'));
    const current = await dashboard.getSources();
    const drafted = await dashboard.saveSourceDraft(current.revision, {
      label: 'Dashboard source', url: NEW_SOURCE_URL, authMode: 'none', enabledTools: ['company_lookup'],
    });
    const draft = drafted.sources.find((source) => source.url === NEW_SOURCE_URL);
    const applied = await dashboard.prepareSourceAction(drafted.revision, draft.id);
    assert.equal(applied.status, 'succeeded');
    assert.equal((await dashboard.getSourceAction(applied.actionId)).actorKind, 'human');
    assert.equal((await dashboard.getSourceActions()).actions.find((entry) => entry.actionId === applied.actionId).actorKind, 'human');

    const team = await dashboard.getTeam();
    const granted = await dashboard.prepareTeamAction(team.revision, [...team.members, { email: NEW_PERSON, sourceIds: [draft.id] }]);
    assert.equal(granted.action.status, 'succeeded');
    assert.equal(granted.action.actorKind, 'human');
    assert.equal((await dashboard.getTeamAction(granted.action.actionId)).actorKind, 'human');
    assert.equal((await dashboard.getTeam()).pendingAction.actorKind, 'human'); // the team view carries the last action too

    const teardown = await dashboard.prepareTeardownAction();
    assert.equal((await dashboard.getTeardownAction(teardown.actionId)).status, 'authorization_required');
  });
}));

test('the dashboard client accepts a gateway that admits a service identity and the actions that identity prepared', async () => fixture(async (gateway) => {
  gateway.env.ANKKA_SERVICE_CLIENT_ID = SERVICE_CLIENT;
  const team = await (await gateway.serviceApi('/api/team')).json();
  const granted = await gateway.serviceApi('/api/team-actions', { method: 'POST', body: changedRequest(team) });
  assert.equal(granted.status, 200, await granted.clone().text());
  const { action } = await granted.json();
  assert.equal(action.actorKind, 'service');
  await dashboardClient(gateway, async (dashboard) => {
    assert.deepEqual((await dashboard.getStatus()).serviceIdentity, { clientId: SERVICE_CLIENT });
    assert.equal((await dashboard.getTeamAction(action.actionId)).actorKind, 'service');
  });
}));

// The way back into an interrupted removal rests on these answers: everything the dashboard loads at startup still
// answers once the connected resources are gone, the pointer names the recorded removal, and its status says where it
// stands. Only Team, which reads the deleted policies, answers 503.
test('the dashboard client follows a removal through every status the gateway records and can prepare the next authorization', async () => fixture(async (gateway) => {
  await dashboardClient(gateway, async (dashboard) => {
    assert.equal((await dashboard.getSourceActions()).blockingAction, null);
    const removal = await gateway.currentTeardown();
    assert.equal(removal.prepared.status, 200, await removal.prepared.clone().text());
    const { actionId } = await removal.prepared.json();
    const recorded = async () => {
      assert.deepEqual((await dashboard.getSourceActions()).blockingAction, { kind: 'teardown', actionId });
      return dashboard.getTeardownAction(actionId);
    };
    assert.equal((await recorded()).status, 'authorization_required');
    assert.equal((await dashboard.getTeam()).schemaVersion, 1);

    assert.equal((await removal.send('prove')).status, 200);
    const applied = await removal.send('apply');
    assert.equal(applied.status, 200, await applied.clone().text());
    assert.equal(gateway.provider.liveResourceCount(), 0);
    assert.equal((await recorded()).status, 'gateway_removed');
    assert.equal((await dashboard.getStatus()).status, 'ready');
    assert.equal((await dashboard.getSources()).schemaVersion, 1);
    assert.equal((await dashboard.getUpdate()).schemaVersion, 1);
    await assert.rejects(dashboard.getTeam(), { status: 503 });

    assert.equal((await removal.send('settle')).status, 200);
    assert.deepEqual([(await recorded()).status, (await recorded()).failureCode], ['recovery_required', 'fresh_authorization_required']);
    const next = await dashboard.prepareTeardownAction();
    assert.equal(new URL(next.handoffUrl).pathname, '/__ankka/operation/teardown');
    assert.equal((await dashboard.getTeardownAction(next.actionId)).status, 'authorization_required');
  });
}, await portalOnlyClaim()));

test('the installation record, not the removal journal, tells the dashboard that a removal has begun', async () => fixture(async (gateway) => {
  await dashboardClient(gateway, async (dashboard) => {
    // Before anything is deleted the answer says so, also while a reviewed plan waits for its authorization.
    assert.equal((await dashboard.getSourceActions()).removalStarted, false);
    const removal = await gateway.currentTeardown();
    assert.equal(removal.prepared.status, 200, await removal.prepared.clone().text());
    assert.equal((await dashboard.getSourceActions()).removalStarted, false);
    assert.equal((await removal.send('prove')).status, 200);
    assert.equal((await removal.send('apply')).status, 200);
    assert.equal((await removal.send('settle')).status, 200);
    assert.equal((await dashboard.getSourceActions()).removalStarted, true);

    // The interrupted attempt leaves the journal: a later authorization replaces it, is never used, and expires.
    // The journal then names no removal at all, and the installation's own record still does.
    const next = await dashboard.prepareTeardownAction();
    const journal = gateway.managementStorage.snapshot(TEARDOWNS_KEY);
    await gateway.managementStorage.put(TEARDOWNS_KEY, { ...journal,
      actions: journal.actions.filter((action) => action.actionId === next.actionId)
        .map((action) => ({ ...action, issuedAt: action.issuedAt - 3_600_000, expiresAt: action.expiresAt - 3_600_000 })) });
    gateway.reloadManagement();
    const forgotten = await dashboard.getSourceActions();
    assert.equal(forgotten.blockingAction, null);
    assert.equal(forgotten.removalStarted, true);
    // The way back still works from there.
    const again = await dashboard.prepareTeardownAction();
    assert.equal(new URL(again.handoffUrl).pathname, '/__ankka/operation/teardown');
  });
}, await portalOnlyClaim()));

// A source installation records the running release as the minimum compatible runtime. That is a decision only while
// an older recorded release can still be restored. `/api/sources` names that release in `installEndsRollbackTo` for
// exactly that case, and `/api/update` stops offering a rollback the unchanged rule would refuse.
const EARLIER = Object.freeze({ release: 'gateway-v0.0.9', artifactSha256: `sha256:${'8'.repeat(64)}`,
  versionId: '00000000-0000-4000-8000-000000000008' });
const OFFERED = Object.freeze({ available: true, release: EARLIER.release, artifactSha256: EARLIER.artifactSha256, dataRollback: false });
const EXCLUDED = Object.freeze({ available: false, reason: 'minimum_runtime_release', release: EARLIER.release });

/** The journal of a gateway that was updated to the running release from `previous`. */
async function recordUpdateFrom(gateway, previous = EARLIER) {
  await gateway.view(); // the first Team read creates the Team record, without a minimum
  await gateway.managementStorage.put(UPDATES_KEY, { schemaVersion: 1, revision: 1, actions: [], previous,
    current: { release: gateway.env.ANKKA_GATEWAY_RELEASE, artifactSha256: gateway.env.ANKKA_GATEWAY_RELEASE_SHA256,
      versionId: '00000000-0000-4000-8000-000000000009' } });
}

async function recordMinimumRuntime(gateway, release) {
  await gateway.managementStorage.put(TEAM_KEY, { ...gateway.managementStorage.snapshot(TEAM_KEY),
    minimumRuntimeRelease: release, teardownDisabled: true });
}

async function rollbackAnswers(gateway) {
  const [update, sources] = [await gateway.api('/api/update'), await gateway.api('/api/sources')];
  assert.equal(update.status, 200, await update.clone().text());
  assert.equal(sources.status, 200, await sources.clone().text());
  return { rollback: (await update.json()).rollback, installEndsRollbackTo: (await sources.json()).installEndsRollbackTo };
}

async function prepareRollback(gateway) {
  return gateway.api('/api/update-actions', { method: 'POST', body: { schemaVersion: 1, operation: 'rollback' } });
}

test('a fresh install has no rollback to offer and nothing to decide before its first source', async () => fixture(async (gateway) => {
  assert.deepEqual(await rollbackAnswers(gateway), { rollback: { available: false }, installEndsRollbackTo: null });
  await gateway.view();
  assert.deepEqual(await rollbackAnswers(gateway), { rollback: { available: false }, installEndsRollbackTo: null });
}));

test('an updated gateway without sources offers its rollback and names it as what a source installation ends', async () => fixture(async (gateway) => {
  await recordUpdateFrom(gateway);
  assert.equal(gateway.managementStorage.snapshot(TEAM_KEY).minimumRuntimeRelease, null);
  assert.deepEqual(await rollbackAnswers(gateway), { rollback: OFFERED, installEndsRollbackTo: EARLIER.release });
  // Reading the answers decides nothing: the minimum stays unset and the offered rollback can be prepared.
  assert.equal(gateway.managementStorage.snapshot(TEAM_KEY).minimumRuntimeRelease, null);
  const prepared = await prepareRollback(gateway);
  assert.equal(prepared.status, 200, await prepared.clone().text());
}));

test('a minimum already at the running release excludes the recorded rollback with a fixed reason and leaves nothing to decide', async () => fixture(async (gateway) => {
  await recordUpdateFrom(gateway);
  await recordMinimumRuntime(gateway, gateway.env.ANKKA_GATEWAY_RELEASE);
  assert.deepEqual(await rollbackAnswers(gateway), { rollback: EXCLUDED, installEndsRollbackTo: null });
  // The unchanged rule refuses exactly what is no longer offered.
  const refused = await prepareRollback(gateway);
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error, 'runtime_action_conflict');
}));

test('a minimum below the running release keeps the rollback, and the next source installation is the decision', async () => {
  // Recorded at the earlier release itself, and below it: both still allow the rollback that an installation here ends.
  for (const minimum of [EARLIER.release, 'gateway-v0.0.8']) await fixture(async (gateway) => {
    await recordUpdateFrom(gateway);
    await recordMinimumRuntime(gateway, minimum);
    assert.deepEqual(await rollbackAnswers(gateway), { rollback: OFFERED, installEndsRollbackTo: EARLIER.release }, minimum);
  });
  // A minimum between the two releases has already excluded the target: nothing is left to decide.
  await fixture(async (gateway) => {
    await recordUpdateFrom(gateway, { ...EARLIER, release: 'gateway-v0.0.8' });
    await recordMinimumRuntime(gateway, 'gateway-v0.0.9');
    assert.deepEqual(await rollbackAnswers(gateway), {
      rollback: { ...EXCLUDED, release: 'gateway-v0.0.8' }, installEndsRollbackTo: null,
    });
  });
});

test('a recorded release newer than the running one stays restorable after a source installation, so nothing is named', async () => fixture(async (gateway) => {
  await recordUpdateFrom(gateway, { ...EARLIER, release: 'gateway-v0.2.0' });
  assert.deepEqual(await rollbackAnswers(gateway), {
    rollback: { ...OFFERED, release: 'gateway-v0.2.0' }, installEndsRollbackTo: null,
  });
}));

test('a gateway that cannot install sources names no rollback decision', async () => fixture(async (gateway) => {
  await recordUpdateFrom(gateway);
  delete gateway.env.ANKKA_MANAGEMENT_TOKEN;
  const sources = await (await gateway.api('/api/sources')).json();
  assert.equal(sources.installationEnabled, false);
  assert.equal(sources.installEndsRollbackTo, null);
}));

test('a release received outside an action is named before the journal follows it', async () => fixture(async (gateway) => {
  await gateway.view();
  assert.deepEqual((await (await gateway.api('/api/update')).json()).rollback, { available: false });
  const installed = gateway.env.ANKKA_GATEWAY_RELEASE;
  gateway.env.ANKKA_GATEWAY_RELEASE = 'gateway-v0.1.1';
  gateway.env.ANKKA_GATEWAY_RELEASE_SHA256 = `sha256:${'7'.repeat(64)}`;
  gateway.reloadManagement();
  const journal = canonicalJson(gateway.managementStorage.snapshot(UPDATES_KEY));
  assert.equal((await (await gateway.api('/api/sources')).json()).installEndsRollbackTo, installed);
  assert.equal(canonicalJson(gateway.managementStorage.snapshot(UPDATES_KEY)), journal, 'the sources read writes nothing');
  const followed = await rollbackAnswers(gateway);
  assert.equal(followed.rollback.available, true);
  assert.equal(followed.rollback.release, installed);
  assert.equal(followed.installEndsRollbackTo, installed);
}));

test('the first source installation on an updated gateway turns the named decision into the recorded answer', async () => fixture(async (gateway) => {
  await recordUpdateFrom(gateway);
  const current = await (await gateway.api('/api/sources')).json();
  assert.equal(current.installEndsRollbackTo, EARLIER.release);
  const saved = await gateway.api('/api/sources', { method: 'PUT', body: { schemaVersion: 1, revision: current.revision,
    source: { label: 'Additional source', url: NEW_SOURCE_URL, authMode: 'none', enabledTools: ['company_lookup'] },
  } });
  assert.equal(saved.status, 200, await saved.clone().text());
  const drafted = await saved.json();
  // Saving a draft decides nothing, and the save answers like the read, so the sentence stays beside the control.
  assert.equal(drafted.installEndsRollbackTo, EARLIER.release);
  assert.equal(gateway.managementStorage.snapshot(TEAM_KEY).minimumRuntimeRelease, null);
  const source = drafted.sources.find((item) => item.url === NEW_SOURCE_URL);
  const applied = await gateway.api('/api/source-actions', { method: 'POST', body: { schemaVersion: 1, revision: drafted.revision, sourceId: source.id } });
  assert.equal(applied.status, 200, await applied.clone().text());
  assert.equal((await applied.json()).status, 'succeeded');
  assert.equal(gateway.managementStorage.snapshot(TEAM_KEY).minimumRuntimeRelease, gateway.env.ANKKA_GATEWAY_RELEASE);
  assert.deepEqual(await rollbackAnswers(gateway), { rollback: EXCLUDED, installEndsRollbackTo: null });
  assert.equal((await prepareRollback(gateway)).status, 409);
}));

test('the dashboard client accepts what the gateway says about rollback in every state, around a source installation', async () => fixture(async (gateway) => {
  await dashboardClient(gateway, async (dashboard) => {
    assert.deepEqual((await dashboard.getUpdate()).rollback, { available: false });
    assert.equal((await dashboard.getSources()).installEndsRollbackTo, null);

    await recordUpdateFrom(gateway);
    assert.deepEqual((await dashboard.getUpdate()).rollback, OFFERED);
    const current = await dashboard.getSources();
    assert.equal(current.installEndsRollbackTo, EARLIER.release);
    const drafted = await dashboard.saveSourceDraft(current.revision, {
      label: 'Dashboard source', url: NEW_SOURCE_URL, authMode: 'none', enabledTools: ['company_lookup'],
    });
    assert.equal(drafted.installEndsRollbackTo, EARLIER.release);
    const draft = drafted.sources.find((source) => source.url === NEW_SOURCE_URL);
    assert.equal((await dashboard.prepareSourceAction(drafted.revision, draft.id)).status, 'succeeded');

    assert.equal((await dashboard.getSources()).installEndsRollbackTo, null);
    assert.deepEqual((await dashboard.getUpdate()).rollback, EXCLUDED);
    await assert.rejects(dashboard.prepareRuntimeAction('rollback'), { code: 'runtime_action_conflict' });
  });
}));

test('the dashboard client prepares the rollback the gateway offers', async () => fixture(async (gateway) => {
  await recordUpdateFrom(gateway);
  await dashboardClient(gateway, async (dashboard) => {
    const offered = (await dashboard.getUpdate()).rollback;
    assert.deepEqual(offered, OFFERED);
    const prepared = await dashboard.prepareRuntimeAction('rollback', { release: offered.release, artifactSha256: offered.artifactSha256 });
    assert.equal(prepared.operation, 'rollback');
    assert.equal((await dashboard.getRuntimeAction(prepared.actionId)).to.release, EARLIER.release);
  });
}));

test('removal refused for an unfinished source installation says so through the dashboard client', async () => fixture(async (gateway) => {
  await prepareNewSource(gateway);
  await dashboardClient(gateway, async (dashboard) => {
    await assert.rejects(dashboard.prepareTeardownAction(), (error) => {
      assert.equal(error.code, 'teardown_action_conflict');
      assert.match(error.message, /^Finish or cancel any unfinished connector installation, update or Team change, or wait for an open removal authorization to expire/u);
      return true;
    });
  });
}));

// A sign-in source is saved and installed with nothing enabled. Its tools are chosen from the list Cloudflare synced
// after the operator connected it, as a revision-bound step of its own, and the recorded installation then attaches
// exactly that allowlist. The cases below hold every state, refusal and boundary of that design.
const SIGN_IN_URL = 'https://signin.example.net/mcp';
const CONTROL_KEY = 'ankka-mcp-gateway/management-control/v1';
const SERVERS_PATH = `/client/v4/accounts/${ACCOUNT_ID}/access/ai-controls/mcp/servers`;
const REAL_TOOLS = Object.freeze([
  { name: 'records_search', title: 'Search records', description: 'Search synthetic records.', inputSchema: { type: 'object' },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
  { name: 'records_delete', description: 'Delete one synthetic record.', annotations: { destructiveHint: true } },
  { name: 'records_export' },
]);
const NO_HINTS = { title: null, description: null, readOnlyHint: null, destructiveHint: null, openWorldHint: null };

/** The shared fixture with one more endpoint on its network: a source that answers discovery with the standard sign-in challenge. */
function signInFixture(run, claimInput, url = SIGN_IN_URL) {
  return fixture(async (gateway) => {
    const network = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (input instanceof Request && input.url === url) {
        return new Response(null, { status: 401, headers: {
          'www-authenticate': `Bearer resource_metadata="${new URL(url).origin}/.well-known/oauth-protected-resource"`,
        } });
      }
      return network(input, init);
    };
    try { return await run(gateway); } finally { globalThis.fetch = network; }
  }, claimInput);
}

async function saveSignInDraft(gateway, enabledTools = [], url = SIGN_IN_URL) {
  const current = await (await gateway.api('/api/sources')).json();
  const response = await gateway.api('/api/sources', { method: 'PUT', body: { schemaVersion: 1, revision: current.revision,
    source: { label: 'Sign-in source', url, authMode: 'oauth', enabledTools } } });
  assert.equal(response.status, 200, await response.clone().text());
  const sources = await response.json();
  return { sources, source: sources.sources.find((candidate) => candidate.url === url) };
}

function pausedAction(gateway) {
  return gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY).actions.at(-1);
}

/** Cloudflare creates the server of a sign-in source unconnected: the installation pauses before the Portal. */
function createServersUnconnected(gateway) {
  gateway.provider.hook(({ record, state }) => {
    if (record.method !== 'POST' || record.pathname !== SERVERS_PATH) return undefined;
    const server = { ...record.body, authentication_status: 'required', status: 'waiting', tools: [],
      error: 'synthetic-private-provider-detail' };
    state.servers.set(server.id, server);
    return envelope(server);
  });
}

async function installSignInSource(gateway, { enabledTools = [], draft } = {}) {
  const saved = draft ?? await saveSignInDraft(gateway, enabledTools);
  createServersUnconnected(gateway);
  const response = await gateway.api('/api/source-actions', { method: 'POST',
    body: { schemaVersion: 1, revision: saved.sources.revision, sourceId: saved.source.id } });
  gateway.provider.hook(undefined);
  assert.equal(response.status, 409, await response.clone().text());
  assert.equal((await response.json()).error, 'source_connection_required');
  const action = pausedAction(gateway);
  return { ...saved, action, serverId: action.resources[0].provider.id,
    toolsPath: `/api/source-actions/${action.actionId}/tools` };
}

/** The operator has connected the source in Cloudflare and Cloudflare has synced its catalogue. */
function connectSignInSource(gateway, serverId, tools = REAL_TOOLS, overrides = {}) {
  Object.assign(gateway.provider.state.servers.get(serverId),
    { authentication_status: 'connected', status: 'ready', tools: structuredClone(tools), ...overrides });
}

function chooseTools(gateway, installed, enabledTools, { revision, sourceId, ...request } = {}) {
  return gateway.api(installed.toolsPath, { method: 'POST', ...request, body: { schemaVersion: 1,
    revision: revision ?? gateway.managementStorage.snapshot(SOURCES_KEY).revision,
    sourceId: sourceId ?? installed.source.id, enabledTools } });
}

function resumeInstallation(gateway, installed) {
  return gateway.api(`/api/source-actions/${installed.action.actionId}/renew`, { method: 'POST', body: {
    schemaVersion: 1, revision: gateway.managementStorage.snapshot(SOURCES_KEY).revision, sourceId: installed.source.id } });
}

function portalMapping(gateway, serverId) {
  return gateway.provider.state.portal.servers?.find((mapping) => mapping.server_id === serverId);
}

function manyTools(count, prefix = 'tool_') {
  return Array.from({ length: count }, (_, index) => ({ name: `${prefix}${String(index).padStart(3, '0')}` }));
}

async function refused(response, status, error, reason) {
  assert.equal(response.status, status, await response.clone().text());
  const body = await response.json();
  assert.equal(body.error, error);
  assert.equal(body.reason, reason);
  assert.doesNotMatch(JSON.stringify(body), /synthetic-private/u);
}

test('a sign-in source is saved and installed with no tools: nothing is enabled, nothing is attached, everyone is denied', async () => signInFixture(async (gateway) => {
  const current = await (await gateway.api('/api/sources')).json();
  const save = (source) => gateway.api('/api/sources', { method: 'PUT', body: { schemaVersion: 1, revision: current.revision, source } });
  await refused(await save({ label: 'Public source', url: NEW_SOURCE_URL, authMode: 'none', enabledTools: [] }), 400, 'source_invalid');
  await refused(await save({ label: 'Public source', url: NEW_SOURCE_URL, authMode: 'oauth', enabledTools: [] }), 409, 'source_authentication_changed');
  assert.equal(gateway.managementStorage.snapshot(TEAM_KEY), undefined, 'a refused save arms nothing');
  assert.equal(gateway.managementStorage.snapshot(SOURCES_KEY).sources.some((source) => source.url === NEW_SOURCE_URL), false);

  const beforePortal = structuredClone(gateway.provider.state.portal);
  const baseline = gateway.provider.requests.length;
  const originalPut = gateway.managementStorage.put;
  gateway.managementStorage.put = async (key, value) => {
    if (key === SOURCES_KEY) {
      // Older runtimes cannot read a source without tools: the floor is durable before that record exists.
      const floor = gateway.managementStorage.snapshot(TEAM_KEY);
      assert.equal(floor?.teardownDisabled, true);
      assert.equal(floor.minimumRuntimeRelease, gateway.env.ANKKA_GATEWAY_RELEASE);
    }
    return originalPut(key, value);
  };
  const draft = await saveSignInDraft(gateway);
  gateway.managementStorage.put = originalPut;
  assert.deepEqual([draft.source.enabledTools, draft.source.status, draft.source.authMode, draft.source.onBehalfOfUser], [[], 'draft', 'oauth', false]);
  assertNoMutation(gateway.provider, baseline);

  const installed = await installSignInSource(gateway, { draft });
  const creation = gateway.provider.requests.find((request) => request.method === 'POST' &&
    request.pathname === SERVERS_PATH && request.body.hostname === SIGN_IN_URL);
  assert.deepEqual(Object.keys(creation.body).sort(), ['auth_type', 'description', 'hostname', 'id',
    'is_shared_oauth_callback_enabled', 'name', 'secure_web_gateway'], 'no tool override is sent for a source without tools');
  assert.equal(Object.hasOwn(gateway.provider.state.servers.get(installed.serverId), 'updated_tools'), false);
  assert.deepEqual(gateway.provider.state.portal, beforePortal, 'the source is attached to nothing');
  assert.equal(portalMapping(gateway, installed.serverId), undefined);
  const policies = gateway.provider.state.policies.get(installed.action.resources[2].provider.parentId);
  assert.equal(policies.length, 1);
  assert.deepEqual([policies[0].decision, policies[0].include], ['deny', [{ everyone: {} }]]);
  assert.deepEqual([installed.action.status, installed.action.failureCode, installed.action.resources.length,
    installed.action.pending, installed.action.portalUpdate], ['recovery_required', 'source_connection_required', 3, null, null]);
  assert.equal(JSON.stringify(installed.action).includes('synthetic-private'), false);
  const stored = gateway.managementStorage.snapshot(SOURCES_KEY).sources.find((source) => source.id === draft.source.id);
  assert.deepEqual([stored.status, stored.enabledTools], ['draft', []]);
  const summary = (await (await gateway.api('/api/source-actions')).json()).actions.at(-1);
  assert.deepEqual([summary.state, summary.canRenew, summary.canCancel], ['recovery_required', true, false]);
  assert.equal(summary.connectionUrl,
    `https://dash.cloudflare.com/${ACCOUNT_ID}/one/access-controls/ai-controls/mcp-server/edit/${installed.serverId}`);
  const team = await gateway.api('/api/team');
  assert.equal(team.status, 200, await team.clone().text());
  const view = await team.json();
  assert.deepEqual(view.sources.find((source) => source.id === draft.source.id).enabledTools, []);
  assert.equal(view.members.some((member) => member.sourceIds.includes(draft.source.id)), false);
}));

// Older releases cannot read a source without tools, so for that one draft the save, not the installation, is what
// ends a rollback. The gateway names the release beforehand and reports nothing left to decide in the save's own answer.
test('saving a sign-in source without tools is the rollback decision; a draft an older release can read decides nothing', async () => signInFixture(async (gateway) => {
  await recordUpdateFrom(gateway);
  assert.deepEqual(await rollbackAnswers(gateway), { rollback: OFFERED, installEndsRollbackTo: EARLIER.release });
  const typed = await saveSignInDraft(gateway, ['records_search']);
  assert.equal(typed.sources.installEndsRollbackTo, EARLIER.release);
  assert.equal(gateway.managementStorage.snapshot(TEAM_KEY).minimumRuntimeRelease, null);
  assert.deepEqual(await rollbackAnswers(gateway), { rollback: OFFERED, installEndsRollbackTo: EARLIER.release });

  const bare = await saveSignInDraft(gateway);
  assert.deepEqual(bare.source.enabledTools, []);
  assert.equal(bare.sources.installEndsRollbackTo, null);
  assert.equal(gateway.managementStorage.snapshot(TEAM_KEY).minimumRuntimeRelease, gateway.env.ANKKA_GATEWAY_RELEASE);
  assert.deepEqual(await rollbackAnswers(gateway), { rollback: EXCLUDED, installEndsRollbackTo: null });
  await refused(await prepareRollback(gateway), 409, 'runtime_action_conflict');
}));

test('the real tool list is offered in fixed states, with one provider read and only what the record carries', async () => signInFixture(async (gateway) => {
  const installed = await installSignInSource(gateway);
  const server = gateway.provider.state.servers.get(installed.serverId);
  const offered = async (state) => {
    const baseline = gateway.provider.requests.length;
    const writes = gateway.managementStorage.writes.length;
    const response = await gateway.api(installed.toolsPath);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(gateway.provider.requests.slice(baseline).map(({ method, pathname }) => `${method} ${pathname}`),
      [`GET ${SERVERS_PATH}/${installed.serverId}`], 'one provider read per request');
    assert.equal(gateway.managementStorage.writes.length, writes, 'a read writes nothing');
    const body = await response.json();
    assert.deepEqual(Object.keys(body).sort(), ['actionId', 'schemaVersion', 'sourceId', 'state', 'tools']);
    assert.deepEqual([body.schemaVersion, body.actionId, body.sourceId, body.state],
      [1, installed.action.actionId, installed.source.id, state]);
    if (state !== 'ready') assert.deepEqual(body.tools, []);
    assert.doesNotMatch(JSON.stringify(body), /synthetic-private/u);
    return body.tools;
  };
  await offered('connection_required');
  server.authentication_status = 'stale';
  await offered('connection_required');
  Object.assign(server, { authentication_status: 'connected', status: 'waiting' });
  await offered('sync_required');
  server.status = 'error';
  await offered('sync_required');
  Object.assign(server, { status: 'ready', tools: 'not-a-list' });
  await offered('sync_required');

  connectSignInSource(gateway, installed.serverId, [
    ...REAL_TOOLS,
    { name: 'long_text', title: 't'.repeat(161), description: 'd'.repeat(2_001) },
    { name: 'control_text', description: 'line one\nline two', annotations: { readOnlyHint: 'yes', destructiveHint: 1 } },
    { name: 'provider_fields', enabled: true, alias: 'synthetic-private-alias',
      inputSchema: { type: 'object', properties: { token: { type: 'string', description: 'synthetic-private-schema' } } } },
  ]);
  const tools = await offered('ready');
  assert.deepEqual(tools, [
    { name: 'control_text', ...NO_HINTS },
    { name: 'long_text', ...NO_HINTS },
    { name: 'provider_fields', ...NO_HINTS },
    { name: 'records_delete', ...NO_HINTS, description: 'Delete one synthetic record.', destructiveHint: true },
    { name: 'records_export', ...NO_HINTS },
    { name: 'records_search', title: 'Search records', description: 'Search synthetic records.',
      readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  ], 'sorted by name; an absent or oversized text and an absent hint are null, nothing is derived');
  assert.equal(tools.some((tool) => Object.hasOwn(tool, 'defaultSelected')), false);

  connectSignInSource(gateway, installed.serverId, manyTools(500));
  assert.equal((await offered('ready')).length, 500);
  for (const unsupported of [manyTools(501), [...REAL_TOOLS, { name: 'records_export' }], [{ name: 'has space' }],
    [{ name: 'n'.repeat(129) }], ['records_search'], [{ title: 'No name' }], [null]]) {
    connectSignInSource(gateway, installed.serverId, unsupported);
    await offered('unsupported');
  }

  connectSignInSource(gateway, installed.serverId);
  const failing = async (answer, status, error, reads = 1) => {
    gateway.provider.hook(({ record }) => record.method === 'GET' && record.pathname === `${SERVERS_PATH}/${installed.serverId}`
      ? answer() : undefined);
    const baseline = gateway.provider.requests.length;
    await refused(await gateway.api(installed.toolsPath), status, error);
    assert.equal(gateway.provider.requests.length - baseline, reads);
    gateway.provider.hook(undefined);
  };
  const providerError = (status) => () => Response.json({ success: false, result: null,
    errors: [{ code: 10000, message: 'synthetic-private-provider-detail' }] }, { status });
  await failing(providerError(503), 502, 'source_catalogue_unavailable');
  await failing(providerError(404), 502, 'source_catalogue_unavailable');
  await failing(() => envelope({ ...server, id: 'another-server' }), 502, 'source_catalogue_unavailable');
  for (const overflow of ['1e400', '-1e400']) {
    await failing(() => new Response(`{"success":true,"result":${JSON.stringify(server)},"extra":{"values":[${overflow}]}}`,
      { headers: { 'content-type': 'application/json' } }), 502, 'source_catalogue_unavailable');
  }
  await failing(() => { throw new Error('synthetic-private-network-detail'); }, 502, 'source_catalogue_unavailable');
  await failing(providerError(403), 409, 'management_credential_required');
  delete gateway.env.ANKKA_MANAGEMENT_TOKEN;
  await failing(() => envelope(server), 409, 'management_credential_required', 0);
}));

test('only the initiating administrator of an exactly paused sign-in installation may read or choose its tools', async () => signInFixture(async (gateway) => {
  const installed = await installSignInSource(gateway);
  connectSignInSource(gateway, installed.serverId);
  const choice = { method: 'POST', body: { schemaVersion: 1, revision: installed.sources.revision,
    sourceId: installed.source.id, enabledTools: ['records_search'] } };
  const stored = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY);
  const storedSources = gateway.managementStorage.snapshot(SOURCES_KEY);
  // Neither route spends a provider read or a write on a caller or an installation it refuses.
  const untouched = async (run) => {
    const baseline = gateway.provider.requests.length;
    const writes = gateway.managementStorage.writes.length;
    await run();
    assert.equal(gateway.provider.requests.length, baseline);
    assert.equal(gateway.managementStorage.writes.length, writes);
  };
  await untouched(async () => {
    const unknown = `/api/source-actions/action_${'U'.repeat(32)}/tools`;
    await refused(await gateway.api(unknown), 404, 'source_action_not_found');
    await refused(await gateway.api(unknown, choice), 404, 'source_action_not_found');
    await refused(await gateway.api(`${installed.toolsPath}/more`), 404, 'source_action_not_found');
    await refused(await gateway.api(installed.toolsPath, { email: OWNER }), 409, 'source_tools_unavailable');
    await refused(await gateway.api(installed.toolsPath, { ...choice, email: OWNER }), 409, 'source_tools_unavailable');
    await refused(await gateway.api(installed.toolsPath, { email: MEMBER }), 401, 'access_required');
    await refused(await gateway.api(installed.toolsPath, { ...choice, email: MEMBER }), 401, 'access_required');
    await refused(await gateway.api(installed.toolsPath, { ...choice, extraHeaders: { origin: 'https://other.example.com' } }), 403, 'origin_required');
    gateway.env.ANKKA_SERVICE_CLIENT_ID = SERVICE_CLIENT;
    await refused(await gateway.serviceApi(installed.toolsPath), 403, 'service_operation_denied');
    await refused(await gateway.serviceApi(installed.toolsPath, choice), 403, 'service_operation_denied');
    delete gateway.env.ANKKA_SERVICE_CLIENT_ID;
  });

  const { initialPolicyVersion, ...legacyProfile } = installed.action;
  assert.equal(initialPolicyVersion, 2);
  for (const [label, action] of [
    ['waiting for authorization', { ...installed.action, status: 'authorization_required', failureCode: null }],
    ['applying', { ...installed.action, status: 'applying', failureCode: null }],
    ['completed', { ...installed.action, status: 'succeeded', failureCode: null }],
    ['closed', { ...installed.action, status: 'failed' }],
    ['another recovery reason', { ...installed.action, failureCode: 'source_action_recovery_required' }],
    ['a receipt missing behind a pending write', { ...installed.action, resources: installed.action.resources.slice(0, 2),
      pending: { kind: 'source_access_policy', phase: 'send_armed', provider: null } }],
    ['a recorded Portal write', { ...installed.action, portalUpdate: { phase: 'send_armed', desiredHash: installed.action.sourceHash } }],
    ['the legacy policy profile', legacyProfile],
    ['a BigQuery setup', { ...installed.action, bigquerySetupStarted: true }],
  ]) {
    await gateway.managementStorage.put(SOURCE_ACTIONS_KEY, { ...stored, actions: [action] });
    await untouched(async () => {
      await refused(await gateway.api(installed.toolsPath), 409, 'source_tools_unavailable');
      const response = await gateway.api(installed.toolsPath, choice);
      assert.equal(response.status, 409, label);
      assert.equal((await response.json()).error, 'source_tools_unavailable', label);
    });
  }
  await gateway.managementStorage.put(SOURCE_ACTIONS_KEY, stored);

  // The draft the action was approved for is the only one a choice may re-bind.
  await gateway.managementStorage.put(SOURCES_KEY, { ...storedSources, sources: storedSources.sources.map((source) =>
    source.id === installed.source.id ? { ...source, label: 'Relabelled source' } : source) });
  await untouched(async () => {
    await refused(await gateway.api(installed.toolsPath), 409, 'source_action_conflict', 'draft_changed');
    await refused(await gateway.api(installed.toolsPath, choice), 409, 'source_action_conflict', 'draft_changed');
  });
  await gateway.managementStorage.put(SOURCES_KEY, { ...storedSources, sources: storedSources.sources.map((source) =>
    source.id === installed.source.id ? { ...source, status: 'installed', enabledTools: ['records_search'] } : source) });
  await untouched(async () => refused(await gateway.api(installed.toolsPath, choice), 409, 'source_tools_unavailable'));
  await gateway.managementStorage.put(SOURCES_KEY, storedSources);
  await gateway.managementStorage.put(SOURCE_ACTIONS_KEY, { schemaVersion: 1, revision: 'corrupt', actions: [] });
  await untouched(async () => refused(await gateway.api(installed.toolsPath), 409, 'source_action_state_unavailable'));
}));

test('a tool choice re-binds the paused installation in one write, and the resume attaches exactly those tools', async () => signInFixture(async (gateway) => {
  const installed = await installSignInSource(gateway);
  connectSignInSource(gateway, installed.serverId);
  const before = pausedAction(gateway);
  const beforeSources = gateway.managementStorage.snapshot(SOURCES_KEY);
  const beforePortal = structuredClone(gateway.provider.state.portal);
  const puts = [];
  const originalPut = gateway.managementStorage.put;
  gateway.managementStorage.put = async (key, value) => {
    puts.push(v.is(v.string(), key) ? [key] : Object.keys(key).sort());
    return originalPut(key, value);
  };
  let baseline = gateway.provider.requests.length;
  const response = await chooseTools(gateway, installed, ['records_export', 'records_search']);
  gateway.managementStorage.put = originalPut;
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(await response.json(), { schemaVersion: 1, actionId: before.actionId, sourceId: installed.source.id,
    revision: beforeSources.revision + 1, enabledTools: ['records_export', 'records_search'] });
  assert.deepEqual(gateway.provider.requests.slice(baseline).map(({ method, pathname }) => `${method} ${pathname}`),
    [`GET ${SERVERS_PATH}/${installed.serverId}`], 'one provider read, no provider write');
  assert.deepEqual(puts, [[SOURCE_ACTIONS_KEY, SOURCES_KEY].sort()], 'the draft and its action change in one atomic write');

  const sources = gateway.managementStorage.snapshot(SOURCES_KEY);
  const source = sources.sources.find((candidate) => candidate.id === installed.source.id);
  const after = pausedAction(gateway);
  assert.deepEqual([sources.revision, source.status, source.enabledTools],
    [beforeSources.revision + 1, 'draft', ['records_export', 'records_search']]);
  assert.equal(after.sourceRevision, sources.revision);
  assert.equal(after.sourceHash, await prefixedSha256({ id: source.id, label: source.label, url: source.url,
    authMode: source.authMode, onBehalfOfUser: source.onBehalfOfUser, enabledTools: source.enabledTools }));
  assert.notEqual(after.sourceHash, before.sourceHash);
  assert.notEqual(after.resources[0].desiredHash, before.resources[0].desiredHash, 'the server receipt covers the tool policy');
  assert.deepEqual({ ...after.resources[0], desiredHash: null }, { ...before.resources[0], desiredHash: null });
  assert.deepEqual(after.resources.slice(1), before.resources.slice(1), 'the application and policy receipts cover no tool');
  for (const field of ['actionId', 'actionKeyHash', 'actorEmail', 'issuedAt', 'expiresAt', 'status', 'pending',
    'portalUpdate', 'initialPolicyVersion', 'sourceId']) assert.deepEqual(after[field], before[field], field);
  assert.equal(after.failureCode, 'source_tools_chosen');
  assert.deepEqual(gateway.provider.state.portal, beforePortal, 'a choice attaches nothing');
  const summary = (await (await gateway.api('/api/source-actions')).json()).actions.at(-1);
  assert.deepEqual([summary.state, summary.failureCode, summary.canRenew, summary.canCancel],
    ['recovery_required', 'source_tools_chosen', true, false]);
  assert.ok(summary.connectionUrl);

  gateway.reloadManagement(); // an object restart between the choice and the resume loses nothing
  baseline = gateway.provider.requests.length;
  const resumed = await resumeInstallation(gateway, installed);
  assert.equal(resumed.status, 200, await resumed.clone().text());
  assert.equal((await resumed.json()).status, 'succeeded');
  const mutations = gateway.provider.requests.slice(baseline).filter(({ method }) => method !== 'GET');
  assert.deepEqual(mutations.map(({ method, pathname }) => `${method} ${pathname.includes('/mcp/portals/')}`), ['PUT true']);
  const mapping = portalMapping(gateway, installed.serverId);
  assert.deepEqual([mapping.default_disabled, mapping.on_behalf, mapping.updated_tools], [true, false,
    [{ name: 'records_export', enabled: true }, { name: 'records_search', enabled: true }]], 'exactly the chosen tools, nothing else');
  assert.equal(Object.hasOwn(gateway.provider.state.servers.get(installed.serverId), 'updated_tools'), false,
    'the server record is never updated: the Portal mapping is where the allowlist is enforced');
  const installedSource = gateway.managementStorage.snapshot(SOURCES_KEY).sources.find((candidate) => candidate.id === source.id);
  assert.deepEqual([installedSource.status, installedSource.enabledTools], ['installed', source.enabledTools]);
  const policies = gateway.provider.state.policies.get(after.resources[2].provider.parentId);
  assert.deepEqual([policies.length, policies[0].decision, policies[0].include], [1, 'deny', [{ everyone: {} }]]);
  assert.equal((await gateway.view()).members.some((member) => member.sourceIds.includes(source.id)), false);
  assert.deepEqual(gateway.managementStorage.snapshot(CONTROL_KEY).sourceOwnership
    .find((entry) => entry.sourceId === source.id).resources, after.resources);
  await refused(await gateway.api(installed.toolsPath), 409, 'source_tools_unavailable');

  // Removal re-derives every receipt hash from the installed source: it accepts the re-bound server receipt.
  const teardown = await gateway.currentTeardown();
  assert.equal(teardown.prepared.status, 200, await teardown.prepared.clone().text());
  assert.equal((await teardown.send('prove')).status, 200);
  const removed = await teardown.send('apply');
  assert.equal(removed.status, 200, await removed.clone().text());
  assert.equal(gateway.provider.liveResourceCount(), 0);
}, await portalOnlyClaim()));

test('a tool choice is refused for any body, revision, list or lifecycle state the design does not allow', async () => signInFixture(async (gateway) => {
  const installed = await installSignInSource(gateway);
  connectSignInSource(gateway, installed.serverId);
  const storedActions = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY);
  const storedSources = gateway.managementStorage.snapshot(SOURCES_KEY);
  const beforePortal = structuredClone(gateway.provider.state.portal);
  const unchanged = async (run, reads) => {
    const baseline = gateway.provider.requests.length;
    await run();
    const requests = gateway.provider.requests.slice(baseline);
    assert.equal(requests.length, reads);
    assert.equal(requests.every(({ method }) => method === 'GET'), true);
    assert.deepEqual(gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY), storedActions);
    assert.deepEqual(gateway.managementStorage.snapshot(SOURCES_KEY), storedSources);
    assert.deepEqual(gateway.provider.state.portal, beforePortal);
  };
  const body = { schemaVersion: 1, revision: storedSources.revision, sourceId: installed.source.id, enabledTools: ['records_search'] };
  for (const invalid of [
    { ...body, enabledTools: [] }, { ...body, enabledTools: ['records_search', 'records_export'] },
    { ...body, enabledTools: ['records_search', 'records_search'] }, { ...body, enabledTools: ['has space'] },
    { ...body, enabledTools: ['*'] }, { ...body, enabledTools: manyTools(501).map(({ name }) => name) },
    { ...body, enabledTools: 'records_search' }, { ...body, schemaVersion: 2 }, { ...body, revision: 0 },
    { ...body, revision: '1' }, { ...body, sourceId: 'source-1' }, { ...body, actionId: installed.action.actionId },
    { schemaVersion: 1, revision: body.revision, sourceId: body.sourceId },
    { ...body, enabledTools: manyTools(500, 'n'.repeat(250)).map(({ name }) => name) },
  ]) await unchanged(async () => refused(await gateway.api(installed.toolsPath, { method: 'POST', body: invalid }), 400, 'source_tools_invalid'), 0);

  await unchanged(async () => refused(await chooseTools(gateway, installed, body.enabledTools, { revision: body.revision + 1 }),
    409, 'source_action_conflict', 'draft_changed'), 0);
  await unchanged(async () => refused(await chooseTools(gateway, installed, body.enabledTools, { sourceId: 'source-0000000000000000' }),
    409, 'source_action_conflict', 'draft_changed'), 0);
  await unchanged(async () => refused(await chooseTools(gateway, installed, ['records_purge', 'records_search']),
    409, 'source_tools_mismatch'), 1);

  const server = gateway.provider.state.servers.get(installed.serverId);
  for (const [change, error] of [
    [{ authentication_status: 'required' }, 'source_connection_required'],
    [{ authentication_status: 'connected', status: 'waiting' }, 'source_sync_required'],
    [{ status: 'ready', tools: manyTools(501) }, 'source_tools_unsupported'],
  ]) {
    Object.assign(server, change);
    await unchanged(async () => refused(await chooseTools(gateway, installed, ['tool_000']), 409, error), 1);
  }
  connectSignInSource(gateway, installed.serverId);
  gateway.provider.hook(({ record }) => record.method === 'GET' && record.pathname === `${SERVERS_PATH}/${installed.serverId}`
    ? Response.json({ success: false, errors: [{ code: 10000, message: 'synthetic-private-provider-detail' }] }, { status: 403 }) : undefined);
  await unchanged(async () => refused(await chooseTools(gateway, installed, body.enabledTools), 409, 'management_credential_required'), 1);
  gateway.provider.hook(({ record }) => record.method === 'GET' && record.pathname === `${SERVERS_PATH}/${installed.serverId}`
    ? envelope(null, 503) : undefined);
  await unchanged(async () => refused(await chooseTools(gateway, installed, body.enabledTools), 502, 'source_catalogue_unavailable'), 1);
  gateway.provider.hook(undefined);

  // Another lifecycle action blocks the choice as it blocks a renewal; no provider read is spent.
  const update = await runtimeAction(gateway, { operation: 'update', release: 'gateway-v9.9.9' });
  assert.equal((await update.prepare()).status, 200);
  await unchanged(async () => refused(await chooseTools(gateway, installed, body.enabledTools),
    409, 'source_action_conflict', 'lifecycle_pending'), 0);
}));

for (const committed of [false, true]) {
  test(`an interrupted tool choice is all-or-nothing, and its lost response is safe to repeat (committed: ${committed})`, async () => signInFixture(async (gateway) => {
    const installed = await installSignInSource(gateway);
    connectSignInSource(gateway, installed.serverId);
    const before = { actions: gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY), sources: gateway.managementStorage.snapshot(SOURCES_KEY) };
    const originalPut = gateway.managementStorage.put;
    gateway.managementStorage.put = async (key, value) => {
      if (!Object.hasOwn(key, SOURCES_KEY)) return originalPut(key, value);
      assert.deepEqual(Object.keys(key).sort(), [SOURCE_ACTIONS_KEY, SOURCES_KEY].sort());
      const action = key[SOURCE_ACTIONS_KEY].actions.at(-1);
      assert.equal(action.sourceRevision, key[SOURCES_KEY].revision, 'the action and the draft it is bound to travel together');
      if (committed) await originalPut(key);
      throw new Error('synthetic local commit interruption');
    };
    const interrupted = await chooseTools(gateway, installed, ['records_search'], { revision: before.sources.revision });
    gateway.managementStorage.put = originalPut;
    assert.equal(interrupted.status, 503);
    gateway.reloadManagement();
    if (!committed) {
      assert.deepEqual(gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY), before.actions);
      assert.deepEqual(gateway.managementStorage.snapshot(SOURCES_KEY), before.sources);
      const repeated = await chooseTools(gateway, installed, ['records_search'], { revision: before.sources.revision });
      assert.equal(repeated.status, 200, await repeated.clone().text());
    } else {
      // The repeat carries the revision the client last saw: refused, and nothing is applied twice.
      const writes = gateway.managementStorage.writes.length;
      await refused(await chooseTools(gateway, installed, ['records_search'], { revision: before.sources.revision }),
        409, 'source_action_conflict', 'draft_changed');
      assert.equal(gateway.managementStorage.writes.length, writes);
    }
    const bound = pausedAction(gateway);
    const sources = gateway.managementStorage.snapshot(SOURCES_KEY);
    assert.deepEqual([sources.revision, bound.sourceRevision, bound.failureCode],
      [before.sources.revision + 1, before.sources.revision + 1, 'source_tools_chosen']);

    // The same choice on the bound revision writes nothing; a different one re-binds again while still paused.
    const writes = gateway.managementStorage.writes.length;
    const same = await chooseTools(gateway, installed, ['records_search']);
    assert.equal(same.status, 200);
    assert.equal((await same.json()).revision, sources.revision);
    assert.equal(gateway.managementStorage.writes.length, writes);
    const changed = await chooseTools(gateway, installed, ['records_export']);
    assert.equal(changed.status, 200);
    assert.equal((await changed.json()).revision, sources.revision + 1);
    assert.equal(pausedAction(gateway).sourceRevision, sources.revision + 1);

    // Once a resume has recorded a Portal write, the installation is no longer exactly paused.
    gateway.provider.hook(({ record }) => record.method === 'PUT' && record.pathname.includes('/mcp/portals/')
      ? envelope(null, 503) : undefined);
    assert.equal((await resumeInstallation(gateway, installed)).status, 409);
    gateway.provider.hook(undefined);
    assert.equal(pausedAction(gateway).portalUpdate.phase, 'send_armed');
    await refused(await chooseTools(gateway, installed, ['records_search']), 409, 'source_tools_unavailable');
    await refused(await gateway.api(installed.toolsPath), 409, 'source_tools_unavailable');
  }));
}

test('with nothing chosen the installation stays paused with a fixed reason and the Portal is never written', async () => signInFixture(async (gateway) => {
  const installed = await installSignInSource(gateway);
  const beforePortal = structuredClone(gateway.provider.state.portal);
  connectSignInSource(gateway, installed.serverId);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const baseline = gateway.provider.requests.length;
    await refused(await resumeInstallation(gateway, installed), 409, 'source_tools_required');
    assertNoMutation(gateway.provider, baseline);
    const action = pausedAction(gateway);
    assert.deepEqual([action.status, action.failureCode, action.pending, action.portalUpdate, action.resources.length],
      ['recovery_required', 'source_tools_required', null, null, 3]);
    assert.deepEqual(gateway.provider.state.portal, beforePortal);
    const summary = (await (await gateway.api('/api/source-actions')).json()).actions.at(-1);
    assert.deepEqual([summary.canRenew, summary.failureCode], [true, 'source_tools_required']);
  }
  const source = gateway.managementStorage.snapshot(SOURCES_KEY).sources.find((candidate) => candidate.id === installed.source.id);
  assert.deepEqual([source.status, source.enabledTools], ['draft', []]);

  // A Portal that already maps this server with nothing enabled was changed elsewhere: drift, never completion.
  gateway.provider.state.portal.servers = [...(gateway.provider.state.portal.servers ?? []),
    { id: installed.serverId, server_id: installed.serverId, default_disabled: true, on_behalf: false, updated_tools: [] }];
  const baseline = gateway.provider.requests.length;
  await refused(await resumeInstallation(gateway, installed), 409, 'portal_drift');
  assertNoMutation(gateway.provider, baseline);
  const drifted = gateway.managementStorage.snapshot(SOURCES_KEY).sources.find((candidate) => candidate.id === installed.source.id);
  assert.equal(drifted.status, 'draft', 'a source without tools is never recorded as installed');
  assert.equal(gateway.managementStorage.snapshot(CONTROL_KEY).sourceOwnership.some((entry) => entry.sourceId === installed.source.id), false);
}));

for (const typo of [false, true]) {
  test(`an installation paused with typed names keeps working${typo ? ', and a typed name can be corrected from the real list' : ''}`, async () => signInFixture(async (gateway) => {
    const typed = typo ? ['records_serch'] : ['records_export', 'records_search'];
    const draft = await saveSignInDraft(gateway, typed);
    assert.equal(gateway.managementStorage.snapshot(TEAM_KEY), undefined, 'a draft that names tools arms nothing, as before');
    const installed = await installSignInSource(gateway, { draft });
    const creation = gateway.provider.requests.find((request) => request.method === 'POST' &&
      request.pathname === SERVERS_PATH && request.body.hostname === SIGN_IN_URL);
    assert.deepEqual(creation.body.updated_tools, typed.map((name) => ({ name, enabled: true })), 'the creation body is the one it always was');
    connectSignInSource(gateway, installed.serverId);
    if (typo) {
      await refused(await resumeInstallation(gateway, installed), 409, 'source_tools_mismatch');
      assert.equal(portalMapping(gateway, installed.serverId), undefined);
      const corrected = await chooseTools(gateway, installed, ['records_search']);
      assert.equal(corrected.status, 200, await corrected.clone().text());
    }
    const resumed = await resumeInstallation(gateway, installed);
    assert.equal(resumed.status, 200, await resumed.clone().text());
    assert.deepEqual(portalMapping(gateway, installed.serverId).updated_tools,
      (typo ? ['records_search'] : typed).map((name) => ({ name, enabled: true })));
  }));
}

test('a public source keeps its flow byte for byte and is refused by the tool choice routes', async () => signInFixture(async (gateway) => {
  const prepared = await prepareNewSource(gateway);
  assert.equal(gateway.managementStorage.snapshot(TEAM_KEY), undefined, 'saving and preparing a public draft arms nothing');
  createServersUnconnected(gateway);
  assert.equal((await gateway.apply(prepared, {}, null)).status, 409);
  gateway.provider.hook(undefined);
  const action = pausedAction(gateway);
  assert.equal(action.failureCode, 'source_connection_required');
  const creation = gateway.provider.requests.find((request) => request.method === 'POST' && request.pathname === SERVERS_PATH &&
    request.body.hostname === NEW_SOURCE_URL);
  assert.deepEqual(creation.body, { id: action.resources[0].key, name: 'Additional source', hostname: NEW_SOURCE_URL,
    auth_type: 'unauthenticated', secure_web_gateway: false, description: action.resources[0].marker,
    updated_tools: [{ name: 'company_lookup', enabled: true }] });
  assert.equal(action.sourceHash, await prefixedSha256({ id: prepared.source.id, label: 'Additional source', url: NEW_SOURCE_URL,
    authMode: 'none', onBehalfOfUser: false, enabledTools: ['company_lookup'] }));
  const summary = (await (await gateway.api('/api/source-actions')).json()).actions.at(-1);
  assert.deepEqual(Object.keys(summary).sort(), ['actionId', 'actorKind', 'canCancel', 'canRenew', 'connectionUrl', 'expiresAt',
    'failureCode', 'issuedAt', 'schemaVersion', 'sourceId', 'state', 'status'], 'no answer gained a field');
  const baseline = gateway.provider.requests.length;
  const path = `/api/source-actions/${action.actionId}/tools`;
  await refused(await gateway.api(path), 409, 'source_tools_unavailable');
  await refused(await gateway.api(path, { method: 'POST', body: { schemaVersion: 1, revision: prepared.sources.revision,
    sourceId: prepared.source.id, enabledTools: ['company_lookup'] } }), 409, 'source_tools_unavailable');
  assert.equal(gateway.provider.requests.length, baseline);
  // Connected and synced, it resumes exactly as it always did.
  connectSignInSource(gateway, action.resources[0].provider.id, [{ name: 'company_lookup' }], { authentication_status: 'not_required' });
  const resumed = await gateway.api(`/api/source-actions/${action.actionId}/renew`, { method: 'POST',
    body: { schemaVersion: 1, revision: prepared.sources.revision, sourceId: prepared.source.id } });
  assert.equal(resumed.status, 200, await resumed.clone().text());
  assert.deepEqual(portalMapping(gateway, action.resources[0].provider.id).updated_tools, [{ name: 'company_lookup', enabled: true }]);
}));

test('a choice holds the 500-tool bound and the bound of the source record', async () => signInFixture(async (gateway) => {
  // Fill the record with drafts until only a small choice still fits under its 1 MiB bound.
  const filler = (index) => ({ id: `source-${String(index).padStart(16, '0')}`, label: `Filler source ${index}`,
    url: `https://filler-${index}.example.net/mcp`, authMode: 'none', onBehalfOfUser: false,
    enabledTools: manyTools(500, `${'f'.repeat(120)}_`).map(({ name }) => name), status: 'draft' });
  const record = gateway.managementStorage.snapshot(SOURCES_KEY);
  const size = (value) => Buffer.byteLength(canonicalJson(value));
  const room = 1024 * 1024 - 20_000; // what stays free: enough for 499 short names, not for 500 long ones
  let index = 1;
  for (; size(record) + size(filler(index)) < room; index += 1) record.sources.push(filler(index));
  const partial = filler(index);
  while (size(record) + size(partial) >= room) partial.enabledTools.pop();
  record.sources.push(partial);
  assert.ok(record.sources.length <= 32 && partial.enabledTools.length > 0);
  await gateway.managementStorage.put(SOURCES_KEY, { ...record, revision: record.revision + 1 });

  const installed = await installSignInSource(gateway);
  const long = manyTools(500, `${'t'.repeat(124)}_`);
  assert.equal(long[0].name.length, 128);
  connectSignInSource(gateway, installed.serverId, long);
  const stored = { actions: gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY), sources: gateway.managementStorage.snapshot(SOURCES_KEY) };
  await refused(await chooseTools(gateway, installed, long.map(({ name }) => name)), 413, 'source_capacity_exceeded');
  assert.deepEqual(gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY), stored.actions);
  assert.deepEqual(gateway.managementStorage.snapshot(SOURCES_KEY), stored.sources);

  // A list of five hundred tools is offered whole; what is chosen from it is attached, and only that.
  const names = manyTools(500).map(({ name }) => name);
  connectSignInSource(gateway, installed.serverId, manyTools(500));
  const chosen = await chooseTools(gateway, installed, names.slice(0, 499));
  assert.equal(chosen.status, 200, await chosen.clone().text());
  const resumed = await resumeInstallation(gateway, installed);
  assert.equal(resumed.status, 200, await resumed.clone().text());
  const mapping = portalMapping(gateway, installed.serverId);
  assert.deepEqual(mapping.updated_tools.map(({ name }) => name).sort(), names.slice(0, 499));
  assert.equal(mapping.updated_tools.some(({ name }) => name === names[499]), false, 'a tool that was not chosen is not enabled');
}));

test('the dashboard client accepts every answer of the sign-in source flow', async () => signInFixture(async (gateway) => {
  await dashboardClient(gateway, async (dashboard) => {
    const discovered = await dashboard.discoverSource(SIGN_IN_URL);
    assert.deepEqual([discovered.status, discovered.authentication, discovered.tools], ['authorization_required', 'oauth', []]);
    const current = await dashboard.getSources();
    const drafted = await dashboard.saveSourceDraft(current.revision, { label: 'Sign-in source', url: SIGN_IN_URL, authMode: 'oauth', enabledTools: [] });
    const draft = drafted.sources.find((source) => source.url === SIGN_IN_URL);
    assert.deepEqual(draft.enabledTools, []);
    await assert.rejects(dashboard.saveSourceDraft(drafted.revision, { label: 'Public source', url: NEW_SOURCE_URL, authMode: 'none', enabledTools: [] }),
      { status: 400, code: 'source_invalid' });

    createServersUnconnected(gateway);
    await assert.rejects(dashboard.prepareSourceAction(drafted.revision, draft.id), { status: 409, code: 'source_connection_required' });
    gateway.provider.hook(undefined);
    const paused = (await dashboard.getSourceActions()).actions.at(-1);
    assert.deepEqual([paused.state, paused.failureCode, paused.canRenew], ['recovery_required', 'source_connection_required', true]);
    assert.ok(paused.connectionUrl);
    assert.deepEqual((await dashboard.getSources()).sources.find((source) => source.id === draft.id).enabledTools, []);
    assert.deepEqual((await dashboard.getTeam()).sources.find((source) => source.id === draft.id).enabledTools, []);

    const serverId = pausedAction(gateway).resources[0].provider.id;
    const server = gateway.provider.state.servers.get(serverId);
    assert.deepEqual(await dashboard.getSourceActionTools(paused.actionId),
      { schemaVersion: 1, actionId: paused.actionId, sourceId: draft.id, state: 'connection_required', tools: [] });
    Object.assign(server, { authentication_status: 'connected', status: 'waiting' });
    assert.equal((await dashboard.getSourceActionTools(paused.actionId)).state, 'sync_required');
    connectSignInSource(gateway, serverId, manyTools(501));
    assert.equal((await dashboard.getSourceActionTools(paused.actionId)).state, 'unsupported');
    connectSignInSource(gateway, serverId);
    const offered = await dashboard.getSourceActionTools(paused.actionId);
    assert.equal(offered.state, 'ready');
    assert.deepEqual(offered.tools.map((tool) => [tool.name, tool.description, tool.readOnlyHint]), [
      ['records_delete', 'Delete one synthetic record.', null], ['records_export', null, null],
      ['records_search', 'Search synthetic records.', true]]);

    // Connected, synced and nothing chosen: the recorded installation waits with its own fixed reason.
    await assert.rejects(dashboard.prepareSourceAction(drafted.revision, draft.id, paused.actionId), { status: 409, code: 'source_tools_required' });
    assert.equal((await dashboard.getSourceActions()).actions.at(-1).failureCode, 'source_tools_required');

    await assert.rejects(dashboard.chooseSourceActionTools(paused.actionId, drafted.revision, draft.id, []), { status: 400, code: 'source_tools_invalid' });
    await assert.rejects(dashboard.chooseSourceActionTools(paused.actionId, drafted.revision, draft.id, ['records_purge']), { status: 409, code: 'source_tools_mismatch' });
    await assert.rejects(dashboard.chooseSourceActionTools(paused.actionId, drafted.revision + 5, draft.id, ['records_search']),
      { status: 409, code: 'source_action_conflict', reason: 'draft_changed' });
    await assert.rejects(dashboard.getSourceActionTools(`action_${'U'.repeat(32)}`), { status: 404, code: 'source_action_not_found' });
    const chosen = await dashboard.chooseSourceActionTools(paused.actionId, drafted.revision, draft.id, ['records_search', 'records_export', 'records_search']);
    assert.deepEqual(chosen, { schemaVersion: 1, actionId: paused.actionId, sourceId: draft.id, revision: drafted.revision + 1,
      enabledTools: ['records_export', 'records_search'] });
    assert.equal((await dashboard.getSourceActions()).actions.at(-1).failureCode, 'source_tools_chosen');

    const applied = await dashboard.prepareSourceAction(chosen.revision, draft.id, paused.actionId);
    assert.equal(applied.status, 'succeeded');
    const installed = (await dashboard.getSources()).sources.find((source) => source.id === draft.id);
    assert.deepEqual([installed.status, installed.enabledTools], ['installed', ['records_export', 'records_search']]);
    await assert.rejects(dashboard.getSourceActionTools(paused.actionId), { status: 409, code: 'source_tools_unavailable' });
  });
}));

// Settings: the gateway's own management token. A change is prepared here, approved in Cloudflare, and finished on a
// page of the gateway that takes the pasted token once; this Worker records who prepared it and how it ended, never
// the token. Verification proves both permissions by writing the gateway's own Portal and policy back unchanged.
const CREDENTIAL_ACTION_KEY = 'ankka-mcp-gateway/management-credential-action/v1';
const MANAGEMENT_CHOICE_KEY = 'ankka-mcp-gateway/management-credential-choice/v1';
const TOKEN_ACTIONS = '/api/management-credential/actions';
const TOKEN_VERIFY = '/api/management-credential/verify';
const TOKEN_CONFLICT = { schemaVersion: 1, error: 'management_credential_action_conflict' };
const PORTAL_PATH = `/client/v4/accounts/${ACCOUNT_ID}/access/ai-controls/mcp/portals/`;

async function prepareTokenChange(gateway, options = {}) {
  return gateway.api(TOKEN_ACTIONS, { method: 'POST', body: { schemaVersion: 1 }, ...options });
}

async function preparedTokenChange(gateway, options) {
  const response = await prepareTokenChange(gateway, options);
  assert.equal(response.status, 200, await response.clone().text());
  const prepared = await response.json();
  return { prepared, claim: JSON.parse(Buffer.from(new URL(prepared.handoffUrl).hash.slice(1), 'base64url').toString('utf8')) };
}

function tokenControl(gateway, claim, command, { signature: forged, ...fields } = {}) {
  const body = canonicalJson({ schemaVersion: 1, actionId: claim.actionId, actionKey: claim.actionKey, command,
    issuedAt: Date.now(), expiresAt: claim.expiresAt, ...fields });
  const signature = forged ?? `sha256=${createHmac('sha256', Buffer.from(claim.actionKey, 'base64url')).update(body).digest('hex')}`;
  return gateway.env.ADMIN_STATE.get('v1:management').fetch(new Request('https://admin-state.invalid/management-credential-actions/control', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-ankka-management-credential-signature': signature }, body,
  }));
}

async function verifyToken(gateway, options = {}) {
  const response = await gateway.api(TOKEN_VERIFY, { method: 'POST', body: { schemaVersion: 1 }, ...options });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

test('a management token change is prepared only by an administrator, same-origin, and its record never holds a token', async () => fixture(async (gateway) => {
  gateway.env.ANKKA_SERVICE_CLIENT_ID = SERVICE_CLIENT;
  const baseline = gateway.provider.requests.length;
  for (const [options, status, error] of [
    [{ email: MEMBER }, 401, 'access_required'],
    [{ extraHeaders: { origin: 'https://foreign.example.com' } }, 403, 'origin_required'],
    [{ body: {} }, 400, 'request_invalid'],
    [{ body: { schemaVersion: 1, managementToken: 'never-accepted-here' } }, 400, 'request_invalid'],
    [{ method: 'GET', body: undefined }, 405, 'method_not_allowed'],
  ]) {
    const response = await prepareTokenChange(gateway, options);
    assert.equal(response.status, status);
    assert.equal((await response.json()).error, error);
  }
  for (const path of [TOKEN_ACTIONS, TOKEN_VERIFY]) {
    const denied = await gateway.serviceApi(path, { method: 'POST', body: { schemaVersion: 1 } });
    assert.equal(denied.status, 403);
    assert.deepEqual(await denied.json(), { schemaVersion: 1, error: 'service_operation_denied' });
  }
  assert.equal((await gateway.api('/api/management-credential/other', { method: 'POST', body: { schemaVersion: 1 } })).status, 404);
  assert.equal(gateway.managementStorage.snapshot(CREDENTIAL_ACTION_KEY), undefined);

  // The same route adds a token to a gateway that has none and replaces one that is installed.
  for (const installed of [false, true]) {
    if (!installed) delete gateway.env.ANKKA_MANAGEMENT_TOKEN;
    else gateway.env.ANKKA_MANAGEMENT_TOKEN = MANAGEMENT_TOKEN;
    const { prepared, claim } = await preparedTokenChange(gateway);
    assert.deepEqual(Object.keys(prepared).sort(), ['actionId', 'expiresAt', 'handoffUrl', 'schemaVersion', 'status']);
    assert.equal(prepared.status, 'authorization_required');
    assert.equal(new URL(prepared.handoffUrl).origin + new URL(prepared.handoffUrl).pathname, `${MANAGEMENT_ORIGIN}/__ankka/operation`);
    assert.deepEqual(claim, {
      schemaVersion: 1, actionType: 'management_credential', actionId: prepared.actionId, actionKey: claim.actionKey,
      actorEmail: ADMIN, accountId: ACCOUNT_ID, controlPlaneOrigin: 'https://deploy.ankka.ai',
      workerName: gateway.env.ANKKA_WORKER_NAME, workersSubdomain: gateway.env.ANKKA_WORKERS_SUBDOMAIN,
      managementOrigin: MANAGEMENT_ORIGIN, release: gateway.env.ANKKA_GATEWAY_RELEASE,
      artifactSha256: gateway.env.ANKKA_GATEWAY_RELEASE_SHA256, expiresAt: Date.parse(prepared.expiresAt),
    });
    const recorded = gateway.managementStorage.snapshot(CREDENTIAL_ACTION_KEY);
    assert.deepEqual(recorded, {
      schemaVersion: 1, actionId: prepared.actionId, actionKeyHash: await prefixedSha256(claim.actionKey), actorEmail: ADMIN,
      issuedAt: recorded.issuedAt, expiresAt: claim.expiresAt, status: 'authorization_required', beganAt: null, failureCode: null,
    });
    assert.equal(recorded.expiresAt - recorded.issuedAt, 600_000);
    assert.equal(canonicalJson(recorded).includes(claim.actionKey), false);
    assert.equal((await tokenControl(gateway, claim, 'fail', { failureCode: 'cancelled' })).status, 200);
  }
  // Preparing talks to nobody: no Cloudflare call, with or without an installed token.
  assert.equal(gateway.provider.requests.length, baseline);
}));

test('the recorded token change moves only by commands signed with its key, and no command can carry a token', async () => fixture(async (gateway) => {
  const { claim } = await preparedTokenChange(gateway);
  const recorded = () => gateway.managementStorage.snapshot(CREDENTIAL_ACTION_KEY);
  for (const [command, overrides] of [
    ['begin', { actionKey: BOOTSTRAP_NONCE }],
    ['begin', { signature: `sha256=${'0'.repeat(64)}` }],
    ['begin', { expiresAt: claim.expiresAt + 1 }],
    ['begin', { actionId: `action_${'Z'.repeat(32)}` }],
    ['begin', { managementToken: 'never-accepted-here' }],
    ['begin', { failureCode: 'cancelled' }],
    ['fail', {}],
    ['fail', { failureCode: 'Not A Fixed Word' }],
    ['publish', {}],
  ]) {
    const response = await tokenControl(gateway, claim, command, overrides);
    assert.equal(response.status, 400, `${command} ${canonicalJson(overrides)}`);
    assert.deepEqual(await response.json(), { schemaVersion: 1, error: 'management_credential_action_rejected' });
  }
  // The end cannot come before the write was begun.
  assert.equal((await tokenControl(gateway, claim, 'complete')).status, 409);
  assert.equal(recorded().status, 'authorization_required');

  const began = await tokenControl(gateway, claim, 'begin');
  assert.equal(began.status, 200);
  assert.deepEqual(Object.keys(await began.json()).sort(), ['actionId', 'expiresAt', 'failureCode', 'schemaVersion', 'status']);
  assert.equal(recorded().status, 'applying');
  assert.ok(Number.isSafeInteger(recorded().beganAt));
  assert.equal((await tokenControl(gateway, claim, 'begin')).status, 409);
  assert.equal((await tokenControl(gateway, claim, 'complete')).status, 200);
  assert.deepEqual([recorded().status, recorded().failureCode], ['succeeded', null]);
  assert.equal((await tokenControl(gateway, claim, 'fail', { failureCode: 'cancelled' })).status, 409);

  // An approval that ran out can no longer begin its write, but it can still be ended.
  const late = await preparedTokenChange(gateway);
  const stored = recorded();
  await gateway.managementStorage.put(CREDENTIAL_ACTION_KEY, { ...stored, issuedAt: stored.issuedAt - 601_000, expiresAt: stored.expiresAt - 601_000 });
  const lateClaim = { ...late.claim, expiresAt: late.claim.expiresAt - 601_000 };
  assert.equal((await tokenControl(gateway, lateClaim, 'begin')).status, 409);
  assert.equal((await tokenControl(gateway, lateClaim, 'fail', { failureCode: 'approval_expired' })).status, 200);
  assert.deepEqual([recorded().status, recorded().failureCode], ['failed', 'approval_expired']);

  // The internal routes have no public entry point.
  for (const path of ['/management-credential-actions', '/management-credential-actions/control', '/management-credential/verify']) {
    assert.equal((await gateway.api(path, { method: 'POST', body: { schemaVersion: 1 } })).status, 404);
  }
}));

test('an administrator may start their own unfinished approval again; nobody else may, and nothing replaces a write in flight', async () => fixture(async (gateway) => {
  const first = await preparedTokenChange(gateway);
  assert.deepEqual(await (await prepareTokenChange(gateway, { email: OWNER })).json(), TOKEN_CONFLICT);
  const second = await preparedTokenChange(gateway);
  assert.notEqual(second.claim.actionId, first.claim.actionId);
  // The earlier handoff names an action the gateway no longer holds.
  assert.equal((await tokenControl(gateway, first.claim, 'begin')).status, 400);
  assert.equal((await tokenControl(gateway, second.claim, 'begin')).status, 200);
  assert.deepEqual(await (await prepareTokenChange(gateway)).json(), TOKEN_CONFLICT);
  assert.equal(gateway.managementStorage.snapshot(CREDENTIAL_ACTION_KEY).actionId, second.claim.actionId);
}));

for (const kind of ['source', 'runtime', 'teardown', 'team']) {
  test(`a token change is refused while a ${kind} action is unfinished`, async () => fixture(async (gateway) => {
    if (kind === 'source') await prepareNewSource(gateway);
    if (kind === 'runtime') assert.equal((await (await runtimeAction(gateway)).prepare()).status, 200);
    if (kind === 'teardown') assert.equal((await gateway.currentTeardown()).prepared.status, 200);
    if (kind === 'team') await historicalPreparedTeam(gateway, changedRequest(await gateway.view()));
    const response = await prepareTokenChange(gateway);
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), TOKEN_CONFLICT);
    assert.equal(gateway.managementStorage.snapshot(CREDENTIAL_ACTION_KEY), undefined);
  }));
}

test('while a token change is open, sources, updates, removals and Team changes are refused, and they return when it ends', async () => fixture(async (gateway) => {
  const draft = await gateway.draft(changedRequest(await gateway.view()));
  const { claim } = await preparedTokenChange(gateway);
  const pointer = { kind: 'management_credential', actionId: claim.actionId };
  const refusedEverywhere = async () => {
    assert.deepEqual((await (await gateway.api('/api/source-actions')).json()).blockingAction, pointer);
    const team = await gateway.view();
    assert.deepEqual([team.editingEnabled, team.editingDisabledReason], [false, 'lifecycle_action_pending']);
    const baseline = gateway.provider.requests.length;
    assert.equal((await gateway.apply(draft)).status, 409);
    assert.equal((await (await runtimeAction(gateway)).prepare()).status, 409);
    assert.equal((await gateway.currentTeardown()).prepared.status, 409);
    assert.equal((await gateway.api('/api/teardown-actions', { method: 'POST', body: { schemaVersion: 1 } })).status, 409);
    assert.equal((await verifyToken(gateway)).status, 'busy');
    assertNoMutation(gateway.provider, baseline);
  };
  await refusedEverywhere();
  // A source installation names the token change as what it waits for.
  const sources = gateway.managementStorage.snapshot(SOURCES_KEY);
  const installing = await gateway.api('/api/source-actions', { method: 'POST', body: {
    schemaVersion: 1, revision: sources.revision, sourceId: 'source-5555555555555555',
  } });
  assert.equal(installing.status, 409);

  // The write in flight holds the lock too, for the write's own window and no longer.
  assert.equal((await tokenControl(gateway, claim, 'begin')).status, 200);
  await refusedEverywhere();
  const applying = gateway.managementStorage.snapshot(CREDENTIAL_ACTION_KEY);
  await gateway.managementStorage.put(CREDENTIAL_ACTION_KEY, { ...applying, beganAt: Date.now() - 121_000 });
  assert.equal((await (await gateway.api('/api/source-actions')).json()).blockingAction, null);
  await gateway.managementStorage.put(CREDENTIAL_ACTION_KEY, applying);
  await refusedEverywhere();

  assert.equal((await tokenControl(gateway, claim, 'complete')).status, 200);
  assert.equal((await (await gateway.api('/api/source-actions')).json()).blockingAction, null);
  assert.equal((await gateway.view()).editingEnabled, true);
  assert.equal((await (await runtimeAction(gateway)).prepare()).status, 200);
}));

test('an approval nobody finished stops holding the lock when it expires, and a record that cannot be read holds nothing', async () => fixture(async (gateway) => {
  await preparedTokenChange(gateway);
  const stored = gateway.managementStorage.snapshot(CREDENTIAL_ACTION_KEY);
  await gateway.managementStorage.put(CREDENTIAL_ACTION_KEY, { ...stored, issuedAt: stored.issuedAt - 601_000, expiresAt: stored.expiresAt - 601_000 });
  assert.equal((await (await gateway.api('/api/source-actions')).json()).blockingAction, null);
  assert.equal((await gateway.view()).editingEnabled, true);
  // Unlike a source or update journal, this record is evidence of no provider write: it must never lock a gateway for good.
  await gateway.managementStorage.put(CREDENTIAL_ACTION_KEY, { ...stored, status: 'unknown_future_status' });
  assert.equal((await (await gateway.api('/api/source-actions')).json()).blockingAction, null);
  assert.equal((await prepareTokenChange(gateway)).status, 200);
}));

test('Team names what setup recorded at its token step, as a fixed word and never more', async () => fixture(async (gateway) => {
  delete gateway.env.ANKKA_MANAGEMENT_TOKEN;
  assert.equal((await gateway.view()).managementCredentialChoice, null);
  for (const choice of ['skipped', 'provided']) {
    await gateway.managementStorage.put(MANAGEMENT_CHOICE_KEY, { schemaVersion: 1, choice });
    const view = await gateway.view();
    assert.deepEqual([view.managementCredentialConfigured, view.managementCredentialChoice], [false, choice]);
  }
  for (const invalid of [{ schemaVersion: 1, choice: 'held' }, { schemaVersion: 2, choice: 'skipped' },
    { schemaVersion: 1, choice: 'provided', value: 'never-stored' }, 'skipped']) {
    await gateway.managementStorage.put(MANAGEMENT_CHOICE_KEY, invalid);
    assert.equal((await gateway.view()).managementCredentialChoice, null);
  }
  // Without a token this answer reads storage only.
  assert.deepEqual(gateway.provider.requests.filter(({ pathname }) => pathname.includes('/tokens/verify')), []);
  gateway.env.ANKKA_MANAGEMENT_TOKEN = MANAGEMENT_TOKEN;
  await gateway.managementStorage.put(MANAGEMENT_CHOICE_KEY, { schemaVersion: 1, choice: 'skipped' });
  const installed = await gateway.view();
  assert.deepEqual([installed.managementCredentialConfigured, installed.managementCredentialChoice], [true, 'skipped']);
}));

test('management token status reads only local presence and setup choice, with no provider calls or state changes', async () => fixture(async (gateway) => {
  const path = '/api/management-credential/status';
  const baseline = gateway.provider.requests.length;
  for (const configured of [false, true]) {
    if (configured) gateway.env.ANKKA_MANAGEMENT_TOKEN = MANAGEMENT_TOKEN;
    else delete gateway.env.ANKKA_MANAGEMENT_TOKEN;
    for (const choice of [null, 'provided', 'skipped']) {
      await gateway.managementStorage.put(MANAGEMENT_CHOICE_KEY, { schemaVersion: 1, choice });
      const before = [...await gateway.managementStorage.list()];
      const response = await gateway.api(path);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await response.json(), { schemaVersion: 1,
        managementCredentialConfigured: configured, managementCredentialChoice: choice });
      assert.deepEqual([...await gateway.managementStorage.list()], before);
    }
  }
  assert.equal((await gateway.api(path, { email: MEMBER })).status, 401);
  assert.equal((await gateway.api(path, { extraHeaders: { 'cf-access-jwt-assertion': 'invalid' } })).status, 401);
  gateway.env.ANKKA_SERVICE_CLIENT_ID = SERVICE_CLIENT;
  assert.equal((await gateway.serviceApi(path)).status, 403);
  const rejected = await gateway.api(path, { method: 'POST' });
  assert.equal(rejected.status, 405);
  assert.equal(rejected.headers.get('allow'), 'GET');
  assert.deepEqual(gateway.provider.requests.slice(baseline), []);
}));

test('management verification overlaps three reads, waits for both writes and leaves local status available', async () => fixture(async (gateway) => {
  let active = 0;
  let peak = 0;
  let tokenChecked = false;
  let writes = 0;
  let peakWrites = 0;
  let localStatus;
  gateway.provider.hook(async ({ record }) => {
    active += 1;
    peak = Math.max(peak, active);
    try {
      if (record.pathname.endsWith('/tokens/verify')) {
        assert.equal(active, 1);
        await nextTurn();
        tokenChecked = true;
        return;
      }
      assert.equal(tokenChecked, true);
      if (record.method === 'PUT') {
        writes += 1;
        peakWrites = Math.max(peakWrites, writes);
        // This read must bypass the mutation queue, including while a provider write is pending.
        localStatus = await (await gateway.api('/api/management-credential/status')).json();
        await nextTurn();
        writes -= 1;
      } else await nextTurn();
    } finally { active -= 1; }
  });
  assert.equal((await verifyToken(gateway)).status, 'verified');
  assert.equal(peak, 3);
  assert.equal(peakWrites, 2);
  assert.equal(active, 0);
  assert.equal(writes, 0);
  assert.equal(localStatus.managementCredentialConfigured, true);
}));

test('verification proves both permissions by writing the gateway’s own Portal and policy back unchanged, in seven calls', async () => fixture(async (gateway) => {
  const before = await gateway.view();
  const portalBefore = structuredClone(gateway.provider.state.portal);
  const policiesBefore = structuredClone([...gateway.provider.state.policies]);
  const portalApp = app(gateway, 'mcp_portal');
  const baseline = gateway.provider.requests.length;

  assert.deepEqual(await verifyToken(gateway), {
    schemaVersion: 1, status: 'verified', token: 'active', portals: 'verified', accessPolicies: 'verified',
  });
  const calls = gateway.provider.requests.slice(baseline);
  assert.deepEqual(calls.map(({ method, pathname, search }) => `${method} ${pathname}${search}`).sort(), [
    `GET /client/v4/accounts/${ACCOUNT_ID}/tokens/verify`,
    `GET ${PORTAL_PATH}${portalBefore.id}`,
    `PUT ${PORTAL_PATH}${portalBefore.id}`,
    `GET ${PORTAL_PATH}${portalBefore.id}`,
    `GET /client/v4/accounts/${ACCOUNT_ID}/access/apps/${portalApp.id}`,
    `GET /client/v4/accounts/${ACCOUNT_ID}/access/apps/${portalApp.id}/policies?page=1&per_page=100`,
    `PUT /client/v4/accounts/${ACCOUNT_ID}/access/apps/${portalApp.id}/policies/${policy(gateway, 'mcp_portal').id}`,
  ].sort());
  assert.ok(calls[0].pathname.endsWith('/tokens/verify'));
  assert.deepEqual(calls.filter(({ pathname }) => pathname.startsWith(PORTAL_PATH)).map(({ method }) => method),
    ['GET', 'PUT', 'GET']);
  assert.deepEqual(calls.filter(({ pathname }) => pathname.includes('/access/apps/')).map(({ method }) => method),
    ['GET', 'GET', 'PUT']);

  // The two writes are the only ones, each to a resource this gateway's receipts name, each with what was just read.
  const writes = calls.filter(({ method }) => method === 'PUT');
  assert.equal(writes.length, 2);
  const portalWrite = writes.find(({ pathname }) => pathname.startsWith(PORTAL_PATH));
  const policyWrite = writes.find(({ pathname }) => pathname.includes('/policies/'));
  const { id: _portalId, servers, ...portalFields } = portalBefore;
  assert.deepEqual(portalWrite.body, { ...portalFields, servers });
  const { id: _policyId, ...policyFields } = policiesBefore.find(([id]) => id === portalApp.id)[1][0];
  assert.deepEqual(policyWrite.body, policyFields);

  // Nothing changed: not in Cloudflare, not in what the gateway saved, and nothing it reads afterwards looks like drift.
  assert.deepEqual(gateway.provider.state.portal, portalBefore);
  assert.deepEqual([...gateway.provider.state.policies], policiesBefore);
  const after = await gateway.view();
  assert.deepEqual([after.revision, after.members], [before.revision, before.members]);
  assert.ok(after.observedAt);
  assert.deepEqual(await verifyToken(gateway), {
    schemaVersion: 1, status: 'verified', token: 'active', portals: 'verified', accessPolicies: 'verified',
  });
  assert.doesNotMatch(JSON.stringify([...await gateway.managementStorage.list()]), /synthetic-account-management-token/);
}));

test('verification of a Portal without sources sends the body the Portal was created with', async () => fixture(async (gateway) => {
  const baseline = gateway.provider.requests.length;
  assert.equal((await verifyToken(gateway)).status, 'verified');
  const write = gateway.provider.requests.slice(baseline).find(({ method, pathname }) => method === 'PUT' && pathname.startsWith(PORTAL_PATH));
  assert.equal(Object.hasOwn(write.body, 'servers'), false);
  assert.deepEqual(Object.keys(write.body).sort(), ['code_mode', 'description', 'hostname', 'name', 'secure_web_gateway']);
}, await portalOnlyClaim()));

test('verification names the missing permission, and a refusal of one check does not hide the other', async () => fixture(async (gateway) => {
  const refused = () => Response.json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }], result: null }, { status: 403 });
  const portalBefore = structuredClone(gateway.provider.state.portal);
  const policiesBefore = structuredClone([...gateway.provider.state.policies]);
  for (const [refuse, expected] of [
    [({ method, pathname }) => method === 'PUT' && pathname.startsWith(PORTAL_PATH),
      { status: 'permission_missing', portals: 'permission_missing', accessPolicies: 'verified' }],
    [({ method, pathname }) => method === 'PUT' && pathname.includes('/policies/'),
      { status: 'permission_missing', portals: 'verified', accessPolicies: 'permission_missing' }],
    [({ method }) => method === 'PUT',
      { status: 'permission_missing', portals: 'permission_missing', accessPolicies: 'permission_missing' }],
    // A token that cannot even read a family cannot edit it.
    [({ pathname }) => pathname.startsWith(PORTAL_PATH),
      { status: 'permission_missing', portals: 'permission_missing', accessPolicies: 'verified' }],
    [({ pathname }) => pathname.includes('/access/apps/'),
      { status: 'permission_missing', portals: 'verified', accessPolicies: 'permission_missing' }],
  ]) {
    gateway.provider.hook(({ record }) => refuse(record) ? refused() : undefined);
    assert.deepEqual(await verifyToken(gateway), { schemaVersion: 1, token: 'active', ...expected });
  }
  assert.deepEqual(gateway.provider.state.portal, portalBefore);
  assert.deepEqual([...gateway.provider.state.policies], policiesBefore);
}));

test('verification writes nothing to a resource that no longer matches the receipts, and says drift', async () => fixture(async (gateway) => {
  const original = structuredClone(gateway.provider.state.portal);
  gateway.provider.state.portal.name = 'Renamed in Cloudflare';
  let baseline = gateway.provider.requests.length;
  assert.deepEqual(await verifyToken(gateway), {
    schemaVersion: 1, status: 'drift', token: 'active', portals: 'drift', accessPolicies: 'verified',
  });
  assert.deepEqual(gateway.provider.requests.slice(baseline).filter(({ method, pathname }) => method === 'PUT' && pathname.startsWith(PORTAL_PATH)), []);
  assert.equal(gateway.provider.state.portal.name, 'Renamed in Cloudflare');
  gateway.provider.state.portal = original;

  // A membership changed in Cloudflare that the gateway has not read yet: the policy is left exactly as it is.
  policy(gateway, 'mcp_portal').include.push({ email: { email: NEW_PERSON } });
  const edited = structuredClone(policy(gateway, 'mcp_portal'));
  baseline = gateway.provider.requests.length;
  assert.deepEqual(await verifyToken(gateway), {
    schemaVersion: 1, status: 'drift', token: 'active', portals: 'verified', accessPolicies: 'drift',
  });
  assert.deepEqual(gateway.provider.requests.slice(baseline).filter(({ method, pathname }) => method === 'PUT' && pathname.includes('/policies/')), []);
  assert.deepEqual(policy(gateway, 'mcp_portal'), edited);
  // Team reads the change in; then both agree again and the same policy is proven.
  await gateway.view();
  assert.equal((await verifyToken(gateway)).status, 'verified');

  // A same-named manual policy cannot replace the receipt-owned policy.
  gateway.provider.state.policies.set(app(gateway, 'mcp_portal').id, [{ ...edited, id: 'y'.repeat(32) }]);
  assert.equal((await verifyToken(gateway)).accessPolicies, 'drift');
}));

test('management-token verification preserves additional manual policies', async () => fixture(async (gateway) => {
  await gateway.view();
  const manual = addManualPolicies(gateway);
  const baseline = gateway.provider.requests.length;
  assert.deepEqual(await verifyToken(gateway), {
    schemaVersion: 1, status: 'verified', token: 'active', portals: 'verified', accessPolicies: 'verified',
  });
  assertManualPoliciesUnchanged(gateway, manual, baseline);
}));

test('verification says missing, rejected, busy or unconfirmed without writing, each with the calls it needs and no more', async () => fixture(async (gateway) => {
  const count = async (run) => { const baseline = gateway.provider.requests.length; const result = await run(); return [result, gateway.provider.requests.slice(baseline)]; };
  delete gateway.env.ANKKA_MANAGEMENT_TOKEN;
  let [result, calls] = await count(() => verifyToken(gateway));
  assert.deepEqual(result, { schemaVersion: 1, status: 'missing', token: 'missing', portals: 'not_checked', accessPolicies: 'not_checked' });
  assert.deepEqual(calls, []);

  gateway.env.ANKKA_MANAGEMENT_TOKEN = MANAGEMENT_TOKEN;
  for (const answer of [() => envelope(null, 401), () => envelope(null, 403), () => envelope({ status: 'expired' })]) {
    gateway.provider.hook(({ record }) => record.pathname.endsWith('/tokens/verify') ? answer() : undefined);
    [result, calls] = await count(() => verifyToken(gateway));
    assert.deepEqual(result, { schemaVersion: 1, status: 'rejected', token: 'rejected', portals: 'not_checked', accessPolicies: 'not_checked' });
    assert.equal(calls.length, 1);
  }
  gateway.provider.hook(({ record }) => record.pathname.endsWith('/tokens/verify') ? envelope(null, 503) : undefined);
  [result, calls] = await count(() => verifyToken(gateway));
  assert.deepEqual(result, { schemaVersion: 1, status: 'unconfirmed', token: 'unconfirmed', portals: 'not_checked', accessPolicies: 'not_checked' });
  assert.equal(calls.length, 1);

  gateway.provider.hook(({ record }) => record.method === 'PUT' ? envelope(null, 500) : undefined);
  [result, calls] = await count(() => verifyToken(gateway));
  assert.deepEqual(result, { schemaVersion: 1, status: 'unconfirmed', token: 'active', portals: 'unconfirmed', accessPolicies: 'unconfirmed' });
  assert.ok(calls.length <= 7);
  gateway.provider.hook(undefined);

  assert.equal((await (await runtimeAction(gateway)).prepare()).status, 200);
  [result, calls] = await count(() => verifyToken(gateway));
  assert.deepEqual(result, { schemaVersion: 1, status: 'busy', token: 'not_checked', portals: 'not_checked', accessPolicies: 'not_checked' });
  assert.deepEqual(calls, []);

  for (const [options, status] of [
    [{ email: MEMBER }, 401], [{ extraHeaders: { origin: 'https://foreign.example.com' } }, 403],
    [{ body: { schemaVersion: 1, write: false } }, 400], [{ method: 'GET', body: undefined }, 405],
  ]) {
    assert.equal((await gateway.api(TOKEN_VERIFY, { method: 'POST', body: { schemaVersion: 1 }, ...options })).status, status);
  }
}));

test('the dashboard client accepts every answer about the management token, in every state', async () => fixture(async (gateway) => {
  await dashboardClient(gateway, async (dashboard) => {
    // Team, with each word setup can have recorded, without a token and with one.
    delete gateway.env.ANKKA_MANAGEMENT_TOKEN;
    for (const choice of [null, 'skipped', 'provided']) {
      if (choice !== null) await gateway.managementStorage.put(MANAGEMENT_CHOICE_KEY, { schemaVersion: 1, choice });
      assert.deepEqual(await dashboard.getManagementCredentialStatus(), { schemaVersion: 1,
        managementCredentialConfigured: false, managementCredentialChoice: choice });
      const team = await dashboard.getTeam();
      assert.deepEqual([team.managementCredentialConfigured, team.managementCredentialChoice, team.editingDisabledReason],
        [false, choice, 'management_credential_missing']);
    }
    assert.deepEqual(await dashboard.verifyManagementAccess(),
      { schemaVersion: 1, status: 'missing', token: 'missing', portals: 'not_checked', accessPolicies: 'not_checked' });

    // The prepared change, and the pointer every page reads while it is open.
    const prepared = await dashboard.prepareManagementCredentialAction();
    assert.equal(prepared.status, 'authorization_required');
    assert.equal(new URL(prepared.handoffUrl).pathname, '/__ankka/operation');
    assert.deepEqual((await dashboard.getSourceActions()).blockingAction, { kind: 'management_credential', actionId: prepared.actionId });
    assert.equal((await dashboard.getTeam()).editingDisabledReason, 'lifecycle_action_pending');
    await assert.rejects(dashboard.prepareRuntimeAction('update'), { status: 409 });
    gateway.env.ANKKA_MANAGEMENT_TOKEN = MANAGEMENT_TOKEN;
    assert.equal((await dashboard.verifyManagementAccess()).status, 'busy');
    // A second administrator is told why they cannot start one now.
    const refused = await gateway.api(TOKEN_ACTIONS, { method: 'POST', body: { schemaVersion: 1 }, email: OWNER });
    assert.deepEqual([refused.status, await refused.json()], [409, TOKEN_CONFLICT]);
    const claim = JSON.parse(Buffer.from(new URL(prepared.handoffUrl).hash.slice(1), 'base64url').toString('utf8'));
    assert.equal((await tokenControl(gateway, claim, 'fail', { failureCode: 'cancelled' })).status, 200);
    assert.equal((await dashboard.getSourceActions()).blockingAction, null);

    // With the token installed: configured, and verification in each state it can answer.
    const team = await dashboard.getTeam();
    assert.deepEqual([team.managementCredentialConfigured, team.managementCredentialChoice, team.editingEnabled], [true, 'provided', true]);
    assert.equal((await dashboard.verifyManagementAccess()).status, 'verified');
    const refusedWrite = () => Response.json({ success: false, errors: [{ code: 10000 }], result: null }, { status: 403 });
    gateway.provider.hook(({ record }) => record.method === 'PUT' && record.pathname.includes('/policies/') ? refusedWrite() : undefined);
    assert.deepEqual(await dashboard.verifyManagementAccess(),
      { schemaVersion: 1, status: 'permission_missing', token: 'active', portals: 'verified', accessPolicies: 'permission_missing' });
    gateway.provider.hook(({ record }) => record.method === 'PUT' ? envelope(null, 502) : undefined);
    assert.equal((await dashboard.verifyManagementAccess()).status, 'unconfirmed');
    gateway.provider.hook(({ record }) => record.pathname.endsWith('/tokens/verify') ? envelope(null, 401) : undefined);
    assert.equal((await dashboard.verifyManagementAccess()).status, 'rejected');
    gateway.provider.hook(undefined);
    gateway.provider.state.portal.name = 'Renamed in Cloudflare';
    assert.deepEqual(await dashboard.verifyManagementAccess(),
      { schemaVersion: 1, status: 'drift', token: 'active', portals: 'drift', accessPolicies: 'verified' });
  });
}));

const OAUTH_KEY = 'ankka-mcp-gateway/source-oauth/v1';
const OAUTH_ISSUER = 'https://identity.example.net';
const OAUTH_CALLBACK = '/__ankka/source-oauth/callback';
const GORGIAS_DEFAULTS = ['openid', 'email', 'profile', 'offline', 'tickets:read'];
const GORGIAS_PROVIDER = { url: 'https://mcp.gorgias.com/mcp', scopes: [...GORGIAS_DEFAULTS, 'tickets:write', 'macros:write'] };

async function sourceOauthFixture(run, before = null, { cloudflare = false, url = SIGN_IN_URL, scopes = ['records:read'] } = {}) {
  return signInFixture(async (gateway) => {
    if (before) await before(gateway);
    const installed = await installSignInSource(gateway, { draft: await saveSignInDraft(gateway, [], url) });
    const issuer = cloudflare ? new URL(gateway.env.CF_ACCESS_ISSUER).origin : OAUTH_ISSUER;
    const network = globalThis.fetch;
    const exchanges = [], imports = [], registrations = [];
    const accessToken = crypto.randomUUID(), refreshToken = crypto.randomUUID();
    let hook;
    globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const intercepted = await hook?.(request);
      if (intercepted) return intercepted;
      const path = new URL(request.url);
      if (request.url === `${new URL(url).origin}/.well-known/oauth-protected-resource`) {
        return Response.json({ resource: url, authorization_servers: [issuer], scopes_supported: scopes });
      }
      if (request.url === `${issuer}/.well-known/oauth-authorization-server`) {
        return Response.json({ issuer, authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`, registration_endpoint: `${issuer}/register`,
          code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
          authorization_response_iss_parameter_supported: true });
      }
      if (request.url === `${issuer}/register`) {
        const registration = await request.json();
        registrations.push(registration);
        return Response.json({ ...registration, client_id: 'synthetic-public-client' });
      }
      if (request.url === `${issuer}/token`) {
        exchanges.push(new URLSearchParams(await request.text()));
        return Response.json({ access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer', expires_in: 300, scope: 'records:read' });
      }
      if (path.origin === 'https://api.cloudflare.com' && path.pathname === `${SERVERS_PATH}/${installed.serverId}` && request.method === 'PUT') {
        imports.push(await request.json());
        connectSignInSource(gateway, installed.serverId);
        return envelope(gateway.provider.state.servers.get(installed.serverId));
      }
      if (path.origin === 'https://api.cloudflare.com' && path.pathname === `${SERVERS_PATH}/${installed.serverId}/sync`) return envelope({});
      return network(input, init);
    };
    const start = (overrides = {}) => gateway.api(`/api/source-actions/${installed.action.actionId}/authorize`, {
      method: 'POST', body: { schemaVersion: 1, revision: installed.sources.revision, sourceId: installed.source.id }, ...overrides,
    });
    async function begin() {
      const response = await start();
      assert.equal(response.status, 200, await response.clone().text());
      const body = await response.json();
      const cookie = response.headers.get('set-cookie').split(';')[0];
      assert.match(response.headers.get('set-cookie'), /HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=300/u);
      return { body, url: new URL(body.authorizationUrl), cookie };
    }
    function finish(attempt, query = {}, options = {}) {
      const params = new URLSearchParams({ state: attempt.url.searchParams.get('state'), code: 'synthetic-authorization-code', iss: issuer, ...query });
      return gateway.api(`${OAUTH_CALLBACK}?${params}`, { extraHeaders: { cookie: attempt.cookie }, ...options });
    }
    try {
      await run({ ...gateway, installed, start, begin, finish, exchanges, imports, registrations, accessToken, refreshToken,
        oauthHook(next) { hook = next; } });
    } finally { globalThis.fetch = network; }
  }, await portalOnlyClaim(), url);
}

async function installedOauthReconnect(gateway) {
  connectSignInSource(gateway, gateway.installed.serverId);
  assert.equal((await chooseTools(gateway, gateway.installed, ['records_search'])).status, 200);
  const resumed = await resumeInstallation(gateway, gateway.installed);
  assert.equal(resumed.status, 200, await resumed.clone().text());
  const sources = gateway.managementStorage.snapshot(SOURCES_KEY);
  const start = (overrides = {}) => gateway.api(`/api/sources/${gateway.installed.source.id}/authorize`, {
    method: 'POST', body: { schemaVersion: 1, revision: sources.revision }, ...overrides,
  });
  const begin = async () => {
    const response = await start();
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json();
    return { body, url: new URL(body.authorizationUrl), cookie: response.headers.get('set-cookie').split(';')[0] };
  };
  return { start, begin, sources };
}

for (const reconnect of [false, true]) {
  test(`Gorgias ${reconnect ? 'reconnect' : 'sign-in'} previews permissions without starting OAuth and requests only the explicit selection`, () =>
    sourceOauthFixture(async (gateway) => {
      const { start, sources } = reconnect ? await installedOauthReconnect(gateway) : { start: gateway.start, sources: gateway.installed.sources };
      const post = (options = {}) => start({ body: { schemaVersion: 1, revision: sources.revision,
        ...(!reconnect && { sourceId: gateway.installed.source.id }), ...options } });
      const selectedScopes = reconnect ? ['tickets:read', 'macros:write'] : GORGIAS_DEFAULTS;
      if (reconnect) {
        const server = gateway.provider.state.servers.get(gateway.installed.serverId);
        server.auth_config_summary = { registration_info: { scope: 'tickets:read retired:write' } };
        await refused(await post(), 409, 'source_oauth_scope_unsupported');
        server.auth_config_summary.registration_info.scope = selectedScopes.join(' ');
      }
      const preview = await post({ previewScopes: true });
      assert.equal(preview.status, 200, await preview.clone().text());
      assert.deepEqual(await preview.json(), { schemaVersion: 1, supportedScopes: GORGIAS_PROVIDER.scopes, selectedScopes });
      assert.equal(preview.headers.get('set-cookie'), null);
      assert.equal(gateway.managementStorage.snapshot(OAUTH_KEY), undefined);
      assert.equal(gateway.registrations.length, 0);
      const initial = await post();
      assert.equal(initial.status, 200, await initial.clone().text());
      assert.equal(new URL((await initial.json()).authorizationUrl).searchParams.get('scope'), selectedScopes.join(' '));

      const oauthScopes = ['tickets:read', 'tickets:write'];
      const explicit = await post({ oauthScopes });
      assert.equal(explicit.status, 200, await explicit.clone().text());
      const url = new URL((await explicit.json()).authorizationUrl);
      assert.equal(url.searchParams.get('scope'), oauthScopes.join(' '));
      // Opening another permission preview must leave the outstanding callback usable.
      assert.equal((await post({ previewScopes: true })).status, 200);
      assert.deepEqual(gateway.registrations.map(item => item.scope), [selectedScopes.join(' '), oauthScopes.join(' ')]);
      gateway.oauthHook(request => request.url === `${OAUTH_ISSUER}/token`
        ? Response.json({ access_token: gateway.accessToken, token_type: 'Bearer', scope: oauthScopes.join(' ') }) : undefined);
      const finished = await gateway.finish({ url, cookie: explicit.headers.get('set-cookie').split(';')[0] });
      assert.equal(finished.headers.get('location'), `${MANAGEMENT_ORIGIN}/sources?source_oauth=${reconnect ? 'reconnected' : 'connected'}`);
      assert.equal(gateway.imports.length, 1);
      assert.deepEqual(JSON.parse(gateway.imports[0].auth_credentials).config.scopes_supported, oauthScopes);
    }, null, GORGIAS_PROVIDER));
}

test('other providers refuse Gorgias permission selection and preview', () => sourceOauthFixture(async (gateway) => {
  for (const options of [{ previewScopes: true }, { oauthScopes: ['records:read'] }]) {
    const response = await gateway.start({ body: { schemaVersion: 1, revision: gateway.installed.sources.revision,
      sourceId: gateway.installed.source.id, ...options } });
    assert.equal(response.status, 400);
  }
  assert.equal(gateway.registrations.length, 0);
}));

for (const reconnect of [false, true]) {
  test(`Cloudflare callback preflight protects ${reconnect ? 'reconnect' : 'initial sign-in'} before DCR and retries after repair`, async () => {
    await sourceOauthFixture(async (gateway) => {
      const start = reconnect ? (await installedOauthReconnect(gateway)).start : gateway.start;
      const callback = `${MANAGEMENT_ORIGIN}${OAUTH_CALLBACK}`;
      const app = { type: 'self_hosted', domain: new URL(SIGN_IN_URL).host,
        oauth_configuration: { enabled: true, dynamic_client_registration: { enabled: true,
          allowed_uris: ['https://dashboard.example.net/callback'] } } };
      let reads = 0;
      gateway.oauthHook(request => {
        if (new URL(request.url).pathname === `/client/v4/accounts/${ACCOUNT_ID}/access/apps`) {
          assert.equal(request.method, 'GET'); reads++;
          return envelope([app, { type: 'self_hosted', domain: '*.unrelated.example.org' }]);
        }
      });
      const blocked = await start();
      assert.equal(blocked.status, 409);
      assert.equal((await blocked.json()).error, 'source_oauth_redirect_not_allowed');
      assert.equal(gateway.registrations.length, 0);
      assert.equal(gateway.managementStorage.snapshot(OAUTH_KEY), undefined);
      app.oauth_configuration.dynamic_client_registration.allowed_uris.push(callback);
      assert.equal((await start()).status, 200);
      assert.equal(reads, 2);
      assert.deepEqual(gateway.registrations[0].redirect_uris, [callback]);
    }, null, { cloudflare: true });
  });
}

test('callback preflight does not block unknown configurations and uses the most specific literal source route', async () => {
  await sourceOauthFixture(async (gateway) => {
    const host = new URL(SIGN_IN_URL).host;
    const app = { type: 'self_hosted', domain: host, oauth_configuration: { enabled: true,
      dynamic_client_registration: { enabled: true, allowed_uris: [] } } };
    const allowed = { ...app, domain: host + '/mcp', oauth_configuration: { enabled: true,
      dynamic_client_registration: { enabled: true, allowed_uris: [`${MANAGEMENT_ORIGIN}${OAUTH_CALLBACK}`] } } };
    for (const response of [
      () => envelope(null, 403), () => envelope([]),
      () => envelope([{ ...app, domain: 'other.example.net' }]),
      () => envelope([app, structuredClone(app)]),
      () => envelope([{ ...app, domain: '*.example.net' }]),
      () => envelope([{ ...app, oauth_configuration: { enabled: true,
        dynamic_client_registration: { enabled: true, allowed_uris: ['https://*.example.com/*'] } } }]),
      () => envelope([app, allowed]),
    ]) {
      gateway.oauthHook(request => new URL(request.url).pathname.endsWith('/access/apps') ? response() : undefined);
      assert.equal((await gateway.start()).status, 200);
    }
  }, null, { cloudflare: true });
});

test('installed source OAuth reconnect preserves ownership, allowed tools and team access with single-use PKCE', async () => {
  await sourceOauthFixture(async (gateway) => {
    const reconnect = await installedOauthReconnect(gateway);
    const control = gateway.managementStorage.snapshot(CONTROL_KEY);
    const portal = structuredClone(gateway.provider.state.portal);
    const attempt = await reconnect.begin();
    assert.equal(attempt.url.searchParams.get('code_challenge_method'), 'S256');
    const callbacks = await Promise.all([gateway.finish(attempt), gateway.finish(attempt)]);
    assert.deepEqual(callbacks.map(response => response.headers.get('location')).sort(), [
      `${MANAGEMENT_ORIGIN}/sources?source_oauth=failed`, `${MANAGEMENT_ORIGIN}/sources?source_oauth=reconnected`,
    ]);
    assert.equal(gateway.exchanges.length, 1);
    assert.equal(gateway.imports.length, 1);
    assert.deepEqual(gateway.managementStorage.snapshot(SOURCES_KEY), reconnect.sources);
    assert.deepEqual(gateway.managementStorage.snapshot(CONTROL_KEY), control);
    assert.deepEqual(gateway.provider.state.portal, portal);
    assert.equal(gateway.managementStorage.snapshot(OAUTH_KEY), undefined);
    const evidence = JSON.stringify([attempt.body, callbacks.map(response => [...response.headers]), gateway.managementStorage.writes]);
    assert.ok(!evidence.includes(gateway.accessToken));
    assert.ok(!evidence.includes(gateway.refreshToken));
  });
});

test('installed reconnect refuses cross-origin starts, stale revisions, invalid bodies and source drift during consent', async () => {
  await sourceOauthFixture(async (gateway) => {
    const reconnect = await installedOauthReconnect(gateway);
    assert.equal((await reconnect.start({ extraHeaders: { origin: 'https://elsewhere.example.net' } })).status, 403);
    assert.equal((await reconnect.start({ extraHeaders: { 'sec-fetch-site': 'cross-site' } })).status, 403);
    assert.equal((await reconnect.start({ body: { schemaVersion: 1, revision: 999 } })).status, 409);
    assert.equal((await reconnect.start({ body: { schemaVersion: 1, revision: reconnect.sources.revision, sourceId: gateway.installed.source.id } })).status, 400);
    assert.equal(gateway.registrations.length, 0);
    const attempt = await reconnect.begin();
    gateway.provider.state.servers.get(gateway.installed.serverId).description = 'different-owner';
    assert.equal((await gateway.finish(attempt)).headers.get('location'), `${MANAGEMENT_ORIGIN}/sources?source_oauth=failed`);
    assert.equal(gateway.exchanges.length, 0);
    assert.equal(gateway.imports.length, 0);
  });
});

test('installed reconnect preserves the previous requested scopes and refuses expanded token grants', async () => {
  await sourceOauthFixture(async (gateway) => {
    const reconnect = await installedOauthReconnect(gateway);
    gateway.provider.state.servers.get(gateway.installed.serverId).auth_config_summary = {
      registration_info: { scope: 'records:read' },
    };
    gateway.oauthHook(request => {
      if (request.url === 'https://signin.example.net/.well-known/oauth-protected-resource') return Response.json({
        resource: SIGN_IN_URL, authorization_servers: [OAUTH_ISSUER], scopes_supported: ['records:read', 'records:write'],
      });
      if (request.url === `${OAUTH_ISSUER}/token`) return Response.json({
        access_token: gateway.accessToken, token_type: 'Bearer', scope: 'records:read records:write',
      });
    });
    const attempt = await reconnect.begin();
    assert.equal(attempt.url.searchParams.get('scope'), 'records:read');
    assert.equal(gateway.registrations[0].scope, 'records:read');
    assert.equal((await gateway.finish(attempt)).headers.get('location'), `${MANAGEMENT_ORIGIN}/sources?source_oauth=failed`);
    assert.equal(gateway.imports.length, 0);
  });
});

test('installed reconnect rechecks portal permissions after exchange before importing credentials', async () => {
  await sourceOauthFixture(async (gateway) => {
    const reconnect = await installedOauthReconnect(gateway);
    const attempt = await reconnect.begin();
    gateway.oauthHook(request => {
      if (request.url === `${OAUTH_ISSUER}/token`) gateway.provider.state.portal.servers = [];
    });
    assert.equal((await gateway.finish(attempt)).headers.get('location'), `${MANAGEMENT_ORIGIN}/sources?source_oauth=failed`);
    assert.equal(gateway.exchanges.length, 1);
    assert.equal(gateway.imports.length, 0);
  });
});

for (const reconnect of [false, true]) {
  test(`source OAuth accepts an empty scope only for an unscoped ${reconnect ? 'reconnect' : 'initial connection'}`, async () => {
    await sourceOauthFixture(async (gateway) => {
      const begin = reconnect ? (await installedOauthReconnect(gateway)).begin : gateway.begin;
      gateway.oauthHook(request => {
        if (request.url === 'https://signin.example.net/.well-known/oauth-protected-resource') {
          return Response.json({ resource: SIGN_IN_URL, authorization_servers: [OAUTH_ISSUER] });
        }
        if (request.url === `${OAUTH_ISSUER}/token`) return Response.json({
          access_token: gateway.accessToken, refresh_token: gateway.refreshToken,
          token_type: 'Bearer', expires_in: 300, scope: '',
        });
      });
      const attempt = await begin();
      assert.equal(attempt.url.searchParams.has('scope'), false);
      const finished = await gateway.finish(attempt);
      assert.equal(finished.headers.get('location'), `${MANAGEMENT_ORIGIN}/sources?source_oauth=${reconnect ? 'reconnected' : 'connected'}`);
      const imported = JSON.parse(gateway.imports[0].auth_credentials);
      assert.deepEqual(imported.config.scopes_supported, []);
      assert.equal(imported.tokens.scope, undefined);
      assert.equal(JSON.stringify(gateway.managementStorage.writes).includes(gateway.accessToken), false);
    });
  });
}

test('source OAuth connects through the customer callback with PKCE; tokens never enter storage or browser responses', async () => {
  await sourceOauthFixture(async (gateway) => {
    const attempt = await gateway.begin();
    assert.equal(attempt.url.origin, OAUTH_ISSUER);
    assert.equal(attempt.url.searchParams.get('redirect_uri'), `${MANAGEMENT_ORIGIN}${OAUTH_CALLBACK}`);
    assert.equal(attempt.url.searchParams.get('resource'), SIGN_IN_URL);
    assert.equal(attempt.url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(gateway.registrations[0].token_endpoint_auth_method, 'none');
    const callbacks = await Promise.all([gateway.finish(attempt), gateway.finish(attempt)]);
    // Access verification is asynchronous, so either callback can reach the
    // mutation queue first. Exactly one may exchange and import the grant.
    assert.deepEqual(callbacks.map((response) => response.headers.get('location')).sort(), [
      `${MANAGEMENT_ORIGIN}/sources?source_oauth=connected`, `${MANAGEMENT_ORIGIN}/sources?source_oauth=failed`,
    ]);
    assert.equal(gateway.exchanges.length, 1);
    assert.equal(gateway.imports.length, 1);
    assert.equal(gateway.exchanges[0].get('redirect_uri'), `${MANAGEMENT_ORIGIN}${OAUTH_CALLBACK}`);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(gateway.exchanges[0].get('code_verifier')));
    assert.equal(Buffer.from(digest).toString('base64url'), attempt.url.searchParams.get('code_challenge'));
    const imported = JSON.parse(gateway.imports[0].auth_credentials);
    assert.equal(imported.tokens.access_token, gateway.accessToken);
    assert.equal(imported.tokens.refresh_token, gateway.refreshToken);
    assert.equal(imported.registration_info.redirect_uris[0], `${MANAGEMENT_ORIGIN}${OAUTH_CALLBACK}`);
    assert.equal(gateway.managementStorage.snapshot(OAUTH_KEY), undefined);
    const evidence = JSON.stringify([attempt.body, callbacks.map((response) => [...response.headers]), gateway.managementStorage.writes]);
    assert.ok(!evidence.includes(gateway.accessToken));
    assert.ok(!evidence.includes(gateway.refreshToken));
    assert.equal(portalMapping(gateway, gateway.installed.serverId), undefined);
    assert.deepEqual(gateway.managementStorage.snapshot(SOURCES_KEY).sources.find((source) => source.id === gateway.installed.source.id).enabledTools, []);
  });
});

test('source OAuth refuses wrong actors, cross-origin starts, missing management authority and stale revisions before registration', async () => {
  await sourceOauthFixture(async (gateway) => {
    assert.equal((await gateway.start({ email: OWNER })).status, 409);
    assert.equal((await gateway.start({ extraHeaders: { origin: 'https://elsewhere.example.net' } })).status, 403);
    assert.equal((await gateway.start({ extraHeaders: { 'sec-fetch-site': 'cross-site' } })).status, 403);
    assert.equal((await gateway.start({ body: { schemaVersion: 1, revision: 999, sourceId: gateway.installed.source.id } })).status, 409);
    delete gateway.env.ANKKA_MANAGEMENT_TOKEN;
    assert.equal((await gateway.start()).status, 409);
    assert.equal(gateway.registrations.length, 0);
  });
});

test('source OAuth browser and administrator binding reject copied callbacks without consuming the valid attempt', async () => {
  await sourceOauthFixture(async (gateway) => {
    const attempt = await gateway.begin();
    for (const options of [{ email: OWNER }, { extraHeaders: {} }, { extraHeaders: { cookie: '__Host-ankka-source-oauth=' + 'A'.repeat(43) } }]) {
      const response = await gateway.finish(attempt, {}, options);
      assert.equal(response.headers.get('location'), `${MANAGEMENT_ORIGIN}/sources?source_oauth=failed`);
      assert.equal(gateway.exchanges.length, 0);
    }
    assert.equal((await gateway.finish(attempt)).headers.get('location'), `${MANAGEMENT_ORIGIN}/sources?source_oauth=connected`);
  });
});

test('source OAuth expires, binds the issuer and rejects action or ownership drift before exchanging a code', async () => {
  for (const change of ['expiry', 'issuer', 'renewed', 'ownership', 'draft', 'lifecycle']) {
    await sourceOauthFixture(async (gateway) => {
      const attempt = await gateway.begin();
      if (change === 'expiry') await gateway.managementStorage.put(OAUTH_KEY, { ...gateway.managementStorage.snapshot(OAUTH_KEY), expiresAt: Date.now() - 1 });
      if (change === 'renewed') {
        const actions = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY);
        actions.actions.at(-1).actionKeyHash = await prefixedSha256('replacement');
        await gateway.managementStorage.put(SOURCE_ACTIONS_KEY, actions);
      }
      if (change === 'ownership') gateway.provider.state.servers.get(gateway.installed.serverId).description = 'different-owner';
      if (change === 'draft') {
        const sources = gateway.managementStorage.snapshot(SOURCES_KEY);
        sources.revision++;
        await gateway.managementStorage.put(SOURCES_KEY, sources);
      }
      if (change === 'lifecycle') {
        const update = await runtimeAction(gateway, { operation: 'update', release: 'gateway-v9.9.9' });
        assert.equal((await update.prepare()).status, 200);
      }
      const response = await gateway.finish(attempt, change === 'issuer' ? { iss: 'https://different.example.net' } : {});
      assert.equal(response.headers.get('location'), `${MANAGEMENT_ORIGIN}/sources?source_oauth=failed`, change);
      assert.equal(gateway.exchanges.length, 0, change);
      assert.equal(gateway.imports.length, 0, change);
      assert.equal(gateway.managementStorage.snapshot(OAUTH_KEY), undefined, change);
      if (change === 'expiry' || change === 'issuer') {
        const diagnostic = gateway.managementStorage.snapshot(`ankka-mcp-gateway/source-oauth-diagnostic/v1/${gateway.installed.source.id}`);
        assert.equal(diagnostic.reason, change === 'expiry' ? 'attempt_expired' : 'issuer_mismatch');
      }
    });
  }
});

test('source OAuth rejects manual clients and unsafe discovery endpoints without importing credentials', async () => {
  for (const change of ['manual', 'redirect', 'private', 'cross_origin', 'no_pkce']) {
    await sourceOauthFixture(async (gateway) => {
      gateway.oauthHook(async (request) => {
        if (change === 'manual' && request.url.endsWith('/register')) return Response.json({ ...await request.json(), client_id: 'manual-client', client_secret: 'synthetic-rejected-secret' });
        if (!request.url.endsWith('/.well-known/oauth-authorization-server')) return undefined;
        if (change === 'redirect') return new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.net/metadata' } });
        if (change === 'manual') return undefined;
        return Response.json({ issuer: OAUTH_ISSUER, authorization_endpoint: `${OAUTH_ISSUER}/authorize`,
          token_endpoint: change === 'private' ? 'https://127.0.0.1/token' : change === 'cross_origin' ? 'https://elsewhere.example.net/token' : `${OAUTH_ISSUER}/token`,
          registration_endpoint: `${OAUTH_ISSUER}/register`, code_challenge_methods_supported: change === 'no_pkce' ? ['plain'] : ['S256'] });
      });
      const response = await gateway.start();
      assert.equal(response.status, 409, change);
      assert.equal((await response.json()).error, 'source_oauth_unavailable');
      assert.equal(gateway.managementStorage.snapshot(OAUTH_KEY), undefined);
      assert.equal(gateway.imports.length, 0);
    });
  }
});

test('source OAuth records fixed token-response failure reasons without retaining provider values', async () => {
  for (const [field, value, reason] of [
    ['scope', '', 'invalid_scope'], ['scope', null, 'invalid_scope'],
    ['token_type', 'synthetic-private-provider-detail', 'invalid_token_type'],
    ['expires_in', -1, 'invalid_expires_in'], ['refresh_token', '', 'invalid_refresh_token'],
  ]) {
    await sourceOauthFixture(async (gateway) => {
      const attempt = await gateway.begin();
      gateway.oauthHook(request => request.url === `${OAUTH_ISSUER}/token` ? Response.json({
        access_token: gateway.accessToken, token_type: 'Bearer', expires_in: 300, scope: 'records:read', [field]: value,
      }) : undefined);
      assert.equal((await gateway.finish(attempt)).headers.get('location'), `${MANAGEMENT_ORIGIN}/sources?source_oauth=failed`);
      const diagnostic = gateway.managementStorage.snapshot(`ankka-mcp-gateway/source-oauth-diagnostic/v1/${gateway.installed.source.id}`);
      assert.deepEqual(diagnostic, { stage: 'token_response', reason, status: 'failed', httpStatus: 200, at: diagnostic.at });
      assert.equal(gateway.imports.length, 0);
      assert.equal(JSON.stringify(gateway.managementStorage.writes).includes(gateway.accessToken), false);
      assert.equal(JSON.stringify(diagnostic).includes('synthetic-private-provider-detail'), false);
    });
  }
});

test('source OAuth diagnostics retain only standard token error codes and bound untrusted bodies', async () => {
  const privateDetail = 'synthetic-private-provider-detail';
  const cases = [
    ['invalid_grant', () => Response.json({ error: 'invalid_grant', error_description: privateDetail,
      access_token: privateDetail, refresh_token: privateDetail }, { status: 400 })],
    ['invalid_client', () => Response.json({ error: 'invalid_client' }, { status: 401 })],
    [undefined, () => Response.json({ error: privateDetail }, { status: 400 })],
    [undefined, () => Response.json({ error: { code: 'invalid_grant', detail: privateDetail } }, { status: 400 })],
    [undefined, () => new Response('<html>' + privateDetail + '</html>', { status: 502 })],
    [undefined, () => new Response('{', { status: 400 })],
  ];
  let cancelled = false;
  cases.push([undefined, () => new Response(new ReadableStream({ cancel() { cancelled = true; } }), {
    status: 400, headers: { 'content-length': '8193' },
  })]);
  for (const [expected, response] of cases) {
    await sourceOauthFixture(async (gateway) => {
      const attempt = await gateway.begin();
      gateway.oauthHook((request) => request.url === `${OAUTH_ISSUER}/token` ? response() : undefined);
      assert.equal((await gateway.finish(attempt)).headers.get('location'), `${MANAGEMENT_ORIGIN}/sources?source_oauth=failed`);
      const diagnostic = gateway.managementStorage.snapshot(`ankka-mcp-gateway/source-oauth-diagnostic/v1/${gateway.installed.source.id}`);
      assert.equal(diagnostic.stage, 'token_exchange');
      assert.equal(diagnostic.status, 'failed');
      assert.equal(diagnostic.oauthError, expected);
      assert.ok([400, 401, 502].includes(diagnostic.httpStatus));
      assert.deepEqual(Object.keys(diagnostic).sort(), ['at', 'httpStatus', ...(expected ? ['oauthError'] : []), 'stage', 'status'].sort());
      assert.equal(JSON.stringify(diagnostic).includes(privateDetail), false);
      assert.equal(JSON.stringify(gateway.managementStorage.writes).includes(privateDetail), false);
      assert.equal(gateway.imports.length, 0);
      assert.equal(gateway.managementStorage.snapshot(OAUTH_KEY), undefined);
    });
  }
  assert.equal(cancelled, true);
});

test('source OAuth restart invalidates the previous callback and provider denial is fixed text', async () => {
  await sourceOauthFixture(async (gateway) => {
    const old = await gateway.begin();
    const attempt = await gateway.begin();
    assert.equal((await gateway.finish(old)).headers.get('location'), `${MANAGEMENT_ORIGIN}/sources?source_oauth=failed`);
    const query = new URLSearchParams({ state: attempt.url.searchParams.get('state'), error: 'access_denied', iss: OAUTH_ISSUER, error_description: 'synthetic-private-error' });
    const response = await gateway.api(`${OAUTH_CALLBACK}?${query}`, { extraHeaders: { cookie: attempt.cookie } });
    assert.equal(response.headers.get('location'), `${MANAGEMENT_ORIGIN}/sources?source_oauth=cancelled`);
    assert.equal(await response.text(), '');
    assert.equal(gateway.exchanges.length, 0);
    assert.equal(gateway.managementStorage.snapshot(OAUTH_KEY), undefined);
  });
});

test('source OAuth never imports after ownership changes during exchange and gives fixed results for import or sync failure', async () => {
  for (const failure of ['ownership', 'import', 'sync']) {
    await sourceOauthFixture(async (gateway) => {
      const attempt = await gateway.begin();
      gateway.oauthHook((request) => {
        if (failure === 'ownership' && request.url === `${OAUTH_ISSUER}/token`) {
          gateway.provider.state.servers.get(gateway.installed.serverId).description = 'another-owner';
        }
        if ((failure === 'import' && request.method === 'PUT') || (failure === 'sync' && request.url.endsWith('/sync'))) {
          return Response.json({ error: gateway.accessToken }, { status: 503 });
        }
        return undefined;
      });
      const response = await gateway.finish(attempt);
      assert.equal(response.headers.get('location'), `${MANAGEMENT_ORIGIN}/sources?source_oauth=${failure === 'sync' ? 'sync_pending' : 'failed'}`);
      assert.equal(gateway.exchanges.length, 1);
      assert.equal(gateway.imports.length, failure === 'sync' ? 1 : 0);
      if (failure === 'import') {
        const diagnostic = gateway.managementStorage.snapshot(`ankka-mcp-gateway/source-oauth-diagnostic/v1/${gateway.installed.source.id}`);
        assert.deepEqual(diagnostic, { stage: 'credential_import', reason: 'provider_rejected', status: 'failed', httpStatus: 503, at: diagnostic.at });
      }
      assert.equal(gateway.managementStorage.snapshot(OAUTH_KEY), undefined);
      assert.ok(!JSON.stringify([...response.headers]).includes(gateway.accessToken));
      await gateway.finish(attempt);
      assert.equal(gateway.exchanges.length, 1);
    });
  }
});

const SOURCE_REMOVAL_KEY = 'ankka-mcp-gateway/source-removal/v1';
async function removeSource(gateway, sourceId, options = {}) {
  const sources = await (await gateway.api('/api/sources')).json();
  return gateway.api(`/api/sources/${sourceId ?? sources.sources[0].id}`, {
    method: 'DELETE', body: { schemaVersion: 1, revision: sources.revision }, ...options,
  });
}

test('a paused source with a 6 MiB synced catalogue can list tools and be removed', () => signInFixture(async (gateway) => {
  const installed = await installSignInSource(gateway);
  const tools = manyTools(263).map((tool) => ({ ...tool, inputSchema: { type: 'object',
    description: 'Synthetic schema documentation. '.repeat(800) } }));
  connectSignInSource(gateway, installed.serverId, tools);
  const bytes = Buffer.byteLength(JSON.stringify(gateway.provider.state.servers.get(installed.serverId)));
  assert.ok(bytes > 6 * 1024 * 1024 && bytes < 8 * 1024 * 1024);
  const catalogue = await gateway.api(installed.toolsPath);
  assert.equal(catalogue.status, 200, await catalogue.clone().text());
  const listed = await catalogue.json();
  assert.equal(listed.state, 'ready');
  assert.equal(listed.tools.length, tools.length);
  assert.ok(!JSON.stringify(listed).includes('Synthetic schema documentation'), 'raw schemas stay out of dashboard responses');
  const response = await removeSource(gateway, installed.source.id);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).sources.some((source) => source.id === installed.source.id), false);
  assert.equal(gateway.provider.state.servers.has(installed.serverId), false);
}));

for (const declared of [true, false]) test(`source removal refuses a catalogue above 8 MiB (${declared ? 'declared' : 'streamed'}) without deleting`, () => signInFixture(async (gateway) => {
  const installed = await installSignInSource(gateway);
  let cancelled = false;
  gateway.provider.hook(({ record }) => {
    if (record.method !== 'GET' || !record.pathname.endsWith(`/mcp/servers/${installed.serverId}`)) return undefined;
    const headers = { 'content-type': 'application/json' };
    if (declared) headers['content-length'] = String(8 * 1024 * 1024 + 1);
    return new Response(new ReadableStream({
      start(controller) {
        if (!declared) {
          controller.enqueue(new Uint8Array(8 * 1024 * 1024));
          controller.enqueue(new Uint8Array(1));
        }
      },
      cancel() { cancelled = true; },
    }), { headers });
  });
  const baseline = gateway.provider.requests.length;
  const response = await removeSource(gateway, installed.source.id);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, 'source_removal_ownership_conflict');
  assert.equal(cancelled, true);
  assertNoMutation(gateway.provider, baseline);
  assert.equal(gateway.managementStorage.snapshot(SOURCE_REMOVAL_KEY), undefined);
  assert.equal(gateway.provider.state.servers.has(installed.serverId), true);
}));

for (const chosen of [false, true]) test(`a paused source can be removed ${chosen ? 'after choosing tools' : 'without connecting or installing it'}`, () => signInFixture(async (gateway) => {
  const installed = await installSignInSource(gateway);
  if (chosen) {
    connectSignInSource(gateway, installed.serverId);
    const selected = await chooseTools(gateway, installed, ['records_search']);
    assert.equal(selected.status, 200, await selected.clone().text());
  }
  const beforePortal = structuredClone(gateway.provider.state.portal);
  const beforeControl = gateway.managementStorage.snapshot(CONTROL_KEY);
  const rootReceipt = canonicalJson(gateway.storage.snapshot());
  await gateway.managementStorage.put(OAUTH_KEY, { sourceId: installed.source.id, actionId: installed.action.actionId });
  const baseline = gateway.provider.requests.length;
  const response = await removeSource(gateway, installed.source.id);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).sources.some((source) => source.id === installed.source.id), false);
  assert.deepEqual(gateway.provider.state.portal, beforePortal, 'the paused source was never attached');
  assert.deepEqual(gateway.managementStorage.snapshot(CONTROL_KEY), beforeControl);
  assert.equal(canonicalJson(gateway.storage.snapshot()), rootReceipt);
  assert.equal(gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY).actions.some((action) => action.sourceId === installed.source.id), false);
  assert.equal(gateway.managementStorage.snapshot(OAUTH_KEY), null);
  assert.equal(gateway.provider.state.servers.has(installed.serverId), false);
  const writes = gateway.provider.requests.slice(baseline).filter((request) => request.method !== 'GET');
  assert.deepEqual(writes.map((request) => request.method), ['DELETE', 'DELETE', 'DELETE']);
  assert.equal((await resumeInstallation(gateway, installed)).status, 409, 'the old installation cannot restart');
}));

for (const missing of [false, true]) test(`paused-source cleanup survives a collection revision change with its server ${missing ? 'already absent' : 'present'}`, () => signInFixture(async (gateway) => {
  const installed = await installSignInSource(gateway);
  const sources = gateway.managementStorage.snapshot(SOURCES_KEY);
  await gateway.managementStorage.put(SOURCES_KEY, { ...sources, revision: sources.revision + 1 });
  if (missing) gateway.provider.state.servers.delete(installed.serverId);
  const beforePortal = structuredClone(gateway.provider.state.portal);
  const baseline = gateway.provider.requests.length;
  const response = await removeSource(gateway, installed.source.id);
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual((await response.json()).sources, sources.sources.filter((source) => source.id !== installed.source.id));
  assert.deepEqual(gateway.provider.state.portal, beforePortal);
  assert.equal(gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY).actions.some((action) => action.sourceId === installed.source.id), false);
  const writes = gateway.provider.requests.slice(baseline).filter((request) => request.method !== 'GET');
  assert.deepEqual(writes.map((request) => request.method), Array(missing ? 2 : 3).fill('DELETE'));
  assert.equal(writes.some((request) => request.pathname.endsWith(`/mcp/servers/${installed.serverId}`)), !missing);
  assert.equal((await resumeInstallation(gateway, installed)).status, 409);
}));

test('a replacement awaiting sign-in can be removed without rewriting a stale connector', () => signInFixture(async (gateway) => {
  const { server, portal } = gateway.provider.state;
  server.authentication_status = 'stale';
  portal.servers[0].updated_tools.pop();
  serveSyncedPortalCatalogue(gateway);
  const before = structuredClone(portal);
  const installed = await installSignInSource(gateway);
  const removed = await removeSource(gateway, installed.source.id);
  assert.equal(removed.status, 200, await removed.clone().text());
  assert.deepEqual(gateway.provider.state.portal, before);
}));

test('paused-source removal resumes without replaying a delete and blocks installation resumption', () => signInFixture(async (gateway) => {
  const installed = await installSignInSource(gateway);
  let intercepted = false;
  gateway.provider.hook(({ record, state }) => {
    if (!intercepted && record.method === 'DELETE' && record.pathname.endsWith(`/mcp/servers/${installed.serverId}`)) {
      intercepted = true;
      state.servers.delete(installed.serverId);
      return new Response(null, { status: 503 });
    }
  });
  const first = await removeSource(gateway, installed.source.id);
  assert.equal((await first.json()).error, 'source_removal_recovery_required');
  const removal = gateway.managementStorage.snapshot(SOURCE_REMOVAL_KEY);
  assert.notEqual(removal.actionId, installed.action.actionId);
  const baseline = gateway.provider.requests.length;
  assert.equal((await resumeInstallation(gateway, installed)).status, 409);
  assertNoMutation(gateway.provider, baseline);
  const resumed = await removeSource(gateway, installed.source.id);
  assert.equal(resumed.status, 200, await resumed.clone().text());
  assert.equal(gateway.provider.requests.filter((request) => request.method === 'DELETE' &&
    request.pathname.endsWith(`/mcp/servers/${installed.serverId}`)).length, 1);
}));

for (const fault of ['pending-write', 'receipt-drift', 'source-drift', 'portal-drift', 'missing-token', 'other-actor', 'bridge']) {
  test(`paused-source removal retains its records on ${fault}`, () => signInFixture(async (gateway) => {
    const installed = await installSignInSource(gateway);
    const actions = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY);
    const action = actions.actions.at(-1);
    if (fault === 'pending-write') action.portalUpdate = { phase: 'send_armed', desiredHash: `sha256:${'a'.repeat(64)}` };
    if (fault === 'receipt-drift') action.resources[0].desiredHash = `sha256:${'b'.repeat(64)}`;
    if (fault === 'other-actor') action.actorEmail = 'different-admin@example.com';
    await gateway.managementStorage.put(SOURCE_ACTIONS_KEY, actions);
    if (fault === 'source-drift') {
      const sources = gateway.managementStorage.snapshot(SOURCES_KEY);
      sources.sources.find((source) => source.id === installed.source.id).label = 'Changed elsewhere';
      sources.revision += 1;
      await gateway.managementStorage.put(SOURCES_KEY, sources);
    }
    if (fault === 'portal-drift') gateway.provider.state.portal.servers.push({ id: installed.serverId, server_id: installed.serverId });
    if (fault === 'missing-token') delete gateway.env.ANKKA_MANAGEMENT_TOKEN;
    if (fault === 'bridge') await gateway.managementStorage.put(`ankka-mcp-gateway/bigquery-source/v1/${installed.source.id}`, { retained: true });
    const before = gateway.managementStorage.snapshot(SOURCES_KEY);
    const baseline = gateway.provider.requests.length;
    const response = await removeSource(gateway, installed.source.id);
    assert.equal(response.status, 409, await response.clone().text());
    if (fault === 'pending-write') assert.equal((await response.json()).error, 'source_removal_requires_cleanup');
    assert.deepEqual(gateway.managementStorage.snapshot(SOURCES_KEY), before);
    assertNoMutation(gateway.provider, baseline);
    assert.equal(gateway.provider.state.servers.has(installed.serverId), true);
  }));
}

test('individual source removal deletes only its resources and preserves Team and full gateway teardown', async () => fixture(async (gateway) => {
  const originalReceipt = canonicalJson(gateway.storage.snapshot());
  const before = await gateway.view();
  const source = before.sources[0];
  const removed = await removeSource(gateway, source.id);
  assert.equal(removed.status, 200, await removed.clone().text());
  const sources = await removed.json();
  assert.deepEqual(sources.sources, []);
  assert.equal(sources.pendingRemoval, null);
  assert.deepEqual(gateway.provider.state.portal.servers, []);
  assert.equal(gateway.provider.state.servers.size, 0);
  assert.equal(gateway.provider.state.apps.size, 1);
  assert.deepEqual((await gateway.view()).members.map((member) => member.sourceIds), before.members.map(() => []));
  assert.equal(canonicalJson(gateway.storage.snapshot()), originalReceipt);
  assert.equal(gateway.managementStorage.snapshot(SOURCE_REMOVAL_KEY), null);
  assert.equal((await (await gateway.api('/api/status')).json()).source, null);
  const teardown = await gateway.currentTeardown();
  assert.equal(teardown.prepared.status, 200, await teardown.prepared.clone().text());
  const proof = await teardown.send('prove');
  assert.equal(proof.status, 200, await proof.clone().text());
  const applied = await teardown.send('apply');
  assert.equal(applied.status, 200, await applied.clone().text());
}));

test('individual source removal preserves other source mappings and allows reinstallation without old access', async () => fixture(async (gateway) => {
  const additional = await prepareNewSource(gateway);
  assert.equal((await gateway.apply(additional, {}, null)).status, 200);
  const initial = (await gateway.view()).sources.find((source) => source.id !== additional.source.id);
  const removed = await removeSource(gateway, initial.id);
  assert.equal(removed.status, 200, await removed.clone().text());
  const remaining = await removed.json();
  assert.deepEqual(remaining.sources.map((source) => source.id), [additional.source.id]);
  assert.equal(gateway.provider.state.portal.servers.length, 1);
  assert.equal((await gateway.view()).sources.length, 1);
  const removedAdditional = await removeSource(gateway, additional.source.id);
  assert.equal(removedAdditional.status, 200, await removedAdditional.clone().text());
  assert.equal((await gateway.view()).sources.length, 0);
  const newInstall = await prepareNewSource(gateway);
  assert.equal((await gateway.apply(newInstall, {}, null)).status, 200);
  assert.equal((await gateway.view()).members.every((member) => member.sourceIds.length === 0), true);
}));

function deleteInCloudflare(gateway, installed) {
  const state = gateway.provider.state;
  const application = installed.ownership.resources[1].provider.id;
  state.portal.servers = state.portal.servers.filter((mapping) => mapping.server_id !== installed.serverId);
  state.servers.delete(installed.serverId);
  state.apps.delete(application);
  state.policies.delete(application);
}

test('a Cloudflare deletion leaves saved access visible until confirmed removal and does not block unrelated checks', () => fixture(async (gateway) => {
  const installed = await installAdditionalSource(gateway);
  const sourceId = installed.source.id;
  const before = await gateway.view();
  const other = before.sources.find((entry) => entry.id !== sourceId);
  const tools = [{ sourceId, name: 'company_lookup' }, { sourceId: other.id, name: other.enabledTools[0] }];
  const saved = await savedTeam(gateway, before, {
    members: before.members.map((member) => ({ ...member, sourceIds: [other.id, sourceId] })),
    agents: [agent({ sourceIds: [other.id, sourceId], tools })],
  });
  const stored = gateway.managementStorage.snapshot(TEAM_KEY);
  deleteInCloudflare(gateway, installed);
  const { server, portal } = gateway.provider.state;
  portal.servers[0].updated_tools.pop();
  server.authentication_status = 'stale';
  serveSyncedPortalCatalogue(gateway);
  const baseline = gateway.provider.requests.length;
  const missing = await (await gateway.api(connectionPath(sourceId), { method: 'POST' })).json();
  assert.deepEqual(missing, { schemaVersion: 1, sourceId, state: 'unknown', reason: 'source_missing', checkedAt: null });
  const snapshot = await gateway.view();
  assert.equal(snapshot.editingDisabledReason, 'source_missing');
  assert.equal(snapshot.editingEnabled, false);
  assert.equal(snapshot.observedAt, null);
  assert.deepEqual(snapshot.members, saved.members);
  assert.deepEqual(snapshot.agents, saved.agents);
  assert.deepEqual(gateway.managementStorage.snapshot(TEAM_KEY), stored);
  const assigned = stored.agentPolicies.find((record) => record.sourceId === sourceId);
  gateway.provider.hook(({ record }) => record.pathname === `${ACCOUNT_APP_POLICIES(assigned.applicationId)}/${assigned.policyId}`
    ? envelope(null, 403) : undefined);
  await refused(await removeSource(gateway, sourceId), 409, 'source_removal_agents_assigned');
  assert.deepEqual(gateway.managementStorage.snapshot(TEAM_KEY), stored);
  assertNoMutation(gateway.provider, baseline);
  serveSyncedPortalCatalogue(gateway);
  server.authentication_status = 'not_required';
  const check = await (await gateway.api(connectionPath(other.id), { method: 'POST' })).json();
  assert.equal(check.state, 'connected');
  server.authentication_status = 'stale';
  const removing = gateway.provider.requests.length;
  const result = await removeSource(gateway, sourceId);
  assert.equal(result.status, 200, await result.clone().text());
  gateway.reloadManagement();
  const after = await gateway.view();
  assert.equal(after.editingEnabled, true);
  assert.ok(after.observedAt);
  assert.deepEqual(after.agents[0].tools, [tools[1]]);
  assert.deepEqual(after.agents[0].appliedSourceIds, [other.id]);
  assert.ok(after.members.every((member) => !member.sourceIds.includes(sourceId)));
  assertNoMutation(gateway.provider, removing);
  const fresh = await installAdditionalSource(gateway);
  assert.deepEqual((await gateway.view()).agents[0].appliedSourceIds, [other.id]);
  assert.ok((await gateway.view()).members.every((member) => !member.sourceIds.includes(fresh.source.id)));
}));

for (const fault of ['server', 'application', 'policy', 'uncertain', 'reappeared', 'unapproved tool']) {
  test(`a missing Portal entry cannot authorize removal with ${fault}`, () => fixture(async (gateway) => {
    const installed = await installAdditionalSource(gateway);
    const state = gateway.provider.state;
    const appId = installed.ownership.resources[1].provider.id;
    const server = state.servers.get(installed.serverId);
    const application = state.apps.get(appId);
    const policies = state.policies.get(appId);
    deleteInCloudflare(gateway, installed);
    if (fault === 'server') state.servers.set(server.id, server);
    if (fault === 'application') state.apps.set(appId, application);
    if (fault === 'policy') state.policies.set(appId, policies);
    if (fault === 'unapproved tool') state.portal.servers[0].updated_tools.push({ name: 'extra', enabled: true });
    let reads = 0;
    gateway.provider.hook(({ record }) => {
      if (record.pathname !== `${SERVERS_PATH}/${installed.serverId}`) return undefined;
      if (fault === 'uncertain') return envelope(null, 503);
      if (fault === 'reappeared' && ++reads === 2) return envelope(server);
    });
    const baseline = gateway.provider.requests.length;
    const saved = gateway.managementStorage.snapshot(CONTROL_KEY);
    await refused(await removeSource(gateway, installed.source.id), 409, 'source_removal_ownership_conflict');
    assertNoMutation(gateway.provider, baseline);
    assert.deepEqual(gateway.managementStorage.snapshot(CONTROL_KEY), saved);
    assert.equal(gateway.managementStorage.snapshot(SOURCE_REMOVAL_KEY), undefined);
  }));
}

test('individual source removal deletes an unstarted draft without a management token or provider write', async () => fixture(async (gateway) => {
  const prepared = await prepareNewSource(gateway);
  assert.equal((await gateway.api(`/api/source-actions/${prepared.claim.actionId}`, { method: 'DELETE' })).status, 200);
  delete gateway.env.ANKKA_MANAGEMENT_TOKEN;
  const baseline = gateway.provider.requests.length;
  const removed = await removeSource(gateway, prepared.source.id);
  assert.equal(removed.status, 200, await removed.clone().text());
  assert.equal((await removed.json()).sources.some((source) => source.id === prepared.source.id), false);
  assertNoMutation(gateway.provider, baseline);
}));

for (const fault of ['portal', 'server', 'policy', 'application']) {
  test(`individual source removal resumes after a lost ${fault} response without replaying the successful write`, async () => fixture(async (gateway) => {
    let intercepted;
    gateway.provider.hook(({ record, state }) => {
      if (intercepted) return undefined;
      if (fault === 'portal' && record.method === 'PUT' && record.pathname.includes('/mcp/portals/')) {
        state.portal = { ...state.portal, ...structuredClone(record.body) };
      } else if (fault === 'server' && record.method === 'DELETE' && record.pathname.includes('/mcp/servers/')) {
        state.servers.delete(record.pathname.split('/').at(-1));
      } else if (fault === 'policy' && record.method === 'DELETE' && record.pathname.includes('/policies/')) {
        const appId = record.pathname.split('/').at(-3);
        state.policies.set(appId, []);
      } else if (fault === 'application' && record.method === 'DELETE' && /\/apps\/[^/]+$/u.test(record.pathname)) {
        const appId = record.pathname.split('/').at(-1);
        state.apps.delete(appId); state.policies.delete(appId);
      } else return undefined;
      intercepted = { pathname: record.pathname, method: record.method };
      throw new Error('synthetic-lost-response');
    });
    const first = await removeSource(gateway);
    assert.equal(first.status, 409, await first.clone().text());
    assert.ok(intercepted);
    assert.ok(gateway.managementStorage.snapshot(SOURCE_REMOVAL_KEY));
    const list = await (await gateway.api('/api/sources')).json();
    assert.equal(list.pendingRemoval.sourceId, list.sources[0].id);
    const snapshot = await (await gateway.api('/api/source-actions')).json();
    assert.equal(snapshot.blockingAction.kind, 'source_removal');
    const baseline = gateway.provider.requests.length;
    gateway.reloadManagement();
    gateway.provider.hook(undefined);
    const resumed = await removeSource(gateway);
    assert.equal(resumed.status, 200, await resumed.clone().text());
    assert.equal(gateway.provider.requests.slice(baseline).some((record) =>
      record.pathname === intercepted.pathname && record.method === intercepted.method), false);
    assert.equal((await gateway.view()).sources.length, 0);
    for (const write of gateway.managementStorage.writes) {
      assert.equal(JSON.stringify(write).includes(gateway.env.ANKKA_MANAGEMENT_TOKEN), false);
    }
  }));
}

for (const drift of ['server', 'application', 'policy', 'foreign-policy', 'portal', 'foreign-portal']) {
  test(`individual source removal refuses ${drift} drift before any provider write`, async () => fixture(async (gateway) => {
    const sourceApp = app(gateway);
    if (drift === 'server') gateway.provider.state.server.description = 'foreign';
    if (drift === 'application') sourceApp.name = 'foreign';
    if (drift === 'policy') policy(gateway).name = 'foreign';
    if (drift === 'foreign-policy') gateway.provider.state.policies.get(sourceApp.id).push({ ...policy(gateway), id: 'foreign-policy' });
    if (drift === 'portal') gateway.provider.state.portal.name = 'foreign';
    if (drift === 'foreign-portal') gateway.provider.hook(({ record }) => {
      if (record.method !== 'GET') return undefined;
      if (record.pathname.endsWith('/mcp/portals')) return envelope([{ id: gateway.provider.state.portal.id }, { id: 'foreign' }]);
      if (record.pathname.endsWith('/mcp/portals/foreign')) return envelope({ id: 'foreign', servers: gateway.provider.state.portal.servers });
      return undefined;
    });
    const baseline = gateway.provider.requests.length;
    const result = await removeSource(gateway);
    assert.equal(result.status, 409, await result.clone().text());
    assert.equal((await result.json()).error, 'source_removal_ownership_conflict');
    assertNoMutation(gateway.provider, baseline);
    assert.equal(gateway.managementStorage.snapshot(SOURCE_REMOVAL_KEY), undefined);
  }));
}

test('individual source removal rejects stale revisions, non-admins, cross-origin writes and extra authority', async () => fixture(async (gateway) => {
  const baseline = gateway.provider.requests.length;
  for (const [options, status] of [
    [{ body: { schemaVersion: 1, revision: 999 } }, 409],
    [{ email: MEMBER }, 401],
    [{ extraHeaders: { origin: 'https://foreign.example.com' } }, 403],
    [{ body: { schemaVersion: 1, revision: 1, providerId: 'foreign' } }, 400],
  ]) {
    const response = await removeSource(gateway, undefined, options);
    assert.equal(response.status, status, await response.clone().text());
  }
  assertNoMutation(gateway.provider, baseline);
}));

test('individual source removal retains managed BigQuery receipts even without a retained source action', async () => fixture(async (gateway) => {
  const baseline = gateway.provider.requests.length;
  const sources = await (await gateway.api('/api/sources')).json();
  const sourceId = sources.sources[0].id;
  await gateway.managementStorage.put(`ankka-mcp-gateway/bigquery-source/v1/${sourceId}`, { synthetic: 'retained receipt' });
  const bridge = await removeSource(gateway, sourceId);
  assert.equal((await bridge.json()).error, 'source_removal_managed_bigquery');
  assertNoMutation(gateway.provider, baseline);
}));

test('individual source removal requires a token for installed sources', async () => fixture(async (gateway) => {
  delete gateway.env.ANKKA_MANAGEMENT_TOKEN;
  const baseline = gateway.provider.requests.length;
  const result = await removeSource(gateway);
  assert.equal((await result.json()).error, 'source_removal_credential_required');
  assertNoMutation(gateway.provider, baseline);
}));

test('individual source removal refuses corrupt progress and pending source authorization', async () => fixture(async (gateway) => {
  const prepared = await prepareNewSource(gateway);
  const baseline = gateway.provider.requests.length;
  const blocked = await removeSource(gateway);
  assert.equal((await blocked.json()).error, 'source_removal_action_conflict');
  await gateway.managementStorage.put(SOURCE_REMOVAL_KEY, { sourceId: prepared.source.id });
  const invalid = await gateway.api(`/api/sources/${prepared.source.id}`, { method: 'DELETE', body: {
    schemaVersion: 1, revision: prepared.sources.revision,
  } });
  assert.equal((await invalid.json()).error, 'source_removal_unavailable');
  assertNoMutation(gateway.provider, baseline);
}));

test('individual source removal locks source, Team, credential and gateway mutations until resumed', async () => fixture(async (gateway) => {
  const team = await gateway.view();
  gateway.provider.hook(({ record }) => record.method === 'PUT' && record.pathname.includes('/mcp/portals/')
    ? envelope(null, 503) : undefined);
  assert.equal((await removeSource(gateway)).status, 409);
  gateway.provider.hook(undefined);
  const sources = await (await gateway.api('/api/sources')).json();
  const baseline = gateway.provider.requests.length;
  const sourceSave = await gateway.api('/api/sources', { method: 'PUT', body: { schemaVersion: 1,
    revision: sources.revision, source: { label: 'Another source', url: NEW_SOURCE_URL, authMode: 'none', enabledTools: ['company_lookup'] } } });
  assert.equal(sourceSave.status, 409);
  const teamSave = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: team.revision, members: team.members,
  } });
  assert.equal(teamSave.status, 409);
  const teardown = await gateway.currentTeardown();
  assert.equal(teardown.prepared.status, 409);
  const credential = await gateway.api('/api/management-credential/actions', { method: 'POST', body: { schemaVersion: 1 } });
  assert.equal(credential.status, 409);
  assertNoMutation(gateway.provider, baseline);
  const resumed = await removeSource(gateway);
  assert.equal(resumed.status, 200, await resumed.clone().text());
}));

test('individual source removal checks a foreign application policy introduced after preflight', async () => fixture(async (gateway) => {
  const sourceApp = app(gateway);
  gateway.provider.hook(({ record, state }) => {
    if (record.method === 'DELETE' && record.pathname.includes('/mcp/servers/')) {
      state.policies.get(sourceApp.id).push({ id: 'foreign-policy', decision: 'allow', include: [] });
    }
  });
  const result = await removeSource(gateway);
  assert.equal(result.status, 409, await result.clone().text());
  assert.equal(gateway.provider.state.apps.has(sourceApp.id), true);
  assert.equal(gateway.provider.state.policies.get(sourceApp.id).some((entry) => entry.id === 'foreign-policy'), true);
  assert.equal(gateway.managementStorage.snapshot(SOURCES_KEY).sources.length, 1);
}));

test('individual source removal leaves an asynchronously accepted delete pending until absence is verified', async () => fixture(async (gateway) => {
  gateway.provider.hook(({ record }) => record.method === 'DELETE' && record.pathname.includes('/policies/')
    ? new Response(null, { status: 202 }) : undefined);
  const first = await removeSource(gateway);
  assert.equal(first.status, 409, await first.clone().text());
  assert.equal(gateway.managementStorage.snapshot(SOURCES_KEY).sources.length, 1);
  assert.equal(gateway.managementStorage.snapshot(SOURCE_REMOVAL_KEY).step, 2);
  assert.equal(gateway.managementStorage.snapshot(SOURCE_REMOVAL_KEY).pending, true);
  gateway.provider.hook(undefined);
  assert.equal((await removeSource(gateway)).status, 200);
}));

test('individual source removal atomically commits after an interrupted final storage write', async () => fixture(async (gateway) => {
  const put = gateway.managementStorage.put.bind(gateway.managementStorage);
  let injected = false;
  gateway.managementStorage.put = async (key, value) => {
    if (!injected && key?.[SOURCE_REMOVAL_KEY] === null) {
      injected = true;
      throw new Error('synthetic-atomic-storage-failure');
    }
    return put(key, value);
  };
  const first = await removeSource(gateway);
  assert.equal(first.status, 409);
  assert.equal(injected, true);
  assert.equal(gateway.managementStorage.snapshot(SOURCE_REMOVAL_KEY).step, 4);
  assert.equal(gateway.managementStorage.snapshot(SOURCES_KEY).sources.length, 1);
  gateway.reloadManagement();
  const baseline = gateway.provider.requests.length;
  const resumed = await removeSource(gateway);
  assert.equal(resumed.status, 200, await resumed.clone().text());
  assertNoMutation(gateway.provider, baseline);
  assert.equal((await gateway.view()).sources.length, 0);
}));

test('individual source removal refuses a resource recreated after a verified deletion', async () => fixture(async (gateway) => {
  const server = structuredClone(gateway.provider.state.server);
  gateway.provider.hook(({ record }) => record.method === 'DELETE' && record.pathname.includes('/policies/') ? envelope(null, 503) : undefined);
  assert.equal((await removeSource(gateway)).status, 409);
  gateway.provider.hook(undefined);
  gateway.provider.state.servers.set(server.id, server);
  const baseline = gateway.provider.requests.length;
  const resumed = await removeSource(gateway);
  assert.equal(resumed.status, 409);
  assertNoMutation(gateway.provider, baseline);
  assert.equal(gateway.provider.state.servers.has(server.id), true);
}));

const MANAGEMENT_ID = 'source-616e6b6b616d6370';
const MANAGEMENT_AUDIENCE = 'synthetic-management-source-audience';

test('API source management is always advertised and requires live assignment and an exact tool allowlist', () => fixture(async (gateway) => {
  const seen = [];
  gateway.env.API_SOURCE_RUNTIME = { fetch: async (request) => {
    assert.equal(request.url, 'https://api-source-runtime.invalid/manage');
    assert.deepEqual([...request.headers.keys()], ['content-type']);
    const command = await request.json();
    seen.push(command);
    return Response.json({ revision: 2, operation: command.operation });
  } };
  await installManagementSource(gateway, ['get_api_source_runtime', 'save_api_source_draft']);
  const listed = await managementRpc(gateway, 'tools/list', {});
  assert.ok(listed.body.result.tools.some((tool) => tool.name === 'activate_api_source'));
  assert.deepEqual(gateway.managementStorage.snapshot(SOURCES_KEY).sources.find((source) => source.id === MANAGEMENT_ID).enabledTools,
    ['get_api_source_runtime', 'save_api_source_draft']);
  const definitionJson = '{\n"label":"Synthetic API",\n"tools":[]\n}';
  const saved = await managementRpc(gateway, 'tools/call', { name: 'save_api_source_draft', arguments: { connectionKey: 'inventory', revision: 1, definitionJson } });
  assert.equal(saved.body.result.structuredContent.ok, true);
  assert.deepEqual(seen, [{ operation: 'save', connectionKey: 'inventory', revision: 1, definitionJson }]);
  assert.equal((await managementRpc(gateway, 'tools/call', { name: 'activate_api_source', arguments: { connectionKey: 'inventory', revision: 2 } })).body.error.code, -32602);
  assert.equal((await managementRpc(gateway, 'tools/call', { name: 'get_api_source_runtime' }, { email: MEMBER })).response.status, 401);
  delete gateway.env.API_SOURCE_RUNTIME;
  assert.deepEqual((await managementRpc(gateway, 'tools/list', {})).body.result.tools, listed.body.result.tools);
  gateway.env.ANKKA_GATEWAY_RELEASE = 'gateway-v0.1.82';
  assert.equal((await managementRpc(gateway, 'tools/list', {})).body.result.tools.some((tool) => tool.name === 'get_api_source_runtime'), false);
  assert.equal((await managementRpc(gateway, 'tools/call', { name: 'get_api_source_runtime' })).body.result.structuredContent.ok, false);
  assert.equal(seen.length, 1);
}));

async function installManagementSource(gateway, enabledTools = null, recover = null, shared = false) {
  const discovery = await (await gateway.api('/api/sources/discover', { method: 'POST', body: { url: `${MANAGEMENT_ORIGIN}/api/mcp` } })).json();
  assert.ok(discovery.tools.length > 10);
  const current = await (await gateway.api('/api/sources')).json();
  const savedResponse = await gateway.api('/api/sources', { method: 'PUT', body: {
    schemaVersion: 1, revision: current.revision,
    source: { label: 'Gateway Management', url: `${MANAGEMENT_ORIGIN}/api/mcp`, authMode: 'oauth',
      enabledTools: enabledTools ?? discovery.tools.map((tool) => tool.name).sort() },
  } });
  assert.equal(savedResponse.status, 200, await savedResponse.clone().text());
  const saved = await savedResponse.json();
  const source = saved.sources.find((item) => item.id === MANAGEMENT_ID);
  assert.equal(source.onBehalfOfUser, false);
  if (!shared) {
    const legacy = gateway.managementStorage.snapshot(SOURCES_KEY);
    legacy.sources.find(item => item.id === MANAGEMENT_ID).onBehalfOfUser = true;
    await gateway.managementStorage.put(SOURCES_KEY, legacy);
    source.onBehalfOfUser = true;
  }
  assert.equal(Object.hasOwn(source, 'initialManager'), false);
  assert.equal(gateway.managementStorage.snapshot(SOURCES_KEY).sources.find((item) => item.id === MANAGEMENT_ID).initialManager, ADMIN);
  const begun = await gateway.api('/api/source-actions', { method: 'POST', body: {
    schemaVersion: 1, revision: saved.revision, sourceId: source.id,
  } });
  assert.equal(begun.status, 409, await begun.clone().text());
  const actions = await (await gateway.api('/api/source-actions')).json();
  const action = actions.actions.find((item) => item.sourceId === source.id);
  assert.equal(action.state, 'recovery_required');
  if (recover) await recover({ action, source, saved });
  const server = [...gateway.provider.state.servers.values()].find((item) => item.hostname === source.url);
  assert.ok(server, await begun.clone().text());
  server.tools = discovery.tools.map((tool) => ({ name: tool.name }));
  server.status = 'ready';
  server.authentication_status = 'authenticated';
  const application = [...gateway.provider.state.apps.values()].find((item) => item.domain === 'manage.example.com/api/mcp');
  assert.ok(application);
  application.aud = MANAGEMENT_AUDIENCE;
  assert.equal(application.oauth_configuration.enabled, true);
  assert.deepEqual(application.oauth_configuration.dynamic_client_registration.allowed_uris, [
    'https://claude.ai/api/mcp/auth_callback', 'https://chatgpt.com/connector_platform_oauth_redirect',
    'https://chatgpt.com/connector/oauth/*', 'https://www.cursor.com/agents/mcp/oauth/callback',
    'https://playground.ai.cloudflare.com/agents/playground/*',
    'https://antigravity.google/oauth-callback',
    `${MANAGEMENT_ORIGIN}/__ankka/source-oauth/callback`,
    `${MANAGEMENT_ORIGIN}/api/mcp/oauth/callback`,
    `https://dash.cloudflare.com/${ACCOUNT_ID}/one/access-controls/ai-controls/mcp-server/oauth-callback/${server.id}`,
    'https://oauth-callbacks.cloudflareaccess.com/cdn-cgi/access/outbound-oauth-callback',
  ]);
  // Browser consent and protocol routes must reach the Worker instead of the
  // dashboard's SPA fallback under the exact signed deployment contract.
  for (const destination of application.destinations.filter((entry) => entry.type === 'public')) {
    const path = new URL(`https://${destination.uri}`).pathname;
    assert.ok(APPROVED_CLOUDFLARE_CONTRACT.assets.runWorkerFirst.some((pattern) =>
      pattern.endsWith('*') && path.startsWith(pattern.slice(0, -1))), path);
  }

  assert.equal(application.type, 'self_hosted');
  const portalApplication = [...gateway.provider.state.apps.values()].find((item) =>
    item.destinations?.some((entry) => entry.mcp_server_id === server.id));
  assert.equal(portalApplication.type, 'mcp');
  assert.deepEqual(portalApplication.destinations, [{ type: 'via_mcp_server_portal', mcp_server_id: server.id }]);
  assert.equal(portalApplication.domain, undefined);
  assert.deepEqual(application.destinations, [
    { type: 'public', uri: 'manage.example.com/api/mcp' },
    { type: 'public', uri: 'manage.example.com/__ankka/operation' },
    { type: 'public', uri: 'manage.example.com/__ankka/install/oauth/callback' }]);
  const resumed = await gateway.api(`/api/source-actions/${action.actionId}/renew`, { method: 'POST', body: {
    schemaVersion: 1, revision: saved.revision, sourceId: source.id,
  } });
  assert.equal(resumed.status, 200, await resumed.clone().text());
  await dashboardClient(gateway, async (dashboard) => {
    const installed = (await dashboard.getSources()).sources.find((item) => item.id === MANAGEMENT_ID);
    assert.equal(installed.status, 'installed');
    assert.equal(Object.hasOwn(installed, 'initialManager'), false);
  });
  return { source, application, portalApplication, server };
}

async function managementRpc(gateway, method, params, { email = ADMIN, audience = MANAGEMENT_AUDIENCE, extraHeaders = {} } = {}) {
  const response = await worker.fetch(new Request(`${MANAGEMENT_ORIGIN}/api/mcp`, {
    method: 'POST', headers: { ...await gateway.headers(email, audience), ...extraHeaders },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }), gateway.env);
  return { response, body: await response.json() };
}

test('Gateway Management installs as an ordinary assigned source with its own protected origin', () => fixture(async (gateway) => {
  const { source, server } = await installManagementSource(gateway);
  const teamResponse = await gateway.api('/api/team');
  assert.equal(teamResponse.status, 200, await teamResponse.clone().text());
  const team = await teamResponse.json();
  assert.ok(team.members.find((item) => item.email === ADMIN).sourceIds.includes(source.id));
  assert.ok(team.members.filter((item) => item.email !== ADMIN).every((item) => !item.sourceIds.includes(source.id)));
  const portal = gateway.provider.state.portal;
  assert.equal(portal.servers.find((entry) => entry.server_id === server.id).on_behalf, true);
  const initialized = await managementRpc(gateway, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'synthetic', version: '1' } });
  assert.equal(initialized.response.status, 200);
  assert.equal(initialized.body.result.serverInfo.name, 'ankka-gateway-management');
  const listed = await managementRpc(gateway, 'tools/list', {});
  assert.ok(listed.body.result.tools.some((tool) => tool.name === 'save_gateway_team' && tool.annotations.readOnlyHint === false));
  const status = await managementRpc(gateway, 'tools/call', { name: 'get_gateway_status', arguments: {} });
  assert.equal(status.body.result.structuredContent.ok, true);
  assert.equal(JSON.stringify(status.body).includes(gateway.env.ANKKA_MANAGEMENT_TOKEN), false);
}));

test('management source assignment ignores manual policies and live removal rejects the same token', () => fixture(async (gateway) => {
  const { source } = await installManagementSource(gateway);
  const manual = addManualPolicies(gateway);
  const baseline = gateway.provider.requests.length;
  assert.equal((await managementRpc(gateway, 'tools/list', {}, { email: 'external-only@example.com' })).response.status, 401);
  let team = await (await gateway.api('/api/team')).json();
  const member = team.members.find((item) => item.email === MEMBER);
  assert.ok(member);
  member.sourceIds.push(source.id);
  member.sourceIds.sort();
  const assigned = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: team.revision, members: team.members,
  } });
  assert.equal(assigned.status, 200, await assigned.clone().text());
  const read = await managementRpc(gateway, 'tools/call', { name: 'get_gateway_team', arguments: {} }, { email: MEMBER });
  assert.equal(read.body.result.structuredContent.ok, true);
  team = read.body.result.structuredContent.result;
  const change = await managementRpc(gateway, 'tools/call', { name: 'save_gateway_team', arguments: {
    expectedRevision: team.revision, members: [...team.members, { email: NEW_PERSON, sourceIds: [] }],
  } }, { email: MEMBER });
  assert.equal(change.body.result.structuredContent.ok, true, JSON.stringify(change.body));
  team = await (await gateway.api('/api/team')).json();
  team.members.find((item) => item.email === MEMBER).sourceIds = [];
  assert.equal((await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: team.revision, members: team.members,
  } })).status, 200);
  const denied = await managementRpc(gateway, 'tools/call', { name: 'get_gateway_status', arguments: {} }, { email: MEMBER });
  assert.equal(denied.response.status, 401);
  assertManualPoliciesUnchanged(gateway, manual, baseline);
}));

test('management MCP changes a named team’s sources and keeps named teams when teams is omitted', () => fixture(async (gateway) => {
  const { source } = await installManagementSource(gateway);
  const before = await gateway.view();
  const created = await gateway.api('/api/team-actions', { method: 'POST', body: { schemaVersion: 1, expectedRevision: before.revision,
    members: before.members, teams: [{ id: 'team-2222222222222222', name: 'Analysts', memberEmails: [MEMBER], sourceIds: [] }] } });
  assert.equal(created.status, 200, await created.clone().text());
  const read = await managementRpc(gateway, 'tools/call', { name: 'get_gateway_team', arguments: {} });
  const team = read.body.result.structuredContent.result;
  const assigned = team.sources.find((item) => item.status === 'installed' && item.id !== source.id).id;
  const saved = await managementRpc(gateway, 'tools/call', { name: 'save_gateway_team', arguments: {
    expectedRevision: team.revision, members: team.members, teams: [{ ...team.teams[0], sourceIds: [assigned] }],
  } });
  assert.equal(saved.body.result.structuredContent.ok, true, JSON.stringify(saved.body));
  const after = await gateway.view();
  assert.deepEqual(after.teams.map(({ id, sourceIds }) => ({ id, sourceIds })), [{ id: 'team-2222222222222222', sourceIds: [assigned] }]);
  assert.deepEqual(after.members, team.members);
  const kept = await managementRpc(gateway, 'tools/call', { name: 'save_gateway_team', arguments: {
    expectedRevision: after.revision, members: [...after.members, { email: NEW_PERSON, sourceIds: [] }],
  } });
  assert.equal(kept.body.result.structuredContent.ok, true, JSON.stringify(kept.body));
  assert.deepEqual((await gateway.view()).teams, after.teams);
}));

test('management MCP rejects unassigned callers, other audiences, drift, cross-origin requests and arbitrary tools', () => fixture(async (gateway) => {
  const { application } = await installManagementSource(gateway);
  for (const options of [{ email: MEMBER }, { audience: gateway.env.CF_ACCESS_AUD },
    { extraHeaders: { 'cf-access-authenticated-user-email': MEMBER } }]) {
    const result = await managementRpc(gateway, 'tools/call', { name: 'get_gateway_status', arguments: {} }, options);
    assert.equal(result.response.status, 401);
  }
  const cross = await managementRpc(gateway, 'tools/list', {}, { extraHeaders: { origin: 'https://foreign.example.net' } });
  assert.equal(cross.response.status, 403);
  const before = gateway.provider.requests.length;
  for (const params of [{ name: 'fetch', arguments: { url: 'https://foreign.example.net' } },
    { name: 'save_gateway_team', arguments: { accountId: ACCOUNT_ID } },
    { name: 'get_gateway_status', arguments: { authorization: 'synthetic-never-reflected' } }]) {
    const invalid = await managementRpc(gateway, 'tools/call', params);
    assert.equal(invalid.body.error.code, -32602);
    assert.equal(JSON.stringify(invalid.body).includes('synthetic-never-reflected'), false);
  }
  assertNoMutation(gateway.provider, before);
  application.destinations.push({ type: 'public', uri: 'foreign.example.net/mcp' });
  assert.equal((await managementRpc(gateway, 'tools/list', {})).response.status, 401);
}));

test('management MCP offers Gorgias writes unchecked and submits only the current, validated selection', () => sourceOauthFixture(async (gateway) => {
  const actionId = gateway.installed.action.actionId;
  const prepared = await managementRpc(gateway, 'tools/call', { name: 'authorize_mcp_source', arguments: { actionId } });
  const { authorizationUrl } = prepared.body.result.structuredContent.result;
  const headers = await gateway.headers(ADMIN, MANAGEMENT_AUDIENCE);
  const page = await worker.fetch(new Request(authorizationUrl, { headers }), gateway.env);
  assert.equal(page.status, 200, await page.clone().text());
  const form = await page.text();
  const revision = gateway.installed.sources.revision;
  assert.match(form, /<form method="post"/iu);
  assert.ok(form.includes(`name="revision" value="${revision}"`));
  assert.match(form, /<input type="checkbox" name="scope" value="tickets:read" checked/u);
  assert.match(form, /<input type="checkbox" name="scope" value="tickets:write"[^>]*>/u);
  assert.doesNotMatch(form, /value="tickets:write"[^>]*checked/u);
  const post = (body, type = 'application/x-www-form-urlencoded') => worker.fetch(new Request(authorizationUrl, {
    method: 'POST', body, headers: { ...headers, 'content-type': type },
  }), gateway.env);
  const choice = 'scope=tickets%3Aread&scope=tickets%3Awrite';
  const valid = `${choice}&revision=${revision}`;
  assert.equal((await post(valid, 'application/json')).status, 400);
  assert.equal((await post(choice)).status, 400);
  assert.equal((await post(`revision=${revision}`)).status, 400);
  assert.equal((await post(`${choice}&revision=${revision + 1}`)).status, 409);
  for (const extra of ['tickets%3Awrite', 'unknown%3Awrite']) {
    await refused(await post(`${valid}&scope=${extra}`), 409, 'source_oauth_scope_unsupported');
  }
  assert.equal(gateway.registrations.length, 0);
  assert.equal(gateway.managementStorage.snapshot(OAUTH_KEY), undefined);
  const started = await post(valid);
  assert.equal(started.status, 200, await started.clone().text());
  const link = /<a href="([^"]+)" rel="noreferrer">Continue to provider<\/a>/u.exec(await started.text());
  const authorization = new URL(link[1].replaceAll('&amp;', '&'));
  assert.equal(authorization.searchParams.get('scope'), 'tickets:read tickets:write');
  assert.deepEqual(gateway.registrations.map(item => item.scope), ['tickets:read tickets:write']);
}, installManagementSource, GORGIAS_PROVIDER));

test('management MCP hands provider consent to the browser and reads sanitized registration diagnostics', () => sourceOauthFixture(async (gateway) => {
  const actionId = gateway.installed.action.actionId;
  const prepared = await managementRpc(gateway, 'tools/call', { name: 'authorize_mcp_source', arguments: { actionId } });
  const handoff = prepared.body.result.structuredContent.result;
  assert.equal(handoff.status, 'user_authorization_required');
  assert.equal(gateway.registrations.length, 0);
  const headers = await gateway.headers(ADMIN, MANAGEMENT_AUDIENCE);
  const page = await worker.fetch(new Request(handoff.authorizationUrl, { headers }), gateway.env);
  assert.equal(page.status, 200);
  // A no-referrer page would make the browser post the form with `Origin: null` and the handoff would refuse itself.
  assert.equal(page.headers.get('referrer-policy'), 'same-origin');
  assert.match(await page.text(), /Continue to provider/u);
  const nullOrigin = await worker.fetch(new Request(handoff.authorizationUrl, { method: 'POST', headers: { ...headers, origin: 'null' } }), gateway.env);
  assert.equal(nullOrigin.status, 403);
  assert.equal((await nullOrigin.json()).error, 'origin_required');
  gateway.oauthHook((request) => request.url.endsWith('/register')
    ? Response.json({ error: 'synthetic-provider-detail-never-reflected' }, { status: 400 }) : undefined);
  const failed = await worker.fetch(new Request(handoff.authorizationUrl, { method: 'POST', headers }), gateway.env);
  assert.equal(failed.status, 409);
  const diagnostic = await managementRpc(gateway, 'tools/call', { name: 'diagnose_mcp_source', arguments: { sourceId: gateway.installed.source.id } });
  assert.deepEqual(diagnostic.body.result.structuredContent.result.authorization, {
    stage: 'client_registration', httpStatus: 400, status: 'failed',
    at: diagnostic.body.result.structuredContent.result.authorization.at,
  });
  assert.equal(JSON.stringify(diagnostic.body).includes('synthetic-provider-detail-never-reflected'), false);
  gateway.oauthHook(undefined);
  const started = await worker.fetch(new Request(handoff.authorizationUrl, { method: 'POST', headers }), gateway.env);
  // Browsers apply the page's form-action to a redirect that answers its form, so a 303 straight to the
  // provider is dropped and "Continue to provider" appears to do nothing. The answer must be a page that
  // continues on its own, under the same strict policy.
  assert.match(page.headers.get('content-security-policy'), /form-action 'self'/u);
  assert.equal(started.status, 200, await started.clone().text());
  assert.equal(started.headers.get('content-security-policy'), page.headers.get('content-security-policy'));
  const continuation = await started.text();
  const refresh = /<meta http-equiv="refresh" content="0;url=([^"]+)">/u.exec(continuation)?.[1];
  const link = /<a href="([^"]+)" rel="noreferrer">Continue to provider<\/a>/u.exec(continuation)?.[1];
  assert.ok(refresh, continuation);
  assert.equal(link, refresh);
  const authorization = new URL(refresh.replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'));
  assert.equal(authorization.origin, OAUTH_ISSUER);
  assert.equal(authorization.searchParams.get('redirect_uri'), `${MANAGEMENT_ORIGIN}/api/mcp/oauth/callback`);
  const callback = new URL(`${MANAGEMENT_ORIGIN}/api/mcp/oauth/callback`);
  callback.search = new URLSearchParams({ state: authorization.searchParams.get('state'), code: 'synthetic-authorization-code', iss: OAUTH_ISSUER });
  const finished = await worker.fetch(new Request(callback, { headers: { ...headers,
    cookie: started.headers.get('set-cookie').split(';')[0] } }), gateway.env);
  assert.equal(finished.headers.get('location'), `${MANAGEMENT_ORIGIN}/api/mcp/result?source_oauth=connected`);
  assert.equal(gateway.exchanges.length, 1);
  assert.equal(gateway.imports.length, 1);
  const evidence = JSON.stringify([prepared.body, diagnostic.body, gateway.managementStorage.writes]);
  assert.equal(evidence.includes(gateway.accessToken), false);
  assert.equal(evidence.includes(gateway.refreshToken), false);
}, installManagementSource));

test('management source remains usable after completed installation actions leave the bounded journal', () => fixture(async (gateway) => {
  await installManagementSource(gateway);
  await gateway.managementStorage.put(SOURCE_ACTIONS_KEY, { schemaVersion: 1, revision: 99, actions: [] });
  const result = await managementRpc(gateway, 'tools/call', { name: 'get_gateway_status', arguments: {} });
  assert.equal(result.body.result.structuredContent.ok, true);
}));


test('assigned managers can finish lifecycle consent but do not gain dashboard or credential APIs', () => fixture(async (gateway) => {
  const { application, portalApplication } = await installManagementSource(gateway);
  for (const app of [application, portalApplication]) {
    const policy = gateway.provider.state.policies.get(app.id)[0];
    if (!policy.include.some((entry) => entry.email?.email === MEMBER)) policy.include.push({ email: { email: MEMBER } });
  }
  const headers = await gateway.headers(MEMBER, MANAGEMENT_AUDIENCE);
  for (const path of ['/__ankka/operation', '/__ankka/operation/oauth/start', '/__ankka/install/oauth/callback']) {
    assert.equal(await verifyAccess(new Request(`${MANAGEMENT_ORIGIN}${path}`, { headers }), gateway.env), MEMBER);
  }
  for (const path of ['/api/bigquery', '/api/management-credential/status']) {
    assert.equal(await verifyAccess(new Request(`${MANAGEMENT_ORIGIN}${path}`, { headers }), gateway.env), false);
  }
  assert.equal(await verifyAccess(new Request(`${MANAGEMENT_ORIGIN}/__ankka/operation`, { headers }), {}), false);
  gateway.provider.state.policies.get(portalApplication.id)[0].include = [{ email: { email: ADMIN } }];
  assert.equal(await verifyAccess(new Request(`${MANAGEMENT_ORIGIN}/__ankka/operation`, { headers }), gateway.env), false);
}));

test('management discovery exposes new tools for selection without granting execution', () => fixture(async (gateway) => {
  const { server } = await installManagementSource(gateway, ['get_gateway_status']);
  const teamBefore = gateway.managementStorage.snapshot(TEAM_KEY);
  const listed = await managementRpc(gateway, 'tools/list', {});
  assert.ok(listed.body.result.tools.some((tool) => tool.name === 'get_api_source_runtime'));
  assert.ok(listed.body.result.tools.some((tool) => tool.name === 'get_installed_source_tools'));
  // Simulate Cloudflare syncing the actual endpoint response, rather than a hand-written catalogue.
  server.tools = listed.body.result.tools;
  const catalogue = await (await gateway.api(installedToolsPath(MANAGEMENT_ID))).json();
  assert.ok(catalogue.tools.some((tool) => tool.name === 'get_api_source_runtime'));
  assert.deepEqual(catalogue.enabledTools, ['get_gateway_status']);
  assert.equal((await managementRpc(gateway, 'tools/call', { name: 'get_installed_source_tools',
    arguments: { sourceId: MANAGEMENT_ID } })).body.error.code, -32602);
  const saved = await putInstalledTools(gateway, MANAGEMENT_ID, catalogue.revision,
    ['get_gateway_status', 'get_installed_source_tools']);
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal((await managementRpc(gateway, 'tools/call', { name: 'get_installed_source_tools',
    arguments: { sourceId: MANAGEMENT_ID } })).body.result.structuredContent.ok, true);
  assert.deepEqual(portalMapping(gateway, server.id).updated_tools, [
    { name: 'get_gateway_status', enabled: true }, { name: 'get_installed_source_tools', enabled: true },
  ]);
  assert.deepEqual(gateway.managementStorage.snapshot(TEAM_KEY), teamBefore);
  const before = gateway.provider.requests.length;
  const denied = await managementRpc(gateway, 'tools/call', { name: 'save_gateway_team', arguments: { expectedRevision: 1, members: [] } });
  assert.equal(denied.body.error.code, -32602);
  assertNoMutation(gateway.provider, before);
  assert.equal((await managementRpc(gateway, 'tools/call', { name: 'get_gateway_status', arguments: {} })).body.result.structuredContent.ok, true);
}));

test('management catalogue uses the installed release and automatically syncs a stale provider on save', () => fixture(async (gateway) => {
  const { server } = await installManagementSource(gateway, ['get_gateway_status']);
  const available = (await managementRpc(gateway, 'tools/list', {})).body.result.tools;
  server.tools = [{ name: 'get_gateway_status' }];
  const teamBefore = gateway.managementStorage.snapshot(TEAM_KEY);
  const baseline = gateway.provider.requests.length;
  const catalogue = await (await gateway.api(installedToolsPath(MANAGEMENT_ID))).json();
  assert.equal(catalogue.catalogueSource, 'gateway');
  assert.ok(catalogue.tools.some((tool) => tool.name === 'get_api_source_runtime'));
  assert.deepEqual(catalogue.enabledTools, ['get_gateway_status']);
  assertNoMutation(gateway.provider, baseline);
  let syncs = 0;
  gateway.provider.hook(({ record, state }) => {
    if (record.pathname === `${SERVERS_PATH}/${server.id}/sync` && record.method === 'POST') {
      syncs += 1;
      server.tools = available;
      // A lost response must not prevent confirming the successful sync by readback.
      return envelope(null, 503);
    }
    return syncedPortalResponse(record, state);
  });
  const selected = ['get_gateway_status', 'get_gateway_team'];
  const saved = await putInstalledTools(gateway, MANAGEMENT_ID, catalogue.revision, selected);
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal(syncs, 1);
  assert.deepEqual(portalMapping(gateway, server.id).updated_tools, selected.map(name => ({ name, enabled: true })));
  assert.deepEqual(gateway.managementStorage.snapshot(TEAM_KEY), teamBefore);
  assert.equal((await managementRpc(gateway, 'tools/call', { name: 'get_api_source_runtime' })).body.error.code, -32602);
  const revision = (await saved.json()).revision;
  assert.equal((await putInstalledTools(gateway, MANAGEMENT_ID, revision, ['get_gateway_status'])).status, 200);
  assert.equal(syncs, 1, 'a current catalogue is not synced again');
}));

test('management catalogue sync waits safely and retries without changing permissions on failure', () => fixture(async (gateway) => {
  const { server } = await installManagementSource(gateway, ['get_gateway_status']);
  const available = (await managementRpc(gateway, 'tools/list', {})).body.result.tools;
  server.tools = [{ name: 'get_gateway_status' }];
  const revision = gateway.managementStorage.snapshot(SOURCES_KEY).revision;
  const original = canonicalJson([gateway.managementStorage.snapshot(SOURCES_KEY), gateway.managementStorage.snapshot(CONTROL_KEY),
    gateway.managementStorage.snapshot(TEAM_KEY), gateway.provider.state.portal]);
  let syncs = 0;
  gateway.provider.hook(({ record }) => {
    if (record.pathname === `${SERVERS_PATH}/${server.id}/sync`) { syncs += 1; return envelope({}); }
  });
  const selection = ['get_gateway_status', 'get_gateway_team'];
  await refused(await putInstalledTools(gateway, MANAGEMENT_ID, revision, selection), 409, 'source_management_sync_pending');
  assert.equal(syncs, 1);
  assert.equal(canonicalJson([gateway.managementStorage.snapshot(SOURCES_KEY), gateway.managementStorage.snapshot(CONTROL_KEY),
    gateway.managementStorage.snapshot(TEAM_KEY), gateway.provider.state.portal]), original);
  assert.equal(gateway.managementStorage.snapshot(SOURCE_TOOL_EDIT_KEY) ?? null, null);
  // Once the provider finishes asynchronously, the same reviewed selection can finish without another sync.
  server.tools = available;
  assert.equal((await putInstalledTools(gateway, MANAGEMENT_ID, revision, selection)).status, 200);
  assert.equal(syncs, 1);
}));

test('management catalogue sync refuses server drift and expired authentication before requesting a sync', () => fixture(async (gateway) => {
  const { server } = await installManagementSource(gateway, ['get_gateway_status']);
  server.tools = [{ name: 'get_gateway_status' }];
  const revision = gateway.managementStorage.snapshot(SOURCES_KEY).revision;
  const baseline = gateway.provider.requests.length;
  const hostname = server.hostname;
  server.hostname = 'https://foreign.example.net/mcp';
  await refused(await putInstalledTools(gateway, MANAGEMENT_ID, revision, ['get_gateway_status', 'get_gateway_team']), 409, 'source_tool_edit_unavailable');
  server.hostname = hostname;
  server.authentication_status = 'stale';
  await refused(await putInstalledTools(gateway, MANAGEMENT_ID, revision, ['get_gateway_status', 'get_gateway_team']), 409, 'source_management_connection_required');
  assertNoMutation(gateway.provider, baseline);
}));

test('management MCP creates, applies and removes a URL source through the shared journal', () => fixture(async (gateway) => {
  await installManagementSource(gateway);
  const call = async (name, args = {}) => {
    const result = await managementRpc(gateway, 'tools/call', { name, arguments: args });
    assert.equal(result.body.result.structuredContent.ok, true, JSON.stringify(result.body));
    return result.body.result.structuredContent.result;
  };
  const sources = await call('list_mcp_sources');
  const saved = await call('save_mcp_source_draft', { revision: sources.revision, source: {
    label: 'Synthetic extra source', url: NEW_SOURCE_URL, authMode: 'none', enabledTools: ['company_lookup'],
  } });
  const source = saved.sources.find((item) => item.url === NEW_SOURCE_URL);
  await call('apply_mcp_source', { revision: saved.revision, sourceId: source.id });
  const installed = await call('list_mcp_sources');
  assert.equal(installed.sources.find((item) => item.id === source.id).status, 'installed');
  await call('remove_mcp_source', { revision: installed.revision, sourceId: source.id });
  assert.equal((await call('list_mcp_sources')).sources.some((item) => item.id === source.id), false);
}));

test('management MCP can remove its own ordinary source and then denies the same caller', () => fixture(async (gateway) => {
  const { application, portalApplication, server } = await installManagementSource(gateway);
  const current = await (await gateway.api('/api/sources')).json();
  const removal = await managementRpc(gateway, 'tools/call', { name: 'remove_mcp_source', arguments: {
    revision: current.revision, sourceId: MANAGEMENT_ID,
  } });
  assert.equal(removal.body.result.structuredContent.ok, true, JSON.stringify(removal.body));
  assert.equal(gateway.provider.state.apps.has(application.id), false);
  assert.equal(gateway.provider.state.apps.has(portalApplication.id), false);
  assert.equal(gateway.provider.state.servers.has(server.id), false);
  assert.equal((await managementRpc(gateway, 'tools/list', {})).response.status, 401);
}));

test('management MCP does not expose gateway deletion before its browser recovery path is qualified', () => fixture(async (gateway) => {
  await installManagementSource(gateway);
  const result = await managementRpc(gateway, 'tools/call', { name: 'review_gateway_teardown', arguments: {} });
  assert.equal(result.body.error.code, -32602);
}));


test('management rollback binds consent preparation to the reviewed release and digest', () => fixture(async (gateway) => {
  await installManagementSource(gateway);
  await runtimeAction(gateway, { release: gateway.env.ANKKA_GATEWAY_RELEASE });
  const review = await managementRpc(gateway, 'tools/call', { name: 'review_gateway_update', arguments: {} });
  const target = review.body.result.structuredContent.result.rollback;
  assert.equal(target.available, true);
  const args = { approvedRelease: target.release, approvedArtifactSha256: `sha256:${'7'.repeat(64)}` };
  const before = gateway.provider.requests.length;
  const refused = await managementRpc(gateway, 'tools/call', { name: 'rollback_gateway_update', arguments: args });
  assert.equal(refused.body.result.structuredContent.error.code, 'runtime_action_conflict');
  const prepared = await managementRpc(gateway, 'tools/call', { name: 'rollback_gateway_update', arguments: {
    ...args, approvedArtifactSha256: target.artifactSha256,
  } });
  assert.equal(prepared.body.result.structuredContent.ok, true, JSON.stringify(prepared.body));
  const handoff = prepared.body.result.structuredContent.result;
  assert.equal(handoff.status, 'user_authorization_required');
  assert.equal(new URL(handoff.handoffUrl).origin, MANAGEMENT_ORIGIN);
  // The runtime alone cannot run the operation with the token; the shell answers that route. The handoff stays.
  assert.deepEqual(handoff.unattended, { status: 'unavailable', reason: 'not_found' });
  assert.equal(review.body.result.structuredContent.result.applies, 'management_token');
  assertNoMutation(gateway.provider, before);
}));

test('management rollback runs in the gateway with the management token when the shell accepts the prepared handoff', () => fixture(async (gateway) => {
  await installManagementSource(gateway);
  await runtimeAction(gateway, { release: gateway.env.ANKKA_GATEWAY_RELEASE });
  const target = (await managementRpc(gateway, 'tools/call', { name: 'review_gateway_update', arguments: {} })).body.result.structuredContent.result.rollback;
  const namespace = gateway.env.ADMIN_STATE;
  const handoffs = [];
  gateway.env.ADMIN_STATE = { ...namespace, get(name) {
    const stub = namespace.get(name);
    return { fetch: async (request) => {
      if (new URL(request.url).pathname !== '/runtime-updates/unattended') return stub.fetch(request);
      assert.equal(request.method, 'POST');
      handoffs.push(await request.json());
      return Response.json({ schemaVersion: 1, status: 'running', attemptId: `attempt_${'u'.repeat(24)}`, actionId: handoffs.length, operation: 'rollback' });
    } };
  } };
  const before = gateway.provider.requests.length;
  const started = await managementRpc(gateway, 'tools/call', { name: 'rollback_gateway_update', arguments: {
    approvedRelease: target.release, approvedArtifactSha256: target.artifactSha256,
  } });
  assert.equal(started.body.result.structuredContent.ok, true, JSON.stringify(started.body));
  const result = started.body.result.structuredContent.result;
  assert.equal(result.status, 'running');
  assert.equal(result.attemptId, `attempt_${'u'.repeat(24)}`);
  assert.equal(result.operation, 'rollback');
  assert.equal(Object.hasOwn(result, 'handoffUrl'), false);
  assert.match(result.actionId, /^action_/u);
  // The shell received exactly the prepared handoff: the claim names the action, never a token.
  assert.equal(handoffs.length, 1);
  const claim = JSON.parse(Buffer.from(handoffs[0].handoff, 'base64url').toString());
  assert.equal(claim.actionType, 'runtime_update');
  assert.equal(claim.actionId, result.actionId);
  assert.equal(claim.operation, 'rollback');
  assert.equal(JSON.stringify(handoffs[0]).includes(gateway.env.ANKKA_MANAGEMENT_TOKEN), false);
  assertNoMutation(gateway.provider, before);
}));

test('a runtime action read names the serving release and a pending journal while the old object still holds the handover', () => fixture(async (gateway) => {
  await installManagementSource(gateway);
  const { prepare, begin } = await runtimeAction(gateway, { operation: 'update', release: 'gateway-v9.9.9' });
  const action = await (await prepare()).json();
  assert.equal((await begin()).status, 200);
  const journal = gateway.managementStorage.snapshot(UPDATES_KEY);
  await gateway.managementStorage.put(UPDATES_KEY, { ...journal,
    actions: journal.actions.map((entry) => ({ ...entry, stage: 'assets_uploaded' })) });
  const recorded = gateway.managementStorage.snapshot(UPDATES_KEY);
  // The entrypoint runs `release`; the management object behind it still runs the old one and says whether its handover is due.
  const serving = (release, artifactSha256, armed) => {
    const namespace = gateway.env.ADMIN_STATE;
    return { ...gateway.env, ANKKA_GATEWAY_RELEASE: release, ANKKA_GATEWAY_RELEASE_SHA256: artifactSha256,
      ADMIN_STATE: { ...namespace, get(name) {
        const stub = namespace.get(name);
        return { fetch: async (request) => {
          const response = await stub.fetch(request);
          if (!armed) return response;
          const headers = new Headers(response.headers);
          headers.set('x-ankka-runtime-handover', 'armed');
          return new Response(response.body, { status: response.status, headers });
        } };
      } } };
  };
  const read = async (env) => {
    const response = await worker.fetch(new Request(`${MANAGEMENT_ORIGIN}/api/update-actions/${action.actionId}`, {
      headers: await gateway.headers(),
    }), env);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const { release, artifactSha256 } = action.to;
  const pending = await read(serving(release, artifactSha256, true));
  assert.deepEqual(pending, { ...action, status: 'applying', stage: 'assets_uploaded', servingRelease: release, journalPending: true });
  for (const [env, servingRelease] of [
    [serving(release, artifactSha256, false), release],
    [serving(release, `sha256:${'5'.repeat(64)}`, true), release],
    [serving(gateway.env.ANKKA_GATEWAY_RELEASE, gateway.env.ANKKA_GATEWAY_RELEASE_SHA256, true), gateway.env.ANKKA_GATEWAY_RELEASE],
  ]) {
    assert.deepEqual(await read(env), { ...pending, servingRelease, journalPending: false });
  }
  const tool = await managementRpc({ ...gateway, env: serving(release, artifactSha256, true) }, 'tools/call', {
    name: 'get_gateway_runtime_action', arguments: { actionId: action.actionId },
  });
  assert.deepEqual(tool.body.result.structuredContent.result, pending);
  assert.deepEqual(gateway.managementStorage.snapshot(UPDATES_KEY), recorded, 'reads leave the journal as recorded');
  // Once the object itself runs the target, the same read completes the journal and nothing is pending.
  Object.assign(gateway.env, { ANKKA_GATEWAY_RELEASE: release, ANKKA_GATEWAY_RELEASE_SHA256: artifactSha256 });
  gateway.reloadManagement();
  assert.deepEqual(await read(serving(release, artifactSha256, true)),
    { ...pending, status: 'succeeded', stage: 'health_verified', journalPending: false });
  // The dashboard's strict client accepts the added fields.
  await dashboardClient(gateway, async (dashboard) => {
    assert.equal((await dashboard.getRuntimeAction(action.actionId)).servingRelease, release);
  });
}));

for (const accountLookup of ['available', 'unavailable', 'collision']) {
  test(`management installation recovers an unacknowledged application only after authoritative lookup (${accountLookup})`, () => fixture(async (gateway) => {
    let rejected = false;
    gateway.provider.hook(({ record }) => {
      if (!rejected && record.method === 'POST' && record.pathname.endsWith('/access/apps') && record.body.type === 'mcp') {
        rejected = true;
        return envelope(null, 400);
      }
    });
    await installManagementSource(gateway, null, async ({ action, source, saved }) => {
      const journal = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY).actions.find((entry) => entry.actionId === action.actionId);
      assert.equal(journal.resources.length, 1);
      assert.equal(journal.pending.kind, 'source_access_application');
      assert.equal(journal.pending.provider, null);
      await expireSourceAction(gateway, action.actionId);
      gateway.reloadManagement();
      const renew = () => gateway.api(`/api/source-actions/${action.actionId}/renew`, { method: 'POST', body: {
        schemaVersion: 1, revision: saved.revision, sourceId: source.id,
      } });
      const accountPath = `/client/v4/accounts/${ACCOUNT_ID}/access/apps`;
      if (accountLookup !== 'available') {
        gateway.provider.hook(({ record }) => {
          if (record.method !== 'GET' || record.pathname !== accountPath) return undefined;
          if (accountLookup === 'unavailable') return envelope(null, 403);
          const attempt = gateway.provider.requests.findLast((entry) => entry.method === 'POST' && entry.body?.type === 'mcp');
          return envelope([{ ...attempt.body, id: 'synthetic-foreign-app', destinations: [] }]);
        });
        const baseline = gateway.provider.requests.length;
        assert.equal((await renew()).status, 409);
        assertNoMutation(gateway.provider, baseline);
        assert.equal(gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY).actions.find((entry) => entry.actionId === action.actionId).pending.provider, null);
        await expireSourceAction(gateway, action.actionId);
      }
      gateway.provider.hook(undefined);
      const baseline = gateway.provider.requests.length;
      assert.equal((await renew()).status, 409, 'waits for OAuth after provisioning');
      const requests = gateway.provider.requests.slice(baseline);
      const listed = requests.findIndex((entry) => entry.method === 'GET' && entry.pathname === accountPath);
      const created = requests.findIndex((entry) => entry.method === 'POST');
      assert.ok(listed >= 0 && created > listed);
      assert.equal(gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY).actions.find((entry) => entry.actionId === action.actionId).resources.length, 5);
      gateway.reloadManagement();
    });
    assert.equal((await managementRpc(gateway, 'tools/list', {})).response.status, 200);
  }));
}

test('removing the administrator management assignment retains browser recovery but revokes MCP authority', () => fixture(async (gateway) => {
  const { application, portalApplication } = await installManagementSource(gateway);
  const team = await gateway.view();
  team.members.find((member) => member.email === ADMIN).sourceIds = [];
  const saved = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: team.revision, members: team.members,
  } });
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.ok(gateway.provider.state.policies.get(application.id)[0].include.some((entry) => entry.email?.email === ADMIN));
  assert.ok(!gateway.provider.state.policies.get(portalApplication.id)[0].include.some((entry) => entry.email?.email === ADMIN));
  assert.equal((await managementRpc(gateway, 'tools/list', {})).response.status, 401);
  const headers = await gateway.headers(ADMIN, MANAGEMENT_AUDIENCE);
  assert.equal(await verifyAccess(new Request(`${MANAGEMENT_ORIGIN}/__ankka/operation`, { headers }), gateway.env), ADMIN);
  gateway.reloadManagement();
  assert.equal((await gateway.api('/api/team')).status, 200);
}));

test('management assignment synchronizes both policies and resumes an interrupted authentication policy update', () => fixture(async (gateway) => {
  const { source, application, portalApplication } = await installManagementSource(gateway);
  const team = await gateway.view();
  const input = { schemaVersion: 1, expectedRevision: team.revision,
    members: [...team.members, { email: NEW_PERSON, sourceIds: [source.id] }] };
  gateway.provider.hook(({ record }) => record.method === 'PUT' && record.pathname.includes(`/apps/${application.id}/policies/`)
    ? envelope(null, 503) : undefined);
  assert.equal((await gateway.api('/api/team-actions', { method: 'POST', body: input })).status, 409);
  assert.ok(gateway.provider.state.policies.get(portalApplication.id)[0].include.some((entry) => entry.email?.email === NEW_PERSON));
  assert.ok(!gateway.provider.state.policies.get(application.id)[0].include.some((entry) => entry.email?.email === NEW_PERSON));
  assert.equal((await managementRpc(gateway, 'tools/list', {}, { email: NEW_PERSON })).response.status, 401);
  gateway.reloadManagement();
  gateway.provider.hook(undefined);
  const resumed = await gateway.api('/api/team-actions', { method: 'POST', body: input });
  assert.equal(resumed.status, 200, await resumed.clone().text());
  assert.ok(gateway.provider.state.policies.get(application.id)[0].include.some((entry) => entry.email?.email === NEW_PERSON));
  assert.equal((await managementRpc(gateway, 'tools/list', {}, { email: NEW_PERSON })).response.status, 200);
  const current = await gateway.view();
  const revoked = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: current.revision,
    members: current.members.filter((member) => member.email !== NEW_PERSON),
  } });
  assert.equal(revoked.status, 200, await revoked.clone().text());
  for (const app of [application, portalApplication]) {
    assert.ok(!gateway.provider.state.policies.get(app.id)[0].include.some((entry) => entry.email?.email === NEW_PERSON));
  }
  assert.equal((await managementRpc(gateway, 'tools/list', {}, { email: NEW_PERSON })).response.status, 401);
}));

test('built-in API sources install, isolate data access, update Team policies and remove with normal receipts', () => fixture(async (gateway) => {
  const endpoint = `${MANAGEMENT_ORIGIN}/api/api-sources/inventory/mcp`;
  const tool = { name: 'getStock', description: 'Read stock.', inputSchema: { type: 'object' } };
  const activeTools = [tool];
  const invoked = [];
  gateway.env.API_SOURCE_RUNTIME = { fetch: async (request) => {
    const command = await request.json();
    invoked.push(command);
    return Response.json(command.operation === 'catalogue' ? activeTools : { ok: true, result: { quantity: 7 } });
  } };
  const current = await (await gateway.api('/api/sources')).json();
  const savedResponse = await gateway.api('/api/sources', { method: 'PUT', body: {
    schemaVersion: 1, revision: current.revision,
    source: { label: 'Inventory', url: endpoint, authMode: 'oauth', enabledTools: ['getStock'] },
  } });
  assert.equal(savedResponse.status, 200, await savedResponse.clone().text());
  const saved = await savedResponse.json();
  const source = saved.sources.find((item) => item.url === endpoint);
  assert.match(source.id, /^source-a9[a-f0-9]{14}$/);
  assert.equal(source.onBehalfOfUser, true);
  const started = await gateway.api('/api/source-actions', { method: 'POST', body: {
    schemaVersion: 1, revision: saved.revision, sourceId: source.id,
  } });
  assert.equal(started.status, 409, await started.clone().text());
  const action = (await (await gateway.api('/api/source-actions')).json()).actions.find((entry) => entry.sourceId === source.id);
  const server = [...gateway.provider.state.servers.values()].find((entry) => entry.hostname === endpoint);
  assert.ok(server);
  server.tools = [{ name: 'getStock' }]; server.status = 'ready'; server.authentication_status = 'authenticated';
  const native = [...gateway.provider.state.apps.values()].find((entry) => entry.domain === 'manage.example.com/api/api-sources/inventory/mcp');
  assert.ok(native);
  native.aud = 'synthetic-inventory-audience';
  assert.deepEqual(native.destinations, [{ type: 'public', uri: 'manage.example.com/api/api-sources/inventory/mcp' }]);
  const rpc = async (method, params = {}, email = MEMBER, audience = native.aud) => {
    const response = await worker.fetch(new Request(endpoint, { method: 'POST',
      headers: await gateway.headers(email, audience), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }), gateway.env);
    return { status: response.status, body: await response.json() };
  };
  // Draft catalogue is available to the administrator for Portal synchronization, never tool execution.
  assert.equal((await rpc('tools/list', {}, ADMIN)).status, 200);
  assert.equal((await rpc('tools/call', { name: 'getStock' }, ADMIN)).status, 401);
  const resumed = await gateway.api(`/api/source-actions/${action.actionId}/renew`, { method: 'POST', body: {
    schemaVersion: 1, revision: saved.revision, sourceId: source.id,
  } });
  assert.equal(resumed.status, 200, await resumed.clone().text());
  assert.equal((await rpc('tools/call', { name: 'getStock' })).status, 401);
  const team = await gateway.view();
  assert.ok(team);
  const change = async (members) => gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: (await gateway.view()).revision, members,
  } });
  const assigned = await change(team.members.map((member) => ({ ...member,
    sourceIds: member.email === MEMBER ? [...member.sourceIds, source.id].sort() : member.sourceIds,
  })));
  assert.equal(assigned.status, 200, await assigned.clone().text());
  assert.equal((await rpc('tools/call', { name: 'getStock', arguments: {} })).body.result.isError, false);
  // A newly activated tool must be discoverable even though the installed allowlist predates it.
  activeTools.push({ ...tool, name: 'listStock' });
  const catalogue = await rpc('tools/list');
  assert.deepEqual(catalogue.body.result.tools.map((entry) => entry.name), ['getStock', 'listStock']);
  const callsBefore = invoked.filter((command) => command.operation === 'call').length;
  assert.equal((await rpc('tools/call', { name: 'listStock', arguments: {} })).body.error.code, -32602);
  assert.equal(invoked.filter((command) => command.operation === 'call').length, callsBefore);
  const review = await (await gateway.api(installedToolsPath(source.id))).json();
  assert.deepEqual(review.enabledTools, ['getStock']);
  assert.equal(review.review.refresh, 'gateway');
  assert.deepEqual(review.tools.map(({ name }) => name), ['getStock', 'listStock']);
  assert.equal(invoked.filter((command) => command.operation === 'call').length, callsBefore);
  const beforeSync = gateway.provider.requests.length;
  await refused(await putInstalledTools(gateway, source.id, review.revision, ['getStock', 'listStock']),
    409, 'source_sync_required');
  assertNoMutation(gateway.provider, beforeSync);
  assert.equal(gateway.managementStorage.snapshot(SOURCE_TOOL_EDIT_KEY) ?? null, null);
  server.tools = catalogue.body.result.tools;
  const selected = await putInstalledTools(gateway, source.id, review.revision, ['getStock', 'listStock']);
  assert.equal(selected.status, 200, await selected.clone().text());
  assert.equal((await rpc('tools/call', { name: 'listStock', arguments: {} })).body.result.isError, false);
  const selectedRevision = (await selected.json()).revision;
  const deselected = await putInstalledTools(gateway, source.id, selectedRevision, ['getStock']);
  assert.equal(deselected.status, 200, await deselected.clone().text());
  assert.equal((await rpc('tools/call', { name: 'listStock', arguments: {} })).body.error.code, -32602);
  assert.deepEqual((await rpc('tools/list')).body.result.tools, catalogue.body.result.tools);

  const setMode = async (allTools) => gateway.api(installedToolsPath(source.id), { method: 'PUT', body: {
    schemaVersion: 1, revision: gateway.managementStorage.snapshot(SOURCES_KEY).revision, enabledTools: ['getStock'], allTools,
  } });
  const all = await setMode(true);
  assert.equal(all.status, 200, await all.clone().text());
  activeTools.push({ ...tool, name: 'futureStock' });
  assert.equal((await rpc('tools/call', { name: 'futureStock', arguments: {} })).body.result.isError, false);
  assert.equal((await rpc('tools/call', { name: 'futureStock' }, NEW_PERSON)).status, 401);
  const manualAgain = await setMode(false);
  assert.equal(manualAgain.status, 200, await manualAgain.clone().text());
  assert.equal((await rpc('tools/call', { name: 'futureStock', arguments: {} })).body.error.code, -32602);

  assert.equal((await rpc('tools/call', { name: 'save_api_source_draft' })).body.error.code, -32602);
  assert.equal((await rpc('tools/call', { name: 'getStock' }, MEMBER, MANAGEMENT_AUDIENCE)).status, 401);
  assert.equal((await managementRpc(gateway, 'tools/list', {}, { email: MEMBER, audience: native.aud })).response.status, 401);
  assert.ok(invoked.some((command) => command.operation === 'call' && command.connectionKey === 'inventory'));
  const revoked = await gateway.view();
  assert.equal((await change(revoked.members.map((member) => ({ ...member,
    sourceIds: member.sourceIds.filter((id) => id !== source.id),
  })))).status, 200);
  assert.equal((await rpc('tools/call', { name: 'getStock' })).status, 401);
  // A team grants the same connector through its Access group, and removal keeps the team.
  const direct = await gateway.view();
  const stock = { id: 'team-1234567890abcdef', name: 'Stock', memberEmails: [MEMBER], sourceIds: [source.id] };
  const granted = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: direct.revision, members: direct.members, teams: [stock],
  } });
  assert.equal(granted.status, 200, await granted.clone().text());
  assert.equal((await rpc('tools/call', { name: 'getStock', arguments: {} })).body.result.isError, false);
  assert.equal((await rpc('tools/call', { name: 'getStock' }, NEW_PERSON)).status, 401);
  const sources = await (await gateway.api('/api/sources')).json();
  const removed = await gateway.api(`/api/sources/${source.id}`, { method: 'DELETE', body: { schemaVersion: 1, revision: sources.revision } });
  assert.equal(removed.status, 200, await removed.clone().text());
  assert.equal(gateway.provider.state.apps.has(native.id), false);
  assert.equal((await rpc('tools/list')).status, 401);
  assert.deepEqual((await gateway.view()).teams, [{ ...stock, sourceIds: [] }]);
}));

async function installEssentials(gateway, enabled = ['list_gateway_feedback', 'submit_gateway_feedback']) {
  const endpoint = `${MANAGEMENT_ORIGIN}/api/feedback/mcp`;
  const FEEDBACK_ID = 'source-666565646261636b';
  const discovery = await (await gateway.api('/api/sources/discover', { method: 'POST', body: { url: endpoint } })).json();
  assert.deepEqual(discovery.tools.map((tool) => tool.name), ['submit_gateway_feedback', 'list_gateway_feedback']);
  assert.equal(discovery.authentication, 'oauth');
  const current = await (await gateway.api('/api/sources')).json();
  const save = (revision, enabledTools) => gateway.api('/api/sources', { method: 'PUT', body: {
    schemaVersion: 1, revision, source: { label: 'Gateway Essentials', url: endpoint, authMode: 'oauth', enabledTools },
  } });
  // Only the gateway's own feedback tools can be selected.
  assert.equal((await save(current.revision, ['delete_everything'])).status, 400);
  const savedResponse = await save(current.revision, enabled);
  assert.equal(savedResponse.status, 200, await savedResponse.clone().text());
  const saved = await savedResponse.json();
  const source = saved.sources.find((item) => item.url === endpoint);
  assert.equal(source.id, FEEDBACK_ID);
  assert.equal(source.onBehalfOfUser, true);
  const started = await gateway.api('/api/source-actions', { method: 'POST', body: {
    schemaVersion: 1, revision: saved.revision, sourceId: source.id,
  } });
  assert.equal(started.status, 409, await started.clone().text());
  const action = (await (await gateway.api('/api/source-actions')).json()).actions.find((entry) => entry.sourceId === source.id);
  const server = [...gateway.provider.state.servers.values()].find((entry) => entry.hostname === endpoint);
  assert.ok(server);
  server.tools = discovery.tools.map((tool) => ({ name: tool.name })); server.status = 'ready'; server.authentication_status = 'authenticated';
  const native = [...gateway.provider.state.apps.values()].find((entry) => entry.domain === 'manage.example.com/api/feedback/mcp');
  assert.ok(native);
  native.aud = 'synthetic-feedback-audience';
  const rpc = async (method, params = {}, email = MEMBER, audience = native.aud) => {
    const response = await worker.fetch(new Request(endpoint, { method: 'POST',
      headers: await gateway.headers(email, audience), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }), gateway.env);
    return { status: response.status, body: await response.json() };
  };
  const call = async (name, args, email, audience) => rpc('tools/call', { name, arguments: args }, email, audience);
  const result = (reply) => reply.body.result.structuredContent;
  // The draft catalogue is readable by the administrator for Portal synchronization; nobody can submit yet.
  assert.equal((await rpc('tools/list', {}, ADMIN)).status, 200);
  assert.equal((await call('submit_gateway_feedback', { message: 'early' }, ADMIN)).status, 401);
  assert.equal((await rpc('skills/list', {}, ADMIN)).status, 401);
  assert.equal((await rpc('resources/read', { uri: 'skill://start-here/SKILL.md' }, ADMIN)).status, 401);
  const resumed = await gateway.api(`/api/source-actions/${action.actionId}/renew`, { method: 'POST', body: {
    schemaVersion: 1, revision: saved.revision, sourceId: source.id,
  } });
  assert.equal(resumed.status, 200, await resumed.clone().text());
  assert.equal((await call('submit_gateway_feedback', { message: 'unassigned' })).status, 401);
  assert.equal((await rpc('skills/get', { uri: 'skill://start-here/SKILL.md' })).status, 401);
  const team = await gateway.view();
  const assigned = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: team.revision, members: team.members.map((member) => ({ ...member,
      sourceIds: member.email === MEMBER ? [...member.sourceIds, source.id].sort() : member.sourceIds })),
  } });
  assert.equal(assigned.status, 200, await assigned.clone().text());
  return { current, source, native, rpc, call, result };
}

test('Gateway Essentials records reports under the reporter identity and operators resolve them', () => fixture(async (gateway) => {
  const { current, source, native, rpc, call, result } = await installEssentials(gateway);
  const initialized = await rpc('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(initialized.body.result.serverInfo.name, 'ankka-gateway-essentials');
  assert.match(initialized.body.result.instructions, /submit_gateway_feedback/u);

  // A client's discovery requests reuse an access context verified within the last
  // minute; tools/call always reads Access live, and the assertion is still checked.
  const accessReads = () => gateway.provider.state.requests.filter((entry) => entry.method === 'GET' && entry.pathname.includes('/access/apps/')).length;
  let reads = accessReads();
  assert.equal((await rpc('tools/list')).status, 200);
  assert.equal((await rpc('ping')).status, 200);
  assert.equal(accessReads(), reads, 'repeated discovery requests read nothing from Cloudflare');
  assert.equal((await rpc('tools/list', {}, NEW_PERSON)).status, 401, 'a reused context still admits only its people');
  assert.equal((await call('list_gateway_feedback', {})).body.result.isError, false);
  assert.ok(accessReads() > reads, 'a tool call reads Access live');
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 61_000;
    reads = accessReads();
    assert.equal((await rpc('tools/list')).status, 200);
    assert.ok(accessReads() > reads, 'a context older than a minute is read again');
    // A Cloudflare read that fails is a retryable 503, never a request to sign in again.
    gateway.provider.hook(({ record }) => record.method === 'GET' && record.pathname.includes('/access/apps/')
      ? Response.json({ success: false, errors: [], messages: [], result: null }, { status: 503 }) : undefined);
    Date.now = () => realNow() + 122_000;
    for (const reply of [await rpc('tools/list'), await call('list_gateway_feedback', {})]) {
      assert.equal(reply.status, 503);
      assert.equal(reply.body.error, 'access_check_unavailable');
    }
  } finally {
    Date.now = realNow;
    gateway.provider.hook(null);
  }
  assert.equal((await rpc('tools/list')).status, 200);

  const known = current.sources.find((item) => item.status === 'installed').id;
  const first = await call('submit_gateway_feedback', {
    message: 'Asked for last week\'s orders.\nThe search returned fulfilment tools first.', sourceId: known,
    toolName: 'cancelOrder', category: 'routing', severity: 'medium', origin: 'agent', evidence: 'search "order" -> 74 results\n\texpected the SQL tool',
  });
  assert.equal(first.body.result.isError, false, JSON.stringify(first.body));
  assert.equal(result(first).result.feedbackId, 'fb_1');
  assert.equal(result(first).result.status, 'open');
  assert.equal(result(await call('submit_gateway_feedback', { message: 'ghost', sourceId: 'source-0000000000000000' })).error.code, 'feedback_source_unknown');
  for (const args of [{ message: '' }, { message: 'x', category: 'rant' }, { message: 'x'.repeat(2001) }, { message: 'x', extra: true }, {}]) {
    assert.equal((await call('submit_gateway_feedback', args)).body.error.code, -32602, JSON.stringify(args));
  }
  assert.equal(result(await call('submit_gateway_feedback', { message: 'Second report', origin: 'human', severity: 'high' })).result.feedbackId, 'fb_2');
  const listed = result(await call('list_gateway_feedback', {})).result;
  assert.equal(listed.total, 2);
  assert.deepEqual(listed.items.map((item) => item.id), ['fb_2', 'fb_1']);
  assert.equal(listed.items[1].reporter, MEMBER);
  assert.equal(listed.items[1].origin, 'agent');
  assert.equal(listed.items[1].toolName, 'cancelOrder');
  assert.equal(listed.items[1].category, 'routing');
  assert.equal(listed.items[1].sourceId, known);
  assert.equal(listed.items[0].severity, 'high');
  assert.equal(listed.items[0].origin, 'human');
  assert.equal(listed.items[0].category, 'other');
  assert.deepEqual(result(await call('list_gateway_feedback', { sourceId: known })).result.items.map((item) => item.id), ['fb_1']);
  assert.equal((await call('list_gateway_feedback', {}, NEW_PERSON)).status, 401);
  assert.equal((await call('list_gateway_feedback', {}, MEMBER, MANAGEMENT_AUDIENCE)).status, 401);
  assert.equal((await call('resolve_gateway_feedback', { feedbackId: 'fb_1', status: 'resolved' })).body.error.code, -32602);

  // Operators triage through Gateway Management; the reporter view reflects it.
  await installManagementSource(gateway, ['list_gateway_feedback', 'resolve_gateway_feedback']);
  const open = await managementRpc(gateway, 'tools/call', { name: 'list_gateway_feedback', arguments: { status: 'open' } });
  assert.equal(result(open).result.total, 2);
  const resolved = await managementRpc(gateway, 'tools/call', { name: 'resolve_gateway_feedback', arguments: { feedbackId: 'fb_1', status: 'resolved', resolution: 'Fixed in marketing_ads.yaml' } });
  assert.equal(resolved.body.result.isError, false, JSON.stringify(resolved.body));
  assert.equal(result(resolved).result.item.status, 'resolved');
  assert.equal(result(resolved).result.item.resolvedBy, ADMIN);
  assert.equal(result(resolved).result.item.resolution, 'Fixed in marketing_ads.yaml');
  assert.equal(result(await managementRpc(gateway, 'tools/call', { name: 'resolve_gateway_feedback', arguments: { feedbackId: 'fb_9', status: 'resolved' } })).error.code, 'feedback_not_found');
  assert.deepEqual(result(await call('list_gateway_feedback', {})).result.items.map((item) => item.id), ['fb_2']);
  const everything = result(await call('list_gateway_feedback', { status: 'all', limit: 1 })).result;
  assert.equal(everything.total, 2);
  assert.equal(everything.items.length, 1);
  const reopened = await managementRpc(gateway, 'tools/call', { name: 'resolve_gateway_feedback', arguments: { feedbackId: 'fb_1', status: 'open' } });
  assert.equal(result(reopened).result.item.resolvedBy, null);

  // A fixed capacity: open reports are never dropped, the oldest resolved report makes room.
  for (let index = 3; index <= 200; index += 1) {
    assert.equal(result(await call('submit_gateway_feedback', { message: `Report ${index}` })).result.feedbackId, `fb_${index}`);
  }
  assert.equal(result(await call('submit_gateway_feedback', { message: 'one too many' })).error.code, 'feedback_capacity_exceeded');
  assert.equal(result(await managementRpc(gateway, 'tools/call', { name: 'resolve_gateway_feedback', arguments: { feedbackId: 'fb_5', status: 'resolved' } })).result.item.status, 'resolved');
  assert.equal(result(await call('submit_gateway_feedback', { message: 'fits again' })).result.feedbackId, 'fb_201');
  const stored = gateway.managementStorage.snapshot('ankka-mcp-gateway/feedback/v1');
  assert.equal(stored.items.length, 200);
  assert.equal(stored.items.some((item) => item.id === 'fb_5'), false);
  assert.equal(stored.nextId, 202);

  const sources = await (await gateway.api('/api/sources')).json();
  const removed = await gateway.api(`/api/sources/${source.id}`, { method: 'DELETE', body: { schemaVersion: 1, revision: sources.revision } });
  assert.equal(removed.status, 200, await removed.clone().text());
  assert.equal(gateway.provider.state.apps.has(native.id), false);
  assert.equal((await rpc('tools/list')).status, 401);
  // Reports outlive the source assignment so operators can still read them.
  assert.equal(result(await managementRpc(gateway, 'tools/call', { name: 'list_gateway_feedback', arguments: { status: 'all' } })).result.total, 200);
}));

test('Gateway Essentials publishes the Start Here skill under the same assignment without granting extra tools', () => fixture(async (gateway) => {
  const { source, native, rpc, call, result } = await installEssentials(gateway, ['list_gateway_feedback']);
  const uri = 'skill://start-here/SKILL.md';
  const read = (email, audience) => rpc('resources/read', { uri }, email, audience);
  const initialized = await rpc('initialize', { protocolVersion: '2025-11-25' });
  const capabilities = { tools: {}, resources: {}, extensions: { 'io.modelcontextprotocol/skills': {} } };
  assert.deepEqual(initialized.body.result.capabilities, capabilities);
  assert.match(initialized.body.result.instructions, /start-here skill/u);
  const modern = (await rpc('server/discover')).body.result;
  assert.deepEqual(modern.capabilities, capabilities);
  assert.deepEqual(modern.supportedVersions, ['2026-07-28']);
  assert.equal(modern._meta['io.modelcontextprotocol/serverInfo'].name, 'ankka-gateway-essentials');
  assert.deepEqual((await rpc('tools/list')).body.result.tools.map(tool => tool.name), ['submit_gateway_feedback', 'list_gateway_feedback']);
  assert.equal((await call('get_source_map', {})).body.error.code, -32602);
  assert.equal((await call('submit_gateway_feedback', { message: 'unselected' })).body.error.code, -32602);
  assert.equal((await rpc('skills/list', { cursor: 'unknown' })).body.error.code, -32602);
  for (const method of ['resources/read', 'skills/get']) {
    assert.equal((await rpc(method, { uri: 'skill://start-here/../secret' })).body.error.code, -32602);
  }
  async function loadSkill() {
    const listed = (await rpc('skills/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } })).body.result;
    const fetched = (await rpc('skills/get', { uri })).body.result;
    const resource = (await read()).body.result;
    for (const response of [listed, fetched, resource]) {
      assert.equal(response.cacheScope, 'private');
      assert.equal(response.ttlMs, 0);
      assert.equal(response.resultType, 'complete');
    }
    const skill = fetched.skill;
    assert.deepEqual(listed.skills, [skill]);
    assert.equal(skill.uri, uri);
    assert.equal(skill.frontmatter.name, 'start-here');
    const [{ text }] = resource.contents;
    assert.deepEqual(resource.contents, [{ uri, text, mimeType: 'text/markdown' }]);
    assert.ok(text.startsWith(`---\nname: start-here\ndescription: ${JSON.stringify(skill.frontmatter.description)}\n---\n\n`));
    const digest = 'sha256:' + createHash('sha256').update(text).digest('hex');
    assert.deepEqual(skill.resources, [{ uri, size: Buffer.byteLength(text), digest }]);
    return { text, digest };
  }
  const generated = await loadSkill();
  assert.match(generated.text, /No source map has been written/u);
  assert.match(generated.text, /Gateway Essentials: 1 tool\n/u);

  await installManagementSource(gateway, ['get_gateway_guide', 'set_gateway_guide']);
  assert.equal(result(await managementRpc(gateway, 'tools/call', { name: 'get_gateway_guide', arguments: {} })).result.authored, false);
  const text = 'Orders and money (€): Postgres.\nSite behaviour: GA4.\n\tMethod: wiki page P-method.';
  const written = await managementRpc(gateway, 'tools/call', { name: 'set_gateway_guide', arguments: { text } });
  assert.equal(written.body.result.isError, false, JSON.stringify(written.body));
  assert.equal(result(written).result.updatedBy, ADMIN);
  assert.equal((await managementRpc(gateway, 'tools/call', { name: 'set_gateway_guide', arguments: { text: '' } })).body.error.code, -32602);
  assert.equal((await managementRpc(gateway, 'tools/call', { name: 'set_gateway_guide', arguments: { text: 'x'.repeat(16_001) } })).body.error.code, -32602);
  const authored = await loadSkill();
  assert.notEqual(authored.digest, generated.digest);
  assert.ok(authored.text.endsWith(`\n\n${text}\n`));
  assert.ok(!authored.text.includes(ADMIN));
  assert.equal((await read(NEW_PERSON)).status, 401);
  assert.equal((await read(MEMBER, MANAGEMENT_AUDIENCE)).status, 401);
  assert.equal((await rpc('skills/list', {}, NEW_PERSON)).status, 401);
  assert.equal(gateway.managementStorage.snapshot('ankka-mcp-gateway/guide/v1').text, text);

  // The client has a primed discovery context. Removing the assignment must take effect on the next read.
  assert.equal((await rpc('server/discover')).status, 200);
  const team = await gateway.view();
  const revoked = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: team.revision, members: team.members.map((member) => ({ ...member,
      sourceIds: member.sourceIds.filter(id => id !== source.id) })),
  } });
  assert.equal(revoked.status, 200, await revoked.clone().text());
  assert.equal((await read()).status, 401);
  assert.equal((await rpc('skills/list')).status, 401);

  const sources = await (await gateway.api('/api/sources')).json();
  const removed = await gateway.api(`/api/sources/${source.id}`, { method: 'DELETE', body: { schemaVersion: 1, revision: sources.revision } });
  assert.equal(removed.status, 200, await removed.clone().text());
  assert.equal(gateway.provider.state.apps.has(native.id), false);
  assert.equal((await read()).status, 401);
  assert.equal((await rpc('skills/list')).status, 401);
  // The written map outlives the source so a reinstall starts from it.
  assert.equal(result(await managementRpc(gateway, 'tools/call', { name: 'get_gateway_guide', arguments: {} })).result.text, text);
}));

test('the retired guide cannot be discovered, installed or called separately', () => fixture(async (gateway) => {
  const url = `${MANAGEMENT_ORIGIN}/api/guide/mcp`;
  assert.equal((await gateway.api('/api/sources/discover', { method: 'POST', body: { url } })).status, 400);
  const { revision } = await (await gateway.api('/api/sources')).json();
  const response = await gateway.api('/api/sources', { method: 'PUT', body: {
    schemaVersion: 1, revision, source: { label: 'Start here', url, authMode: 'oauth', enabledTools: ['get_source_map'] },
  } });
  assert.equal(response.status, 400);
  assert.equal((await gateway.api('/api/guide/mcp', { method: 'POST', body: {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_source_map', arguments: {} },
  } })).status, 410);
}));

test('Gateway Management reads and replaces connect page examples with the same checks as the dashboard', () => fixture(async (gateway) => {
  const { source } = await installManagementSource(gateway, ['get_connect_examples', 'set_connect_examples']);
  const result = (reply) => reply.body.result.structuredContent;
  const tools = (await managementRpc(gateway, 'tools/list', {})).body.result.tools;
  const reader = tools.find((tool) => tool.name === 'get_connect_examples');
  assert.equal(reader.annotations.readOnlyHint, true);
  assert.equal(tools.find((tool) => tool.name === 'set_connect_examples').annotations.readOnlyHint, false);

  const read = result(await managementRpc(gateway, 'tools/call', { name: 'get_connect_examples', arguments: {} }));
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.equal(read.result.revision, 0);
  assert.deepEqual(read.result.examples, []);
  assert.equal(read.result.page.status, 'off');
  assert.equal(read.result.pageUrl, `${MANAGEMENT_ORIGIN}/__ankka/connect`);
  assert.ok(read.result.sources.some((item) => item.id === source.id && item.name === 'Gateway Management'));
  assert.deepEqual(read.result.teams, []);

  const examples = [
    { id: 'example-0a0a0a0a0a0a', prompt: 'Which sources can I use?', answer: 'A list of your sources and what each is for.', sourceIds: [source.id] },
    { id: 'example-0b0b0b0b0b0b', prompt: 'What can you help me with?', sourceIds: [] },
  ];
  const written = await managementRpc(gateway, 'tools/call', { name: 'set_connect_examples', arguments: { expectedRevision: 0, examples } });
  assert.equal(written.body.result.isError, false, JSON.stringify(written.body));
  assert.equal(result(written).result.revision, 1);
  assert.equal(result(written).result.updatedBy, ADMIN);
  assert.deepEqual(result(written).result.examples, examples);

  const stale = await managementRpc(gateway, 'tools/call', { name: 'set_connect_examples', arguments: { expectedRevision: 0, examples } });
  assert.deepEqual(result(stale), { ok: false, error: { code: 'connect_examples_revision_conflict' } });
  const unknown = await managementRpc(gateway, 'tools/call', { name: 'set_connect_examples', arguments: { expectedRevision: 1,
    examples: [{ ...examples[0], sourceIds: ['source-0000000000000000'] }] } });
  assert.deepEqual(result(unknown), { ok: false, error: { code: 'connect_examples_invalid' } });
  for (const invalid of [{ ...examples[0], id: 'example-1' }, { ...examples[0], answer: 'x'.repeat(301) }, { ...examples[0], extra: true }]) {
    const refused = await managementRpc(gateway, 'tools/call', { name: 'set_connect_examples', arguments: { expectedRevision: 1, examples: [invalid] } });
    assert.equal(refused.body.error.code, -32602);
  }
  const dashboard = await (await gateway.api('/api/connect')).json();
  assert.equal(dashboard.revision, 1);
  assert.deepEqual(dashboard.examples, examples);
}));

const SOURCE_TOOL_EDIT_KEY = 'ankka-mcp-gateway/source-tool-edit/v1';

async function installAdditionalSource(gateway, extra = {}) {
  const prepared = await prepareNewSource(gateway, extra);
  const applied = await gateway.apply(prepared, {}, null);
  assert.equal(applied.status, 200, await applied.clone().text());
  const ownership = gateway.managementStorage.snapshot(CONTROL_KEY).sourceOwnership
    .find((entry) => entry.sourceId === prepared.source.id);
  return { ...prepared, serverId: ownership.resources[0].provider.id, ownership };
}

function installedToolsPath(sourceId) {
  return `/api/sources/${sourceId}/tools`;
}

function putInstalledTools(gateway, sourceId, revision, enabledTools, options = {}) {
  return gateway.api(installedToolsPath(sourceId), {
    method: 'PUT', body: { schemaVersion: 1, revision, enabledTools }, ...options,
  });
}

test('catalogue review keeps every name and hashes omitted text in a large catalogue', () => fixture(async (gateway) => {
  const { source, serverId } = await installAdditionalSource(gateway);
  const server = gateway.provider.state.servers.get(serverId);
  server.tools = manyTools(500).map((tool) => ({ ...tool, description: '界'.repeat(2000) }));
  server.tools[0].name = 'company_lookup';
  const path = installedToolsPath(source.id);
  const initial = await (await gateway.api(path)).json();
  assert.equal(initial.tools.length, 500);
  assert.ok(initial.tools[0].description.endsWith('…'));
  const saved = await gateway.api(path, { method: 'PUT', body: { schemaVersion: 1, revision: initial.revision,
    enabledTools: initial.enabledTools, catalogueDigest: initial.review.digest } });
  assert.equal(saved.status, 200, await saved.clone().text());
  server.tools[0].description = '界'.repeat(1999) + 'x';
  const changed = await (await gateway.api(path)).json();
  assert.deepEqual(changed.review.changes, [{ name: 'company_lookup', status: 'changed',
    fields: ['description'], previousDescription: initial.tools[0].description }]);
}));

test('catalogue review compares complete definitions, rejects stale saves and preserves explicit permissions', () => fixture(async (gateway) => {
  const { source, serverId } = await installAdditionalSource(gateway);
  const server = gateway.provider.state.servers.get(serverId);
  const path = installedToolsPath(source.id);
  const read = async () => (await gateway.api(path)).json();
  const review = ({ revision, enabledTools, review }, changes = {}) => gateway.api(path, {
    method: 'PUT', body: { schemaVersion: 1, revision, enabledTools, catalogueDigest: review.digest, ...changes },
  });
  server.tools = [{ name: 'company_lookup', description: 'Lookup.', inputSchema: { type: 'object', required: ['name'] } },
    { name: 'old_name', description: 'Original name.' }];
  const team = gateway.managementStorage.snapshot(TEAM_KEY);
  const baseline = gateway.provider.requests.length;
  const first = await read();
  assert.equal(first.review.reviewedAt, null);
  assert.deepEqual(first.review.changes.map(({ name, status }) => [name, status]), [['company_lookup', 'new'], ['old_name', 'new']]);
  const acknowledged = await review(first);
  assert.equal(acknowledged.status, 200, await acknowledged.clone().text());
  assert.equal((await acknowledged.json()).revision, first.revision);
  // The previous baseline changed even though the source revision did not.
  await refused(await review(first), 409, 'source_catalogue_changed');
  server.tools.reverse();
  server.tools[1].inputSchema = { required: ['name'], type: 'object' };
  assert.deepEqual((await read()).review.changes, []);
  server.tools = [{ name: 'company_lookup', title: 'Lookup', description: 'Find a company.',
    inputSchema: { type: 'object', required: ['id'] }, outputSchema: { type: 'object' },
    annotations: { readOnlyHint: true } }, { name: 'new_name' }];
  const changed = await read();
  assert.deepEqual(changed.review.changes, [
    { name: 'company_lookup', status: 'changed', previousDescription: 'Lookup.',
      fields: ['title', 'description', 'inputSchema', 'outputSchema', 'annotations'] },
    { name: 'new_name', status: 'new', fields: [] },
    { name: 'old_name', status: 'unavailable', fields: [], previousDescription: 'Original name.' },
  ]);
  assert.deepEqual(changed.enabledTools, ['company_lookup']);
  server.tools[0].inputSchema.required = ['id', 'another'];
  await refused(await review(changed, { enabledTools: ['company_lookup', 'new_name'] }), 409, 'source_catalogue_changed');
  assertNoMutation(gateway.provider, baseline);
  const selected = await review(await read(), { enabledTools: ['company_lookup', 'new_name'] });
  assert.equal(selected.status, 200, await selected.clone().text());
  assert.deepEqual((await read()).review.changes, []);
  assert.deepEqual(portalMapping(gateway, serverId).updated_tools.map(({ name }) => name), ['company_lookup', 'new_name']);
  server.tools = [];
  const empty = await read();
  assert.equal(empty.state, 'ready');
  assert.deepEqual(empty.review.changes.map(({ status }) => status), ['unavailable', 'unavailable']);
  assert.equal((await review(empty)).status, 200);
  server.tools = [{ name: 'company_lookup' }];
  const returned = await read();
  assert.deepEqual(returned.review.changes, [{ name: 'company_lookup', status: 'new', fields: [] }]);
  assert.deepEqual(returned.enabledTools, ['company_lookup', 'new_name']);
  assert.deepEqual(gateway.managementStorage.snapshot(TEAM_KEY), team);
  const removed = await removeSource(gateway, source.id);
  assert.equal(removed.status, 200, await removed.clone().text());
  assert.equal(gateway.managementStorage.snapshot(`ankka-mcp-gateway/source-catalogue/v1/${source.id}`), null);
}));

test('catalogue refresh uses one owned sync, retains the last good list on errors and rejects incomplete responses', () => fixture(async (gateway) => {
  const { source, serverId } = await installAdditionalSource(gateway);
  const server = gateway.provider.state.servers.get(serverId);
  const path = installedToolsPath(source.id);
  const before = await (await gateway.api(path)).json();
  assert.equal(before.review.refresh, 'sync');
  const body = { schemaVersion: 1, revision: before.revision };
  const refresh = (options = {}) => gateway.api(path, { method: 'POST', body, ...options });
  const baseline = gateway.provider.requests.length;
  await refused(await refresh({ extraHeaders: { origin: 'https://foreign.example.com' } }), 403, 'origin_required');
  await refused(await refresh({ email: MEMBER }), 401, 'access_required');
  await refused(await refresh({ body: { ...body, extra: true } }), 400, 'source_tools_invalid');
  await refused(await refresh({ body: { ...body, revision: body.revision + 1 } }), 409, 'source_conflict');
  assertNoMutation(gateway.provider, baseline);
  let syncs = 0;
  gateway.provider.hook(({ record }) => {
    if (record.pathname === `${SERVERS_PATH}/${serverId}/sync` && record.method === 'POST') {
      syncs += 1;
      if (syncs === 2) return envelope({ status: 'ready', error_details: { cause: 'synthetic-private-provider-detail' } });
      if (syncs === 1) server.tools.push({ name: 'new_name', inputSchema: { type: 'object', description: 'synthetic-private-schema' } });
      return envelope({ status: 'ready' });
    }
  });
  let synced = await (await refresh()).json();
  assert.equal(syncs, 1);
  assert.equal(synced.review.error, null);
  assert.deepEqual(synced.tools.map(({ name }) => name), ['company_lookup', 'new_name']);
  assert.deepEqual(synced.enabledTools, ['company_lookup']);
  assert.doesNotMatch(JSON.stringify(gateway.managementStorage.snapshot(`ankka-mcp-gateway/source-catalogue/v1/${source.id}`)), /synthetic-private/u);
  const stale = (result, error) => {
    assert.equal(result.review.error, error);
    assert.equal(result.review.digest, null);
    assert.equal(result.review.checkedAt, synced.review.checkedAt);
    assert.deepEqual(result.tools, synced.tools);
    assert.deepEqual(result.review.changes, synced.review.changes);
    assert.doesNotMatch(JSON.stringify(result), /synthetic-private/u);
  };
  stale(await (await refresh()).json(), 'sync_failed');
  // Opening the editor again cannot turn a stale provider cache into a successful sync.
  stale(await (await gateway.api(path)).json(), 'sync_failed');
  assert.equal(syncs, 2);
  await refused(await gateway.api(path, { method: 'PUT', body: { ...body, enabledTools: synced.enabledTools,
    catalogueDigest: synced.review.digest } }), 409, 'source_catalogue_changed');
  synced = await (await refresh()).json();
  assert.equal(syncs, 3);
  assert.equal(synced.review.error, null);
  assert.match(synced.review.digest, /^[a-f0-9]{64}$/u);
  gateway.provider.hook(({ record }) => {
    if (record.pathname === `${SERVERS_PATH}/${serverId}`) {
      return Response.json({ success: true, result_info: { total_pages: 2 }, result: { ...server, tools: [] } });
    }
  });
  stale(await (await gateway.api(path)).json(), 'incomplete');
  for (const partial of [{ tools: [], nextCursor: 'more' }, { tools: [], result_info: { total_pages: 2 } },
    { tools: manyTools(501) }, { tools: [{ name: 'duplicate' }, { name: 'duplicate' }] }]) {
    gateway.provider.hook(({ record }) => {
      if (record.pathname === `${SERVERS_PATH}/${serverId}`) return envelope({ ...server, ...partial });
    });
    stale(await (await gateway.api(path)).json(), 'incomplete');
  }
  gateway.provider.hook(undefined);
  const mapping = portalMapping(gateway, serverId);
  mapping.default_disabled = false;
  const drift = gateway.provider.requests.length;
  stale(await (await refresh()).json(), 'sync_failed');
  assertNoMutation(gateway.provider, drift);
}));

test('catalogue review through Gateway Management requires explicit tool selection and binds the digest', () => fixture(async (gateway) => {
  const { server } = await installManagementSource(gateway, ['get_installed_source_tools', 'update_installed_source_tools']);
  const call = async (name, args = {}) => (await managementRpc(gateway, 'tools/call',
    { name, arguments: { sourceId: MANAGEMENT_ID, ...args } })).body;
  const before = (await call('get_installed_source_tools')).result.structuredContent.result;
  assert.equal(before.review.refresh, 'gateway');
  assert.equal((await call('refresh_installed_source_tools', { revision: before.revision })).error.code, -32602);
  const enabledTools = [...before.enabledTools, 'refresh_installed_source_tools'].sort();
  const updated = (await call('update_installed_source_tools', { revision: before.revision,
    catalogueDigest: before.review.digest, enabledTools })).result.structuredContent;
  assert.equal(updated.ok, true, JSON.stringify(updated.error));
  const refreshed = (await call('refresh_installed_source_tools', { revision: updated.result.revision })).result.structuredContent;
  assert.equal(refreshed.ok, true, JSON.stringify(refreshed.error));
  assert.deepEqual(refreshed.result.review.changes, []);
  assert.deepEqual(portalMapping(gateway, server.id).updated_tools.map(({ name }) => name), enabledTools);
}));

test('current capability reporting accepts legacy status without changing stored status or receipts', async () => fixture(async (gateway) => {
  const statusKey = 'ankka-mcp-gateway/public-status/v1';
  const status = gateway.managementStorage.snapshot(statusKey);
  const legacy = { ...status, gateway: { ...status.gateway, capabilityMode: 'read_only' } };
  await gateway.managementStorage.put(statusKey, legacy);
  const receipt = gateway.storage.snapshot();
  const sources = gateway.managementStorage.snapshot(SOURCES_KEY);
  const response = await gateway.api('/api/status');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).gateway.capabilityMode, 'read_write');
  assert.deepEqual(gateway.managementStorage.snapshot(statusKey), legacy);
  assert.deepEqual(gateway.storage.snapshot(), receipt);
  assert.deepEqual(gateway.managementStorage.snapshot(SOURCES_KEY), sources);
}));

test('edit tools stay disabled until selected and can be removed without changing assignments', async () => fixture(async (gateway) => {
  const current = await (await gateway.api('/api/sources')).json();
  const drafted = await gateway.api('/api/sources', { method: 'PUT', body: {
    schemaVersion: 1, revision: current.revision,
    source: { label: 'Additional source', url: NEW_SOURCE_URL, authMode: 'none', enabledTools: ['company_lookup'] },
  } });
  assert.equal(drafted.status, 200, await drafted.clone().text());
  const draftBody = await drafted.json();
  const draft = draftBody.sources.find((source) => source.url === NEW_SOURCE_URL);
  const draftBaseline = gateway.provider.requests.length;
  await refused(await putInstalledTools(gateway, draft.id, draftBody.revision, ['company_lookup']), 409, 'source_tools_unavailable');
  assertNoMutation(gateway.provider, draftBaseline);

  const authorized = await authorizeNewSource(gateway, draft.id, draftBody.revision);
  const applied = await gateway.apply(authorized, {}, null);
  assert.equal(applied.status, 200, await applied.clone().text());
  const ownershipBefore = gateway.managementStorage.snapshot(CONTROL_KEY).sourceOwnership
    .find((entry) => entry.sourceId === draft.id);
  const installed = { source: draft, serverId: ownershipBefore.resources[0].provider.id, ownership: ownershipBefore };
  const server = gateway.provider.state.servers.get(installed.serverId);
  server.tools.push({ name: 'company_update', inputSchema: { type: 'object' },
    annotations: { readOnlyHint: false, destructiveHint: false } });
  const receiptBefore = canonicalJson(gateway.storage.snapshot());
  const teamBefore = gateway.managementStorage.snapshot(TEAM_KEY);
  const hashBefore = installed.ownership.resources[0].desiredHash;
  const otherResources = canonicalJson(installed.ownership.resources.slice(1));
  const revision = gateway.managementStorage.snapshot(SOURCES_KEY).revision;
  const readBaseline = gateway.provider.requests.length;
  const listed = await gateway.api(installedToolsPath(installed.source.id));
  assert.equal(listed.status, 200, await listed.clone().text());
  const catalogue = await listed.json();
  assert.equal(catalogue.state, 'ready');
  assert.deepEqual(catalogue.tools.map((tool) => tool.name), ['company_lookup', 'company_update']);
  assert.deepEqual(catalogue.enabledTools, ['company_lookup']);
  assert.equal(catalogue.tools.find((tool) => tool.name === 'company_update').readOnlyHint, false);
  assert.deepEqual(portalMapping(gateway, installed.serverId).updated_tools, [{ name: 'company_lookup', enabled: true }]);
  assert.equal(catalogue.pendingTools, null);
  assert.equal(catalogue.revision, revision);
  assertNoMutation(gateway.provider, readBaseline);

  await refused(await putInstalledTools(gateway, installed.source.id, revision - 1, ['company_lookup', 'company_update']), 409, 'source_conflict');
  await refused(await putInstalledTools(gateway, installed.source.id, revision, ['company_update', 'missing_tool']), 409, 'source_tools_mismatch');
  await refused(await putInstalledTools(gateway, installed.source.id, revision, []), 400, 'source_tools_invalid');
  gateway.env.ANKKA_SERVICE_CLIENT_ID = SERVICE_CLIENT;
  await refused(await gateway.serviceApi(installedToolsPath(installed.source.id)), 403, 'service_operation_denied');
  await refused(await gateway.serviceApi(installedToolsPath(installed.source.id), {
    method: 'PUT', body: { schemaVersion: 1, revision, enabledTools: ['company_lookup'] },
  }), 403, 'service_operation_denied');
  delete gateway.env.ANKKA_SERVICE_CLIENT_ID;
  await refused(await gateway.api(installedToolsPath(installed.source.id), { email: MEMBER }), 401, 'access_required');
  const same = await putInstalledTools(gateway, installed.source.id, revision, ['company_lookup']);
  assert.equal(same.status, 200, await same.clone().text());
  assert.equal((await same.json()).revision, revision);
  assert.equal(gateway.managementStorage.snapshot(SOURCE_TOOL_EDIT_KEY) ?? null, null);

  const saved = await putInstalledTools(gateway, installed.source.id, revision, ['company_lookup', 'company_update']);
  assert.equal(saved.status, 200, await saved.clone().text());
  const sources = await saved.json();
  assert.equal(sources.revision, revision + 1);
  assert.deepEqual(sources.sources.find((source) => source.id === installed.source.id).enabledTools, ['company_lookup', 'company_update']);
  assert.deepEqual(portalMapping(gateway, installed.serverId).updated_tools, [
    { name: 'company_lookup', enabled: true }, { name: 'company_update', enabled: true },
  ]);
  const ownership = gateway.managementStorage.snapshot(CONTROL_KEY).sourceOwnership
    .find((entry) => entry.sourceId === installed.source.id);
  assert.notEqual(ownership.resources[0].desiredHash, hashBefore);
  assert.equal(canonicalJson(ownership.resources.slice(1)), otherResources);
  assert.equal(canonicalJson(gateway.storage.snapshot()), receiptBefore);
  const teamAfter = gateway.managementStorage.snapshot(TEAM_KEY);
  assert.equal(teamAfter.revision, teamBefore.revision);
  assert.deepEqual(teamAfter.members, teamBefore.members);
  assert.equal(gateway.managementStorage.snapshot(SOURCE_TOOL_EDIT_KEY), null);

  const removed = await putInstalledTools(gateway, installed.source.id, sources.revision, ['company_lookup']);
  assert.equal(removed.status, 200, await removed.clone().text());
  assert.deepEqual(portalMapping(gateway, installed.serverId).updated_tools, [{ name: 'company_lookup', enabled: true }]);
  assert.deepEqual(gateway.managementStorage.snapshot(SOURCES_KEY).sources
    .find((source) => source.id === installed.source.id).enabledTools, ['company_lookup']);
  delete gateway.env.ANKKA_MANAGEMENT_TOKEN;
  const tokenBaseline = gateway.provider.requests.length;
  await refused(await gateway.api(installedToolsPath(installed.source.id)), 409, 'management_credential_required');
  assert.equal(gateway.provider.requests.length, tokenBaseline);
}));

test('an installed tool update resumes after a lost Portal write and refuses drift before it starts', async () => fixture(async (gateway) => {
  const installed = await installAdditionalSource(gateway);
  gateway.provider.state.servers.get(installed.serverId).tools.push({ name: 'company_export', inputSchema: { type: 'object' } });
  const revision = gateway.managementStorage.snapshot(SOURCES_KEY).revision;
  const selection = ['company_export', 'company_lookup'];
  gateway.provider.state.portal.servers = gateway.provider.state.portal.servers.map((mapping) => (
    mapping.server_id === installed.serverId ? { ...mapping, updated_tools: [{ name: 'company_other', enabled: true }] } : mapping
  ));
  const drifted = gateway.provider.requests.length;
  await refused(await putInstalledTools(gateway, installed.source.id, revision, selection), 409, 'source_portal_drift');
  assertNoMutation(gateway.provider, drifted);
  assert.equal(gateway.managementStorage.snapshot(SOURCE_TOOL_EDIT_KEY) ?? null, null);
  gateway.provider.state.portal.servers = gateway.provider.state.portal.servers.map((mapping) => (
    mapping.server_id === installed.serverId ? { ...mapping, updated_tools: [{ name: 'company_lookup', enabled: true }] } : mapping
  ));

  gateway.provider.hook(({ record }) => record.method === 'PUT' && record.pathname.includes('/mcp/portals/') ? envelope(null, 503) : undefined);
  await refused(await putInstalledTools(gateway, installed.source.id, revision, selection), 409, 'source_tools_recovery_required');
  assert.equal(gateway.managementStorage.snapshot(SOURCE_TOOL_EDIT_KEY).phase, 'portal_submitted');
  assert.equal(gateway.managementStorage.snapshot(SOURCES_KEY).revision, revision);
  gateway.provider.hook(({ record, state }) => {
    if (record.method !== 'PUT' || !record.pathname.includes('/mcp/portals/')) return undefined;
    state.portal = { id: state.portal.id, ...record.body, servers: record.body.servers.map((mapping) => ({ ...mapping, server_id: mapping.id })) };
    throw new Error('lost portal response');
  });
  await refused(await putInstalledTools(gateway, installed.source.id, revision, selection), 409, 'source_tools_recovery_required');
  assert.deepEqual(portalMapping(gateway, installed.serverId).updated_tools, [
    { name: 'company_export', enabled: true }, { name: 'company_lookup', enabled: true },
  ]);
  gateway.provider.hook(undefined);
  const portalWrites = gateway.provider.requests.filter((request) => request.method === 'PUT' && request.pathname.includes('/mcp/portals/')).length;
  const resumed = await putInstalledTools(gateway, installed.source.id, revision, selection);
  assert.equal(resumed.status, 200, await resumed.clone().text());
  assert.equal((await resumed.json()).revision, revision + 1);
  assert.equal(gateway.managementStorage.snapshot(SOURCE_TOOL_EDIT_KEY), null);
  assert.equal(gateway.provider.requests.filter((request) => request.method === 'PUT' && request.pathname.includes('/mcp/portals/')).length, portalWrites);
}));

test('an installed tool update waits for other lifecycle work and blocks new work while it is open', async () => fixture(async (gateway) => {
  const prepared = await prepareNewSource(gateway);
  const initial = gateway.managementStorage.snapshot(SOURCES_KEY).sources
    .find((source) => source.enabledTools.includes('company_prepare'));
  await refused(await putInstalledTools(gateway, initial.id, gateway.managementStorage.snapshot(SOURCES_KEY).revision,
    ['company_prepare', 'company_search']), 409, 'source_action_conflict', 'lifecycle_pending');

  const installed = await gateway.apply(prepared, {}, null);
  assert.equal(installed.status, 200, await installed.clone().text());
  const source = gateway.managementStorage.snapshot(SOURCES_KEY).sources.find((entry) => entry.id === prepared.source.id);
  const revision = gateway.managementStorage.snapshot(SOURCES_KEY).revision;
  await gateway.managementStorage.put(SOURCE_REMOVAL_KEY, {
    schemaVersion: 1, actionId: `action_${'a'.repeat(32)}`, sourceId: source.id,
    sourceHash: `sha256:${'a'.repeat(64)}`, resourcesHash: `sha256:${'b'.repeat(64)}`, step: 0, pending: false,
  });
  await refused(await putInstalledTools(gateway, source.id, revision, ['company_lookup']), 409, 'source_action_conflict', 'lifecycle_pending');
  assert.equal(gateway.managementStorage.snapshot(SOURCE_TOOL_EDIT_KEY) ?? null, null);
  await gateway.managementStorage.put(SOURCE_REMOVAL_KEY, null);

  await gateway.managementStorage.put(SOURCE_TOOL_EDIT_KEY, {
    schemaVersion: 1, sourceId: source.id, fromRevision: revision,
    enabledTools: ['company_export', 'company_lookup'], phase: 'portal_armed', receiptBaseline: null,
  });
  await refused(await gateway.api('/api/sources', { method: 'PUT', body: {
    schemaVersion: 1, revision,
    source: { label: 'Additional source', url: NEW_SOURCE_URL, authMode: 'none', enabledTools: ['company_lookup'] },
  } }), 409, 'source_action_conflict', 'lifecycle_pending');
  await refused(await gateway.api('/api/team-actions', { method: 'POST', body: { schemaVersion: 1, expectedRevision: 1, members: [] } }), 409, 'team_action_conflict');
  await recordUpdateFrom(gateway);
  await refused(await prepareRollback(gateway), 409, 'runtime_action_conflict');
  await refused(await gateway.api('/api/teardown-actions', { method: 'POST', body: { schemaVersion: 1 } }), 409, 'teardown_action_conflict');
  await refused(await gateway.api(installedToolsPath(source.id), { method: 'DELETE', body: { schemaVersion: 1, revision } }), 405, 'method_not_allowed');
  const removal = await gateway.api(`/api/sources/${source.id}`, { method: 'DELETE', body: { schemaVersion: 1, revision } });
  assert.equal(removal.status, 409);
  await refused(await putInstalledTools(gateway, source.id, revision, ['company_lookup']), 409, 'source_tools_pending');
  assert.equal(gateway.managementStorage.snapshot(SOURCE_TOOL_EDIT_KEY).sourceId, source.id);
}));

test('editing the receipt-owned connector keeps gateway teardown derivable', async () => fixture(async (gateway) => {
  await gateway.view();
  const source = gateway.managementStorage.snapshot(SOURCES_KEY).sources
    .find((entry) => entry.enabledTools.includes('company_prepare'));
  const ownership = gateway.managementStorage.snapshot(CONTROL_KEY).sourceOwnership
    .find((entry) => entry.sourceId === source.id);
  const serverId = ownership.resources[0].provider.id;
  gateway.provider.state.servers.get(serverId).tools.push({ name: 'company_archive', inputSchema: { type: 'object' } });
  const resourcesBefore = canonicalJson(ownership.resources);
  const receiptBefore = canonicalJson(gateway.storage.snapshot());
  const teamBefore = gateway.managementStorage.snapshot(TEAM_KEY);
  const revision = gateway.managementStorage.snapshot(SOURCES_KEY).revision;
  const saved = await putInstalledTools(gateway, source.id, revision, ['company_archive', 'company_prepare', 'company_search']);
  assert.equal(saved.status, 200, await saved.clone().text());
  const control = gateway.managementStorage.snapshot(CONTROL_KEY);
  const owned = control.sourceOwnership.find((entry) => entry.sourceId === source.id);
  assert.equal(canonicalJson(owned.resources), resourcesBefore);
  assert.deepEqual(control.receiptSourceToolBaseline, {
    sourceId: source.id, enabledTools: ['company_prepare', 'company_search'], label: source.label,
  });
  assert.deepEqual(portalMapping(gateway, serverId).updated_tools, [
    { name: 'company_archive', enabled: true }, { name: 'company_prepare', enabled: true }, { name: 'company_search', enabled: true },
  ]);
  assert.equal(canonicalJson(gateway.storage.snapshot()), receiptBefore);
  const teamAfter = gateway.managementStorage.snapshot(TEAM_KEY);
  assert.equal(teamAfter.revision, teamBefore.revision);
  assert.deepEqual(teamAfter.members, teamBefore.members);

  const again = await putInstalledTools(gateway, source.id, revision + 1, ['company_archive', 'company_prepare']);
  assert.equal(again.status, 200, await again.clone().text());
  const kept = gateway.managementStorage.snapshot(CONTROL_KEY);
  assert.deepEqual(kept.receiptSourceToolBaseline.enabledTools, ['company_prepare', 'company_search']);
  assert.equal(kept.receiptSourceToolBaseline.label, source.label);
  assert.equal(canonicalJson(kept.sourceOwnership.find((entry) => entry.sourceId === source.id).resources), resourcesBefore);
  assert.equal((await gateway.currentTeardown(5)).prepared.status, 200);
  await gateway.managementStorage.delete(TEARDOWNS_KEY);

  const removed = await removeSource(gateway, source.id);
  assert.equal(removed.status, 200, await removed.clone().text());
  assert.deepEqual(gateway.managementStorage.snapshot(CONTROL_KEY).receiptSourceToolBaseline.enabledTools, ['company_prepare', 'company_search']);
  assert.equal(gateway.managementStorage.snapshot(CONTROL_KEY).receiptSourceToolBaseline.label, source.label);
  assert.equal((await gateway.currentTeardown(6)).prepared.status, 200);
}));

const SOURCE_LABEL_EDIT_KEY = 'ankka-mcp-gateway/source-label-edit/v1';

function labelPath(sourceId) {
  return `/api/sources/${sourceId}/label`;
}

function putLabel(gateway, sourceId, revision, label, options = {}) {
  return gateway.api(labelPath(sourceId), {
    method: 'PUT', body: { schemaVersion: 1, revision, label }, ...options,
  });
}

function sourcePolicy(gateway, resource) {
  return gateway.provider.state.policies.get(resource.provider.parentId)
    .find((policy) => policy.id === resource.provider.id);
}

test('renaming an installed connector updates discovery, gateway and Access policy names', async () => fixture(async (gateway) => {
  const drafted = await prepareNewSource(gateway);
  await refused(await putLabel(gateway, drafted.source.id, drafted.sources.revision, 'Renamed source'), 409, 'source_label_unavailable');
  assert.equal(gateway.managementStorage.snapshot(SOURCE_LABEL_EDIT_KEY) ?? null, null);

  const applied = await gateway.apply(drafted, {}, null);
  assert.equal(applied.status, 200, await applied.clone().text());
  const installed = {
    source: drafted.source,
    serverId: gateway.managementStorage.snapshot(CONTROL_KEY).sourceOwnership
      .find((entry) => entry.sourceId === drafted.source.id).resources[0].provider.id,
    ownership: gateway.managementStorage.snapshot(CONTROL_KEY).sourceOwnership
      .find((entry) => entry.sourceId === drafted.source.id),
  };
  const sourceId = installed.source.id;
  const ownershipBefore = installed.ownership;
  const policyResource = ownershipBefore.resources.find((resource) => resource.kind === 'source_access_policy');
  const server = gateway.provider.state.servers.get(installed.serverId);
  const toolsBefore = [...gateway.managementStorage.snapshot(SOURCES_KEY).sources.find((source) => source.id === sourceId).enabledTools];
  const otherResources = canonicalJson(ownershipBefore.resources.slice(1));
  const hashBefore = ownershipBefore.resources[0].desiredHash;
  const portalBefore = canonicalJson(gateway.provider.state.portal);
  const receiptBefore = canonicalJson(gateway.storage.snapshot());
  const teamBefore = gateway.managementStorage.snapshot(TEAM_KEY);
  const revision = gateway.managementStorage.snapshot(SOURCES_KEY).revision;

  const same = await putLabel(gateway, sourceId, revision, 'Additional source');
  assert.equal(same.status, 200, await same.clone().text());
  assert.equal((await same.json()).revision, revision);
  assert.equal(gateway.managementStorage.snapshot(SOURCE_LABEL_EDIT_KEY) ?? null, null);

  await refused(await putLabel(gateway, sourceId, revision, 'A'), 400, 'source_label_invalid');
  await refused(await putLabel(gateway, sourceId, revision, ' Padded'), 400, 'source_label_invalid');
  await refused(await putLabel(gateway, sourceId, revision - 1, 'Renamed source'), 409, 'source_conflict');
  await refused(await gateway.api(labelPath(sourceId), { method: 'GET' }), 405, 'method_not_allowed');
  gateway.env.ANKKA_SERVICE_CLIENT_ID = SERVICE_CLIENT;
  await refused(await gateway.serviceApi(labelPath(sourceId), {
    method: 'PUT', body: { schemaVersion: 1, revision, label: 'Renamed source' },
  }), 403, 'service_operation_denied');
  delete gateway.env.ANKKA_SERVICE_CLIENT_ID;
  await refused(await gateway.api(labelPath(sourceId), {
    method: 'PUT', email: MEMBER, body: { schemaVersion: 1, revision, label: 'Renamed source' },
  }), 401, 'access_required');

  const saved = await putLabel(gateway, sourceId, revision, 'Renamed source');
  assert.equal(saved.status, 200, await saved.clone().text());
  const sources = await saved.json();
  assert.equal(sources.revision, revision + 1);
  const renamed = sources.sources.find((source) => source.id === sourceId);
  assert.equal(renamed.label, 'Renamed source');
  assert.deepEqual(renamed.enabledTools, toolsBefore);
  assert.equal(server.name, 'Renamed source');
  assert.equal(canonicalJson(gateway.provider.state.portal), portalBefore);
  assert.equal(sourcePolicy(gateway, policyResource).name, `Renamed source users [${policyResource.marker}]`);
  const ownership = gateway.managementStorage.snapshot(CONTROL_KEY).sourceOwnership
    .find((entry) => entry.sourceId === sourceId);
  assert.notEqual(ownership.resources[0].desiredHash, hashBefore);
  assert.equal(canonicalJson(ownership.resources.slice(1)), otherResources);
  assert.equal(canonicalJson(gateway.storage.snapshot()), receiptBefore);
  const teamAfter = gateway.managementStorage.snapshot(TEAM_KEY);
  assert.equal(teamAfter.revision, teamBefore.revision);
  assert.deepEqual(teamAfter.members, teamBefore.members);
  assert.equal(gateway.managementStorage.snapshot(SOURCE_LABEL_EDIT_KEY), null);

  delete gateway.env.ANKKA_MANAGEMENT_TOKEN;
  const tokenBaseline = gateway.provider.requests.length;
  await refused(await putLabel(gateway, sourceId, sources.revision, 'Another name'), 409, 'management_credential_required');
  assert.equal(gateway.provider.requests.length, tokenBaseline);
}));

test('a rename resumes after a lost Access policy write and refuses drift before it starts', async () => fixture(async (gateway) => {
  const installed = await installAdditionalSource(gateway);
  const sourceId = installed.source.id;
  const revision = gateway.managementStorage.snapshot(SOURCES_KEY).revision;
  const policyResource = installed.ownership.resources.find((resource) => resource.kind === 'source_access_policy');
  const live = sourcePolicy(gateway, policyResource);
  const originalName = live.name;
  live.name = 'Unrelated policy';
  const drifted = gateway.provider.requests.length;
  await refused(await putLabel(gateway, sourceId, revision, 'Renamed source'), 409, 'source_label_drift');
  assertNoMutation(gateway.provider, drifted);
  assert.equal(gateway.managementStorage.snapshot(SOURCE_LABEL_EDIT_KEY) ?? null, null);
  assert.equal(gateway.managementStorage.snapshot(SOURCES_KEY).revision, revision);
  live.name = originalName;

  gateway.provider.hook(({ record }) => (
    record.method === 'PUT' && record.pathname.includes('/policies/') ? envelope(null, 503) : undefined
  ));
  await refused(await putLabel(gateway, sourceId, revision, 'Renamed source'), 409, 'source_label_recovery_required');
  assert.equal(gateway.managementStorage.snapshot(SOURCE_LABEL_EDIT_KEY).phase, 'policies_submitted');
  assert.equal(gateway.managementStorage.snapshot(SOURCES_KEY).sources.find((source) => source.id === sourceId).label, 'Additional source');
  assert.equal(sourcePolicy(gateway, policyResource).name, originalName);

  gateway.provider.hook(({ record, state }) => {
    if (record.method !== 'PUT' || !record.pathname.includes('/policies/')) return undefined;
    const [appId, , policyId] = record.pathname.split('/access/apps/')[1].split('/');
    const policies = state.policies.get(appId);
    const index = policies.findIndex((policy) => policy.id === policyId);
    policies[index] = { id: policyId, ...structuredClone(record.body) };
    throw new Error('lost policy response');
  });
  await refused(await putLabel(gateway, sourceId, revision, 'Renamed source'), 409, 'source_label_recovery_required');
  assert.equal(sourcePolicy(gateway, policyResource).name, `Renamed source users [${policyResource.marker}]`);
  gateway.provider.hook(undefined);
  const policyWrites = gateway.provider.requests.filter((request) => request.method === 'PUT' && request.pathname.includes('/policies/')).length;
  const resumed = await putLabel(gateway, sourceId, revision, 'Renamed source');
  assert.equal(resumed.status, 200, await resumed.clone().text());
  assert.equal((await resumed.json()).revision, revision + 1);
  assert.equal(gateway.managementStorage.snapshot(SOURCE_LABEL_EDIT_KEY), null);
  assert.equal(gateway.provider.requests.filter((request) => request.method === 'PUT' && request.pathname.includes('/policies/')).length, policyWrites);
}));

test('a rename waits for other lifecycle work and blocks new work while it is open', async () => fixture(async (gateway) => {
  const prepared = await prepareNewSource(gateway);
  const installed = await gateway.apply(prepared, {}, null);
  assert.equal(installed.status, 200, await installed.clone().text());
  const source = gateway.managementStorage.snapshot(SOURCES_KEY).sources.find((entry) => entry.id === prepared.source.id);
  const revision = gateway.managementStorage.snapshot(SOURCES_KEY).revision;
  await gateway.managementStorage.put(SOURCE_TOOL_EDIT_KEY, {
    schemaVersion: 1, sourceId: source.id, fromRevision: revision,
    enabledTools: ['company_lookup'], phase: 'portal_submitted', receiptBaseline: null,
  });
  await refused(await putLabel(gateway, source.id, revision, 'Renamed source'), 409, 'source_action_conflict', 'lifecycle_pending');
  assert.equal(gateway.managementStorage.snapshot(SOURCE_LABEL_EDIT_KEY) ?? null, null);
  await gateway.managementStorage.put(SOURCE_TOOL_EDIT_KEY, null);

  await gateway.managementStorage.put(SOURCE_LABEL_EDIT_KEY, {
    schemaVersion: 1, sourceId: source.id, fromRevision: revision,
    label: 'Renamed source', phase: 'policies_submitted', receiptBaseline: null,
  });
  await refused(await gateway.api('/api/sources', { method: 'PUT', body: {
    schemaVersion: 1, revision,
    source: { label: 'Additional source', url: NEW_SOURCE_URL, authMode: 'none', enabledTools: ['company_lookup'] },
  } }), 409, 'source_action_conflict', 'lifecycle_pending');
  await refused(await gateway.api('/api/team-actions', { method: 'POST', body: { schemaVersion: 1, expectedRevision: 1, members: [] } }), 409, 'team_action_conflict');
  await recordUpdateFrom(gateway);
  await refused(await prepareRollback(gateway), 409, 'runtime_action_conflict');
  await refused(await gateway.api('/api/teardown-actions', { method: 'POST', body: { schemaVersion: 1 } }), 409, 'teardown_action_conflict');
  await refused(await putInstalledTools(gateway, source.id, revision, ['company_lookup']), 409, 'source_action_conflict', 'lifecycle_pending');
  await refused(await putLabel(gateway, source.id, revision, 'Different name'), 409, 'source_label_pending');
  assert.equal(gateway.managementStorage.snapshot(SOURCE_LABEL_EDIT_KEY).label, 'Renamed source');
}));

test('renaming the receipt-owned connector keeps gateway teardown derivable', async () => fixture(async (gateway) => {
  await gateway.view();
  const source = gateway.managementStorage.snapshot(SOURCES_KEY).sources
    .find((entry) => entry.enabledTools.includes('company_prepare'));
  const ownership = gateway.managementStorage.snapshot(CONTROL_KEY).sourceOwnership
    .find((entry) => entry.sourceId === source.id);
  const resourcesBefore = canonicalJson(ownership.resources);
  const receiptBefore = canonicalJson(gateway.storage.snapshot());
  const originalLabel = source.label;
  const originalTools = [...source.enabledTools];
  const revision = gateway.managementStorage.snapshot(SOURCES_KEY).revision;
  const policyResource = ownership.resources.find((resource) => resource.kind === 'source_access_policy');
  const saved = await putLabel(gateway, source.id, revision, 'Company archive');
  assert.equal(saved.status, 200, await saved.clone().text());
  const control = gateway.managementStorage.snapshot(CONTROL_KEY);
  assert.equal(canonicalJson(control.sourceOwnership.find((entry) => entry.sourceId === source.id).resources), resourcesBefore);
  assert.deepEqual(control.receiptSourceToolBaseline, {
    sourceId: source.id, enabledTools: originalTools, label: originalLabel,
  });
  assert.equal(gateway.managementStorage.snapshot(SOURCES_KEY).sources.find((entry) => entry.id === source.id).label, 'Company archive');
  assert.equal(sourcePolicy(gateway, policyResource).name, `Company archive users [${policyResource.marker}]`);
  assert.equal(canonicalJson(gateway.storage.snapshot()), receiptBefore);
  assert.equal((await gateway.currentTeardown(5)).prepared.status, 200);
  await gateway.managementStorage.delete(TEARDOWNS_KEY);

  const again = await putLabel(gateway, source.id, revision + 1, 'Company records');
  assert.equal(again.status, 200, await again.clone().text());
  const kept = gateway.managementStorage.snapshot(CONTROL_KEY);
  assert.deepEqual(kept.receiptSourceToolBaseline, {
    sourceId: source.id, enabledTools: originalTools, label: originalLabel,
  });
  assert.equal(canonicalJson(kept.sourceOwnership.find((entry) => entry.sourceId === source.id).resources), resourcesBefore);
  assert.equal(gateway.managementStorage.snapshot(SOURCES_KEY).sources.find((entry) => entry.id === source.id).label, 'Company records');
  assert.equal((await gateway.currentTeardown(6)).prepared.status, 200);
}));

const FINANCE_TEAM = 'team-0123456789abcdef';
const LEGAL_TEAM = 'team-fedcba9876543210';

function installedSourceId(view) {
  const source = view.sources.find((entry) => entry.status === 'installed');
  assert.ok(source);
  return source.id;
}

function sourceAccessPolicy(gateway, sourceId) {
  const ownership = gateway.managementStorage.snapshot(CONTROL_KEY).sourceOwnership
    .find((entry) => entry.sourceId === sourceId);
  const resource = ownership.resources[2];
  return gateway.provider.state.policies.get(resource.provider.parentId)
    .find((item) => item.id === resource.provider.id);
}

function ruleEmails(entry) {
  return entry.include.filter((rule) => rule.email).map((rule) => rule.email.email);
}

function ruleGroups(entry) {
  return entry.include.filter((rule) => rule.group).map((rule) => rule.group.id);
}

test('Team imports external changes to owned group assignments without rewriting policies', async () => fixture(async (gateway) => {
  await addHistoricalInstalledSource(gateway);
  const before = await gateway.view();
  const [first, second] = before.sources.filter(({ status }) => status === 'installed').map(({ id }) => id);
  const team = { id: FINANCE_TEAM, name: 'Finance', memberEmails: [NEW_PERSON], sourceIds: [first] };
  const created = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: before.revision, members: before.members, teams: [team],
  } });
  assert.equal(created.status, 200, await created.clone().text());
  const saved = await gateway.view();
  const groupId = [...gateway.provider.groups.values()][0].id;
  const previous = sourceAccessPolicy(gateway, first);
  previous.include = previous.include.filter((rule) => !rule.group);
  if (previous.include.length === 0) {
    previous.decision = 'deny';
    previous.include = [{ everyone: {} }];
  }
  const next = sourceAccessPolicy(gateway, second);
  next.include = next.decision === 'deny' ? [] : next.include;
  next.decision = 'allow';
  next.include.push({ group: { id: groupId } });
  const manual = addManualPolicies(gateway);
  const policies = structuredClone(gateway.provider.state.policies);
  const baseline = gateway.provider.requests.length;
  const after = await gateway.view();
  assert.ok(after.observedAt);
  assert.equal(after.revision, saved.revision + 1);
  assert.deepEqual(after.teams, [{ ...team, sourceIds: [second] }]);
  assert.deepEqual(after.members, saved.members);
  const stale = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: saved.revision, members: saved.members, teams: saved.teams,
  } });
  assert.equal(stale.status, 409);
  gateway.reloadManagement();
  const reloaded = await gateway.view();
  assert.equal(reloaded.revision, after.revision);
  assert.deepEqual(reloaded.teams, after.teams);
  assert.deepEqual(gateway.provider.state.policies, policies);
  assertManualPoliciesUnchanged(gateway, manual, baseline);
  assertNoMutation(gateway.provider, baseline);
}));

for (const change of ['foreign_source_group', 'missing_portal_group', 'renamed_group', 'unreadable_group']) {
  test(`Team refuses to import group assignments with ${change}`, async () => fixture(async (gateway) => {
    const before = await gateway.view();
    const sourceId = installedSourceId(before);
    const created = await gateway.api('/api/team-actions', { method: 'POST', body: {
      schemaVersion: 1, expectedRevision: before.revision, members: before.members,
      teams: [{ id: FINANCE_TEAM, name: 'Finance', memberEmails: [NEW_PERSON], sourceIds: [] }],
    } });
    assert.equal(created.status, 200, await created.clone().text());
    await gateway.view();
    const stored = gateway.managementStorage.snapshot(TEAM_KEY);
    const group = [...gateway.provider.groups.values()][0];
    sourceAccessPolicy(gateway, sourceId).include.push({ group: { id: group.id } });
    if (change === 'foreign_source_group') {
      sourceAccessPolicy(gateway, sourceId).include.push({ group: { id: 'synthetic-foreign-group' } });
    } else if (change === 'missing_portal_group') {
      policy(gateway, 'mcp_portal').include = policy(gateway, 'mcp_portal').include.filter((rule) => !rule.group);
    } else if (change === 'renamed_group') group.name = 'Unowned group';
    else gateway.provider.hook(({ record }) => record.pathname.endsWith(`/access/groups/${group.id}`) ? envelope(null, 403) : undefined);
    const baseline = gateway.provider.requests.length;
    const response = await gateway.api('/api/team');
    assert.equal(response.status, 503);
    assert.equal((await response.json()).reason, ['renamed_group', 'unreadable_group'].includes(change)
      ? 'team_group_unavailable' : 'team_group_bindings_changed');
    assert.deepEqual(gateway.managementStorage.snapshot(TEAM_KEY), stored);
    assertNoMutation(gateway.provider, baseline);
  }));
}

test('Team imports a management group assignment only when both owned audiences agree', async () => fixture(async (gateway) => {
  const { source, application } = await installManagementSource(gateway);
  const before = await gateway.view();
  const team = { id: FINANCE_TEAM, name: 'Finance', memberEmails: [NEW_PERSON], sourceIds: [] };
  const created = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: before.revision, members: before.members, teams: [team],
  } });
  assert.equal(created.status, 200, await created.clone().text());
  await gateway.view();
  const stored = gateway.managementStorage.snapshot(TEAM_KEY);
  const groupId = [...gateway.provider.groups.values()][0].id;
  sourceAccessPolicy(gateway, source.id).include.push({ group: { id: groupId } });
  const baseline = gateway.provider.requests.length;
  const inconsistent = await gateway.api('/api/team');
  assert.equal(inconsistent.status, 503);
  assert.equal((await inconsistent.json()).reason, 'team_management_audience_changed');
  assert.deepEqual(gateway.managementStorage.snapshot(TEAM_KEY), stored);
  gateway.provider.state.policies.get(application.id)[0].include.push({ group: { id: groupId } });
  const after = await gateway.view();
  assert.deepEqual(after.teams, [{ ...team, sourceIds: [source.id] }]);
  assertNoMutation(gateway.provider, baseline);
}));

test('a named team creates one Access group and a later membership edit does not rewrite policies', async () => fixture(async (gateway) => {
  const before = await gateway.view();
  const sourceId = installedSourceId(before);
  const team = { id: FINANCE_TEAM, name: 'Finance', memberEmails: [NEW_PERSON], sourceIds: [sourceId] };
  const baseline = gateway.provider.requests.length;
  const created = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: before.revision, members: before.members, teams: [team],
  } });
  assert.equal(created.status, 200, await created.clone().text());
  const duringCreate = gateway.provider.requests.slice(baseline);
  assert.equal(duringCreate.filter(({ method, pathname }) => method === 'POST' && pathname.endsWith('/access/groups')).length, 1);
  assert.equal(duringCreate.filter(({ method, pathname }) => method === 'PUT' && pathname.includes('/policies/')).length, 2);
  const saved = await gateway.view();
  assert.doesNotMatch(JSON.stringify(saved), /accessGroupId|synthetic-access-group/);
  assert.deepEqual(saved.teams, [team]);
  const groupId = [...gateway.provider.groups.values()][0].id;
  assert.ok(ruleGroups(policy(gateway, 'mcp_portal')).includes(groupId));
  assert.ok(ruleGroups(sourceAccessPolicy(gateway, sourceId)).includes(groupId));
  const membershipBaseline = gateway.provider.requests.length;
  const nextTeam = { ...team, memberEmails: [MEMBER, NEW_PERSON].sort() };
  const membership = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: saved.revision, members: saved.members, teams: [nextTeam],
  } });
  assert.equal(membership.status, 200, await membership.clone().text());
  const added = gateway.provider.requests.slice(membershipBaseline);
  assert.deepEqual(added.map(({ method, pathname }) => `${method} ${pathname}`), [
    `GET /client/v4/accounts/${ACCOUNT_ID}/tokens/verify`,
    `GET /client/v4/accounts/${ACCOUNT_ID}/access/groups/${groupId}`,
    `PUT /client/v4/accounts/${ACCOUNT_ID}/access/groups/${groupId}`,
  ]);
}));

test('a save that created its group resumes after some policies already name it', async () => fixture(async (gateway) => {
  const before = await gateway.view();
  const sourceId = installedSourceId(before);
  const body = {
    schemaVersion: 1, expectedRevision: before.revision, members: before.members,
    teams: [{ id: FINANCE_TEAM, name: 'Finance', memberEmails: [NEW_PERSON], sourceIds: [sourceId] }],
  };
  // The first policy write lands; the second fails, as when the save runs out of time.
  let policyWrites = 0;
  gateway.provider.hook(async ({ record }) => {
    if (record.method === 'PUT' && record.pathname.includes('/policies/') && ++policyWrites === 2) {
      return Response.json({ success: false, errors: [], messages: [], result: null }, { status: 500 });
    }
  });
  const interrupted = await gateway.api('/api/team-actions', { method: 'POST', body });
  assert.equal(interrupted.status, 409, await interrupted.clone().text());
  assert.deepEqual(await interrupted.json(), { schemaVersion: 1, error: 'team_action_recovery_required' });
  const groupId = [...gateway.provider.groups.values()][0].id;
  const naming = () => [sourceAccessPolicy(gateway, sourceId), policy(gateway, 'mcp_portal')]
    .filter((entry) => ruleGroups(entry).includes(groupId)).length;
  assert.equal(naming(), 1);
  gateway.provider.hook(undefined);
  const resumed = await gateway.api('/api/team-actions', { method: 'POST', body });
  assert.equal(resumed.status, 200, await resumed.clone().text());
  assert.equal(gateway.provider.groups.size, 1);
  assert.equal(naming(), 2);
  assert.deepEqual((await gateway.view()).teams, body.teams);
}));

test('a lost Access group create resumes from the stable group name', async () => fixture(async (gateway) => {
  const before = await gateway.view();
  const body = {
    schemaVersion: 1, expectedRevision: before.revision, members: before.members,
    teams: [{ id: FINANCE_TEAM, name: 'Finance', memberEmails: [NEW_PERSON], sourceIds: [installedSourceId(before)] }],
  };
  gateway.provider.dropNextGroupCreate();
  const lost = await gateway.api('/api/team-actions', { method: 'POST', body });
  assert.equal(lost.status, 409, await lost.clone().text());
  assert.deepEqual(await lost.json(), { schemaVersion: 1, error: 'team_action_recovery_required' });
  assert.equal(gateway.provider.groups.size, 1);
  const resumed = await gateway.api('/api/team-actions', { method: 'POST', body });
  assert.equal(resumed.status, 200, await resumed.clone().text());
  assert.equal(gateway.provider.groups.size, 1);
  assert.equal(gateway.provider.requests.filter(({ method, pathname }) => method === 'POST' && pathname.endsWith('/access/groups')).length, 1);
  const saved = await gateway.view();
  assert.equal(saved.teams[0].name, 'Finance');
  assert.doesNotMatch(JSON.stringify(saved), /synthetic-access-group/);
}));

function refuseGroupWrites(gateway) {
  const refusal = { refuse: true };
  gateway.provider.hook(async ({ record }) => {
    if (refusal.refuse && record.method === 'POST' && record.pathname.endsWith('/access/groups')) {
      return Response.json({ success: false, errors: [{ code: 10000 }], messages: [], result: null }, { status: 403 });
    }
  });
  return refusal;
}

test('a refused Access group write reports the missing group permission and can be cancelled', async () => fixture(async (gateway) => {
  const before = await gateway.view();
  const baseline = gateway.provider.requests.length;
  refuseGroupWrites(gateway);
  const response = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: before.revision, members: before.members,
    teams: [{ id: FINANCE_TEAM, name: 'Finance', memberEmails: [NEW_PERSON], sourceIds: [installedSourceId(before)] }],
  } });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { schemaVersion: 1, error: 'team_access_group_permission_missing' });
  assert.equal(gateway.provider.groups.size, 0);
  assert.equal(gateway.provider.requests.slice(baseline).filter(({ method, pathname }) => method === 'PUT' && pathname.includes('/policies/')).length, 0);
  // Cloudflare refused the only write, so no write evidence remains to reconcile.
  assert.deepEqual(gateway.managementStorage.snapshot(TEAM_KEY).pendingAction.journal, []);
  const { pendingAction } = await gateway.view();
  assert.equal(pendingAction.status, 'recovery_required');
  assert.equal(pendingAction.canCancel, true);
  const cancelled = await gateway.api(`/api/team-actions/${pendingAction.actionId}`, { method: 'DELETE' });
  assert.equal(cancelled.status, 200, await cancelled.clone().text());
  assert.equal((await cancelled.json()).failureCode, 'team_action_cancelled');
  const sources = await (await gateway.api('/api/sources')).json();
  const saved = await gateway.api('/api/sources', { method: 'PUT', body: { schemaVersion: 1, revision: sources.revision,
    source: { label: 'Additional source', url: NEW_SOURCE_URL, authMode: 'none', enabledTools: ['company_lookup'] } } });
  assert.equal(saved.status, 200, await saved.clone().text());
}));

test('a change refused for the group permission resumes once the same token can write groups', async () => fixture(async (gateway) => {
  const before = await gateway.view();
  const sourceId = installedSourceId(before);
  const refusal = refuseGroupWrites(gateway);
  const body = {
    schemaVersion: 1, expectedRevision: before.revision, members: before.members,
    teams: [{ id: FINANCE_TEAM, name: 'Finance', memberEmails: [NEW_PERSON], sourceIds: [sourceId] }],
  };
  assert.equal((await gateway.api('/api/team-actions', { method: 'POST', body })).status, 409);
  refusal.refuse = false;
  const resumed = await gateway.api('/api/team-actions', { method: 'POST', body });
  assert.equal(resumed.status, 200, await resumed.clone().text());
  assert.equal(gateway.provider.groups.size, 1);
  const groupId = [...gateway.provider.groups.values()][0].id;
  assert.ok(ruleGroups(sourceAccessPolicy(gateway, sourceId)).includes(groupId));
  assert.ok(ruleGroups(policy(gateway, 'mcp_portal')).includes(groupId));
}));

test('removing one team keeps the other group and a direct grant, and moving that grant keeps the group', async () => fixture(async (gateway) => {
  const before = await gateway.view();
  const sourceId = installedSourceId(before);
  const finance = { id: FINANCE_TEAM, name: 'Finance', memberEmails: [NEW_PERSON], sourceIds: [sourceId] };
  const legal = { id: LEGAL_TEAM, name: 'Legal', memberEmails: [NEW_PERSON], sourceIds: [sourceId] };
  const created = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: before.revision,
    members: [...before.members, { email: NEW_PERSON, sourceIds: [sourceId] }],
    teams: [finance, legal],
  } });
  assert.equal(created.status, 200, await created.clone().text());
  const saved = await gateway.view();
  const financeId = [...gateway.provider.groups.values()].find((group) => group.name.endsWith(FINANCE_TEAM)).id;
  const legalId = [...gateway.provider.groups.values()].find((group) => group.name.endsWith(LEGAL_TEAM)).id;
  const removalBaseline = gateway.provider.requests.length;
  const removed = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: saved.revision, members: saved.members,
    teams: [finance, { ...legal, memberEmails: [] }],
  } });
  assert.equal(removed.status, 200, await removed.clone().text());
  const removalRequests = gateway.provider.requests.slice(removalBaseline);
  const deleteAt = removalRequests.findIndex(({ method, pathname }) => method === 'DELETE' && pathname.includes('/access/groups/'));
  const lastPolicyPut = removalRequests.findLastIndex(({ method, pathname }) => method === 'PUT' && pathname.includes('/policies/'));
  assert.ok(lastPolicyPut >= 0 && deleteAt > lastPolicyPut);
  const afterRemoval = sourceAccessPolicy(gateway, sourceId);
  assert.ok(ruleEmails(afterRemoval).includes(NEW_PERSON));
  assert.ok(ruleGroups(afterRemoval).includes(financeId));
  assert.equal(ruleGroups(afterRemoval).includes(legalId), false);
  assert.equal(gateway.provider.groups.has(legalId), false);
  const current = await gateway.view();
  const moved = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: current.revision,
    members: current.members.map((member) => member.email === NEW_PERSON ? { ...member, sourceIds: [] } : member),
    teams: [finance, { ...legal, memberEmails: [] }],
  } });
  assert.equal(moved.status, 200, await moved.clone().text());
  const afterMove = sourceAccessPolicy(gateway, sourceId);
  assert.equal(ruleEmails(afterMove).includes(NEW_PERSON), false);
  assert.ok(ruleGroups(afterMove).includes(financeId));
  assert.ok(ruleGroups(policy(gateway, 'mcp_portal')).includes(financeId));
}));

test('a team grants Gateway Management through its Access group, read live on every request', () => fixture(async (gateway) => {
  const { source } = await installManagementSource(gateway);
  const view = await gateway.view();
  const operations = { id: FINANCE_TEAM, name: 'Operations', memberEmails: [MEMBER], sourceIds: [source.id] };
  const saved = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: view.revision, members: view.members, teams: [operations],
  } });
  assert.equal(saved.status, 200, await saved.clone().text());
  const status = async (email) => (await managementRpc(gateway, 'tools/call', { name: 'get_gateway_status', arguments: {} }, { email })).response.status;
  assert.equal(await status(ADMIN), 200);
  assert.equal(await status(MEMBER), 200);
  assert.equal(await status(NEW_PERSON), 401);
  // A manager assigned through the team can change assignments; the team stays.
  const read = await managementRpc(gateway, 'tools/call', { name: 'get_gateway_team', arguments: {} }, { email: MEMBER });
  const current = read.body.result.structuredContent.result;
  const change = await managementRpc(gateway, 'tools/call', { name: 'save_gateway_team', arguments: {
    expectedRevision: current.revision, members: [...current.members, { email: NEW_PERSON, sourceIds: [] }],
  } }, { email: MEMBER });
  assert.equal(change.body.result.structuredContent.ok, true, JSON.stringify(change.body));
  // Moving the seat edits only the group, and the next request reads it.
  const after = await gateway.view();
  assert.deepEqual(after.teams, [operations]);
  const baseline = gateway.provider.requests.length;
  const moved = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: after.revision, members: after.members, teams: [{ ...operations, memberEmails: [NEW_PERSON] }],
  } });
  assert.equal(moved.status, 200, await moved.clone().text());
  assert.equal(gateway.provider.requests.slice(baseline).filter(({ method, pathname }) => method === 'PUT' && pathname.includes('/policies/')).length, 0);
  assert.equal(await status(MEMBER), 401);
  assert.equal(await status(NEW_PERSON), 200);
}));

test('Gateway Management accepts only Access groups this gateway created for its teams', () => fixture(async (gateway) => {
  const { source, application, portalApplication } = await installManagementSource(gateway);
  const status = async (email) => (await managementRpc(gateway, 'tools/call', { name: 'get_gateway_status', arguments: {} }, { email })).response.status;
  const policies = () => [application, portalApplication].map((app) => gateway.provider.state.policies.get(app.id)[0]);
  gateway.provider.groups.set('foreign-group', { id: 'foreign-group', account_id: ACCOUNT_ID, name: 'Finance',
    include: [{ email: { email: MEMBER } }], exclude: [], require: [] });
  for (const entry of policies()) entry.include.push({ group: { id: 'foreign-group' } });
  assert.equal(await status(ADMIN), 401);
  assert.equal(await status(MEMBER), 401);
  for (const entry of policies()) entry.include = entry.include.filter((rule) => !rule.group);
  assert.equal(await status(ADMIN), 200);
  const view = await gateway.view();
  const saved = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: view.revision, members: view.members,
    teams: [{ id: FINANCE_TEAM, name: 'Finance', memberEmails: [MEMBER], sourceIds: [source.id] }],
  } });
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal(await status(MEMBER), 200);
  // The group keeps its recorded id but no longer carries the stable name.
  const owned = [...gateway.provider.groups.values()].find((group) => group.name.endsWith(FINANCE_TEAM));
  owned.name = 'Finance';
  assert.equal(await status(MEMBER), 401);
  assert.equal(await status(ADMIN), 401);
}));

test('removing a connector that a team grants keeps the team and its Access group', async () => fixture(async (gateway) => {
  const before = await gateway.view();
  const sourceId = installedSourceId(before);
  const team = { id: FINANCE_TEAM, name: 'Finance', memberEmails: [NEW_PERSON], sourceIds: [sourceId] };
  const created = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: before.revision, members: before.members, teams: [team],
  } });
  assert.equal(created.status, 200, await created.clone().text());
  const groupId = [...gateway.provider.groups.values()][0].id;
  assert.ok(ruleGroups(sourceAccessPolicy(gateway, sourceId)).includes(groupId));
  const removed = await removeSource(gateway, sourceId);
  assert.equal(removed.status, 200, await removed.clone().text());
  const after = await gateway.view();
  assert.deepEqual(after.teams, [{ ...team, sourceIds: [] }]);
  assert.equal(gateway.provider.groups.has(groupId), true);
  assert.ok(ruleGroups(policy(gateway, 'mcp_portal')).includes(groupId));
}));

test('full removal waits until no team holds an Access group', async () => fixture(async (gateway) => {
  const before = await gateway.view();
  const team = { id: FINANCE_TEAM, name: 'Finance', memberEmails: [NEW_PERSON], sourceIds: [installedSourceId(before)] };
  const created = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: before.revision, members: before.members, teams: [team],
  } });
  assert.equal(created.status, 200, await created.clone().text());
  const refused = await gateway.api('/api/teardown-actions', { method: 'POST', body: { schemaVersion: 1 }, currentTeardown: true });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { schemaVersion: 1, error: 'teardown_teams_present' });
  assert.equal((await gateway.currentTeardown()).prepared.status, 409);
  // Nothing was recorded, so the Team page can still delete the team and its group.
  const saved = await gateway.view();
  assert.equal(saved.editingEnabled, true);
  const deleted = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: saved.revision, members: saved.members, teams: [],
  } });
  assert.equal(deleted.status, 200, await deleted.clone().text());
  assert.equal(gateway.provider.groups.size, 0);
  const teardown = await gateway.currentTeardown(5);
  assert.equal(teardown.prepared.status, 200, await teardown.prepared.clone().text());
  assert.equal((await teardown.send('prove')).status, 200);
  const applied = await teardown.send('apply');
  assert.equal(applied.status, 200, await applied.clone().text());
}));

function installDashboardTarget(gateway) {
  const target = {
    applicationId: 'synthetic-dashboard-app', policyId: 'synthetic-dashboard-policy',
    policyName: 'Gateway administrators [synthetic-dashboard]', applicationName: 'Gateway management [synthetic-dashboard]',
    hostname: 'manage.example.com', aud: gateway.env.CF_ACCESS_AUD,
  };
  gateway.env.DASHBOARD_ACCESS_TARGET = async () => target;
  gateway.provider.state.apps.set(target.applicationId, {
    id: target.applicationId, type: 'self_hosted', name: target.applicationName,
    domain: target.hostname, aud: target.aud, allowed_idps: ['synthetic-idp'],
  });
  gateway.provider.state.policies.set(target.applicationId, [{
    id: target.policyId, name: target.policyName, decision: 'allow', precedence: 1,
    include: [ADMIN, OWNER].map(email => ({ email: { email } })), exclude: [], require: [],
  }]);
  return target;
}

test('dashboard grants admit a member, preserve source grants, and revoke an existing login after a restart', async () => fixture(async gateway => {
  const target = installDashboardTarget(gateway);
  let targetReads = 0;
  gateway.env.DASHBOARD_ACCESS_TARGET = async () => { targetReads += 1; return target; };
  const initial = await gateway.view();
  assert.equal(initial.dashboardAccessAvailable, true);
  assert.equal(targetReads, 1, 'the roster uses the same verified dashboard target as its plan');
  assert.equal((await gateway.api('/api/status', { email: MEMBER })).status, 401);
  const granted = initial.members.map(member => member.email === MEMBER ? { ...member, dashboardAccess: true } : member);
  const save = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: initial.revision, members: granted,
  } });
  assert.equal(save.status, 200, await save.clone().text());
  const headers = await gateway.headers(MEMBER);
  const request = () => new Request(`${MANAGEMENT_ORIGIN}/api/team`, { headers });
  gateway.reloadManagement();
  assert.equal((await worker.fetch(request(), gateway.env)).status, 200);
  const current = await gateway.view();
  assert.deepEqual(current.members.find(member => member.email === MEMBER)?.sourceIds,
    initial.members.find(member => member.email === MEMBER)?.sourceIds);
  assert.equal(current.members.find(member => member.email === MEMBER)?.dashboardAccess, true);
  // Older clients that omit the optional field preserve the existing dashboard grant.
  const legacy = await gateway.api('/api/team-actions', { method: 'POST', email: MEMBER, body: {
    schemaVersion: 1, expectedRevision: current.revision, members: current.members.map(({ email, sourceIds }) => ({ email, sourceIds })),
  } });
  assert.equal(legacy.status, 200, await legacy.clone().text());
  const beforeRevocation = await gateway.view();
  const revoked = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: beforeRevocation.revision,
    members: beforeRevocation.members.map(member => member.email === MEMBER ? { ...member, dashboardAccess: false } : member),
  } });
  assert.equal(revoked.status, 200, await revoked.clone().text());
  assert.equal((await worker.fetch(request(), gateway.env)).status, 401);
  const afterRevocation = await gateway.view();
  assert.equal(afterRevocation.pendingAction?.status, 'succeeded');
  assert.equal(afterRevocation.members.find(member => member.email === MEMBER)?.dashboardAccess, false);
  assert.deepEqual(gateway.provider.state.policies.get(target.applicationId)[0].include,
    [ADMIN, OWNER].map(email => ({ email: { email } })));
  assert.equal((await gateway.api('/api/status')).status, 200);
}));

test('service identities cannot grant dashboard access or remove a dashboard administrator', async () => fixture(async gateway => {
  installDashboardTarget(gateway);
  gateway.env.ANKKA_SERVICE_CLIENT_ID = SERVICE_CLIENT;
  const initial = await gateway.view();
  const members = initial.members.map(member => member.email === MEMBER ? { ...member, dashboardAccess: true } : member);
  const request = { schemaVersion: 1, expectedRevision: initial.revision, members };
  const baseline = gateway.provider.requests.length;
  const denied = await gateway.serviceApi('/api/team-actions', { method: 'POST', body: request });
  assert.equal(denied.status, 400, await denied.clone().text());
  assertNoMutation(gateway.provider, baseline);
  assert.equal((await gateway.api('/api/team-actions', { method: 'POST', body: request })).status, 200);
  const next = await gateway.view();
  const removal = await gateway.serviceApi('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: next.revision, members: next.members.filter(member => member.email !== MEMBER),
  } });
  assert.equal(removal.status, 400);
}));

test('dashboard access fails closed on live policy drift, missing credential, or a forged identity', async () => fixture(async gateway => {
  const target = installDashboardTarget(gateway);
  const initial = await gateway.view();
  assert.equal((await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: initial.revision,
    members: initial.members.map(member => member.email === MEMBER ? { ...member, dashboardAccess: true } : member),
  } })).status, 200);
  assert.equal((await gateway.api('/api/status', { email: MEMBER, extraHeaders: { 'cf-access-authenticated-user-email': NEW_PERSON } })).status, 401);
  const policies = gateway.provider.state.policies.get(target.applicationId);
  policies[0].include = [{ email: { email: ADMIN } }, { email: { email: OWNER } }];
  assert.equal((await gateway.api('/api/status', { email: MEMBER })).status, 401);
  delete gateway.env.ANKKA_MANAGEMENT_TOKEN;
  assert.equal((await gateway.api('/api/status', { email: MEMBER })).status, 401);
  assert.equal((await gateway.api('/api/status')).status, 200);
}));

test('dashboard access follows login methods changed after install, but not a changed application', async () => fixture(async gateway => {
  const target = installDashboardTarget(gateway);
  const initial = await gateway.view();
  assert.equal((await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: initial.revision,
    members: initial.members.map(member => member.email === MEMBER ? { ...member, dashboardAccess: true } : member),
  } })).status, 200);
  const { allowed_idps: installed, ...application } = gateway.provider.state.apps.get(target.applicationId);
  const live = (change) => gateway.provider.state.apps.set(target.applicationId, { ...application, ...change });
  // Added, replaced, every provider in the account, and the same choice left unset.
  for (const change of [{ allowed_idps: [...installed, 'added-idp'] }, { allowed_idps: ['added-idp'] }, { allowed_idps: [] }, {}]) {
    live(change);
    const view = await gateway.view();
    assert.equal(view.members.find(member => member.email === MEMBER)?.dashboardAccess, true, JSON.stringify(change));
    assert.equal((await gateway.api('/api/status', { email: MEMBER })).status, 200);
    assert.equal((await gateway.api('/api/status', { email: NEW_PERSON })).status, 401, 'a login method admits nobody by itself');
  }
  for (const change of [{ aud: 'foreign-audience' }, { name: 'Foreign' }, { domain: 'foreign.example.com' }, { type: 'saas' }]) {
    live({ allowed_idps: installed, ...change });
    assert.equal((await gateway.api('/api/status', { email: MEMBER })).status, 401, JSON.stringify(change));
    const refused = await gateway.api('/api/team');
    assert.equal(refused.status, 503);
    assert.equal((await refused.json()).reason, 'team_dashboard_policy_unavailable');
  }
}));

for (const installFirst of [true, false]) {
  test(`dashboard administrators can use consent paths without gaining management MCP tools (source first: ${installFirst})`, () => fixture(async gateway => {
    installDashboardTarget(gateway);
    if (installFirst) await installManagementSource(gateway);
    const initial = await gateway.view();
    const save = await gateway.api('/api/team-actions', { method: 'POST', body: {
      schemaVersion: 1, expectedRevision: initial.revision,
      members: initial.members.map(member => member.email === MEMBER ? { ...member, dashboardAccess: true } : member),
    } });
    assert.equal(save.status, 200, await save.clone().text());
    if (!installFirst) await installManagementSource(gateway);
    const view = await gateway.view();
    assert.equal(view.members.find(member => member.email === MEMBER)?.dashboardAccess, true);
    const application = [...gateway.provider.state.apps.values()].find(item => item.domain === 'manage.example.com/api/mcp');
    assert.ok(gateway.provider.state.policies.get(application.id)[0].include.some(rule => rule.email?.email === MEMBER));
    const consent = new Request(`${MANAGEMENT_ORIGIN}/__ankka/operation`, { headers: await gateway.headers(MEMBER, MANAGEMENT_AUDIENCE) });
    assert.equal(await verifyAccess(consent, gateway.env), MEMBER);
    assert.equal((await managementRpc(gateway, 'tools/list', {}, { email: MEMBER })).response.status, 401);
    const revoke = await gateway.api('/api/team-actions', { method: 'POST', body: {
      schemaVersion: 1, expectedRevision: view.revision,
      members: view.members.map(member => member.email === MEMBER ? { ...member, dashboardAccess: false } : member),
    } });
    assert.equal(revoke.status, 200, await revoke.clone().text());
    assert.equal(await verifyAccess(consent, gateway.env), false);
  }));
}

for (const committed of [false, true]) {
  test(`dashboard policy changes resume exactly after a lost response (committed: ${committed})`, () => fixture(async gateway => {
    const target = installDashboardTarget(gateway);
    const initial = await gateway.view();
    const body = { schemaVersion: 1, expectedRevision: initial.revision,
      members: initial.members.map(member => member.email === MEMBER ? { ...member, dashboardAccess: true } : member) };
    gateway.provider.hook(({ record, state }) => {
      if (record.method !== 'PUT' || !record.pathname.endsWith(`/policies/${target.policyId}`)) return undefined;
      if (committed) state.policies.set(target.applicationId, [{ id: target.policyId, ...record.body }]);
      return envelope(null, 503);
    });
    assert.equal((await gateway.api('/api/team-actions', { method: 'POST', body })).status, 409);
    assert.equal((await gateway.api('/api/status', { email: MEMBER })).status, 401, 'an unfinished grant does not authorize');
    gateway.reloadManagement();
    gateway.provider.hook(undefined);
    const recovery = await gateway.view();
    assert.deepEqual(recovery.proposedMembers, body.members);
    const resumed = await gateway.api('/api/team-actions', { method: 'POST', body });
    assert.equal(resumed.status, 200, await resumed.clone().text());
    assert.equal((await gateway.api('/api/status', { email: MEMBER })).status, 200);
  }));
}

test('source-only managers cannot remove dashboard administrators through MCP', () => fixture(async gateway => {
  installDashboardTarget(gateway);
  await installManagementSource(gateway);
  const initial = await gateway.view();
  const members = initial.members.map(member => member.email === MEMBER
    ? { ...member, sourceIds: [...member.sourceIds, MANAGEMENT_ID] } : member);
  members.push({ email: NEW_PERSON, sourceIds: [], dashboardAccess: true });
  const saved = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: initial.revision, members,
  } });
  assert.equal(saved.status, 200, await saved.clone().text());
  const current = await gateway.view();
  const baseline = gateway.provider.requests.length;
  const removal = await managementRpc(gateway, 'tools/call', { name: 'save_gateway_team', arguments: {
    expectedRevision: current.revision,
    members: current.members.filter(member => member.email !== NEW_PERSON).map(({ email, sourceIds }) => ({ email, sourceIds })),
  } }, { email: MEMBER });
  assert.equal(removal.body.result.isError, true);
  assert.equal(removal.body.result.structuredContent.error.code, 'team_access_admin_required');
  assertNoMutation(gateway.provider, baseline);
  assert.equal((await gateway.api('/api/status', { email: NEW_PERSON })).status, 200);
}));

test('dashboard fields are strictly typed and deployment administrators cannot be demoted', () => fixture(async gateway => {
  installDashboardTarget(gateway);
  const initial = await gateway.view();
  const baseline = gateway.provider.requests.length;
  for (const [email, dashboardAccess] of [[ADMIN, false], [MEMBER, 'true'], [MEMBER, null]]) {
    const denied = await gateway.api('/api/team-actions', { method: 'POST', body: {
      schemaVersion: 1, expectedRevision: initial.revision,
      members: initial.members.map(member => member.email === email ? { ...member, dashboardAccess } : member),
    } });
    assert.equal(denied.status, 400);
  }
  assertNoMutation(gateway.provider, baseline);
}));


test('tool metadata preserves routing, other sources, authority and supports reset by an older client', async () => fixture(async (gateway) => {
  const installed = await installAdditionalSource(gateway);
  const revision = gateway.managementStorage.snapshot(SOURCES_KEY).revision;
  const ownership = canonicalJson(gateway.managementStorage.snapshot(CONTROL_KEY).sourceOwnership);
  const otherMappings = structuredClone(gateway.provider.state.portal.servers.filter((entry) => entry.server_id !== installed.serverId));
  const metadata = [{ name: 'company_lookup', alias: 'catalog_lookup', description: 'Find a company by its exact identifier.' }];
  const write = (rev, overrides) => putInstalledTools(gateway, installed.source.id, rev, ['company_lookup'], {
    body: { schemaVersion: 1, revision: rev, enabledTools: ['company_lookup'], toolMetadata: overrides },
  });
  const response = await write(revision, metadata);
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(portalMapping(gateway, installed.serverId).updated_tools, [{ ...metadata[0], enabled: true }]);
  assert.deepEqual(gateway.provider.state.portal.servers.filter((entry) => entry.server_id !== installed.serverId), otherMappings);
  assert.equal(canonicalJson(gateway.managementStorage.snapshot(CONTROL_KEY).sourceOwnership), ownership);
  const catalogue = await (await gateway.api(installedToolsPath(installed.source.id))).json();
  assert.deepEqual(catalogue.toolMetadata, metadata);
  assert.deepEqual(catalogue.enabledTools, ['company_lookup']);
  assert.equal(catalogue.pendingToolMetadata, null);
  assert.ok(gateway.managementStorage.snapshot(TEAM_KEY).minimumRuntimeRelease);
  const same = await putInstalledTools(gateway, installed.source.id, revision + 1, ['company_lookup']);
  assert.equal(same.status, 200, await same.clone().text());
  assert.equal((await same.json()).revision, revision + 1, 'legacy client preserves metadata');
  const reset = await write(revision + 1, []);
  assert.equal(reset.status, 200, await reset.clone().text());
  assert.deepEqual(portalMapping(gateway, installed.serverId).updated_tools, [{ name: 'company_lookup', enabled: true }]);
  assert.equal(gateway.managementStorage.snapshot(SOURCES_KEY).sources.find((source) => source.id === installed.source.id).toolMetadata, undefined);
}));

test('a 500-tool edit matches aliases and Company descriptions by exact name in allowlist order', async () => fixture(async (gateway) => {
  const { serverId, source } = await installAdditionalSource(gateway, { company: 'Example' });
  const server = gateway.provider.state.servers.get(serverId);
  const enabledTools = ['company_lookup', ...manyTools(499).map(({ name }) => name)];
  server.tools = enabledTools.map((name) => ({ name, description: `Read ${name}` })).reverse();
  server.updated_tools = [
    { name: 'tool_001', description: 'First provider override' },
    { name: 'tool_001', description: 'Repeated provider override' },
  ];
  const toolMetadata = enabledTools.map((name, index) => ({ name, alias: `lookup_${index}` }));
  toolMetadata[0].description = 'Operator override';
  const revision = gateway.managementStorage.snapshot(SOURCES_KEY).revision;
  const before = gateway.provider.requests.length;
  const saved = await putInstalledTools(gateway, source.id, revision, enabledTools, {
    body: { schemaVersion: 1, revision, enabledTools, toolMetadata: toolMetadata.toReversed() },
  });
  assert.equal(saved.status, 200, await saved.clone().text());
  const serverReads = gateway.provider.requests.slice(before).filter((request) =>
    request.method === 'GET' && request.pathname === `${SERVERS_PATH}/${serverId}`);
  assert.equal(serverReads.length, 1, 'the catalogue and full descriptions come from the same read');
  assert.deepEqual(portalMapping(gateway, serverId).updated_tools, toolMetadata.map(({ name, alias, description }) => ({
    name, alias, enabled: true,
    description: `Company: "Example".\n\n${description ?? (name === 'tool_001' ? 'First provider override' : `Read ${name}`)}`,
  })));
}));

test('Portal verification rejects changed overrides before either a Team read or a tool edit', async () => fixture(async (gateway) => {
  const { source, serverId } = await installAdditionalSource(gateway);
  const enabledTools = ['company_lookup'];
  const revision = gateway.managementStorage.snapshot(SOURCES_KEY).revision;
  const entry = { name: 'company_lookup', alias: 'lookup', description: 'Find a company.\nUse its\tidentifier.' };
  const saved = await putInstalledTools(gateway, source.id, revision, enabledTools, {
    body: { schemaVersion: 1, revision, enabledTools, toolMetadata: [entry] },
  });
  assert.equal(saved.status, 200, await saved.clone().text());
  const mapping = portalMapping(gateway, serverId);
  for (const change of [{ alias: 'another_lookup' }, { description: 'Changed.' }, { alias: null }]) {
    mapping.updated_tools = [{ ...entry, ...change, enabled: true }];
    const baseline = gateway.provider.requests.length;
    const response = await gateway.api('/api/team');
    assert.equal(response.status, 503);
    assert.equal((await response.json()).reason, 'team_portal_changed');
    await refused(await putInstalledTools(gateway, source.id, revision + 1, enabledTools, {
      body: { schemaVersion: 1, revision: revision + 1, enabledTools, toolMetadata: [] },
    }), 409, 'source_portal_drift');
    assertNoMutation(gateway.provider, baseline);
  }
}));

test('tool metadata rejects invalid values, disabled original-name collisions and Code Mode collisions before writes', async () => fixture(async (gateway) => {
  const installed = await installAdditionalSource(gateway);
  gateway.provider.state.servers.get(installed.serverId).tools.push({ name: 'company_export', inputSchema: { type: 'object' } });
  const revision = gateway.managementStorage.snapshot(SOURCES_KEY).revision;
  for (const metadata of [null, [{ name: 'missing', alias: 'lookup' }], [{ name: 'company_lookup' }],
    [{ name: 'company_lookup', alias: '*' }], [{ name: 'company_lookup', alias: 'a'.repeat(41) }],
    [{ name: 'company_lookup', alias: 'company_export' }], [{ name: 'company_lookup', alias: 'company-export' }],
    [{ name: 'company_lookup', description: 'x'.repeat(2001) }], [{ name: 'company_lookup', description: '' }],
    [{ name: 'company_lookup', description: 'hidden\u0000character' }], [{ name: 'company_lookup', description: 'delete\u007fcharacter' }],
    [{ name: 'company_lookup', alias: 'lookup', enabled: true }],
    [{ name: 'company_lookup', alias: 'lookup' }, { name: 'company_lookup', alias: 'lookup_again' }],
  ]) {
    const before = gateway.provider.requests.length;
    await refused(await putInstalledTools(gateway, installed.source.id, revision, ['company_lookup'], {
      body: { schemaVersion: 1, revision, enabledTools: ['company_lookup'], toolMetadata: metadata },
    }), 400, 'source_tool_metadata_invalid');
    assertNoMutation(gateway.provider, before);
    assert.equal(gateway.managementStorage.snapshot(SOURCE_TOOL_EDIT_KEY) ?? null, null);
  }
}));

test('tool metadata resumes a lost write with Cloudflare response fields and keeps pending metadata immutable', async () => fixture(async (gateway) => {
  const installed = await installAdditionalSource(gateway);
  const revision = gateway.managementStorage.snapshot(SOURCES_KEY).revision;
  const toolMetadata = [{ name: 'company_lookup', alias: 'catalog_lookup', description: 'Look up a company.' }];
  const update = (metadata = toolMetadata) => putInstalledTools(gateway, installed.source.id, revision, ['company_lookup'], {
    body: { schemaVersion: 1, revision, enabledTools: ['company_lookup'], toolMetadata: metadata },
  });
  gateway.provider.hook(({ record, state }) => {
    if (record.method !== 'PUT' || !record.pathname.includes('/mcp/portals/')) return undefined;
    state.portal = { id: state.portal.id, ...record.body, servers: record.body.servers.map((mapping) => ({
      ...mapping, server_id: mapping.id, updated_tools: mapping.updated_tools.map(({ name, enabled, alias, description }) => ({
        name, enabled, portal_alias: alias ?? null, portal_description: description ?? null, server_alias: null, server_description: null,
        portal_enabled: enabled,
      })),
    })) };
    throw new Error('lost portal response');
  });
  await refused(await update(), 409, 'source_tools_recovery_required');
  const catalogue = await (await gateway.api(installedToolsPath(installed.source.id))).json();
  assert.deepEqual(catalogue.pendingToolMetadata, toolMetadata);
  await refused(await update([]), 409, 'source_tools_pending');
  gateway.provider.hook(undefined);
  const before = gateway.provider.requests.length;
  const resumed = await update();
  assert.equal(resumed.status, 200, await resumed.clone().text());
  assertNoMutation(gateway.provider, before);
  assert.equal(gateway.managementStorage.snapshot(SOURCE_TOOL_EDIT_KEY), null);
  assert.deepEqual((await (await gateway.api(installedToolsPath(installed.source.id))).json()).toolMetadata, toolMetadata);
}));

function putCompany(gateway, source, company, label = source.label) {
  return gateway.api(labelPath(source.id), { method: 'PUT', body: {
    schemaVersion: 1, revision: gateway.managementStorage.snapshot(SOURCES_KEY).revision, label, company,
  } });
}

test('Company is optional, bounded and part of the authorized source identity', async () => fixture(async (gateway) => {
  const installed = await installAdditionalSource(gateway);
  const source = installed.source;
  const originalHash = await managedSourceHash(source);
  assert.notEqual(await managedSourceHash({ ...source, company: 'Company B' }), originalHash);
  for (const company of [null, 42, ' padded', 'trailing ', 'two\nlines', 'x'.repeat(81)]) {
    const before = gateway.provider.requests.length;
    await refused(await putCompany(gateway, source, company), 400, 'source_label_invalid');
    assertNoMutation(gateway.provider, before);
    assert.equal(parseSourceSave({ schemaVersion: 1, revision: 1, source: {
      label: 'Search Console', url: NEW_SOURCE_URL, authMode: 'none', enabledTools: ['company_lookup'], company,
    } }), null);
  }
  const saved = await putCompany(gateway, source, 'B');
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal((await saved.json()).sources.find((entry) => entry.id === source.id).company, 'B');
  assert.ok(safeManagementSources(gateway.managementStorage.snapshot(SOURCES_KEY)));
}));

test('Company on installation reaches discovery names and preserves full upstream tool text', async () => fixture(async (gateway) => {
  const description = `Read Google organic clicks.\n${'Synthetic schema guidance. '.repeat(150)} `;
  gateway.provider.hook(({ record, state }) => {
    if (record.method === 'GET' && record.pathname.includes('/mcp/servers/')) {
      const server = state.servers.get(record.pathname.split('/').at(-1));
      if (server?.hostname === NEW_SOURCE_URL) server.tools[0].description = description;
    }
  });
  const installed = await installAdditionalSource(gateway, { label: 'Google Search Console', company: 'Company B' });
  const server = gateway.provider.state.servers.get(installed.serverId);
  assert.equal(server.name, 'Company B · Google Search Console');
  assert.deepEqual(portalMapping(gateway, server.id).updated_tools, [{ name: 'company_lookup', enabled: true,
    description: `Company: "Company B".\n\n${description}` }]);
  const publicSource = (await (await gateway.api('/api/sources')).json()).sources.find((entry) => entry.id === installed.source.id);
  assert.equal(publicSource.company, 'Company B');
  assert.equal(Object.hasOwn(publicSource, 'companyDescriptions'), false);
  assert.equal(Object.hasOwn(publicSource, 'toolMetadata'), false);
  assert.equal(server.tools[0].description, description);
  assert.equal((await removeSource(gateway, installed.source.id)).status, 200);
}));

test('Company edits preserve aliases, permissions, other companies and description reset semantics', async () => fixture(async (gateway) => {
  const a = await installAdditionalSource(gateway, { label: 'Google Search Console', company: 'Company A' });
  const b = await installAdditionalSource(gateway, { label: 'Google Search Console', url: 'https://catalog.example.net/mcp-b' });
  const server = gateway.provider.state.servers.get(b.serverId);
  server.tools[0].description = 'Clicks and impressions from Google Search Console.';
  const authority = canonicalJson(gateway.managementStorage.snapshot(CONTROL_KEY));
  const team = canonicalJson(gateway.managementStorage.snapshot(TEAM_KEY));
  const aMapping = canonicalJson(portalMapping(gateway, a.serverId));
  let saved = await putCompany(gateway, b.source, 'Company B');
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal(server.name, 'Company B · Google Search Console');
  assert.equal(gateway.provider.state.servers.get(a.serverId).name, 'Company A · Google Search Console');
  const teamView = await gateway.view();
  assert.equal(teamView.sources.find((source) => source.id === a.source.id).label, 'Company A · Google Search Console');
  assert.equal(teamView.sources.find((source) => source.id === b.source.id).label, 'Company B · Google Search Console');
  const tool = () => portalMapping(gateway, b.serverId).updated_tools[0];
  assert.equal(tool().description, 'Company: "Company B".\n\nClicks and impressions from Google Search Console.');
  assert.equal(canonicalJson(gateway.managementStorage.snapshot(CONTROL_KEY)), authority);
  assert.equal(canonicalJson(gateway.managementStorage.snapshot(TEAM_KEY)), team);
  const metadata = [{ name: 'company_lookup', alias: 'organic_clicks', description: 'Read organic clicks; no revenue attribution.' }];
  const revision = () => gateway.managementStorage.snapshot(SOURCES_KEY).revision;
  saved = await gateway.api(installedToolsPath(b.source.id), { method: 'PUT', body: {
    schemaVersion: 1, revision: revision(), enabledTools: ['company_lookup'], toolMetadata: metadata,
  } });
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal(tool().alias, 'organic_clicks');
  assert.equal(tool().description, 'Company: "Company B".\n\nRead organic clicks; no revenue attribution.');
  // A legacy rename omits Company and preserves it.
  saved = await putLabel(gateway, b.source.id, revision(), 'Organic search');
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal(server.name, 'Company B · Organic search');
  saved = await putCompany(gateway, b.source, '', 'Organic search');
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal(server.name, 'Organic search');
  assert.deepEqual(tool(), { ...metadata[0], enabled: true });
  const source = gateway.managementStorage.snapshot(SOURCES_KEY).sources.find((entry) => entry.id === b.source.id);
  assert.equal(Object.hasOwn(source, 'company'), false);
  assert.equal(Object.hasOwn(source, 'companyDescriptions'), false);
  assert.equal(canonicalJson(portalMapping(gateway, a.serverId)), aMapping);
  assert.equal((await removeSource(gateway, b.source.id)).status, 200);
}));

for (const interrupted of ['server', 'portal']) test(`Company resumes after a lost ${interrupted} response using its saved descriptions`, async () => fixture(async (gateway) => {
  const installed = await installAdditionalSource(gateway);
  const server = gateway.provider.state.servers.get(installed.serverId);
  server.tools[0].description = 'Original upstream description.';
  const revision = gateway.managementStorage.snapshot(SOURCES_KEY).revision;
  let lost = false;
  gateway.provider.hook(({ record, state }) => {
    if (lost || record.method !== 'PUT') return;
    if (interrupted === 'server' && record.pathname.endsWith(`/servers/${server.id}`)) {
      server.name = record.body.name;
    } else if (interrupted === 'portal' && record.pathname.includes('/mcp/portals/')) {
      state.portal = { ...state.portal, ...record.body };
    } else return;
    lost = true;
    return envelope(null, 503);
  });
  await refused(await putCompany(gateway, installed.source, 'Company B'), 409, 'source_label_recovery_required');
  assert.equal(lost, true);
  assert.equal(gateway.managementStorage.snapshot(SOURCES_KEY).revision, revision);
  assert.equal(gateway.managementStorage.snapshot(SOURCE_LABEL_EDIT_KEY).company, 'Company B');
  await refused(await putCompany(gateway, installed.source, 'Company C'), 409, 'source_label_pending');
  server.tools[0].description = 'New upstream text during retry.';
  const writes = gateway.provider.requests.filter((record) => record.method === 'PUT' && record.pathname.includes(`/mcp/${interrupted === 'server' ? 'servers' : 'portals'}/`)).length;
  const resumed = await putCompany(gateway, installed.source, 'Company B');
  assert.equal(resumed.status, 200, await resumed.clone().text());
  assert.equal(gateway.managementStorage.snapshot(SOURCE_LABEL_EDIT_KEY), null);
  assert.equal(portalMapping(gateway, server.id).updated_tools[0].description, 'Company: "Company B".\n\nOriginal upstream description.');
  assert.equal(gateway.provider.requests.filter((record) => record.method === 'PUT' && record.pathname.includes(`/mcp/${interrupted === 'server' ? 'servers' : 'portals'}/`)).length, writes);
}));

test('Company on the original receipt-owned source preserves teardown and tool selection', async () => fixture(async (gateway) => {
  await gateway.view();
  const source = gateway.managementStorage.snapshot(SOURCES_KEY).sources[0];
  const saved = await putCompany(gateway, source, 'Company A');
  assert.equal(saved.status, 200, await saved.clone().text());
  const tools = await putInstalledTools(gateway, source.id, (await saved.json()).revision, [source.enabledTools[0]]);
  assert.equal(tools.status, 200, await tools.clone().text());
  const serverId = gateway.managementStorage.snapshot(CONTROL_KEY).sourceOwnership.find((entry) => entry.sourceId === source.id).resources[0].provider.id;
  for (const tool of gateway.provider.state.servers.get(serverId).tools) tool.description = 'Renewed upstream text.';
  const approved = await approveCatalogue(gateway, source.id, await (await gateway.api(installedToolsPath(source.id))).json());
  assert.equal(approved.status, 200, await approved.clone().text());
  assert.deepEqual(portalMapping(gateway, serverId).updated_tools, [
    { name: source.enabledTools[0], enabled: true, description: 'Company: "Company A".\n\nRenewed upstream text.' }]);
  assert.equal((await gateway.currentTeardown(5)).prepared.status, 200);
}));

function approveCatalogue(gateway, sourceId, { revision, enabledTools, review }) {
  return gateway.api(installedToolsPath(sourceId), { method: 'PUT', body: {
    schemaVersion: 1, revision, enabledTools, catalogueDigest: review.digest,
  } });
}

const portalWrites = (gateway) => gateway.provider.requests.filter((record) =>
  record.method === 'PUT' && record.pathname.includes('/mcp/portals/')).length;

test('approving changed upstream descriptions renews a Company source without changing its tools or assignments', () => fixture(async (gateway) => {
  const { source, serverId } = await installAdditionalSource(gateway, { company: 'Company B' });
  const server = gateway.provider.state.servers.get(serverId);
  const read = async () => (await gateway.api(installedToolsPath(source.id))).json();
  const approve = async () => {
    const response = await approveCatalogue(gateway, source.id, await read());
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const enabledTools = ['company_customers', 'company_lookup', 'company_orders'];
  server.tools = enabledTools.map((name) => ({ name, description: `First ${name}.` }));
  const { revision } = gateway.managementStorage.snapshot(SOURCES_KEY);
  const selected = await putInstalledTools(gateway, source.id, revision, enabledTools, { body: { schemaVersion: 1, revision, enabledTools,
    toolMetadata: [{ name: 'company_lookup', alias: 'find_company', description: 'Operator text.' }] } });
  assert.equal(selected.status, 200, await selected.clone().text());
  await approve();
  const others = canonicalJson(gateway.provider.state.portal.servers.filter((entry) => entry.server_id !== serverId));
  const kept = () => canonicalJson([CONTROL_KEY, TEAM_KEY].map((key) => gateway.managementStorage.snapshot(key)));
  const authority = kept();
  const expected = (version) => [
    { name: 'company_customers', enabled: true, description: `Company: "Company B".\n\n${version} company_customers.` },
    { name: 'company_lookup', enabled: true, alias: 'find_company', description: 'Company: "Company B".\n\nOperator text.' },
    { name: 'company_orders', enabled: true, description: `Company: "Company B".\n\n${version} company_orders.` },
  ];
  assert.deepEqual(portalMapping(gateway, serverId).updated_tools, expected('First'));
  for (const version of ['Second', 'Third']) {
    for (const tool of server.tools) tool.description = `${version} ${tool.name}.`;
    const changed = await read();
    assert.deepEqual(changed.review.changes.map(({ name, fields }) => [name, fields]), enabledTools.map((name) => [name, ['description']]));
    const writes = portalWrites(gateway);
    assert.equal((await approve()).revision, changed.revision + 1);
    assert.equal(portalWrites(gateway), writes + 1);
    assert.deepEqual(portalMapping(gateway, serverId).updated_tools, expected(version));
    const saved = await read();
    assert.deepEqual([saved.review.changes, saved.enabledTools, saved.pendingTools], [[], enabledTools, null]);
  }
  assert.equal(kept(), authority);
  assert.equal(canonicalJson(gateway.provider.state.portal.servers.filter((entry) => entry.server_id !== serverId)), others);
  // The saved text is already current, so another approval has nothing to write.
  const before = gateway.provider.requests.length;
  const current = await read();
  assert.equal((await approve()).revision, current.revision);
  assertNoMutation(gateway.provider, before);
  // An earlier release could mark a change as reviewed and keep serving the old text.
  const stale = structuredClone(gateway.managementStorage.snapshot(SOURCES_KEY));
  stale.sources.find((entry) => entry.id === source.id).companyDescriptions[0].description = 'Second company_customers.';
  await gateway.managementStorage.put(SOURCES_KEY, stale);
  portalMapping(gateway, serverId).updated_tools = expected('Third').with(0, expected('Second')[0]);
  assert.deepEqual((await read()).review.changes, []);
  await approve();
  assert.deepEqual(portalMapping(gateway, serverId).updated_tools, expected('Third'));
}));

test('approving changed descriptions of a Company source keeps the approval and text of a tool the upstream removed', () => fixture(async (gateway) => {
  const { source, serverId } = await installAdditionalSource(gateway, { company: 'Company B' });
  const server = gateway.provider.state.servers.get(serverId);
  const read = async () => (await gateway.api(installedToolsPath(source.id))).json();
  const enabledTools = ['company_lookup', 'company_orders'];
  server.tools = enabledTools.map((name) => ({ name, description: `First ${name}.` }));
  const { revision } = gateway.managementStorage.snapshot(SOURCES_KEY);
  assert.equal((await putInstalledTools(gateway, source.id, revision, enabledTools)).status, 200);
  serveSyncedPortalCatalogue(gateway);
  server.tools = [{ name: 'company_lookup', description: 'Second company_lookup.' }];
  // Cloudflare drops the override of a tool its catalogue no longer has.
  portalMapping(gateway, serverId).updated_tools.pop();
  const approved = await approveCatalogue(gateway, source.id, await read());
  assert.equal(approved.status, 200, await approved.clone().text());
  assert.deepEqual(portalMapping(gateway, serverId).updated_tools, [
    { name: 'company_lookup', enabled: true, description: 'Company: "Company B".\n\nSecond company_lookup.' }]);
  const saved = gateway.managementStorage.snapshot(SOURCES_KEY).sources.find((entry) => entry.id === source.id);
  assert.deepEqual(saved.enabledTools, enabledTools);
  assert.deepEqual(saved.companyDescriptions, [
    { name: 'company_lookup', description: 'Second company_lookup.' }, { name: 'company_orders', description: 'First company_orders.' }]);
  // With every tool gone there is no text to renew: the review alone is saved.
  server.tools = [];
  portalMapping(gateway, serverId).updated_tools = [];
  const before = gateway.provider.requests.length;
  assert.equal((await approveCatalogue(gateway, source.id, await read())).status, 200);
  assertNoMutation(gateway.provider, before);
  assert.deepEqual(gateway.managementStorage.snapshot(SOURCES_KEY).sources.find((entry) => entry.id === source.id), saved);
}));

test('an interrupted description renewal resumes its saved text and leaves a newer upstream text to review', () => fixture(async (gateway) => {
  const { source, serverId } = await installAdditionalSource(gateway, { company: 'Company B' });
  const server = gateway.provider.state.servers.get(serverId);
  const read = async () => (await gateway.api(installedToolsPath(source.id))).json();
  const approve = async () => approveCatalogue(gateway, source.id, await read());
  const description = () => portalMapping(gateway, serverId).updated_tools[0].description;
  assert.equal((await approve()).status, 200);
  server.tools[0].description = 'Second text.';
  gateway.provider.hook(({ record, state }) => {
    if (record.method !== 'PUT' || !record.pathname.includes('/mcp/portals/')) return undefined;
    state.portal = { ...state.portal, ...record.body };
    throw new Error('lost portal response');
  });
  await refused(await approve(), 409, 'source_tools_recovery_required');
  gateway.provider.hook(undefined);
  server.tools[0].description = 'Third text.';
  const pending = await read();
  assert.deepEqual(pending.pendingTools, ['company_lookup']);
  const writes = portalWrites(gateway);
  const resumed = await approveCatalogue(gateway, source.id, pending);
  assert.equal(resumed.status, 200, await resumed.clone().text());
  assert.equal(portalWrites(gateway), writes, 'the accepted write is not repeated');
  assert.equal(gateway.managementStorage.snapshot(SOURCE_TOOL_EDIT_KEY), null);
  assert.equal(description(), 'Company: "Company B".\n\nSecond text.');
  assert.deepEqual((await read()).review.changes.map(({ name, fields }) => [name, fields]), [['company_lookup', ['description']]]);
  assert.equal((await approve()).status, 200);
  assert.equal(description(), 'Company: "Company B".\n\nThird text.');
  assert.deepEqual((await read()).review.changes, []);
}));

for (const shared of [true, false]) test(`approving Gateway Management takes descriptions from the installed release, not Cloudflare's older copy (shared: ${shared})`, () => fixture(async (gateway) => {
  const enabledTools = ['get_gateway_status', 'get_gateway_team'];
  const { server } = await installManagementSource(gateway, enabledTools, null, shared);
  const source = gateway.managementStorage.snapshot(SOURCES_KEY).sources.find((entry) => entry.id === MANAGEMENT_ID);
  for (const tool of server.tools) tool.description = 'Text of an earlier release.';
  assert.equal((await putCompany(gateway, source, 'Company B')).status, 200);
  // With individual sign-in, Cloudflare never holds a connection it can sync.
  if (!shared) server.authentication_status = 'required';
  const catalogue = await (await gateway.api(installedToolsPath(MANAGEMENT_ID))).json();
  const approved = await approveCatalogue(gateway, MANAGEMENT_ID, catalogue);
  assert.equal(approved.status, 200, await approved.clone().text());
  const released = new Map((await managementRpc(gateway, 'tools/list', {})).body.result.tools.map((tool) => [tool.name, tool.description]));
  assert.deepEqual(portalMapping(gateway, server.id).updated_tools, enabledTools.map((name) => ({
    name, enabled: true, description: `Company: "Company B".\n\n${released.get(name)}`,
  })));
}));

const connectionPath = (sourceId) => `/api/sources/${sourceId}/connection`;

// Cloudflare embeds its current server catalogue in Portal reads. Its stored
// overrides can shrink when an upstream stops offering an approved tool.
function syncedPortalResponse(record, state) {
  if (record.method === 'GET' && record.pathname.endsWith(`/mcp/portals/${state.portal.id}`)) {
    return envelope({ ...state.portal, servers: state.portal.servers.map((mapping) => ({
      ...state.servers.get(mapping.server_id), ...mapping,
    })) });
  }
}

function serveSyncedPortalCatalogue(gateway) {
  gateway.provider.hook(({ record, state }) => {
    if (record.method === 'POST' && record.pathname.endsWith('/sync')) return envelope({ status: 'ready' });
    return syncedPortalResponse(record, state);
  });
}

test('catalogue removals and outages do not block Team or connection checks or change approvals', async () => fixture(async (gateway) => {
  const installed = await installAdditionalSource(gateway);
  const server = gateway.provider.state.servers.get(installed.serverId);
  server.tools = [{ name: 'company_lookup_v2' }];
  portalMapping(gateway, installed.serverId).updated_tools = [];
  serveSyncedPortalCatalogue(gateway);
  const approved = gateway.managementStorage.snapshot(SOURCES_KEY);
  const ownership = gateway.managementStorage.snapshot(CONTROL_KEY);
  const portal = structuredClone(gateway.provider.state.portal);
  for (const status of ['ready', 'stale', 'error']) {
    server.status = status;
    const baseline = gateway.provider.requests.length;
    await gateway.view();
    assertNoMutation(gateway.provider, baseline);
    assert.ok(gateway.provider.requests.slice(baseline).every(r => !r.pathname.includes('/mcp/servers')));
  }
  const result = await (await gateway.api(connectionPath(installed.source.id), { method: 'POST' })).json();
  assert.equal(result.state, 'connected', JSON.stringify(result));
  const saved = await gateway.api('/api/team-actions', { method: 'POST', body: changedRequest(await gateway.view()) });
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal((await saved.json()).action.status, 'succeeded');
  gateway.reloadManagement();
  assert.ok((await gateway.view()).members.some(member => member.email === NEW_PERSON));
  assert.deepEqual(gateway.managementStorage.snapshot(SOURCES_KEY), approved);
  assert.deepEqual(gateway.managementStorage.snapshot(CONTROL_KEY), ownership);
  assert.deepEqual(gateway.provider.state.portal, portal);
}));

for (const stale of [false, true]) test(`adding a source preserves a smaller approved mapping on another server (stale: ${stale})`, () => fixture(async (gateway) => {
  await gateway.view();
  const original = gateway.managementStorage.snapshot(SOURCES_KEY).sources[0];
  const server = gateway.provider.state.server;
  const mapping = portalMapping(gateway, server.id);
  const omitted = mapping.updated_tools.pop();
  if (stale) {
    server.authentication_status = 'stale';
    server.tools = server.tools.filter(tool => tool.name !== omitted.name);
  }
  serveSyncedPortalCatalogue(gateway);
  const installed = await installAdditionalSource(gateway);
  assert.deepEqual(portalMapping(gateway, server.id), mapping);
  assert.deepEqual(portalMapping(gateway, installed.serverId).updated_tools, [{ name: 'company_lookup', enabled: true }]);
  assert.deepEqual(gateway.managementStorage.snapshot(SOURCES_KEY).sources.find(source => source.id === original.id), original);
}));

for (const drift of ['changed alias', 'extra tool', 'partial new selection']) {
  test(`adding a source refuses Portal drift despite a smaller unrelated mapping: ${drift}`, () => signInFixture(async (gateway) => {
    const installed = await installSignInSource(gateway, { enabledTools: ['records_export', 'records_search'] });
    const offered = drift === 'partial new selection' ? [{ name: 'records_export' }] : REAL_TOOLS;
    connectSignInSource(gateway, installed.serverId, offered, { error: null });
    const mapping = portalMapping(gateway, gateway.provider.state.server.id);
    mapping.updated_tools.pop();
    if (drift === 'changed alias') mapping.updated_tools[0].alias = 'unexpected_alias';
    if (drift === 'extra tool') mapping.updated_tools.push({ name: 'unapproved_tool', enabled: true });
    if (drift === 'partial new selection') gateway.provider.state.portal.servers.push({
      server_id: installed.serverId, default_disabled: true, on_behalf: false,
      updated_tools: [{ name: 'records_export', enabled: true }],
    });
    serveSyncedPortalCatalogue(gateway);
    const baseline = gateway.provider.requests.length;
    await refused(await resumeInstallation(gateway, installed), 409, 'portal_drift');
    assertNoMutation(gateway.provider, baseline);
  }));
}

for (const removeAll of [false, true]) test(`catalogue removals are omitted from later Portal writes without enabling replacements or forgetting approval (all: ${removeAll})`, async () => fixture(async (gateway) => {
  await gateway.view();
  const original = gateway.managementStorage.snapshot(SOURCES_KEY).sources[0];
  const owner = gateway.managementStorage.snapshot(CONTROL_KEY).sourceOwnership.find(entry => entry.sourceId === original.id);
  const serverId = owner.resources[0].provider.id;
  const server = gateway.provider.state.servers.get(serverId);
  const removed = removeAll ? original.enabledTools : [original.enabledTools[0]];
  server.tools = [...server.tools.filter(tool => !removed.includes(tool.name)), { name: 'replacement_tool' }];
  portalMapping(gateway, serverId).updated_tools = portalMapping(gateway, serverId).updated_tools.filter(tool => !removed.includes(tool.name));
  serveSyncedPortalCatalogue(gateway);
  assert.equal((await verifyToken(gateway)).status, 'verified');
  const installed = await installAdditionalSource(gateway);
  const anotherServer = gateway.provider.state.servers.get(installed.serverId);
  anotherServer.tools.push({ name: 'company_update' });
  const revision = gateway.managementStorage.snapshot(SOURCES_KEY).revision;
  const saved = await putInstalledTools(gateway, installed.source.id, revision, ['company_lookup', 'company_update']);
  assert.equal(saved.status, 200, await saved.clone().text());
  const labelled = await putCompany(gateway, installed.source, 'Company B');
  assert.equal(labelled.status, 200, await labelled.clone().text());
  assert.equal((await removeSource(gateway, installed.source.id)).status, 200);
  for (const company of ['Company A', '']) {
    const renamed = await putCompany(gateway, original, company);
    assert.equal(renamed.status, 200, await renamed.clone().text());
  }
  assert.deepEqual(gateway.managementStorage.snapshot(SOURCES_KEY).sources.find(source => source.id === original.id), original);
  for (const tool of portalMapping(gateway, serverId).updated_tools) {
    assert.equal(removed.includes(tool.name), false);
    assert.notEqual(tool.name, 'replacement_tool');
  }
  assert.equal((await gateway.currentTeardown(5)).prepared.status, 200);
}));

test('catalogue omissions cannot hide extra tools, altered metadata, routing or source ownership from Team', async () => fixture(async (gateway) => {
  const installed = await installAdditionalSource(gateway);
  const original = structuredClone(gateway.provider.state.portal);
  const mutations = [
    mapping => { mapping.updated_tools = [{ name: 'new_unapproved_tool', enabled: true }]; },
    mapping => { mapping.updated_tools[0].alias = 'unexpected_alias'; },
    mapping => { mapping.updated_tools[0].description = 'Unexpected description.'; },
    mapping => { mapping.default_disabled = false; },
    mapping => { mapping.on_behalf = !mapping.on_behalf; },
    mapping => { mapping.server_id = 'unexpected-server'; },
    mapping => { mapping.updated_prompts = [{ name: 'unexpected_prompt', enabled: true }]; },
  ];
  for (const mutate of mutations) {
    gateway.provider.state.portal = structuredClone(original);
    mutate(portalMapping(gateway, installed.serverId));
    const baseline = gateway.provider.requests.length;
    const response = await gateway.api('/api/team');
    assert.equal(response.status, 503, await response.clone().text());
    assert.equal((await response.json()).reason, 'team_portal_changed');
    assertNoMutation(gateway.provider, baseline);
  }
}));

test('Portal writes require a ready complete catalogue to explain missing approvals and do not undo manual disables', async () => fixture(async (gateway) => {
  const installed = await installAdditionalSource(gateway);
  const server = gateway.provider.state.servers.get(installed.serverId);
  portalMapping(gateway, installed.serverId).updated_tools = [];
  const originalTools = structuredClone(server.tools);
  serveSyncedPortalCatalogue(gateway);
  for (const change of [
    { status: 'ready', tools: originalTools }, // Still offered: manually disabled, not removed upstream.
    { status: 'stale', tools: [] },
    { status: 'error', tools: [] },
    { status: 'ready', tools: null },
    { status: 'ready', tools: [{ name: 'duplicate' }, { name: 'duplicate' }] },
    { status: 'ready', tools: [], error_details: { status_code: 503 } },
    { status: 'ready', tools: [], authentication_status: 'stale' },
  ]) {
    delete server.error_details;
    delete server.authentication_status;
    Object.assign(server, change);
    const baseline = gateway.provider.requests.length;
    assert.equal((await verifyToken(gateway)).portals, 'drift', JSON.stringify(change));
    assert.ok(gateway.provider.requests.slice(baseline).every(r => r.method !== 'PUT' || !r.pathname.includes('/mcp/portals/')));
    assert.deepEqual(portalMapping(gateway, installed.serverId).updated_tools, []);
  }
}));

test('installed connections remain checkable with a draft or another installation paused for sign-in or tools', () => signInFixture(async (gateway) => {
  const installed = await installAdditionalSource(gateway);
  const draft = await saveSignInDraft(gateway);
  const check = async () => {
    gateway.provider.hook(({ record }) => {
      if (record.pathname === `${SERVERS_PATH}/${installed.serverId}/sync`) return envelope({ status: 'ready' });
    });
    const before = canonicalJson([gateway.managementStorage.snapshot(SOURCES_KEY), gateway.managementStorage.snapshot(CONTROL_KEY),
      gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY), gateway.managementStorage.snapshot(TEAM_KEY), gateway.provider.state.portal]);
    const baseline = gateway.provider.requests.length;
    const response = await gateway.api(connectionPath(installed.source.id), { method: 'POST' });
    assert.equal(response.status, 200, await response.clone().text());
    const result = await response.json();
    assert.equal(result.state, 'connected', JSON.stringify(result));
    assert.deepEqual(gateway.provider.requests.slice(baseline).filter(r => r.method !== 'GET').map(r => [r.method, r.pathname]),
      [['POST', `${SERVERS_PATH}/${installed.serverId}/sync`]]);
    assert.equal(canonicalJson([gateway.managementStorage.snapshot(SOURCES_KEY), gateway.managementStorage.snapshot(CONTROL_KEY),
      gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY), gateway.managementStorage.snapshot(TEAM_KEY), gateway.provider.state.portal]), before);
  };
  await check();
  await installSignInSource(gateway, { draft });
  const saved = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY);
  for (const failureCode of ['source_connection_required', 'source_sync_required', 'source_tools_mismatch', 'source_tools_required', 'source_tools_chosen']) {
    await gateway.managementStorage.put(SOURCE_ACTIONS_KEY, { ...saved, actions: saved.actions.map(action =>
      action.sourceId === draft.source.id ? { ...action, failureCode } : action) });
    await check();
  }
  // Retained installer consent that has not begun any provider write is safe too.
  await gateway.managementStorage.put(SOURCE_ACTIONS_KEY, { ...saved, actions: saved.actions.map(action =>
    action.sourceId === draft.source.id ? { ...action, status: 'authorization_required', resources: [], failureCode: null } : action) });
  await check();
  assert.equal((await gateway.api(connectionPath(draft.source.id), { method: 'POST' })).status, 409);
}));

test('connection checks still refuse active, uncertain or corrupt installation writes and Portal drift', () => signInFixture(async (gateway) => {
  const installed = await installAdditionalSource(gateway);
  const paused = await installSignInSource(gateway);
  const saved = gateway.managementStorage.snapshot(SOURCE_ACTIONS_KEY);
  for (const changes of [
    { status: 'applying' },
    { status: 'failed' },
    { portalUpdate: { phase: 'send_armed', desiredHash: `sha256:${'a'.repeat(64)}` } },
    { resources: paused.action.resources.slice(0, -1), pending: {
      kind: paused.action.resources.at(-1).kind, phase: 'send_armed', provider: null,
    } },
    { failureCode: 'source_action_recovery_required' },
    { sourceId: installed.source.id },
    { status: 'corrupt' },
  ]) {
    await gateway.managementStorage.put(SOURCE_ACTIONS_KEY, { ...saved, actions: saved.actions.map(action =>
      action.sourceId === paused.source.id ? { ...action, ...changes } : action) });
    const baseline = gateway.provider.requests.length;
    const result = await (await gateway.api(connectionPath(installed.source.id), { method: 'POST' })).json();
    assert.equal(result.state, 'unknown', JSON.stringify(changes));
    assert.equal(result.reason, 'lifecycle_pending');
    assertNoMutation(gateway.provider, baseline);
  }
  await gateway.managementStorage.put(SOURCE_ACTIONS_KEY, saved);
  portalMapping(gateway, installed.serverId).default_disabled = false;
  const baseline = gateway.provider.requests.length;
  const result = await (await gateway.api(connectionPath(installed.source.id), { method: 'POST' })).json();
  assert.equal(result.reason, 'configuration_changed');
  assertNoMutation(gateway.provider, baseline);
}));

test('source connection checks use a fresh Cloudflare result, redact errors and preserve grants', () => fixture(async (gateway) => {
  const installed = await installAdditionalSource(gateway);
  const sourceId = installed.source.id;
  const before = canonicalJson([gateway.managementStorage.snapshot(SOURCES_KEY), gateway.managementStorage.snapshot(CONTROL_KEY),
    gateway.managementStorage.snapshot(TEAM_KEY), gateway.provider.state.portal]);
  const cases = [
    [{ status: 'ready' }, 'connected', null],
    [{ status: 'error', error: 'synthetic-private-provider-error', error_details: { status_code: 401, cause: 'synthetic-private-detail' } }, 'authorization_required', null],
    [{ status: 'error', error_details: { status_code: 403 } }, 'forbidden', null],
    [{ status: 'error', error_details: { status_code: 503 } }, 'unavailable', null],
    [{ status: 'waiting' }, 'unknown', 'check_pending'],
    [{}, 'unknown', 'check_pending'],
  ];
  for (const [result, expected, reason] of cases) {
    const baseline = gateway.provider.requests.length;
    gateway.provider.hook(({ record }) => {
      if (record.pathname === `${SERVERS_PATH}/${installed.serverId}/sync`) return envelope(result);
    });
    const response = await gateway.api(connectionPath(sourceId), { method: 'POST' });
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json();
    assert.equal(body.state, expected, JSON.stringify(body));
    assert.equal(body.reason, reason);
    assert.equal(body.sourceId, sourceId);
    assert.equal(body.checkedAt === null, expected === 'unknown');
    assert.equal(body.reconnectUrl, undefined, 'public sources cannot offer an OAuth reconnect');
    assert.equal(JSON.stringify(body).includes('synthetic-private'), false);
    assert.deepEqual(gateway.provider.requests.slice(baseline).filter(r => r.method !== 'GET').map(r => [r.method, r.pathname]),
      [['POST', `${SERVERS_PATH}/${installed.serverId}/sync`]]);
    assert.equal(canonicalJson([gateway.managementStorage.snapshot(SOURCES_KEY), gateway.managementStorage.snapshot(CONTROL_KEY),
      gateway.managementStorage.snapshot(TEAM_KEY), gateway.provider.state.portal]), before);
  }
}));

test('source connection checks distinguish management failure from upstream authentication and refuse drift', () => fixture(async (gateway) => {
  const installed = await installAdditionalSource(gateway);
  const path = connectionPath(installed.source.id);
  const baseline = gateway.provider.requests.length;
  const token = gateway.env.ANKKA_MANAGEMENT_TOKEN;
  delete gateway.env.ANKKA_MANAGEMENT_TOKEN;
  assert.equal((await (await gateway.api(path, { method: 'POST' })).json()).reason, 'management_credential_required');
  gateway.env.ANKKA_MANAGEMENT_TOKEN = token;
  const server = gateway.provider.state.servers.get(installed.serverId);
  const originalHostname = server.hostname;
  server.hostname = 'https://foreign.example.com/mcp';
  assert.equal((await (await gateway.api(path, { method: 'POST' })).json()).reason, 'configuration_changed');
  server.hostname = originalHostname;
  const mapping = portalMapping(gateway, installed.serverId);
  mapping.default_disabled = false;
  assert.equal((await (await gateway.api(path, { method: 'POST' })).json()).reason, 'configuration_changed');
  mapping.default_disabled = true;
  assertNoMutation(gateway.provider, baseline);
  for (const status of [401, 503]) {
    gateway.provider.hook(({ record }) => {
      if (record.pathname === `${SERVERS_PATH}/${installed.serverId}/sync`) return envelope(null, status);
    });
    const body = await (await gateway.api(path, { method: 'POST' })).json();
    assert.equal(body.state, 'unknown');
    assert.equal(body.reason, status === 401 ? 'management_credential_required' : 'check_failed');
  }
}));

test('a sync Cloudflare refuses reports the failure it recorded on the server, never an older Ready flag', () => fixture(async (gateway) => {
  const installed = await installAdditionalSource(gateway);
  const server = gateway.provider.state.servers.get(installed.serverId);
  const syncPath = `${SERVERS_PATH}/${installed.serverId}/sync`;
  gateway.provider.hook(({ record }) => {
    if (record.pathname === syncPath) return envelope(null, 400);
  });
  const check = async () => {
    const baseline = gateway.provider.requests.length;
    const body = await (await gateway.api(connectionPath(installed.source.id), { method: 'POST' })).json();
    assert.deepEqual(gateway.provider.requests.slice(baseline).filter(r => r.method !== 'GET').map(r => [r.method, r.pathname]),
      [['POST', syncPath]]);
    assert.equal(JSON.stringify(body).includes('synthetic-private'), false);
    return body;
  };
  // An expired shared sign-in as Cloudflare records it: the sync call fails
  // while authentication_status still reports no problem.
  const ready = { status: server.status, error: server.error, error_details: server.error_details };
  for (const [recorded, expected] of [
    [{ status: 'error', error: 'synthetic-private-provider-error',
      error_details: { status_code: 401, retryable: true, is_upstream: true, cause: 'synthetic-private-detail' } }, 'authorization_required'],
    [{ status: 'error', error_details: { status_code: 403 } }, 'forbidden'],
    [{ status: 'error', error_details: { status_code: 503 } }, 'unavailable'],
  ]) {
    Object.assign(server, { error: undefined, error_details: undefined }, recorded);
    const body = await check();
    assert.equal(body.state, expected, JSON.stringify(body));
    assert.equal(body.reason, null);
    assert.ok(Number.isFinite(Date.parse(body.checkedAt)));
  }
  for (const recorded of [ready, { status: 'ready', error_details: { status_code: 401 } }, { status: 'waiting' }]) {
    Object.assign(server, { error: undefined, error_details: undefined }, recorded);
    const body = await check();
    assert.equal(body.state, 'unknown', JSON.stringify(recorded));
    assert.equal(body.reason, 'check_failed');
    assert.equal(body.checkedAt, null);
  }
  // A record that no longer matches this gateway's configuration proves nothing either.
  Object.assign(server, { status: 'error', error_details: { status_code: 401 } });
  let reads = 0;
  gateway.provider.hook(({ record }) => {
    if (record.pathname === syncPath) return envelope(null, 400);
    if (record.method === 'GET' && record.pathname === `${SERVERS_PATH}/${installed.serverId}` && (reads += 1) === 2) {
      return envelope({ ...server, hostname: 'https://foreign.example.com/mcp' });
    }
  });
  assert.equal((await check()).reason, 'check_failed');
  assert.equal(reads, 2);
}));

test('Gateway Management runs the same connection check as the dashboard', () => fixture(async (gateway) => {
  await installManagementSource(gateway);
  const installed = await installAdditionalSource(gateway);
  const server = gateway.provider.state.servers.get(installed.serverId);
  const listed = (await managementRpc(gateway, 'tools/list', {})).body.result.tools.find((tool) => tool.name === 'check_mcp_source_connection');
  assert.deepEqual(listed.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
  const call = async (sourceId = installed.source.id) => (await managementRpc(gateway, 'tools/call',
    { name: 'check_mcp_source_connection', arguments: { sourceId } })).body.result;
  const before = canonicalJson([gateway.managementStorage.snapshot(SOURCES_KEY), gateway.managementStorage.snapshot(TEAM_KEY), gateway.provider.state.portal]);
  gateway.provider.hook(({ record }) => {
    if (record.pathname === `${SERVERS_PATH}/${installed.serverId}/sync`) return envelope({ status: 'ready' });
  });
  const connected = (await call()).structuredContent.result;
  assert.equal(connected.state, 'connected', JSON.stringify(connected));
  assert.equal(connected.sourceId, installed.source.id);
  assert.deepEqual(connected, await (await gateway.api(connectionPath(installed.source.id), { method: 'POST' })).json()
    .then((dashboard) => ({ ...dashboard, checkedAt: connected.checkedAt })));
  gateway.provider.hook(({ record }) => {
    if (record.pathname === `${SERVERS_PATH}/${installed.serverId}/sync`) return envelope(null, 400);
  });
  Object.assign(server, { status: 'error', error: 'synthetic-private-provider-error', error_details: { status_code: 401 } });
  const expired = await call();
  assert.equal(expired.structuredContent.result.state, 'authorization_required');
  assert.equal(JSON.stringify(expired).includes('synthetic-private'), false);
  assert.equal(canonicalJson([gateway.managementStorage.snapshot(SOURCES_KEY), gateway.managementStorage.snapshot(TEAM_KEY), gateway.provider.state.portal]), before);
  assert.equal((await call('source-0000000000000000')).structuredContent.ok, false);
}));

test('a Portal read that says where each tool is switched on is not drift unless it contradicts the approval', () => fixture(async (gateway) => {
  const installed = await installAdditionalSource(gateway);
  const mapping = portalMapping(gateway, installed.serverId);
  const approved = mapping.updated_tools;
  assert.equal(approved.length > 0, true);
  gateway.provider.hook(({ record }) => {
    if (record.pathname === `${SERVERS_PATH}/${installed.serverId}/sync`) return envelope({ status: 'ready' });
  });
  const check = async (extra) => {
    mapping.updated_tools = approved.map((tool) => ({ ...tool, ...extra }));
    return (await gateway.api(connectionPath(installed.source.id), { method: 'POST' })).json();
  };
  for (const extra of [{ portal_enabled: true }, { portal_enabled: true, server_enabled: true }, { portal_enabled: true, server_enabled: false }]) {
    const body = await check(extra);
    assert.equal(body.state, 'connected', JSON.stringify([extra, body]));
  }
  const baseline = gateway.provider.requests.length;
  for (const extra of [{ portal_enabled: false }, { portal_enabled: null }, { server_enabled: 'true' }, { tenant_enabled: true }]) {
    const body = await check(extra);
    assert.equal(body.reason, 'configuration_changed', JSON.stringify([extra, body]));
  }
  assertNoMutation(gateway.provider, baseline);
}));

test('source connection checks require the administrator and same origin and do not claim per-user health', () => fixture(async (gateway) => {
  const installed = await installAdditionalSource(gateway);
  const path = connectionPath(installed.source.id);
  let baseline = gateway.provider.requests.length;
  assert.equal((await gateway.api(path)).status, 405);
  assert.equal((await gateway.api(path, { method: 'POST', email: MEMBER })).status, 401);
  assert.equal((await gateway.api(path, { method: 'POST', extraHeaders: { origin: 'https://foreign.example.com' } })).status, 403);
  assertNoMutation(gateway.provider, baseline);
  const { source } = await installManagementSource(gateway, ['get_gateway_status']);
  baseline = gateway.provider.requests.length;
  const result = await (await gateway.api(connectionPath(source.id), { method: 'POST' })).json();
  assert.equal(result.state, 'user_managed');
  assert.equal(result.checkedAt, null);
  assertNoMutation(gateway.provider, baseline);
}));

test('source connection checks expose expired operator OAuth through the strict dashboard contract', () => signInFixture(async (gateway) => {
  const installed = await installSignInSource(gateway, { enabledTools: ['records_search'] });
  connectSignInSource(gateway, installed.serverId);
  const resumed = await resumeInstallation(gateway, installed);
  assert.equal(resumed.status, 200, await resumed.clone().text());
  let syncs = 0;
  gateway.provider.hook(({ record }) => {
    if (record.pathname === `${SERVERS_PATH}/${installed.serverId}/sync`) {
      syncs += 1;
      return envelope({ status: 'error', error_details: { status_code: 401, cause: 'synthetic-invalid-token' } });
    }
  });
  await dashboardClient(gateway, async dashboard => {
    const result = await dashboard.checkSourceConnection(installed.source.id);
    assert.equal(result.state, 'authorization_required');
    assert.ok(result.checkedAt);
    assert.equal(result.reconnectUrl,
      `https://dash.cloudflare.com/${ACCOUNT_ID}/one/access-controls/ai-controls/mcp-server/edit/${installed.serverId}`);
    assert.equal((await dashboard.getSources()).sources.find(source => source.id === installed.source.id).status, 'installed');
  });
  assert.equal(syncs, 1);
  gateway.provider.state.servers.get(installed.serverId).authentication_status = 'stale';
  const stale = await (await gateway.api(connectionPath(installed.source.id), { method: 'POST' })).json();
  assert.equal(stale.state, 'authorization_required');
  assert.equal(stale.reconnectUrl,
    `https://dash.cloudflare.com/${ACCOUNT_ID}/one/access-controls/ai-controls/mcp-server/edit/${installed.serverId}`);
  assert.equal(syncs, 1, 'known expired administrative authorization does not start another sync');
}));

async function until(condition, message) {
  const deadline = Date.now() + 5_000;
  while (!condition() && Date.now() < deadline) await nextTurn();
  assert.ok(condition(), message);
}

async function idle(turns = 100) {
  for (let turn = 0; turn < turns; turn += 1) await nextTurn();
}

// Holds every connection-check sync until the test releases that server.
function holdSyncs(gateway) {
  const gates = new Map();
  const gate = (serverId) => {
    if (!gates.has(serverId)) gates.set(serverId, Promise.withResolvers());
    return gates.get(serverId);
  };
  const syncs = { started: [], active: 0, peak: 0, release: (serverId) => gate(serverId).resolve() };
  gateway.provider.hook(async ({ record }) => {
    if (record.method !== 'POST' || !record.pathname.endsWith('/sync')) return undefined;
    const serverId = record.pathname.split('/').at(-2);
    syncs.started.push(serverId);
    syncs.active += 1;
    syncs.peak = Math.max(syncs.peak, syncs.active);
    await gate(serverId).promise;
    syncs.active -= 1;
    return envelope({ status: 'ready' });
  });
  return syncs;
}

function startCheck(gateway, sourceId) {
  const check = { done: false };
  check.response = gateway.api(connectionPath(sourceId), { method: 'POST' }).then((response) => {
    check.done = true;
    return response;
  });
  return check;
}

async function checkResult(check) {
  const response = await check.response;
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

const arrivedChecks = (gateway, sourceId) => gateway.adminRequests.filter((request) => request === `POST /sources/${sourceId}/connection`).length;

test('independent connection checks overlap and each reports as soon as it finishes', () => fixture(async (gateway) => {
  const fast = await installAdditionalSource(gateway);
  const slow = await installAdditionalSource(gateway, { label: 'Second source', url: 'https://catalog.example.net/mcp-b' });
  const syncs = holdSyncs(gateway);
  // The slow check is sent first, so a serial queue would hold the fast one behind it.
  const slowCheck = startCheck(gateway, slow.source.id);
  await until(() => syncs.started.length === 1, 'the slow check reaches Cloudflare');
  const fastCheck = startCheck(gateway, fast.source.id);
  await until(() => syncs.started.length === 2, 'both upstream checks are in flight at once');
  syncs.release(fast.serverId);
  assert.equal((await checkResult(fastCheck)).state, 'connected');
  assert.equal(slowCheck.done, false, 'the slow connector is still pending');
  syncs.release(slow.serverId);
  assert.equal((await checkResult(slowCheck)).state, 'connected');
  assert.equal(syncs.peak, 2);
}));

test('connection checks overlap only up to the gateway limit', () => fixture(async (gateway) => {
  const first = await installAdditionalSource(gateway);
  const second = await installAdditionalSource(gateway, { label: 'Second source', url: 'https://catalog.example.net/mcp-b' });
  const syncs = holdSyncs(gateway);
  const checks = Array.from({ length: 10 }, (_, index) => startCheck(gateway, (index % 2 ? second : first).source.id));
  await until(() => arrivedChecks(gateway, first.source.id) === 5 && arrivedChecks(gateway, second.source.id) === 5,
    'every check reaches the gateway');
  await until(() => syncs.started.length === 8, 'eight checks start together');
  await idle();
  assert.equal(syncs.started.length, 8, 'the other two wait for a free slot');
  syncs.release(first.serverId);
  syncs.release(second.serverId);
  for (const check of checks) assert.equal((await checkResult(check)).state, 'connected');
  assert.equal(syncs.started.length, 10);
  assert.equal(syncs.peak, 8);
}));

test('a source removal waits for a running check and a later check rereads ownership before any sync', () => fixture(async (gateway) => {
  const installed = await installAdditionalSource(gateway);
  const syncs = holdSyncs(gateway);
  const running = startCheck(gateway, installed.source.id);
  await until(() => syncs.started.length === 1, 'the first check is syncing');
  const baseline = gateway.provider.requests.length;
  const removal = removeSource(gateway, installed.source.id);
  await until(() => gateway.adminRequests.includes('POST /source-removal'), 'the removal is queued');
  const later = startCheck(gateway, installed.source.id);
  await until(() => arrivedChecks(gateway, installed.source.id) === 2, 'the later check is queued behind the removal');
  await idle();
  assert.deepEqual(gateway.provider.requests.slice(baseline)
    .filter(({ method, pathname }) => method !== 'GET' || pathname.includes(installed.serverId)), [],
  'the removal reads or changes nothing while the check syncs');
  syncs.release(installed.serverId);
  assert.equal((await checkResult(running)).state, 'connected');
  const removed = await removal;
  assert.equal(removed.status, 200, await removed.clone().text());
  assert.equal(gateway.provider.state.servers.has(installed.serverId), false);
  await refused(await later.response, 404, 'source_not_found');
  assert.deepEqual(syncs.started, [installed.serverId], 'the removed source is never synced again');
}));

test('a check that waits out its deadline behind a mutation starts no provider work', () => fixture(async (gateway) => {
  const removed = await installAdditionalSource(gateway);
  const other = await installAdditionalSource(gateway, { label: 'Second source', url: 'https://catalog.example.net/mcp-b' });
  const syncs = holdSyncs(gateway);
  const timeout = AbortSignal.timeout;
  const deadlines = [];
  // The 20-second deadline of each check, made controllable.
  AbortSignal.timeout = (ms) => {
    if (ms !== 20_000) return timeout.call(AbortSignal, ms);
    const deadline = new AbortController();
    deadlines.push(deadline);
    return deadline.signal;
  };
  try {
    const running = startCheck(gateway, removed.source.id);
    await until(() => syncs.started.length === 1, 'the first check is syncing');
    const removal = removeSource(gateway, removed.source.id);
    await until(() => gateway.adminRequests.includes('POST /source-removal'), 'the removal is queued');
    const late = startCheck(gateway, other.source.id);
    await until(() => deadlines.length === 2, 'the late check is waiting');
    const baseline = gateway.provider.requests.length;
    deadlines[1].abort();
    syncs.release(removed.serverId);
    assert.equal((await checkResult(running)).state, 'connected');
    assert.equal((await removal).status, 200);
    const body = await checkResult(late);
    assert.equal(body.state, 'unknown');
    assert.equal(body.reason, 'check_failed');
    assert.equal(body.checkedAt, null);
    assert.equal(gateway.provider.requests.slice(baseline).some(({ pathname }) => pathname.includes(other.serverId)), false);
  } finally {
    AbortSignal.timeout = timeout;
  }
}));

test('new Gateway Management uses shared OAuth while Team policies retain the exact assignments', () => fixture(async gateway => {
  const { server, source, portalApplication } = await installManagementSource(gateway, ['get_gateway_status'], null, true);
  assert.equal(source.onBehalfOfUser, false);
  assert.equal(portalMapping(gateway, server.id).on_behalf, false);
  assert.equal((await managementRpc(gateway, 'tools/call', { name: 'get_gateway_status' })).body.result.structuredContent.ok, true);
  // A source assignment permits the Portal to use the operator connection, not
  // a personal token at the shared upstream endpoint.
  let team = await gateway.view();
  team.members.find(member => member.email === MEMBER).sourceIds.push(MANAGEMENT_ID);
  team.members.forEach(member => member.sourceIds.sort());
  const assigned = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: team.revision, members: team.members,
  } });
  assert.equal(assigned.status, 200, await assigned.clone().text());
  assert.ok(gateway.provider.state.policies.get(portalApplication.id)[0].include.some(rule => rule.email?.email === MEMBER));
  assert.equal((await managementRpc(gateway, 'tools/call', { name: 'get_gateway_status' }, { email: MEMBER })).response.status, 401);
  team = await gateway.view();
  team.members.forEach(member => { member.sourceIds = member.sourceIds.filter(id => id !== MANAGEMENT_ID); });
  assert.equal((await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: team.revision, members: team.members,
  } })).status, 200);
  assert.equal(gateway.provider.state.policies.get(portalApplication.id)[0].include.some(rule => rule.email), false);
  // Revoking a Portal member does not revoke the operator's upstream credential.
  assert.equal((await managementRpc(gateway, 'tools/call', { name: 'get_gateway_status' })).body.result.structuredContent.ok, true);
  for (const options of [{ email: MEMBER }, { audience: gateway.env.CF_ACCESS_AUD }]) {
    assert.equal((await managementRpc(gateway, 'tools/call', { name: 'get_gateway_status' }, options)).response.status, 401);
  }
  assert.equal((await managementRpc(gateway, 'tools/call', { name: 'save_gateway_team', arguments: { expectedRevision: team.revision, members: [] } })).body.error.code, -32602);
}));

test('shared Gateway Management cannot use the operator identity to grant or revoke dashboard access', () => fixture(async gateway => {
  installDashboardTarget(gateway);
  await installManagementSource(gateway, ['get_gateway_team', 'save_gateway_team'], null, true);
  let team = await gateway.view();
  const members = [...team.members, { email: NEW_PERSON, sourceIds: [], dashboardAccess: true }];
  const baseline = gateway.provider.requests.length;
  const grant = await managementRpc(gateway, 'tools/call', { name: 'save_gateway_team', arguments: {
    expectedRevision: team.revision, members,
  } });
  assert.equal(grant.response.status, 200, JSON.stringify(grant.body));
  assert.ok(grant.body.result, JSON.stringify(grant.body));
  assert.equal(grant.body.result.structuredContent.error.code, 'team_access_admin_required');
  assertNoMutation(gateway.provider, baseline);
  assert.equal((await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: team.revision, members,
  } })).status, 200);
  team = await gateway.view();
  const revoke = await managementRpc(gateway, 'tools/call', { name: 'save_gateway_team', arguments: {
    expectedRevision: team.revision, members: team.members.filter(member => member.email !== NEW_PERSON),
  } });
  assert.equal(revoke.body.result.structuredContent.error.code, 'team_access_admin_required');
  const ordinary = await managementRpc(gateway, 'tools/call', { name: 'save_gateway_team', arguments: {
    expectedRevision: team.revision,
    members: team.members.map(member => member.email === MEMBER ? { ...member, sourceIds: [MANAGEMENT_ID] } : member),
  } });
  assert.equal(ordinary.body.result.structuredContent.ok, true, JSON.stringify(ordinary.body));
}));

const MANAGEMENT_SERVICE_KEY = 'ankka-mcp-gateway/management-service-connection/v1';
const TOKEN_SWITCH_KEY = 'ankka-mcp-gateway/source-token-switch/v1';
const SERVICE_TOKENS = `/client/v4/accounts/${ACCOUNT_ID}/access/service_tokens`;
const MCP_SERVERS = `/client/v4/accounts/${ACCOUNT_ID}/access/ai-controls/mcp/servers`;
const MANAGEMENT_TOKEN_ID = '11111111-2222-4333-8444-555555555555';
const MANAGEMENT_CLIENT = `${'d'.repeat(32)}.access`;

/**
 * Cloudflare's side of Gateway Management's own service token: service tokens whose secret is
 * returned only by create and rotate, and a bearer record that connects on sync only with the
 * token's current secret. `secrets` lists every secret Cloudflare has issued.
 */
function managementServiceProvider(gateway, { listRefused = false } = {}) {
  const tokens = new Map();
  const credentials = new Map();
  const secrets = [];
  const issue = () => { secrets.push(`synthetic-management-secret-${secrets.length + 1}-${'x'.repeat(20)}`); return secrets.at(-1); };
  const visible = ({ secret: _secret, ...token }) => token;
  gateway.provider.hook(async ({ record, state }) => {
    if (record.pathname === SERVICE_TOKENS || record.pathname.startsWith(`${SERVICE_TOKENS}/`)) {
      if (listRefused) return envelope(null, 403);
      const [id, action] = record.pathname.slice(SERVICE_TOKENS.length + 1).split('/');
      if (record.pathname === SERVICE_TOKENS && record.method === 'GET') return envelope([...tokens.values()].map(visible));
      if (record.pathname === SERVICE_TOKENS && record.method === 'POST') {
        assert.deepEqual(Object.keys(record.body).sort(), ['duration', 'name']);
        assert.equal(record.body.duration, 'forever');
        const token = { id: MANAGEMENT_TOKEN_ID, name: record.body.name, client_id: MANAGEMENT_CLIENT, duration: 'forever', secret: issue() };
        tokens.set(token.id, token);
        return envelope({ ...visible(token), client_secret: token.secret });
      }
      const token = tokens.get(id);
      if (!token) return envelope(null, 404);
      if (action === 'rotate' && record.method === 'POST') {
        token.secret = issue();
        return envelope({ ...visible(token), client_secret: token.secret });
      }
      if (action === undefined && record.method === 'DELETE') { tokens.delete(id); return envelope({ id }); }
      return envelope(null, 400);
    }
    // The Team application's retarget: a full replacement that names every attached policy again.
    for (const base of [`/client/v4/zones/${ZONE_ID}/access/apps`, `/client/v4/accounts/${ACCOUNT_ID}/access/apps`]) {
      const appId = record.pathname.slice(base.length + 1);
      if (record.method !== 'PUT' || !record.pathname.startsWith(`${base}/`) || appId.includes('/') || !state.apps.has(appId)) continue;
      const { policies: linked = [], ...app } = record.body;
      assert.deepEqual(linked.map(({ id }) => id), state.policies.get(appId).map(({ id }) => id), 'a retarget names every policy again');
      state.apps.set(appId, { id: appId, ...structuredClone(app) });
      return envelope({ ...state.apps.get(appId), policies: structuredClone(state.policies.get(appId)) });
    }
    if (record.method === 'POST' && record.pathname === MCP_SERVERS && record.body.auth_type === 'bearer') {
      const { auth_credentials: credential, ...body } = record.body;
      state.servers.set(body.id, { ...body, status: 'waiting', tools: [] });
      credentials.set(body.id, credential);
      return envelope(state.servers.get(body.id));
    }
    if (!record.pathname.startsWith(`${MCP_SERVERS}/`)) return undefined;
    const sync = record.pathname.endsWith('/sync');
    const id = decodeURIComponent(record.pathname.slice(MCP_SERVERS.length + 1, sync ? -'/sync'.length : undefined));
    const server = state.servers.get(id);
    if (!server || server.auth_type !== 'bearer') return undefined;
    if (sync && record.method === 'POST') {
      const token = [...tokens.values()][0];
      const policies = [...state.policies.values()].flat();
      const admitted = token && policies.some((policy) => policy.decision === 'non_identity' &&
        policy.include.some((rule) => rule.service_token?.token_id === token.id));
      const working = admitted && credentials.get(id) === JSON.stringify({ headers: {
        'cf-access-client-id': token.client_id, 'cf-access-client-secret': token.secret } });
      Object.assign(server, working
        ? { status: 'ready', authentication_status: 'not_required', tools: [{ name: 'get_gateway_status' }], error: undefined, error_details: undefined }
        : { status: 'error', error: 'synthetic-private-detail', error_details: { status_code: 401 }, tools: [] });
      return envelope(server);
    }
    if (record.method === 'PUT' && Object.keys(record.body ?? {}).join() === 'auth_credentials') {
      credentials.set(id, record.body.auth_credentials);
      return envelope(server);
    }
    return undefined;
  });
  return { tokens, credentials, secrets };
}

const managementSwitch = (gateway, operation) => gateway.api('/api/sources').then((response) => response.json())
  .then(({ revision }) => gateway.api(`/api/sources/${MANAGEMENT_ID}/service-token`, { method: 'POST', body: { schemaVersion: 1, revision, operation } }));

async function serviceRpc(gateway, method, params, token = {}) {
  const response = await worker.fetch(new Request(`${MANAGEMENT_ORIGIN}/api/mcp`, {
    method: 'POST', headers: await gateway.serviceHeaders({ clientId: MANAGEMENT_CLIENT, aud: MANAGEMENT_AUDIENCE, ...token }),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }), gateway.env);
  return { response, body: response.headers.get('content-type')?.includes('json') ? await response.json() : null };
}

test('Gateway Management moves to its own service token without a sign-in, and the secret reaches only Cloudflare', () => fixture(async gateway => {
  const { server, application, portalApplication } = await installManagementSource(gateway, ['get_gateway_status'], null, true);
  const cloudflare = managementServiceProvider(gateway);
  // Before the switch no service token is admitted at all.
  assert.equal((await serviceRpc(gateway, 'tools/list', {})).response.status, 401);

  // Each request stays well inside a Worker invocation's 50 subrequests.
  let calls = gateway.provider.requests.length;
  const started = await managementSwitch(gateway, 'start');
  assert.equal(started.status, 200, await started.clone().text());
  assert.ok(gateway.provider.requests.length - calls <= 40, `start made ${gateway.provider.requests.length - calls} provider calls`);
  const startedBody = await started.text();
  const pending = JSON.parse(startedBody).tokenSwitch;
  assert.equal(pending.sourceId, MANAGEMENT_ID);
  assert.equal(pending.managed, true);
  assert.equal(pending.phase, 'credential');
  assert.equal(pending.reason, 'source_credential_settling');
  const tokenServerId = pending.credentialTarget.serverId;
  assert.notEqual(tokenServerId, server.id);
  assert.equal(cloudflare.secrets.length, 1);
  assert.equal(cloudflare.credentials.get(tokenServerId), JSON.stringify({ headers: {
    'cf-access-client-id': MANAGEMENT_CLIENT, 'cf-access-client-secret': cloudflare.secrets[0] } }));
  // Exactly that token is admitted, on the gateway's own management application only.
  const servicePolicies = gateway.provider.state.policies.get(application.id).filter((policy) => policy.decision === 'non_identity');
  assert.equal(servicePolicies.length, 1);
  assert.deepEqual(servicePolicies[0].include, [{ service_token: { token_id: MANAGEMENT_TOKEN_ID } }]);
  assert.equal(gateway.provider.state.policies.get(portalApplication.id).some((policy) => policy.decision === 'non_identity'), false);
  // Saved state and the answer name the token, never its secret.
  const record = gateway.managementStorage.snapshot(MANAGEMENT_SERVICE_KEY);
  assert.deepEqual({ ...record, writtenAt: null }, { schemaVersion: 1, actorEmail: ADMIN, tokenId: MANAGEMENT_TOKEN_ID,
    clientId: MANAGEMENT_CLIENT, policyId: servicePolicies[0].id, writtenAt: null });
  for (const text of [startedBody, canonicalJson(record), canonicalJson(gateway.managementStorage.snapshot(TOKEN_SWITCH_KEY)),
    canonicalJson(gateway.managementStorage.snapshot(SOURCES_KEY))]) assert.equal(text.includes('synthetic-management-secret'), false);
  // Cloudflare can connect with the token before the Portal moves; nothing else can.
  assert.equal((await serviceRpc(gateway, 'tools/list', {})).response.status, 200);
  assert.equal((await serviceRpc(gateway, 'tools/list', {}, { clientId: SERVICE_CLIENT })).response.status, 401);
  assert.equal((await serviceRpc(gateway, 'tools/list', {}, { aud: gateway.env.CF_ACCESS_AUD })).response.status, 401);

  calls = gateway.provider.requests.length;
  const finished = await managementSwitch(gateway, 'continue');
  assert.equal(finished.status, 200, await finished.clone().text());
  assert.ok(gateway.provider.requests.length - calls <= 40, `continue made ${gateway.provider.requests.length - calls} provider calls`);
  const sources = await finished.json();
  assert.equal(sources.tokenSwitch, null);
  const installed = sources.sources.find((source) => source.id === MANAGEMENT_ID);
  assert.equal(installed.authMode, 'access_service_token');
  assert.equal(installed.onBehalfOfUser, false);
  assert.equal(gateway.provider.state.servers.has(server.id), false);
  assert.equal(portalMapping(gateway, tokenServerId).on_behalf, false);
  assert.deepEqual(gateway.provider.state.apps.get(portalApplication.id).destinations, [{ type: 'via_mcp_server_portal', mcp_server_id: tokenServerId }]);
  assert.equal(cloudflare.secrets.length, 1, 'a working token is not rotated again');
  // A call with the token acts as the administrator who turned it on, with the source's own tool allowlist.
  const called = await serviceRpc(gateway, 'tools/call', { name: 'get_gateway_status' });
  assert.equal(called.body.result.structuredContent.ok, true, JSON.stringify(called.body));
  assert.equal((await serviceRpc(gateway, 'tools/call', { name: 'get_gateway_team' })).body.error.code, -32602);
  assert.equal((await serviceRpc(gateway, 'tools/call', { name: 'get_gateway_status' }, { clientId: SERVICE_CLIENT })).response.status, 401);
  assert.equal((await serviceRpc(gateway, 'tools/call', { name: 'get_gateway_status' }, { email: MEMBER, identityHeader: MEMBER })).response.status, 401);
  // The dashboard and the operator's own sign-in keep working.
  assert.equal((await managementRpc(gateway, 'tools/call', { name: 'get_gateway_status' })).body.result.structuredContent.ok, true);

  // Renewing replaces the secret, keeps the client ID and writes it again.
  const renewed = await managementSwitch(gateway, 'renew');
  assert.equal(renewed.status, 200, await renewed.clone().text());
  assert.equal(cloudflare.secrets.length, 2);
  assert.equal(cloudflare.credentials.get(tokenServerId), JSON.stringify({ headers: {
    'cf-access-client-id': MANAGEMENT_CLIENT, 'cf-access-client-secret': cloudflare.secrets[1] } }));
  assert.equal(gateway.provider.state.servers.get(tokenServerId).status, 'ready');
  assert.equal(canonicalJson(gateway.managementStorage.snapshot(MANAGEMENT_SERVICE_KEY)).includes('synthetic-management-secret'), false);
}));

test('after the switch Team still edits Gateway Management, and removing the gateway deletes the token and its policy first', () => fixture(async gateway => {
  const { application, portalApplication } = await installManagementSource(gateway, ['get_gateway_status'], null, true);
  const cloudflare = managementServiceProvider(gateway);
  assert.equal((await managementSwitch(gateway, 'start')).status, 200);
  const finished = await managementSwitch(gateway, 'continue');
  assert.equal(finished.status, 200, await finished.clone().text());
  // A Team save still rewrites the two Team policies and leaves the Service Auth policy alone.
  const team = await gateway.view();
  team.members.find(member => member.email === MEMBER).sourceIds.push(MANAGEMENT_ID);
  team.members.forEach(member => member.sourceIds.sort());
  const assigned = await gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: team.revision, members: team.members,
  } });
  assert.equal(assigned.status, 200, await assigned.clone().text());
  assert.ok(gateway.provider.state.policies.get(portalApplication.id)[0].include.some(rule => rule.email?.email === MEMBER));
  const servicePolicy = () => gateway.provider.state.policies.get(application.id)?.filter((policy) => policy.decision === 'non_identity') ?? [];
  assert.deepEqual(servicePolicy().map((policy) => policy.include), [[{ service_token: { token_id: MANAGEMENT_TOKEN_ID } }]]);
  assert.equal((await serviceRpc(gateway, 'tools/call', { name: 'get_gateway_status' })).body.result.structuredContent.ok, true);
  // An assigned member's own identity is still not the shared connection.
  assert.equal((await managementRpc(gateway, 'tools/call', { name: 'get_gateway_status' }, { email: MEMBER })).response.status, 401);

  // Removal accepts only the policies its receipts name: the token and its policy leave before the handoff.
  const { prepared } = await gateway.currentTeardown();
  assert.equal(prepared.status, 200, await prepared.clone().text());
  assert.equal(cloudflare.tokens.size, 0);
  assert.deepEqual(servicePolicy(), []);
  assert.equal(gateway.managementStorage.snapshot(MANAGEMENT_SERVICE_KEY), undefined);
  assert.equal((await serviceRpc(gateway, 'tools/list', {})).response.status, 401);
}));

test('Gateway Management refuses its service token when the management token cannot manage service tokens', () => fixture(async gateway => {
  const { server } = await installManagementSource(gateway, ['get_gateway_status'], null, true);
  managementServiceProvider(gateway, { listRefused: true });
  const baseline = gateway.provider.requests.length;
  const refused = await managementSwitch(gateway, 'start');
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error, 'management_service_permission_missing');
  assertNoMutation(gateway.provider, baseline);
  assert.equal(gateway.managementStorage.snapshot(TOKEN_SWITCH_KEY), undefined);
  assert.equal(gateway.managementStorage.snapshot(MANAGEMENT_SERVICE_KEY), undefined);
  assert.equal(gateway.provider.state.servers.has(server.id), true);
}));

test('cancelling Gateway Management\'s switch deletes its token, its policy and the new record', () => fixture(async gateway => {
  const { server, application } = await installManagementSource(gateway, ['get_gateway_status'], null, true);
  const cloudflare = managementServiceProvider(gateway);
  assert.equal((await managementSwitch(gateway, 'start')).status, 200);
  const tokenServerId = gateway.managementStorage.snapshot(TOKEN_SWITCH_KEY).tokenServerId;
  assert.equal(cloudflare.tokens.size, 1);
  const cancelled = await managementSwitch(gateway, 'rollback');
  assert.equal(cancelled.status, 200, await cancelled.clone().text());
  assert.equal((await cancelled.json()).tokenSwitch, null);
  assert.equal(cloudflare.tokens.size, 0);
  assert.equal(gateway.provider.state.policies.get(application.id).some((policy) => policy.decision === 'non_identity'), false);
  assert.equal(gateway.provider.state.servers.has(tokenServerId), false);
  assert.equal(gateway.managementStorage.snapshot(MANAGEMENT_SERVICE_KEY), undefined);
  assert.equal(portalMapping(gateway, server.id).on_behalf, false);
  assert.equal((await serviceRpc(gateway, 'tools/list', {})).response.status, 401);
  assert.equal((await managementRpc(gateway, 'tools/call', { name: 'get_gateway_status' })).body.result.structuredContent.ok, true);
}));

for (const interrupted of [false, true]) {
  test(`existing Gateway Management migrates its Portal connection without changing Team or tools (interrupted: ${interrupted})`, () => fixture(async gateway => {
    const { server } = await installManagementSource(gateway, ['get_gateway_status']);
    const beforeSources = gateway.managementStorage.snapshot(SOURCES_KEY);
    const beforeTeam = gateway.managementStorage.snapshot(TEAM_KEY);
    const policies = structuredClone([...gateway.provider.state.policies]);
    const body = { schemaVersion: 1, revision: beforeSources.revision, enabledTools: ['get_gateway_status'], sharedConnection: true };
    if (interrupted) {
      gateway.provider.hook(({ record, state }) => {
        if (record.method !== 'PUT' || !record.pathname.includes('/mcp/portals/')) return undefined;
        state.portal = { id: state.portal.id, ...record.body, servers: record.body.servers.map(mapping => ({ ...mapping, server_id: mapping.id })) };
        throw new Error('synthetic lost Portal response');
      });
      await refused(await gateway.api(installedToolsPath(MANAGEMENT_ID), { method: 'PUT', body }), 409, 'source_tools_recovery_required');
      assert.equal(gateway.managementStorage.snapshot(SOURCE_TOOL_EDIT_KEY).sharedConnection, true);
      gateway.reloadManagement();
      gateway.provider.hook(undefined);
    }
    const writes = gateway.provider.requests.filter(r => r.method === 'PUT' && r.pathname.includes('/mcp/portals/')).length;
    const migrated = await gateway.api(installedToolsPath(MANAGEMENT_ID), { method: 'PUT', body });
    assert.equal(migrated.status, 200, await migrated.clone().text());
    assert.equal(portalMapping(gateway, server.id).on_behalf, false);
    const stored = gateway.managementStorage.snapshot(SOURCES_KEY);
    assert.equal(stored.sources.find(s => s.id === MANAGEMENT_ID).onBehalfOfUser, false);
    assert.deepEqual(stored.sources.find(s => s.id === MANAGEMENT_ID).enabledTools, ['get_gateway_status']);
    assert.deepEqual(gateway.managementStorage.snapshot(TEAM_KEY).members, beforeTeam.members);
    assert.deepEqual([...gateway.provider.state.policies], policies);
    assert.equal(gateway.managementStorage.snapshot(SOURCE_TOOL_EDIT_KEY), null);
    assert.equal(gateway.provider.requests.filter(r => r.method === 'PUT' && r.pathname.includes('/mcp/portals/')).length, writes + (interrupted ? 0 : 1));
    assert.equal((await managementRpc(gateway, 'tools/call', { name: 'get_gateway_status' })).body.result.structuredContent.ok, true);
    assert.equal((await gateway.api(`/api/sources/${MANAGEMENT_ID}/connection`, { method: 'POST' })).status, 200);
    // Recomputed receipts must still permit cleanup after the migration.
    const removed = await gateway.api(`/api/sources/${MANAGEMENT_ID}`, { method: 'DELETE', body: { schemaVersion: 1, revision: stored.revision } });
    assert.equal(removed.status, 200, await removed.clone().text());
    assert.equal((await managementRpc(gateway, 'tools/list', {})).response.status, 401);
  }));
}

test('shared migration preserves permissions and refuses drift but can precede operator reauthentication', () => fixture(async gateway => {
  const { server } = await installManagementSource(gateway, ['get_gateway_status']);
  const sources = gateway.managementStorage.snapshot(SOURCES_KEY);
  const body = { schemaVersion: 1, revision: sources.revision, enabledTools: ['get_gateway_status'], sharedConnection: true };
  const baseline = gateway.provider.requests.length;
  await refused(await gateway.api(installedToolsPath(MANAGEMENT_ID), { method: 'PUT', body: { ...body, enabledTools: ['get_gateway_status', 'get_gateway_team'] } }), 400, 'source_tools_invalid');
  await refused(await gateway.api(installedToolsPath(MANAGEMENT_ID), { method: 'PUT', body: { ...body, revision: sources.revision - 1 } }), 409, 'source_conflict');
  const mapping = portalMapping(gateway, server.id);
  mapping.updated_tools = [];
  await refused(await gateway.api(installedToolsPath(MANAGEMENT_ID), { method: 'PUT', body }), 409, 'source_portal_drift');
  mapping.updated_tools = [{ name: 'get_gateway_status', enabled: true }];
  assertNoMutation(gateway.provider, baseline);
  server.authentication_status = 'required';
  server.status = 'stale';
  const switched = await gateway.api(installedToolsPath(MANAGEMENT_ID), { method: 'PUT', body });
  assert.equal(switched.status, 200, await switched.clone().text());
  const checked = await gateway.api(`/api/sources/${MANAGEMENT_ID}/connection`, { method: 'POST' });
  assert.equal((await checked.json()).state, 'authorization_required');
  assert.equal(server.authentication_status, 'required');
}));

test('All tools persists explicit consent, allows future catalogue tools, and can return to manual selection', () => fixture(async (gateway) => {
  const installed = await installAdditionalSource(gateway);
  const edit = async (allTools, enabledTools = ['company_lookup']) => {
    const revision = gateway.managementStorage.snapshot(SOURCES_KEY).revision;
    return gateway.api(installedToolsPath(installed.source.id), { method: 'PUT', body: {
      schemaVersion: 1, revision, enabledTools, allTools,
    } });
  };
  assert.equal(portalMapping(gateway, installed.serverId).default_disabled, true);
  const saved = await edit(true);
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal((await saved.json()).sources.find(source => source.id === installed.source.id).allTools, true);
  const revision = gateway.managementStorage.snapshot(SOURCES_KEY).revision;
  gateway.provider.state.servers.get(installed.serverId).tools.push({ name: 'company_future', inputSchema: { type: 'object' } });
  await dashboardClient(gateway, async dashboard => {
    const view = await dashboard.getInstalledSourceTools(installed.source.id);
    assert.equal(view.allTools, true);
    assert.ok(view.tools.some(tool => tool.name === 'company_future'));
    assert.ok(view.review.changes.some(change => change.name === 'company_future' && change.status === 'new'));
    const baseline = gateway.provider.requests.length;
    const response = await gateway.api(installedToolsPath(installed.source.id), { method: 'PUT', body: {
      schemaVersion: 1, revision, enabledTools: view.enabledTools, catalogueDigest: view.review.digest,
    } });
    assert.equal(response.status, 200, await response.clone().text());
    const reviewed = await dashboard.getInstalledSourceTools(installed.source.id);
    assert.equal(reviewed.allTools, true);
    assert.deepEqual(reviewed.review.changes, []);
    assertNoMutation(gateway.provider, baseline);
    assert.equal((await dashboard.getSources()).sources.find(source => source.id === installed.source.id).allTools, true);
  });
  // Provider default applies to names with no individual override, without another gateway save.
  const mapping = portalMapping(gateway, installed.serverId);
  assert.equal(mapping.updated_tools.some(tool => tool.name === 'company_future'), false);
  assert.equal(mapping.default_disabled, false);
  assert.equal(gateway.managementStorage.snapshot(SOURCES_KEY).revision, revision);
  const team = await gateway.view();
  assert.equal(team.editingEnabled, true);
  const manual = await edit(false);
  assert.equal(manual.status, 200, await manual.clone().text());
  assert.equal((await manual.json()).sources.find(source => source.id === installed.source.id).allTools, undefined);
  assert.equal(portalMapping(gateway, installed.serverId).default_disabled, true);
  assert.deepEqual(portalMapping(gateway, installed.serverId).updated_tools, [{ name: 'company_lookup', enabled: true }]);
}));

test('All tools consent survives a lost Portal response and cannot be changed during recovery', () => fixture(async (gateway) => {
  const installed = await installAdditionalSource(gateway);
  const revision = gateway.managementStorage.snapshot(SOURCES_KEY).revision;
  const body = { schemaVersion: 1, revision, enabledTools: ['company_lookup'], allTools: true };
  gateway.provider.hook(({ record, state }) => {
    if (record.method !== 'PUT' || !record.pathname.includes('/mcp/portals/')) return undefined;
    state.portal = { id: state.portal.id, ...record.body, servers: record.body.servers.map(mapping => ({ ...mapping, server_id: mapping.id })) };
    throw new Error('lost portal response');
  });
  await refused(await gateway.api(installedToolsPath(installed.source.id), { method: 'PUT', body }), 409, 'source_tools_recovery_required');
  assert.equal(gateway.managementStorage.snapshot(SOURCE_TOOL_EDIT_KEY).allTools, true);
  assert.equal((await (await gateway.api(installedToolsPath(installed.source.id))).json()).pendingAllTools, true);
  await refused(await gateway.api(installedToolsPath(installed.source.id), { method: 'PUT', body: { ...body, allTools: false } }), 409, 'source_tools_pending');
  gateway.provider.hook(undefined);
  const saved = await gateway.api(installedToolsPath(installed.source.id), { method: 'PUT', body });
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal(gateway.managementStorage.snapshot(SOURCE_TOOL_EDIT_KEY), null);
  assert.equal(portalMapping(gateway, installed.serverId).default_disabled, false);
}));

test('All tools on native management permits tools outside the saved snapshot but preserves assignment checks', () => fixture(async (gateway) => {
  const { server } = await installManagementSource(gateway, ['get_gateway_status']);
  const call = () => managementRpc(gateway, 'tools/call', { name: 'get_installed_source_tools', arguments: { sourceId: MANAGEMENT_ID } });
  assert.equal((await call()).body.error.code, -32602);
  const revision = gateway.managementStorage.snapshot(SOURCES_KEY).revision;
  const saved = await gateway.api(installedToolsPath(MANAGEMENT_ID), { method: 'PUT', body: {
    schemaVersion: 1, revision, enabledTools: ['get_gateway_status'], allTools: true,
  } });
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal(portalMapping(gateway, server.id).default_disabled, false);
  assert.equal((await call()).body.result.structuredContent.ok, true);
  assert.equal((await managementRpc(gateway, 'tools/call', { name: 'unknown_future_tool' })).body.error.code, -32602);
  assert.equal((await managementRpc(gateway, 'tools/call', { name: 'get_gateway_status' }, { email: NEW_PERSON })).response.status, 401);
}));

test('a new sign-in MCP can choose All tools before installation completes', () => signInFixture(async (gateway) => {
  const installed = await installSignInSource(gateway);
  connectSignInSource(gateway, installed.serverId);
  await dashboardClient(gateway, async dashboard => {
    const chosen = await dashboard.chooseSourceActionTools(installed.action.actionId, installed.sources.revision,
      installed.source.id, ['records_search'], true);
    assert.equal(chosen.allTools, true);
    const applied = await dashboard.prepareSourceAction(chosen.revision, installed.source.id, installed.action.actionId);
    assert.equal(applied.status, 'succeeded');
    assert.equal((await dashboard.getSources()).sources.find(source => source.id === installed.source.id).allTools, true);
  });
  assert.equal(portalMapping(gateway, installed.serverId).default_disabled, false);
}));


test('a new public MCP stores All tools in its approved draft and Portal mapping', () => fixture(async (gateway) => {
  const installed = await installAdditionalSource(gateway, { allTools: true });
  assert.equal(installed.source.allTools, true);
  assert.equal(portalMapping(gateway, installed.serverId).default_disabled, false);
  const saved = gateway.managementStorage.snapshot(SOURCES_KEY).sources.find(source => source.id === installed.source.id);
  assert.equal(saved.allTools, true);
}));

// Agents: hosted MCP clients with their own Cloudflare Access service token.
// The gateway keeps one receipt-owned Service Auth policy per Access
// application beside the people's policy, and stores only the token's client
// id and token id.
const AGENT_CLIENT = `${'a'.repeat(32)}.access`;
const SECOND_AGENT_CLIENT = `${'b'.repeat(32)}.access`;
const AGENT_TOKEN = '11111111-2222-4333-8444-555555555555';
const SECOND_AGENT_TOKEN = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const AGENT_POLICY = `ankka-${'acg-361551cea347ce8d598c04f7'}-agents`;
const AGENT_TEAM = 'team-00000000000000a1';
const ACCOUNT_APP_POLICIES = (applicationId) => `/client/v4/accounts/${ACCOUNT_ID}/access/apps/${applicationId}/policies`;

function agent(overrides = {}) {
  const value = { id: 'agent-0000000000000001', name: 'Weekly reports', clientId: AGENT_CLIENT, tokenId: AGENT_TOKEN,
    enabled: true, sourceIds: [], ...overrides };
  if (Object.hasOwn(overrides, 'teamId')) delete value.sourceIds;
  return value;
}

async function saveTeam(gateway, view, extra = {}) {
  return gateway.api('/api/team-actions', { method: 'POST', body: {
    schemaVersion: 1, expectedRevision: view.revision, members: view.members, ...extra,
  } });
}

async function savedTeam(gateway, view, extra = {}) {
  const response = await saveTeam(gateway, view, extra);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).action.status, 'succeeded');
  return gateway.view();
}

function agentPolicies(gateway, applicationId) {
  return gateway.provider.state.policies.get(applicationId).filter(({ name }) => name === AGENT_POLICY);
}

function peoplePolicies(gateway, applicationId) {
  return gateway.provider.state.policies.get(applicationId).filter(({ name }) => name !== AGENT_POLICY);
}

function assertAgentPolicy(gateway, applicationId, tokens) {
  const policies = agentPolicies(gateway, applicationId);
  if (tokens.length === 0) return assert.deepEqual(policies, []);
  assert.equal(policies.length, 1);
  const { id, ...body } = policies[0];
  assert.match(id, /^[A-Za-z0-9]/u);
  assert.deepEqual(body, { name: AGENT_POLICY, decision: 'non_identity',
    include: [...tokens].sort().map((token_id) => ({ service_token: { token_id } })), exclude: [], require: [] });
}

test('an agent gets its own Service Auth policy on the Portal and its sources, beside the people\'s policies', () => fixture(async (gateway) => {
  const view = await gateway.view();
  const sourceId = installedSourceId(view);
  assert.equal(view.sources.find(({ id }) => id === sourceId).agentAccess, 'available');
  assert.deepEqual(view.agents, []);
  assert.equal(view.proposedAgents, null);
  const portal = app(gateway, 'mcp_portal').id;
  const source = app(gateway, 'mcp').id;
  const people = [portal, source].map((id) => structuredClone(peoplePolicies(gateway, id)));
  const after = await savedTeam(gateway, view, { agents: [agent({ sourceIds: [sourceId] })] });
  assertAgentPolicy(gateway, portal, [AGENT_TOKEN]);
  assertAgentPolicy(gateway, source, [AGENT_TOKEN]);
  assert.deepEqual([portal, source].map((id) => peoplePolicies(gateway, id)), people);
  assert.deepEqual(after.agents, [{ ...agent({ sourceIds: [sourceId] }), appliedSourceIds: [sourceId], lastUsedAt: null }]);
  assert.deepEqual(after.members, view.members);
  const state = gateway.managementStorage.snapshot(TEAM_KEY);
  assert.deepEqual(state.agentPolicies.map(({ applicationId, tokenIds, sourceId: id }) => ({ applicationId, tokenIds, sourceId: id })), [
    { applicationId: portal, tokenIds: [AGENT_TOKEN], sourceId: undefined },
    { applicationId: source, tokenIds: [AGENT_TOKEN], sourceId },
  ]);
  // Older runtimes cannot read agents: rollback below this release is refused.
  assert.equal(state.minimumRuntimeRelease, gateway.env.ANKKA_GATEWAY_RELEASE);
  // Only the two non-secret references are kept.
  assert.deepEqual(Object.keys(state.agents[0]).sort(), ['clientId', 'enabled', 'id', 'name', 'sourceIds', 'tokenId']);
}));

test('Team reads each missing policy list once for people and agents, then checks again on the next load', () => fixture(async (gateway) => {
  const view = await gateway.view();
  const sourceId = installedSourceId(view);
  const source = app(gateway, 'mcp').id;
  const portal = app(gateway, 'mcp_portal').id;
  await savedTeam(gateway, view, { agents: [agent({ sourceIds: [sourceId] })] });
  const reads = [];
  gateway.provider.hook(({ record, state }) => {
    if (record.method === 'GET' && record.pathname.endsWith('/access/apps')) return envelope([...state.apps.values()]);
    if (record.method === 'GET' && record.pathname.endsWith('/policies')) reads.push(record.pathname);
  });
  const expected = [ACCOUNT_APP_POLICIES(portal), ACCOUNT_APP_POLICIES(source)].sort();
  const verified = await gateway.view();
  assert.ok(verified.observedAt);
  assert.equal(verified.agentDrift, null);
  assert.deepEqual(reads.splice(0).sort(), expected);

  agentPolicies(gateway, source)[0].include.push({ service_token: { token_id: SECOND_AGENT_TOKEN } });
  const changed = await gateway.view();
  assert.equal(changed.observedAt, null);
  assert.deepEqual(changed.agentDrift, { reason: 'team_agent_policy_changed', policyKind: 'source_agents', sourceId });
  assert.deepEqual(reads.sort(), expected);
}));

test('Team edits keep agent policies, and removing agents keeps people\'s access', () => fixture(async (gateway) => {
  const view = await gateway.view();
  const sourceId = installedSourceId(view);
  const portal = app(gateway, 'mcp_portal').id;
  const source = app(gateway, 'mcp').id;
  const people = [portal, source].map((id) => structuredClone(peoplePolicies(gateway, id)));
  const withAgent = await savedTeam(gateway, view, { agents: [agent({ sourceIds: [sourceId] })] });
  const created = [portal, source].map((id) => structuredClone(agentPolicies(gateway, id)));
  const agentIds = new Set(created.flat().map(({ id }) => id));
  const baseline = gateway.provider.requests.length;
  // A membership change names no agents: they stay exactly as applied.
  const edited = await gateway.api('/api/team-actions', { method: 'POST', body: changedRequest(withAgent) });
  assert.equal(edited.status, 200, await edited.clone().text());
  assert.deepEqual([portal, source].map((id) => agentPolicies(gateway, id)), created);
  assert.ok(gateway.provider.requests.slice(baseline).filter(({ method }) => method !== 'GET')
    .every(({ pathname }) => !agentIds.has(pathname.split('/').at(-1))));
  const changed = await gateway.view();
  assert.deepEqual(changed.agents, withAgent.agents);
  assert.ok(changed.members.some(({ email }) => email === NEW_PERSON));
  const peopleAfterEdit = [portal, source].map((id) => structuredClone(peoplePolicies(gateway, id)));
  assert.notDeepEqual(peopleAfterEdit, people);
  // Removing every agent deletes only the agent policies and revokes no service token.
  const removalBaseline = gateway.provider.requests.length;
  const removed = await savedTeam(gateway, changed, { agents: [] });
  assert.deepEqual(removed.agents, []);
  assert.deepEqual([portal, source].map((id) => agentPolicies(gateway, id)), [[], []]);
  assert.deepEqual([portal, source].map((id) => peoplePolicies(gateway, id)), peopleAfterEdit);
  const writes = gateway.provider.requests.slice(removalBaseline).filter(({ method }) => method !== 'GET');
  assert.deepEqual(writes.map(({ method }) => method), ['DELETE', 'DELETE']);
  assert.ok(gateway.provider.requests.every(({ pathname }) => !pathname.includes('service_tokens')));
  assert.deepEqual(gateway.managementStorage.snapshot(TEAM_KEY).agentPolicies, []);
}));

test('switching an agent off takes its token off every policy, and the last one deletes them', () => fixture(async (gateway) => {
  const view = await gateway.view();
  const sourceId = installedSourceId(view);
  const portal = app(gateway, 'mcp_portal').id;
  const source = app(gateway, 'mcp').id;
  const second = agent({ id: 'agent-0000000000000002', name: 'Analyst', clientId: SECOND_AGENT_CLIENT, tokenId: SECOND_AGENT_TOKEN, sourceIds: [sourceId] });
  const both = await savedTeam(gateway, view, { agents: [agent({ sourceIds: [sourceId] }), second] });
  assertAgentPolicy(gateway, portal, [AGENT_TOKEN, SECOND_AGENT_TOKEN]);
  assertAgentPolicy(gateway, source, [AGENT_TOKEN, SECOND_AGENT_TOKEN]);
  const ids = [portal, source].map((id) => agentPolicies(gateway, id)[0].id);
  const baseline = gateway.provider.requests.length;
  const one = await savedTeam(gateway, both, { agents: [agent({ sourceIds: [sourceId], enabled: false }), second] });
  assertAgentPolicy(gateway, portal, [SECOND_AGENT_TOKEN]);
  assertAgentPolicy(gateway, source, [SECOND_AGENT_TOKEN]);
  // Replaced in place: the same policies, written once each.
  assert.deepEqual([portal, source].map((id) => agentPolicies(gateway, id)[0].id), ids);
  assert.deepEqual(gateway.provider.requests.slice(baseline).filter(({ method }) => method !== 'GET').map(({ method }) => method), ['PUT', 'PUT']);
  assert.deepEqual(one.agents.map(({ enabled, appliedSourceIds }) => ({ enabled, appliedSourceIds })),
    [{ enabled: false, appliedSourceIds: [] }, { enabled: true, appliedSourceIds: [sourceId] }]);
  await savedTeam(gateway, one, { agents: [agent({ sourceIds: [sourceId], enabled: false }), { ...second, enabled: false }] });
  assertAgentPolicy(gateway, portal, []);
  assertAgentPolicy(gateway, source, []);
}));

test('an agent that follows a team gets that team\'s connectors at each save', () => fixture(async (gateway) => {
  await addHistoricalInstalledSource(gateway);
  const view = await gateway.view();
  const [first, second] = view.sources.filter(({ status }) => status === 'installed').map(({ id }) => id).sort();
  const applications = Object.fromEntries(gateway.managementStorage.snapshot('ankka-mcp-gateway/management-control/v1')
    .sourceOwnership.map(({ sourceId, resources }) => [sourceId, resources[2].provider.parentId]));
  const portal = app(gateway, 'mcp_portal').id;
  const team = { id: AGENT_TEAM, name: 'All Access', memberEmails: [], sourceIds: [first, second] };
  const following = await savedTeam(gateway, view, { teams: [team], agents: [agent({ teamId: AGENT_TEAM })] });
  assertAgentPolicy(gateway, portal, [AGENT_TOKEN]);
  assertAgentPolicy(gateway, applications[first], [AGENT_TOKEN]);
  assertAgentPolicy(gateway, applications[second], [AGENT_TOKEN]);
  assert.deepEqual(following.agents[0].appliedSourceIds, [first, second]);
  // The team loses a connector: so does the agent, at the same save.
  const narrowed = await savedTeam(gateway, following, { teams: [{ ...team, sourceIds: [first] }] });
  assertAgentPolicy(gateway, applications[first], [AGENT_TOKEN]);
  assertAgentPolicy(gateway, applications[second], []);
  assert.deepEqual(narrowed.agents[0].appliedSourceIds, [first]);
  // A team an agent follows cannot be deleted from under it.
  const refused = await saveTeam(gateway, narrowed, { teams: [] });
  assert.equal(refused.status, 400);
  assert.deepEqual(await refused.json(), { schemaVersion: 1, error: 'team_agent_team_missing' });
}));

test('the service identity may change agents but is never one, and invalid agents are refused', () => fixture(async (gateway) => {
  gateway.env.ANKKA_SERVICE_CLIENT_ID = SERVICE_CLIENT;
  const view = await gateway.view();
  const sourceId = installedSourceId(view);
  const reused = await saveTeam(gateway, view, { agents: [agent({ clientId: SERVICE_CLIENT, sourceIds: [sourceId] })] });
  assert.equal(reused.status, 400);
  for (const invalid of [
    agent({ clientId: 'not-a-client-id', sourceIds: [sourceId] }),
    agent({ tokenId: AGENT_CLIENT, sourceIds: [sourceId] }),
    { ...agent({ sourceIds: [sourceId] }), clientSecret: 'never-accepted' },
    { ...agent({ teamId: AGENT_TEAM }), sourceIds: [sourceId] },
  ]) {
    const response = await saveTeam(gateway, view, { agents: [invalid] });
    assert.equal(response.status, 400, JSON.stringify(invalid));
  }
  const duplicate = await saveTeam(gateway, view, { agents: [agent({ sourceIds: [sourceId] }),
    agent({ id: 'agent-0000000000000002', clientId: SECOND_AGENT_CLIENT, sourceIds: [sourceId] })] });
  assert.equal(duplicate.status, 400);
  assert.deepEqual(agentPolicies(gateway, app(gateway, 'mcp_portal').id), []);
  const body = { schemaVersion: 1, expectedRevision: view.revision, members: view.members, agents: [agent({ sourceIds: [sourceId] })] };
  const service = await gateway.serviceApi('/api/team-actions', { method: 'POST', body });
  assert.equal(service.status, 200, await service.clone().text());
  assertAgentPolicy(gateway, app(gateway, 'mcp_portal').id, [AGENT_TOKEN]);
}));

test('shared Gateway Management adds, changes and keeps agents through save_gateway_team', () => fixture(async (gateway) => {
  await installManagementSource(gateway, ['get_gateway_team', 'save_gateway_team'], null, true);
  const read = async () => (await managementRpc(gateway, 'tools/call', { name: 'get_gateway_team', arguments: {} })).body.result.structuredContent.result;
  const save = (args) => managementRpc(gateway, 'tools/call', { name: 'save_gateway_team', arguments: args });
  let team = await read();
  const sourceId = team.sources.find((entry) => entry.status === 'installed' && entry.agentAccess === 'available').id;
  const portal = app(gateway, 'mcp_portal').id;
  const source = app(gateway, 'mcp').id;
  // Gateway Management itself is never an agent's connector.
  const refused = await save({ expectedRevision: team.revision, members: team.members, agents: [agent({ sourceIds: [MANAGEMENT_ID] })] });
  assert.equal(refused.body.result.structuredContent.error.code, 'team_agent_source_unsupported', JSON.stringify(refused.body));
  // A client secret is not part of the tool's input.
  const secret = await save({ expectedRevision: team.revision, members: team.members,
    agents: [{ ...agent({ sourceIds: [sourceId] }), clientSecret: 'synthetic-never-accepted' }] });
  assert.equal(secret.body.error.code, -32602);
  assert.equal(JSON.stringify(secret.body).includes('synthetic-never-accepted'), false);
  const added = await save({ expectedRevision: team.revision, members: team.members,
    agents: [agent({ sourceIds: [sourceId], tools: [{ sourceId, name: 'search' }] })] });
  assert.equal(added.body.result.structuredContent.ok, true, JSON.stringify(added.body));
  assertAgentPolicy(gateway, portal, [AGENT_TOKEN]);
  assertAgentPolicy(gateway, source, [AGENT_TOKEN]);
  team = await read();
  assert.deepEqual(team.agents.map(({ id, enabled, sourceIds, tools }) => ({ id, enabled, sourceIds, tools })),
    [{ id: 'agent-0000000000000001', enabled: true, sourceIds: [sourceId], tools: [{ name: 'search', sourceId }] }]);
  // Omitting agents keeps them.
  const kept = await save({ expectedRevision: team.revision, members: [...team.members, { email: NEW_PERSON, sourceIds: [] }] });
  assert.equal(kept.body.result.structuredContent.ok, true, JSON.stringify(kept.body));
  assertAgentPolicy(gateway, portal, [AGENT_TOKEN]);
  team = await read();
  // Switched off as read back, without the read-only fields.
  const off = await save({ expectedRevision: team.revision, members: team.members,
    agents: team.agents.map(({ appliedSourceIds: _applied, lastUsedAt: _used, ...rest }) => ({ ...rest, enabled: false })) });
  assert.equal(off.body.result.structuredContent.ok, true, JSON.stringify(off.body));
  assertAgentPolicy(gateway, portal, []);
  assertAgentPolicy(gateway, source, []);
  assert.equal((await read()).agents[0].enabled, false);
}));

for (const change of ['altered', 'missing', 'unrecognized']) {
  test(`an ${change} agent policy is drift that names its application and blocks every write`, () => fixture(async (gateway) => {
    const view = await gateway.view();
    const sourceId = installedSourceId(view);
    const applied = await savedTeam(gateway, view, { agents: [agent({ sourceIds: [sourceId] })] });
    const source = app(gateway, 'mcp').id;
    const policies = gateway.provider.state.policies.get(source);
    const owned = agentPolicies(gateway, source)[0];
    if (change === 'altered') owned.include.push({ service_token: { token_id: SECOND_AGENT_TOKEN } });
    if (change === 'missing') policies.splice(policies.indexOf(owned), 1);
    if (change === 'unrecognized') policies.push({ ...structuredClone(owned), id: 'synthetic-copied-agent-policy' });
    const baseline = gateway.provider.requests.length;
    // People still read as verified data; the read as a whole is unverified and names the agent policy.
    const unverified = await gateway.view();
    assert.equal(unverified.observedAt, null);
    assert.deepEqual(unverified.members, applied.members);
    assert.deepEqual(unverified.agentDrift, {
      reason: change === 'missing' ? 'team_agent_policy_missing' : 'team_agent_policy_changed', policyKind: 'source_agents', sourceId });
    const refused = await gateway.api('/api/team-actions', { method: 'POST', body: changedRequest(unverified) });
    assert.equal(refused.status, 409);
    assert.deepEqual(await refused.json(), { schemaVersion: 1, error: 'team_policy_drift' });
    // Nothing was written, so the refused change can be cancelled before another.
    const recorded = await gateway.view();
    assert.equal(recorded.pendingAction.canCancel, true);
    const cancelled = await gateway.api(`/api/team-actions/${recorded.pendingAction.actionId}`, { method: 'DELETE', body: {} });
    assert.equal(cancelled.status, 200, await cancelled.clone().text());
    // Switching the agent off cannot repair a changed policy or delete a copy: it stays put.
    const off = await saveTeam(gateway, await gateway.view(), { agents: [agent({ sourceIds: [sourceId], enabled: false })] });
    assert.equal(off.status, change === 'missing' ? 200 : 409, await off.clone().text());
    if (change !== 'missing') assertNoMutation(gateway.provider, baseline);
    else {
      // A deleted policy is repaired by switching its agents off; switched on again, it is recreated.
      assertAgentPolicy(gateway, source, []);
      assertAgentPolicy(gateway, app(gateway, 'mcp_portal').id, []);
      const repaired = await gateway.view();
      assert.equal(repaired.agentDrift, null);
      assert.ok(repaired.observedAt);
      await savedTeam(gateway, repaired, { agents: [agent({ sourceIds: [sourceId] })] });
      assertAgentPolicy(gateway, source, [AGENT_TOKEN]);
    }
  }));
}

test('a manual Service Auth policy beside the agent policy is never read, adopted or edited', () => fixture(async (gateway) => {
  const view = await gateway.view();
  const sourceId = installedSourceId(view);
  const manual = addManualPolicies(gateway);
  const baseline = gateway.provider.requests.length;
  const applied = await savedTeam(gateway, view, { agents: [agent({ sourceIds: [sourceId] })] });
  assertAgentPolicy(gateway, app(gateway, 'mcp').id, [AGENT_TOKEN]);
  assertManualPoliciesUnchanged(gateway, manual, baseline);
  assert.deepEqual(applied.agents[0].appliedSourceIds, [sourceId]);
}));

test('a lost answer to an agent policy create is adopted on resume, never created twice', () => fixture(async (gateway) => {
  const view = await gateway.view();
  const sourceId = installedSourceId(view);
  const source = app(gateway, 'mcp').id;
  let dropped = false;
  gateway.provider.hook(({ record, state }) => {
    if (dropped || record.method !== 'POST' || record.pathname !== ACCOUNT_APP_POLICIES(source)) return undefined;
    dropped = true;
    state.policies.get(source).push({ id: 'synthetic-lost-agent-policy', ...structuredClone(record.body) });
    return Response.json({ success: false, errors: [], messages: [], result: null }, { status: 500 });
  });
  const request = { agents: [agent({ sourceIds: [sourceId] })] };
  const interrupted = await saveTeam(gateway, view, request);
  assert.equal(interrupted.status, 409);
  assert.deepEqual(await interrupted.json(), { schemaVersion: 1, error: 'team_action_recovery_required' });
  const recorded = await gateway.view();
  assert.equal(recorded.pendingAction.status, 'recovery_required');
  assert.equal(recorded.pendingAction.canCancel, false);
  assert.deepEqual(recorded.proposedAgents, request.agents);
  const resumed = await savedTeam(gateway, recorded, request);
  assertAgentPolicy(gateway, source, [AGENT_TOKEN]);
  assert.equal(agentPolicies(gateway, source)[0].id, 'synthetic-lost-agent-policy');
  assert.equal(gateway.provider.requests.filter(({ method, pathname }) => method === 'POST' && pathname === ACCOUNT_APP_POLICIES(source)).length, 1);
  assert.deepEqual(resumed.agents[0].appliedSourceIds, [sourceId]);
  assert.equal(gateway.managementStorage.snapshot(TEAM_KEY).agentPolicies.find((record) => record.sourceId === sourceId).policyId,
    'synthetic-lost-agent-policy');
}));

test('source and gateway removal wait until no agent policy is left', () => fixture(async (gateway) => {
  const view = await gateway.view();
  const sourceId = installedSourceId(view);
  const applied = await savedTeam(gateway, view, { agents: [agent({ sourceIds: [sourceId] })] });
  const baseline = gateway.provider.requests.length;
  const source = await removeSource(gateway, sourceId);
  assert.equal(source.status, 409);
  assert.deepEqual(await source.json(), { schemaVersion: 1, error: 'source_removal_agents_assigned' });
  const teardown = await gateway.api('/api/teardown-actions', { method: 'POST', body: { schemaVersion: 1 }, currentTeardown: true });
  assert.equal(teardown.status, 409);
  assert.deepEqual(await teardown.json(), { schemaVersion: 1, error: 'teardown_agents_present' });
  assertNoMutation(gateway.provider, baseline);
  // Switched off, the agent stays saved but holds no policy: removal may go ahead.
  await savedTeam(gateway, applied, { agents: [agent({ sourceIds: [sourceId], enabled: false })] });
  const removed = await removeSource(gateway, sourceId);
  assert.equal(removed.status, 200, await removed.clone().text());
  const after = gateway.managementStorage.snapshot(TEAM_KEY);
  assert.deepEqual(after.agents.map(({ sourceIds }) => sourceIds), [[]]);
}));

test('verify management access still proves both permissions with agent policies present', () => fixture(async (gateway) => {
  const view = await gateway.view();
  await savedTeam(gateway, view, { agents: [agent({ sourceIds: [installedSourceId(view)] })] });
  const portal = app(gateway, 'mcp_portal').id;
  const before = structuredClone(agentPolicies(gateway, portal));
  const result = await verifyToken(gateway);
  assert.equal(result.status, 'verified');
  assert.equal(result.accessPolicies, 'verified');
  assert.deepEqual(agentPolicies(gateway, portal), before);
}));

// The agent entrance: an MCP endpoint on its own hostname for agents that can
// send only a bearer. The synthetic Portal below stands in for Cloudflare's.
const ENTRANCE_HOST = 'agents.example.com';
const ENTRANCE = `https://${ENTRANCE_HOST}/api/agents/mcp`;
const PORTAL_MCP = 'https://mcp.example.com/mcp?codemode=off';
const AGENT_SECRET = 'synthetic-agent-secret-never-store-0123456789abcdef';

function serverIdOf(gateway, sourceId) {
  return gateway.managementStorage.snapshot('ankka-mcp-gateway/management-control/v1')
    .sourceOwnership.find((entry) => entry.sourceId === sourceId).resources[0].provider.id;
}

function portalAnswer(serverId) {
  return (body) => {
    if (body?.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: body.id, result: {
      protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: true }, prompts: {}, resources: {} },
      serverInfo: { name: 'Synthetic Portal', version: '1' }, instructions: 'Synthetic instructions.',
    } }, { headers: { 'mcp-session-id': 'synthetic-session', 'set-cookie': 'CF_Authorization=synthetic' } });
    if (body?.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [
      { name: `${serverId}_company_search`, description: 'Search.', inputSchema: { type: 'object' } },
      { name: `${serverId}_company_prepare`, description: 'Prepare.', inputSchema: { type: 'object' } },
      { name: 'portal_list_servers', description: 'Portal servers.', inputSchema: { type: 'object' } },
    ], nextCursor: 'page-2' } });
    if (body?.method === 'tools/call') return Response.json({ jsonrpc: '2.0', id: body.id, result: {
      content: [{ type: 'text', text: 'synthetic result' }], isError: false } });
    if (body?.method === 'ping') return Response.json({ jsonrpc: '2.0', id: body.id, result: {} });
    return new Response(null, { status: 202 });
  };
}

function syntheticPortal(gateway, respond) {
  const calls = [];
  gateway.onNetwork(async (request) => {
    if (!request.url.startsWith('https://mcp.example.com/')) return undefined;
    const body = request.method === 'POST' ? await request.json() : null;
    calls.push({ url: request.url, method: request.method, redirect: request.redirect, headers: Object.fromEntries(request.headers), body });
    return respond(body, request);
  });
  return calls;
}

function entranceClient(gateway) {
  const pending = [];
  const ctx = { waitUntil(promise) { pending.push(promise); } };
  return {
    async send(body, { bearer = agentBearer(AGENT_CLIENT, AGENT_SECRET), method = 'POST', headers = {}, url = ENTRANCE } = {}) {
      const init = { method, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers } };
      if (bearer !== null) init.headers.authorization = `Bearer ${bearer}`;
      if (body !== undefined) init.body = JSON.stringify(body);
      return worker.fetch(new Request(url, init), gateway.env, ctx);
    },
    async settled() { await Promise.all(pending.splice(0)); },
  };
}

async function agentBehindEntrance(gateway, overrides = {}) {
  const view = await gateway.view();
  const sourceId = installedSourceId(view);
  const saved = await savedTeam(gateway, view, { agents: [agent({ sourceIds: [sourceId], tools: [{ name: 'company_search', sourceId }], ...overrides })] });
  const attached = await gateway.api('/api/agent-entrance', { method: 'POST', body: { schemaVersion: 1, hostname: ENTRANCE_HOST } });
  assert.equal(attached.status, 200, await attached.clone().text());
  return { view: saved, sourceId, serverId: serverIdOf(gateway, sourceId) };
}

test('the agent entrance attaches one hostname to the gateway Worker and serves only its MCP route there', () => fixture(async (gateway) => {
  const { view } = await agentBehindEntrance(gateway);
  assert.deepEqual([...gateway.provider.domains.values()].map(({ hostname, service, zone_id: zone, environment }) => ({ hostname, service, zone, environment })),
    [{ hostname: ENTRANCE_HOST, service: 'ankka-gateway-test', zone: ZONE_ID, environment: 'production' }]);
  const after = await gateway.view();
  assert.deepEqual(after.agentEntrance, { schemaVersion: 1, status: 'on', hostname: ENTRANCE_HOST, url: ENTRANCE, suggestedHostname: ENTRANCE_HOST });
  assert.equal(after.revision, view.revision);
  const calls = syntheticPortal(gateway, () => new Response(null, { status: 500 }));
  const client = entranceClient(gateway);
  for (const path of ['/', '/mcp', '/api/mcp', '/api/team', '/api/status', '/api/team-actions', '/__ankka/operation',
    '/api/feedback/mcp', '/api/agents/mcp/', '/api/agents/mcp/x', '/api/agent-entrance']) {
    const response = await worker.fetch(new Request(`https://${ENTRANCE_HOST}${path}`, { headers: await gateway.headers() }), gateway.env);
    assert.equal(response.status, 404, path);
  }
  const posted = await worker.fetch(new Request(`https://${ENTRANCE_HOST}/api/team-actions`, { method: 'POST',
    headers: await gateway.headers(), body: canonicalJson(changedRequest(after)) }), gateway.env);
  assert.equal(posted.status, 404);
  assert.equal((await client.send(undefined, { method: 'GET' })).status, 405);
  assert.equal((await client.send({ jsonrpc: '2.0', id: 1, method: 'ping' }, { url: `${ENTRANCE}?codemode=on` })).status, 404);
  assert.deepEqual(calls, []);
  // A management state change is not an entrance change: the revision did not move.
  assert.equal((await gateway.view()).revision, view.revision);
}));

test('a malformed, unknown or switched-off bearer gets 401 and the Portal is never contacted', () => fixture(async (gateway) => {
  const { view, sourceId } = await agentBehindEntrance(gateway);
  const calls = syntheticPortal(gateway, () => new Response(null, { status: 500 }));
  const client = entranceClient(gateway);
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  const encode = (text) => Buffer.from(text).toString('base64url');
  for (const bearer of [null, 'ankka_agent_v1_', 'not-an-agent', `ankka_agent_v1_${encode('no-colon-here')}`,
    `ankka_agent_v1_${encode(`${AGENT_CLIENT}:short`)}`, `ankka_agent_v1_${encode(`${AGENT_CLIENT}:${AGENT_SECRET}`)}=`,
    agentBearer(SECOND_AGENT_CLIENT, AGENT_SECRET)]) {
    const response = await client.send(ping, { bearer });
    assert.equal(response.status, 401, String(bearer));
    assert.match(response.headers.get('www-authenticate'), /^Bearer error="invalid_token"$/u);
  }
  const basic = await client.send(ping, { bearer: null, headers: { authorization: `Basic ${encode(`${AGENT_CLIENT}:${AGENT_SECRET}`)}` } });
  assert.equal(basic.status, 401);
  await savedTeam(gateway, view, { agents: [agent({ sourceIds: [sourceId], tools: [{ name: 'company_search', sourceId }], enabled: false })] });
  assert.equal((await client.send(ping)).status, 401);
  assert.deepEqual(calls, []);
}));

test('an admitted agent reaches the Portal in direct mode with its own token and sees only its tools, under stable names', () => fixture(async (gateway) => {
  const { serverId } = await agentBehindEntrance(gateway);
  const calls = syntheticPortal(gateway, portalAnswer(serverId));
  const client = entranceClient(gateway);
  const initialized = await client.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-06-18', capabilities: { sampling: {}, roots: { listChanged: true } }, clientInfo: { name: 'agent', version: '1' } } },
  { headers: { 'mcp-protocol-version': '2025-06-18' } });
  assert.equal(initialized.status, 200);
  assert.equal(initialized.headers.get('mcp-session-id'), 'synthetic-session');
  assert.equal(initialized.headers.get('set-cookie'), null);
  const init = await initialized.json();
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: true } });
  assert.equal(init.result.instructions, 'Synthetic instructions.');
  const [first] = calls;
  assert.equal(first.url, PORTAL_MCP);
  assert.equal(first.redirect, 'manual');
  assert.equal(first.headers['cf-access-client-id'], AGENT_CLIENT);
  assert.equal(first.headers['cf-access-client-secret'], AGENT_SECRET);
  assert.equal(first.headers['mcp-protocol-version'], '2025-06-18');
  assert.equal(first.headers.authorization, undefined);
  assert.deepEqual(first.body.params.capabilities, {});
  const session = { 'mcp-session-id': 'synthetic-session' };
  const listed = await (await client.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { headers: session })).json();
  assert.deepEqual(listed.result.tools.map(({ name }) => name), ['company_context__company_search']);
  assert.equal(listed.result.nextCursor, 'page-2');
  assert.equal(calls[1].headers['mcp-session-id'], 'synthetic-session');
  const args = { query: 'synthetic', nested: { b: 2, a: 1 } };
  const called = await client.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'company_context__company_search', arguments: args } }, { headers: session });
  assert.equal(called.status, 200);
  assert.equal((await called.json()).result.content[0].text, 'synthetic result');
  assert.deepEqual(calls[2].body, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: `${serverId}_company_search`, arguments: args } });
  const portalCount = calls.length;
  for (const name of ['company_context__company_prepare', `${serverId}_company_search`, 'portal_list_servers']) {
    const refused = await (await client.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name } })).json();
    assert.deepEqual(refused, { jsonrpc: '2.0', id: 4, error: { code: -32602, message: 'Unknown tool' } });
  }
  for (const method of ['resources/list', 'prompts/list', 'sampling/createMessage', 'logging/setLevel']) {
    const refused = await (await client.send({ jsonrpc: '2.0', id: 5, method })).json();
    assert.deepEqual(refused.error, { code: -32601, message: 'Method not found' });
  }
  assert.equal((await client.send({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' })).status, 202);
  assert.equal((await client.send([{ jsonrpc: '2.0', id: 6, method: 'ping' }])).status, 400);
  assert.equal(calls.length, portalCount);
  assert.equal((await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  assert.equal(calls.length, portalCount + 1);
  await client.settled();
  const view = await gateway.view();
  assert.ok(view.agents[0].lastUsedAt);
  assert.deepEqual(view.agentCalls.map(({ tool, outcome }) => [tool, outcome]), [
    ['portal_list_servers', 'refused'], [`${serverId}_company_search`, 'refused'],
    ['company_context__company_prepare', 'refused'], ['company_context__company_search', 'ok'],
  ]);
  assert.ok(view.agentCalls[3].responseBytes > 0);
  // Neither the secret nor the call's arguments or result are kept anywhere.
  const stored = JSON.stringify([...gateway.objects.values()].map(({ storage }) => storage.snapshot()));
  for (const value of [AGENT_SECRET, 'synthetic result', 'nested']) assert.ok(!stored.includes(value), value);
}));

test('the entrance resolves aliases against the source allowlist on every request', () => fixture(async (gateway) => {
  const { sourceId, serverId } = await agentBehindEntrance(gateway);
  const calls = syntheticPortal(gateway, portalAnswer(serverId));
  const client = entranceClient(gateway);
  const call = async (name) => (await client.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name } })).json();
  const revision = gateway.managementStorage.snapshot(SOURCES_KEY).revision;
  const enabledTools = ['company_prepare', 'company_search'];
  const aliased = await putInstalledTools(gateway, sourceId, revision, enabledTools, {
    body: { schemaVersion: 1, revision, enabledTools, toolMetadata: [{ name: 'company_search', alias: 'lookup' }] },
  });
  assert.equal(aliased.status, 200, await aliased.clone().text());
  assert.equal((await call('company_context__lookup')).result.isError, false);
  assert.equal(calls[0].body.params.name, `${serverId}_lookup`);
  assert.equal((await call('company_context__company_search')).error.code, -32602);
  const narrowed = await putInstalledTools(gateway, sourceId, revision + 1, ['company_prepare']);
  assert.equal(narrowed.status, 200, await narrowed.clone().text());
  assert.equal((await call('company_context__lookup')).error.code, -32602);
  assert.equal((await call('company_context__company_search')).error.code, -32602);
  assert.equal((await call('company_context__company_prepare')).error.code, -32602);
  await client.settled();
  assert.equal(calls.length, 1);
}));

test('the entrance filters a tools list sent as server-sent events and passes a streamed call through', () => fixture(async (gateway) => {
  const { serverId } = await agentBehindEntrance(gateway);
  const sse = (events) => new Response(events.map((event) => `event: message\ndata: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } });
  syntheticPortal(gateway, (body) => body.method === 'tools/list'
    ? sse([{ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info' } }, { jsonrpc: '2.0', id: body.id, result: { tools: [
      { name: `${serverId}_company_search`, inputSchema: { type: 'object' } }, { name: `${serverId}_company_prepare`, inputSchema: { type: 'object' } },
    ] } }])
    : sse([{ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } },
      { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'streamed' }], isError: true } }]));
  const client = entranceClient(gateway);
  const listed = await client.send({ jsonrpc: '2.0', id: 'list', method: 'tools/list' });
  assert.match(listed.headers.get('content-type'), /^text\/event-stream/u);
  const events = (await listed.text()).trim().split('\n\n').map((block) => JSON.parse(block.split('\n').find((line) => line.startsWith('data: ')).slice(6)));
  assert.equal(events[0].method, 'notifications/message');
  assert.deepEqual(events[1].result.tools.map(({ name }) => name), ['company_context__company_search']);
  const called = await client.send({ jsonrpc: '2.0', id: 'call', method: 'tools/call', params: { name: 'company_context__company_search', arguments: {} } });
  assert.match(await called.text(), /"streamed"/u);
  await client.settled();
  assert.equal((await gateway.view()).agentCalls[0].outcome, 'tool_error');
}));

for (const answer of ['redirect', 'forbidden']) {
  test(`a Portal ${answer} is never followed or shown to the agent`, () => fixture(async (gateway) => {
    await agentBehindEntrance(gateway);
    const calls = syntheticPortal(gateway, () => answer === 'redirect'
      ? new Response(null, { status: 302, headers: { location: 'https://example.cloudflareaccess.com/cdn-cgi/access/login' } })
      : new Response('<html>Forbidden</html>', { status: 403, headers: { 'content-type': 'text/html' } }));
    const client = entranceClient(gateway);
    const response = await client.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'company_context__company_search' } });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { schemaVersion: 1, error: 'portal_denied' });
    assert.equal(response.headers.get('location'), null);
    assert.equal(calls.length, 1);
    await client.settled();
    assert.equal((await gateway.view()).agentCalls[0].outcome, 'portal_denied');
  }));
}

test('each agent is rate limited before its request reaches the Portal', () => fixture(async (gateway) => {
  const { serverId } = await agentBehindEntrance(gateway);
  const calls = syntheticPortal(gateway, portalAnswer(serverId));
  const client = entranceClient(gateway);
  for (let index = 0; index < 120; index += 1) {
    assert.equal((await client.send({ jsonrpc: '2.0', id: index, method: 'ping' })).status, 200);
  }
  const limited = await client.send({ jsonrpc: '2.0', id: 120, method: 'ping' });
  assert.equal(limited.status, 429);
  assert.match(limited.headers.get('retry-after'), /^[1-9][0-9]*$/u);
  assert.equal(calls.length, 120);
}));

test('turning the entrance off detaches its hostname, and gateway removal waits for it', () => fixture(async (gateway) => {
  const { view, sourceId } = await agentBehindEntrance(gateway);
  // Without agent policies, the entrance alone still holds removal.
  await savedTeam(gateway, view, { agents: [agent({ sourceIds: [sourceId], enabled: false })] });
  const refused = await gateway.api('/api/teardown-actions', { method: 'POST', body: { schemaVersion: 1 }, currentTeardown: true });
  assert.deepEqual(await refused.json(), { schemaVersion: 1, error: 'teardown_agents_present' });
  const off = await gateway.api('/api/agent-entrance', { method: 'DELETE', body: {} });
  assert.equal(off.status, 200, await off.clone().text());
  assert.equal((await off.json()).status, 'off');
  assert.equal(gateway.provider.domains.size, 0);
  assert.equal((await entranceClient(gateway).send({ jsonrpc: '2.0', id: 1, method: 'ping' })).status, 404);
  const retried = await gateway.api('/api/teardown-actions', { method: 'POST', body: { schemaVersion: 1 }, currentTeardown: true });
  assert.notEqual((await retried.json()).error, 'teardown_agents_present');
}));

test('only a person with dashboard access turns the entrance on, at one name directly under the zone', () => fixture(async (gateway) => {
  gateway.env.ANKKA_SERVICE_CLIENT_ID = SERVICE_CLIENT;
  const baseline = gateway.provider.requests.length;
  const service = await gateway.serviceApi('/api/agent-entrance', { method: 'POST', body: { schemaVersion: 1, hostname: ENTRANCE_HOST } });
  assert.equal(service.status, 403);
  assert.deepEqual(await service.json(), { schemaVersion: 1, error: 'service_operation_denied' });
  for (const hostname of ['manage.example.com', 'mcp.example.com', 'agents.other.test', 'a.b.example.com', 'AGENTS.example.com', 'example.com']) {
    const response = await gateway.api('/api/agent-entrance', { method: 'POST', body: { schemaVersion: 1, hostname } });
    assert.equal(response.status, 400, hostname);
  }
  const outside = await worker.fetch(new Request(`https://${ENTRANCE_HOST}/api/agent-entrance`, { method: 'POST',
    headers: await gateway.headers(), body: canonicalJson({ schemaVersion: 1, hostname: ENTRANCE_HOST }) }), gateway.env);
  assert.equal(outside.status, 404);
  assertNoMutation(gateway.provider, baseline);
}));

test('a lost answer to attaching the hostname is resolved by listing it, never attached twice', () => fixture(async (gateway) => {
  let dropped = false;
  gateway.provider.hook(({ record }) => {
    if (dropped || record.method !== 'PUT' || !record.pathname.endsWith('/workers/domains')) return undefined;
    dropped = true;
    gateway.provider.domains.set('synthetic-lost-domain', { id: 'synthetic-lost-domain', hostname: record.body.hostname,
      service: record.body.service, zone_id: record.body.zone_id, zone_name: 'example.com', environment: 'production' });
    return Response.json({ success: false, errors: [], messages: [], result: null }, { status: 500 });
  });
  const lost = await gateway.api('/api/agent-entrance', { method: 'POST', body: { schemaVersion: 1, hostname: ENTRANCE_HOST } });
  assert.equal(lost.status, 502);
  assert.equal((await gateway.view()).agentEntrance.status, 'attaching');
  const resumed = await gateway.api('/api/agent-entrance', { method: 'POST', body: { schemaVersion: 1, hostname: ENTRANCE_HOST } });
  assert.equal(resumed.status, 200, await resumed.clone().text());
  assert.equal((await resumed.json()).status, 'on');
  assert.equal(gateway.provider.requests.filter(({ method, pathname }) => method === 'PUT' && pathname.endsWith('/workers/domains')).length, 1);
  assert.deepEqual([...gateway.provider.domains.keys()], ['synthetic-lost-domain']);
}));
