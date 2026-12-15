import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cloudflareProvider, installReadyGateway } from '../../../test/payload-lifecycle.mjs';
import { installedSourceRuntime } from './installed-source-runtime.mjs';

const origin = 'https://manage.example.com';

test('a reviewed catalogue and a later unreviewed change survive a SQLite restart and an upstream outage', async () => {
  let offline = false;
  const provider = cloudflareProvider({ onRequest({ record }) {
    if (offline && record.pathname.includes('/mcp/servers/')) return new Response(null, { status: 503 });
  } });
  const gateway = await installReadyGateway({ provider });
  gateway.env.ANKKA_MANAGEMENT_TOKEN = 'synthetic-fixture-only';
  const management = Object.fromEntries(await gateway.objects.get('v1:management').storage.list());
  const { sources: [source] } = management['ankka-mcp-gateway/management-sources/v1'];
  const endpoint = `${origin}/sources/${source.id}/tools`;
  const directory = await mkdtemp(join(tmpdir(), 'ankka-catalogue-'));
  let runtime;
  const tools = async (input) => {
    const response = await runtime.dispatchFetch(endpoint, {
      method: input ? 'PUT' : 'GET', headers: { 'content-type': 'application/json', 'x-ankka-actor-email': 'admin@example.com' },
      body: input ? JSON.stringify(input) : undefined,
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  try {
    const boot = await installedSourceRuntime(gateway, directory);
    runtime = boot();
    await runtime.ready;
    for (const name of ['management', gateway.env.ANKKA_INSTALL_ID]) {
      const seed = Object.fromEntries(await gateway.objects.get(`v1:${name}`).storage.list());
      const response = await runtime.dispatchFetch(`${origin}/fixture/seed`, {
        method: 'POST', headers: { 'x-fixture-root': String(name !== 'management') }, body: JSON.stringify(seed),
      });
      assert.equal(response.status, 200);
    }
    const initial = await tools();
    await tools({ schemaVersion: 1, revision: initial.revision, enabledTools: initial.enabledTools, catalogueDigest: initial.review.digest });
    const { server } = provider.state;
    server.tools.push({ name: 'company_lookup', inputSchema: { type: 'object', description: 'Raw schema stays upstream' } });
    const changed = await tools();
    assert.deepEqual(changed.review.changes.map(({ name, status }) => [name, status]), [['company_lookup', 'new']]);
    assert.ok(changed.review.reviewedAt);
    await runtime.dispose();
    offline = true;
    runtime = boot();
    await runtime.ready;
    const cached = await tools();
    assert.equal(cached.review.error, 'unavailable');
    assert.equal(cached.review.checkedAt, changed.review.checkedAt);
    assert.equal(cached.review.reviewedAt, changed.review.reviewedAt);
    assert.deepEqual(cached.tools, changed.tools);
    assert.deepEqual(cached.enabledTools, initial.enabledTools);
    const snapshot = await (await runtime.dispatchFetch(`${origin}/fixture/state`)).text();
    assert.ok(!snapshot.includes('Raw schema stays upstream'));
    assert.ok(!snapshot.includes(gateway.env.ANKKA_MANAGEMENT_TOKEN));
    offline = false;
    assert.deepEqual((await tools()).review.changes, changed.review.changes);
  } finally {
    await runtime?.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
