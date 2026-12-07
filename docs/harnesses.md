# Connecting an agent harness

specboard is harness-agnostic by construction: all state lives in one local daemon, and agents reach it through whichever of three doors their harness supports.

| Door | When to use | How |
|---|---|---|
| **MCP (stdio)** | Any harness with MCP support (Claude Code, Codex, Gemini CLI, Cursor, ...) | Register `node /abs/path/dist/mcp/server.js` as a stdio server. The server auto-starts the daemon. |
| **CLI** | Harnesses with a shell but no MCP, or scripts | `specboard call <tool> --board <id> --args '<json>'`, `specboard events <board> --wait 20` |
| **HTTP** | Anything else | `POST http://127.0.0.1:4777/api/tools/<tool>` with `Authorization: Bearer <token>` and the tool arguments as the JSON body. The token is in `~/.specboard/auth.json` (mode 0600; send it only after `GET /api/health?nonce=<hex>` returns the matching `proof`, see `docs/security.md`). Send `x-specboard-events: none` if you only read and do not want pending user events attached to the response. |

All three call the same tool definitions (`src/shared/tools.ts`) and return the same JSON.

## Registering the MCP server

Claude Code:

```bash
claude mcp add specboard -- node /absolute/path/to/specboard/dist/mcp/server.js
```

Everything else: add a stdio server entry with `command` `node` and `args` `["/absolute/path/to/specboard/dist/mcp/server.js"]` to that harness's MCP configuration (the file and key names differ per harness; check its documentation). Optional environment variables (voice, port) go in the same entry's `env`. Never put real keys in a file you commit.

> Status: the stdio server is exercised in CI by the official MCP SDK client (`test/mcp.test.ts`). Claude Code is the expected first real harness; others use the same protocol but have not been run by hand yet.

## Hearing the user

The user's questions are the point, so there are three delivery paths. Use whichever your harness can do; they can be combined.

1. **Piggy-backed (zero setup).** Every tool result includes a `user_events` array when something is pending: questions (with the step they were asked on and the selected nodes), Stop/Resume, drags (`edited`), hand edits sent with the page's Send to agent button (`board_edits`, with the user's note), and `done` when the script finishes. An agent that keeps working with the board sees them on its next call.
2. **Long-poll.** Call `board_events` (or `specboard events <board> --wait 25`) to block until the user says something. The workflow in the server instructions has the agent do this after presenting, in a loop, until the user is satisfied.
3. **Webhook push.** Set `SPECBOARD_WEBHOOK_URL` (and optionally `SPECBOARD_WEBHOOK_TOKEN`) on the daemon and every event is POSTed as `{"source":"specboard","board":"<id>","event":{...}}` with `Authorization: Bearer <token>`. Use this to wake a harness that is otherwise idle, for example by injecting a prompt into a session.

A harness that can only act when prompted will see questions at its next turn. That is a property of the harness, not of specboard: hard interruption mid-generation needs a host-specific adapter (for example a Claude Code prompt-submit hook, or an ACP/app-server bridge). Those adapters are future work and would sit on the webhook.

## Suggested agent workflow

`specboard guide` prints the instructions the MCP server sends. In short: `board_open`, build the whole structure with `board_draw`, write the narration with `board_present` (high level first, one section per detail), then `board_events` to take questions, answering with `board_say` plus `board_draw` and `board_present` with `mode: "replace_from"` to rewrite the remainder of the script.

## Reveal and camera semantics (worth knowing when writing scripts)

- A step's `show` lists what appears when the step starts. Ids never listed in any `show` are always visible.
- Naming a **section** in `show` (or as the step's `section`) means that section and its own nodes, **not** its child sections. List a child section in a later step to drill down. In cues (`focus`, `pulse`, `point`), a section means its whole subtree.
- A cue's `at` phrase syncs it to the moment that sentence begins.
