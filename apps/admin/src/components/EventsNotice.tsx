/**
 * Cloudflare's Portal forwards a connector's events to whoever is assigned to it and has no allowlist for them, and the
 * gateway cannot see whether a connector offers any. Say so wherever tools are chosen or connectors are assigned.
 */
export function EventsNotice() {
  return (
    <p className="mt-2 max-w-[80ch] text-xs leading-5 text-kumo-subtle">
      Some connectors also send events, such as a new incident. Choosing tools does not limit events: everyone assigned to a connector may receive them.{' '}
      <a className="underline underline-offset-4" href="https://github.com/ankka-ai/ankka-mcp-gateway/blob/main/docs/MCP_EVENTS.md" target="_blank" rel="noreferrer">How events work</a>
    </p>
  )
}
