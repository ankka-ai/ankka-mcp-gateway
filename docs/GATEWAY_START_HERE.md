# Start Here skill

Gateway Essentials publishes one MCP skill called `start-here` alongside the
[feedback tools](GATEWAY_FEEDBACK.md). It helps your team decide which
connector owns a fact, when a source might mislead them and where to find
definitions or a longer method. The skill body stays in your Cloudflare account.

## Set up Gateway Essentials

1. In **Sources**, choose **Add Gateway Essentials**. Install the draft for
   `/api/feedback/mcp` and keep individual sign-in enabled.
2. In **Team**, assign Gateway Essentials to the people who should read the
   source map. The skill and the selected feedback tools share this assignment.
   Tool selection controls which feedback operations they can perform.
3. In Gateway Management, enable `get_gateway_guide` and `set_gateway_guide`
   for the operators who maintain the map. Read the current body before editing.
   Until the first edit, the gateway generates a list of installed connectors
   and their tool counts.
4. Use `set_gateway_guide` to replace the entire body with up to 16,000
   characters of Markdown or plain text. The gateway adds the skill name and
   description. Leave out YAML frontmatter, credentials and personal information.
   Every assigned user receives the same body.

A short guide can cover several tools in a few sentences.

> Use Orders for net sales and refunds. Use Web Analytics for sessions and
> channel attribution. For a conversion rate, check the reporting timezone
> and read the team's measurement guide before joining the two sources.

## Upgrading an existing gateway

An installed Gateway Feedback connector becomes Gateway Essentials at its
existing address. Its saved name, assignments, feedback permissions and reports
stay in place. You can rename it in **Sources**. Review its audience before
upgrading because anyone assigned to it can now read the saved guide.

The separate Start Here connector is retired. Its previous assignments do
not grant access to Gateway Essentials. The skill reads the existing guide
directly. Verify the skill through Gateway Essentials, then remove the retired
connector in **Sources**. Removing either connector leaves the stored guide
available to operators through Gateway Management.

## Verify the skill

Use a client that supports [Skills over MCP](https://modelcontextprotocol.io/extensions/skills/overview).
Sign in to Gateway Essentials and enable it in the Portal. In a fresh session,
check that the client discovers `start-here`, then ask a question that needs
the map. The client decides when to load a skill and may require approval.
Clients without extension support can still use the selected feedback tools.

The server advertises the extension in `server/discover` and `initialize`.
Use `skills/list` or `skills/get` to inspect the manifest and `resources/read`
to read the Markdown. The direct URI is `skill://start-here/SKILL.md`.
Through the [Cloudflare Portal](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/#skills-over-mcp),
use the URI returned by discovery because Cloudflare adds a server prefix.
Code Mode leaves skill discovery enabled. The manifest covers the exact UTF-8
bytes of the file, so an edit changes its digest. Author and edit time appear
only in the management response.
