# MCP Events

[MCP Events](https://modelcontextprotocol.io/extensions/events/overview) lets
a client subscribe to something that happens in a connected system, such as a
new incident, and start working when it arrives. The extension is in beta.
Cloudflare's Portal [supports it since 18 December 2026](https://developers.cloudflare.com/changelog/post/2026-12-18-mcp-portals-events/).

Your gateway configures the Portal and does not carry ordinary MCP traffic, so
events reach your users without an Ankka setting or update. That also means
you cannot turn them off, or choose event types, in the gateway today. The
dashboard says so where you choose a connector's tools and where you assign
connectors to people. It shows the same notice for every connector you add,
because the gateway cannot see whether a protected one offers events.

> **Tool selection does not cover events.** Cloudflare documents event access
> per connector, and its Portal API has an allowlist for tools and one for
> prompts but none for event types. Assume that everyone assigned to a connector
> can receive every event it offers, including types the provider adds later.
> We have not yet confirmed this against a live Portal.

## What an event needs

| Part | Requirement |
| --- | --- |
| Connector | MCP `2026-07-28` over Streamable HTTP, push delivery (`events/stream`) and a replay cursor for the event type. |
| Portal | Your existing Portal address. It prefixes each event with the server ID, as it does tools. It refuses polling, webhooks and event types without replay. |
| Client | Push delivery on MCP `2026-07-28`. See the [client matrix](https://modelcontextprotocol.io/extensions/client-matrix). |

On 24 December 2026 the matrix lists push for Claude Code, OpenCode and Docker
Agent among others. ChatGPT is listed for webhooks only, so it cannot receive
events through a Portal. Claude on the web and desktop are not listed for events.
Claude Code needs
[an opt-in and a local interactive session](https://code.claude.com/docs/en/mcp#subscribe-to-events-from-an-mcp-server).

## Who receives what

- **Assignment decides.** Cloudflare checks a person's access to the connector
  when the stream opens and while it is active, and ends the stream when they
  lose access. Use Team to limit who can receive a connector's events.
- **A shared sign-in shares its events.** With an operator-connected source,
  every assigned person can receive whatever the shared account can see. The
  provider does not filter events per person. Before you assign such a connector
  widely, check which events its provider offers and connect it with a narrowly
  scoped account.
- **An event is untrusted text.** It can carry a prompt injection, and it can
  start work while nobody is watching. Receiving one grants nothing: the tool
  calls that follow still go through your tool selection and the provider.
- **Agents.** The [agent entrance](AGENT_ACCESS.md#agent-entrance) forwards no
  event method. An agent that connects straight to the Portal with its service
  token is not limited by the entrance. Whether Cloudflare streams events to
  service tokens is not documented.
- **Logs.** Cloudflare's [Portal log fields](https://developers.cloudflare.com/logs/logpush/logpush-job/datasets/account/mcp_portal_logs/)
  record a request's method and connector. They have no field for the event name.

The gateway's own sources, including Gateway Essentials and Gateway
Management, offer no events.

## Check a live Portal

The [events fixture](../fixtures/mcp-events/worker.mjs) is a disposable public
source with constant synthetic data. It offers two tools and one event type,
`fixture.tick`, every ten seconds. It answers whether tool selection affects
events on your Portal.

1. Use a gateway release that can add sources which speak only MCP
   `2026-07-28`. Earlier releases refuse the fixture with
   `source_response_invalid`.
2. Deploy the fixture to a test account:

   ```sh
   npx wrangler deploy --config fixtures/mcp-events/wrangler.jsonc
   ```

3. In **Sources**, add its `/mcp` address. Select only
   `events_fixture_selected`, install it and assign it to yourself alone.
4. Connect Claude Code to your Portal with events turned on, and ask which MCP
   events it can subscribe to.
5. Record whether `fixture.tick` is offered, with the server ID in front, and
   whether `events_fixture_unselected` stays hidden. If the event is offered,
   tool selection does not limit events.
6. Subscribe, then take yourself off the connector in Team. Record how long the
   stream keeps delivering.
7. Repeat step 4 with `?codemode=off` on the Portal address. Cloudflare does not
   document how Code Mode affects events.
8. Remove the source and delete the Worker.

`node --test test/mcp-events-fixture.test.mjs` covers the fixture's protocol
and the gateway's discovery of it. It does not exercise Cloudflare's Portal.
