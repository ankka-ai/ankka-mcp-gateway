# Curating a gateway

A gateway with a dozen sources and several hundred tools answers a question
well only when the model opens the right source first and keeps the numbers
from different sources apart. This page is the practice that gets a gateway
there and keeps it there. It is generic; the examples are synthetic.

## Source selection and team knowledge

Name each source clearly and keep tool descriptions specific to the operation.
Use [Gateway Essentials](GATEWAY_FEEDBACK.md) to collect feedback and publish
the [Start Here skill](GATEWAY_START_HERE.md) through the Portal. It gives
clients that support Skills over MCP a short guide to choosing sources before
an investigation.

Keep longer methods, definitions and examples in a wiki or documentation
server that your team controls. Point to those pages from the skill so your
team maintains each explanation in one place.

## What goes where

| Content | Where it lives | Why |
| --- | --- | --- |
| Which company a source serves | Gateway: Company on every source | It is in the server name the model sees before any search. |
| What a tool does, its arguments, its limits | The upstream source | Schemas and descriptions belong to the implementation. |
| Which source owns which facts, joins, freshness, caveats | Start Here skill | One text to maintain instead of a copy per tool. |
| How to work a cross-source question | Knowledge source: one method page | Stable across sources; the model loads it on demand. |
| Team vocabulary (campaign names, periods, segments) | Knowledge source: one page | Words the questions use and no API knows. |
| A pointer from a tool to the map | Gateway: one sentence on a source's entry tools | Enough to route; never ownership paragraphs in descriptions. |
| What misled a session | Gateway Essentials | Reports reach the operator with source and tool attached. |

## The pass

Run it when a gateway goes to a team, after a source changes its tools, and a
few times a year regardless.

1. **Measure.** Count servers and tools per source. In Code Mode, run the
   Portal's own search for the five words your team's questions use most and
   note how many tools each returns. A noisy result is the problem to fix.
2. **Remove only what nobody uses.** Ask. A source nobody needs leaves the
   Team assignment; a tool family nobody uses leaves the allowlist. Keep the
   rest, including write tools: the model's selection problem is solved with
   context, not subtraction, and allowlists are not a permission boundary.
3. **Write the map once.** Use `set_gateway_guide` to describe what each
   source covers, its limitations, entry tools, joins and freshness. Distinguish
   your own measurements from platform attribution and behavioural data.
4. **Set Company on every source** and reconnect a client to confirm the
   prefix appears in the connected-server list.
5. **Add the pointer.** On each third-party source's two or three entry tools,
   append one sentence naming the map page. Use the installed-tool editor;
   the override replaces the upstream text, so keep the upstream text and add
   the sentence. For sources your own team builds, change the description at
   the source instead, and file a feedback report to ask for it.
6. **Collect representative questions.** Ten real questions the dashboards do
   not answer, written the way people ask them. They are the test set. Keep
   them with the map.
7. **Verify routing, not answers.** In a fresh session with both the gateway
   and the knowledge source connected, ask each question and record which
   source the model opens first, whether it read the map before touching
   data, and whether it labelled measured, attributed and behavioural
   numbers. Fix the map or a pointer, not the question.
8. **Read the feedback.** Open reports name the source and tool that misled a
   session. A report about a third-party source becomes an override; a report
   about your own source goes to its owner; a report about routing goes into
   the map.

## Rules that held up

- One map in one place. The moment ownership text appears in a tool
  description it has a second copy to maintain, and a third.
- Pointer, not paragraphs. A tool description says what the tool does and
  where the map is, and nothing about other sources.
- Third-party sources get gateway overrides; self-built sources get fixed
  upstream, with a feedback report as the request.
- Measured, attributed and behavioural numbers are three things. Say which
  one a number is before comparing it with another.
- Check the latest available date per source before trusting recent days.
- Descriptions guide selection. Allowlists and upstream permissions enforce
  it. Nothing on this page changes what a session is allowed to do.

## What this does not do

It does not prove that a client makes its model read the map first. The only
evidence is the fresh-session check in step 7, repeated per client and per
connection mode. Keep the questions, the map and the results in your own
account or wiki; this repository holds the practice, not any team's content.

See [MCP context choices](MCP_CONTEXT.md) for which gateway field reaches the
model when, and [Customize installed tools](TOOL_METADATA.md) for the editor.
