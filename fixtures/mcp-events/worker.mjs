// A disposable upstream that offers one MCP event type by push delivery, as
// Cloudflare's Portal requires: MCP 2026-07-28 only, over Streamable HTTP, with
// a replay cursor. It holds no state. Ticks are numbered from the clock, so any
// instance can resume any cursor. See docs/MCP_EVENTS.md.
import * as v from 'valibot';

const PROTOCOL_VERSION = '2026-07-28';
const PROTOCOL_VERSION_META = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_CAPABILITIES_META = 'io.modelcontextprotocol/clientCapabilities';
const SERVER_INFO_META = 'io.modelcontextprotocol/serverInfo';
const SUBSCRIPTION_ID_META = 'io.modelcontextprotocol/subscriptionId';
const MAX_BODY_BYTES = 64 * 1024;
const MAX_REPLAY_TICKS = 30;

const EVENTS_EXTENSION = 'io.modelcontextprotocol/events';
const EVENTS_FIXTURE_EVENT = 'fixture.tick';
// Select only the first when you install this source. The second shows that the
// Portal's tool allowlist is in force while you check what it does to events.
const EVENTS_FIXTURE_TOOLS = Object.freeze(['events_fixture_selected', 'events_fixture_unselected']);

const SERVER_INFO = Object.freeze({ name: 'ankka-synthetic-mcp-events', version: '1.0.0' });
const EMPTY_INPUT = Object.freeze({ type: 'object', properties: {}, additionalProperties: false });
const TOOLS = EVENTS_FIXTURE_TOOLS.map((name) => Object.freeze({
  name,
  description: 'Returns a constant from the disposable Ankka events fixture.',
  inputSchema: EMPTY_INPUT,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}));
const EVENT_TYPE = Object.freeze({
  name: EVENTS_FIXTURE_EVENT,
  description: 'Fires at a fixed interval with a synthetic tick number.',
  delivery: ['push'],
  inputSchema: EMPTY_INPUT,
  payloadSchema: { type: 'object', properties: { tick: { type: 'integer' } }, required: ['tick'], additionalProperties: false },
});
const NAMED_METHODS = ['tools/call', 'events/stream', 'events/poll', 'events/subscribe'];
const messageSchema = v.looseObject({
  jsonrpc: v.literal('2.0'), id: v.optional(v.union([v.string(), v.number()])), method: v.string(),
  params: v.optional(v.record(v.string(), v.unknown()), {}),
});
// What MCP 2026-07-28 requires on every request. A server must refuse a
// request without them, and this one speaks no older protocol.
const paramsSchema = v.looseObject({
  _meta: v.looseObject({ [PROTOCOL_VERSION_META]: v.string(), [CLIENT_CAPABILITIES_META]: v.record(v.string(), v.unknown()) }),
  name: v.optional(v.string()),
  arguments: v.optional(v.record(v.string(), v.unknown()), {}),
  cursor: v.optional(v.nullable(v.string()), null),
  maxAgeMs: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
});
const HEADERS = Object.freeze({ 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });

/**
 * Tests shorten the interval and the stream's lifetime; a deployment uses the
 * defaults. workerd refuses a module that exports a plain constant, so this and
 * the handler are the only exports.
 */
