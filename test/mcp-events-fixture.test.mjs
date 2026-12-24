import assert from 'node:assert/strict';
import test from 'node:test';

import { createEventsFixture } from '../fixtures/mcp-events/worker.mjs';
import { inspectMcpSource } from '../payload/worker/index.js';

const ENDPOINT = 'https://events.example.net/mcp';
const TICK = 1_000;
const EVENT = 'fixture.tick';
const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };

function call(handle, method, params = {}, named = params.name) {
  const headers = new Headers({ 'content-type': 'application/json', 'mcp-protocol-version': '2026-07-28', 'mcp-method': method });
  if (named) headers.set('mcp-name', named);
  return handle(new Request(ENDPOINT, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params: { _meta: META, ...params } }),
  }));
}

/** Every frame of a stream that ends at once: the backlog, then the final result. */
async function frames(params) {
  const handle = createEventsFixture({ now: () => 100 * TICK, tickMs: TICK, maxStreamMs: 0 });
  const response = await call(handle, 'events/stream', { name: EVENT, ...params });
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  return (await response.text()).trim().split('\n\n').map((frame) => JSON.parse(frame.slice('data: '.length)));
}
const cursors = (list) => list.filter((frame) => frame.method === 'notifications/events/event').map((frame) => frame.params.cursor);

test('the gateway discovers a source that speaks only MCP 2026-07-28', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = createEventsFixture();
  try {
    const source = await inspectMcpSource(ENDPOINT);
    assert.equal(source.protocolVersion, '2026-07-28');
    assert.equal(source.authMode, 'none');
    assert.deepEqual(source.tools.map((tool) => tool.name), ['events_fixture_selected', 'events_fixture_unselected']);
  } finally { globalThis.fetch = originalFetch; }
});

test('the fixture advertises one push event type and no other delivery mode', async () => {
  const handle = createEventsFixture();
  const discovered = (await (await call(handle, 'server/discover')).json()).result;
  assert.deepEqual(discovered.capabilities.extensions, { 'io.modelcontextprotocol/events': {} });
  const { events } = (await (await call(handle, 'events/list')).json()).result;
  assert.deepEqual(events.map(({ name, delivery }) => ({ name, delivery })), [{ name: EVENT, delivery: ['push'] }]);
  for (const method of ['events/poll', 'events/subscribe']) {
    assert.equal((await (await call(handle, method, { name: EVENT })).json()).error.code, -32026);
  }
  assert.equal((await (await call(handle, 'events/stream', { name: 'fixture.unknown' })).json()).error.code, -32023);
  const mismatched = await call(handle, 'events/stream', { name: EVENT }, 'fixture.other');
  assert.equal(mismatched.status, 400);
  assert.equal((await mismatched.json()).error.code, -32020);
});

test('a stream starts from now, replays from a cursor and reports a gap', async () => {
  const fresh = await frames({ cursor: null });
  assert.deepEqual(fresh[0].params, { cursor: '100', truncated: false, heartbeatMs: 3 * TICK,
    _meta: { 'io.modelcontextprotocol/subscriptionId': 7 } });
  assert.deepEqual(cursors(fresh), []);
  assert.deepEqual(fresh.at(-1), { jsonrpc: '2.0', id: 7,
    result: { resultType: 'complete', _meta: { 'io.modelcontextprotocol/subscriptionId': 7 } } });

  const resumed = await frames({ cursor: '97' });
  assert.equal(resumed[0].params.truncated, false);
  assert.deepEqual(cursors(resumed), ['98', '99', '100']);

  const stale = await frames({ cursor: '1' });
  assert.equal(stale[0].params.truncated, true);
  assert.equal(cursors(stale).length, 30);
  const bounded = await frames({ cursor: '90', maxAgeMs: 2 * TICK });
  assert.equal(bounded[0].params.truncated, true);
  assert.deepEqual(cursors(bounded), ['98', '99', '100']);
  const unknown = await frames({ cursor: 'not-issued-here' });
  assert.deepEqual([unknown[0].params.cursor, unknown[0].params.truncated], ['100', true]);
});

test('a live stream delivers new ticks and stops when the client leaves', async () => {
  let time = 100 * TICK;
  const handle = createEventsFixture({ now: () => (time += 5), tickMs: 5 });
  const response = await call(handle, 'events/stream', { name: EVENT });
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let received = '';
  while (!received.includes('notifications/events/event')) received += (await reader.read()).value;
  await reader.cancel();
  const stopped = time;
  await new Promise((resolve) => { setTimeout(resolve, 40); });
  assert.equal(time, stopped);
});