export function createEventsFixture({ now = Date.now, tickMs = 10_000, maxStreamMs = 5 * 60_000 } = {}) {
  const tickAt = (time) => Math.floor(time / tickMs);

  function stream(id, params) {
    const started = now();
    const current = tickAt(started);
    let position = current;
    let truncated = false;
    if (params.cursor !== null) {
      const requested = /^[0-9]{1,15}$/u.test(params.cursor) ? Number(params.cursor) : -1;
      const oldest = Math.max(current - MAX_REPLAY_TICKS,
        params.maxAgeMs === undefined ? 0 : Math.ceil((started - params.maxAgeMs) / tickMs) - 1);
      // A cursor this fixture never issued starts from now, as a gap.
      position = requested < 0 || requested > current ? current : Math.max(requested, oldest);
      truncated = position !== requested;
    }
    const _meta = { [SUBSCRIPTION_ID_META]: id };
    const encoder = new TextEncoder();
    let timer;
    const body = new ReadableStream({
      start(controller) {
        const send = (frame) => controller.enqueue(encoder.encode(`data: ${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n\n`));
        const notify = (name, values) => send({ method: `notifications/events/${name}`, params: { ...values, _meta } });
        // A tick always arrives well inside the granted interval, so it is the
        // only liveness signal and no separate heartbeat is ever due.
        notify('active', { cursor: String(position), truncated, heartbeatMs: tickMs * 3 });
        const advance = () => {
          const time = now();
          while (position < tickAt(time)) {
            position += 1;
            notify('event', { eventId: `tick-${position}`, name: EVENTS_FIXTURE_EVENT,
              timestamp: new Date(position * tickMs).toISOString(), data: { tick: position }, cursor: String(position) });
          }
          if (time - started < maxStreamMs) return;
          clearInterval(timer);
          send({ id, result: { resultType: 'complete', _meta } });
          controller.close();
        };
        timer = setInterval(advance, tickMs);
        advance();
      },
      cancel() { clearInterval(timer); },
    });
    return new Response(body, { headers: { ...HEADERS, 'content-type': 'text/event-stream' } });
  }

  return async function handle(request) {
    if (new URL(request.url).pathname !== '/mcp') return new Response(null, { status: 404, headers: HEADERS });
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...HEADERS, allow: 'POST' } });
    const text = await request.text();
    let input = null;
    try { input = text.length <= MAX_BODY_BYTES ? JSON.parse(text) : null; } catch { /* Refused as an invalid request below. */ }
    const message = v.safeParse(messageSchema, input);
    const id = message.success ? message.output.id ?? null : null;
    const answer = (status, body) => Response.json({ jsonrpc: '2.0', id, ...body }, { status, headers: HEADERS });
    const failed = (status, code, reason, data) => answer(status, { error: { code, message: reason, data } });
    const complete = (result) => answer(200, { result: { resultType: 'complete', ...result, _meta: { [SERVER_INFO_META]: SERVER_INFO } } });
    if (!message.success) return failed(400, -32600, 'Invalid request');

    const { method } = message.output;
    const parsed = v.safeParse(paramsSchema, message.output.params);
    if (!parsed.success) return failed(400, -32602, 'Invalid params');
    const params = parsed.output;
    const meta = params._meta;
    const named = NAMED_METHODS.includes(method);
    if (request.headers.get('mcp-protocol-version') !== meta[PROTOCOL_VERSION_META] ||
        request.headers.get('mcp-method') !== method ||
        (named && request.headers.get('mcp-name') !== params.name)) return failed(400, -32020, 'HeaderMismatch');
    if (meta[PROTOCOL_VERSION_META] !== PROTOCOL_VERSION) {
      return failed(400, -32022, 'Unsupported protocol version', { supported: [PROTOCOL_VERSION], requested: meta[PROTOCOL_VERSION_META] });
    }
    if (id === null) return new Response(null, { status: 202, headers: HEADERS });

    if (method === 'server/discover') {
      return complete({ supportedVersions: [PROTOCOL_VERSION], ttlMs: 0, cacheScope: 'public',
        capabilities: { tools: {}, extensions: { [EVENTS_EXTENSION]: {} } } });
    }
    if (method === 'tools/list') return complete({ tools: TOOLS, ttlMs: 0, cacheScope: 'public' });
    if (method === 'events/list') return complete({ events: [EVENT_TYPE] });
    if (!named) return failed(404, -32601, 'Method not found');
    if (method === 'tools/call') {
      if (!EVENTS_FIXTURE_TOOLS.includes(params.name)) return failed(200, -32602, 'Unknown tool');
      return complete({ content: [{ type: 'text', text: `${params.name} ok` }], isError: false });
    }
    if (params.name !== EVENTS_FIXTURE_EVENT) return failed(200, -32023, 'NotFound', { kind: 'event' });
    if (method !== 'events/stream') {
      return failed(200, -32026, 'Unsupported', { feature: 'deliveryMode', value: method === 'events/poll' ? 'poll' : 'webhook' });
    }
    if (Object.keys(params.arguments).length > 0) return failed(200, -32602, 'Invalid params');
    return stream(id, params);
  };
}

export default { fetch: createEventsFixture() };
