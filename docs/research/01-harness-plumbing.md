# 01 - Harness plumbing for the live spec board (read 2026-12-06)

Tags: **[V]** verified live (primary docs or repo, fetched today), **[S]** secondary, **[U]** unconfirmed. "Prior" = `00-prior-research-2026-12-05.txt`.

## Answer

Yes. On Claude Code a spoken or typed question can reach a running interactive session with no terminal contact, and the agent can push board and transcript updates back. The weak link is **hard interrupt**: I found no documented API that cancels a turn in a user's interactive Claude Code, Gemini or Grok terminal. Claude Code mods can enforce a *boundary* stop. True cancel exists when the board server owns the session (Agent SDK, Codex app-server, ACP). Codex may allow it on a live TUI [U].

Build one local **board server** (dashboard web UI, MCP stdio face, event queue) plus a thin inbound adapter per harness. The universal fallback is **piggybacking**: every `board_*` tool result carries pending user events. Idle-blocking tools are the last resort, because they cost tokens.

## 1. Matrix

| Harness (licence, stars, last push, archived=false) | MCP client | Async push-in to a running session | Interrupt / cancel | MCP call blocking / timeout | Packaging |
|---|---|---|---|---|---|
| **Claude Code** (repo licence `null` = proprietary; 158k; 2026-12-06) | stdio, HTTP, WS [V] | **Mod** `$.prompt.submit` from a background poll: waits for idle, then starts a turn [V]. **Channels** `claude/channel` [V]. `asyncRewake` hook, exit 2 wakes idle [V]. Plugin `monitors` stream stdout lines [V]; idle wake [U]. Agent SDK / `-p --input-format stream-json` [V] | User Esc/Stop. SDK `interrupt()` [V]. A mod can answer `tool.call` and `turn.step` without running them [V], so it can enforce a stop at the next boundary (use as stop untested). Mods otherwise only observe aborts [V] | Per-server `timeout` is a hard wall clock (default ~28 h). Idle abort 5 min HTTP / 30 min stdio unless progress notifications arrive. **Call running at 2 min is auto-backgrounded**; `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0` disables [V] | `.claude-plugin/plugin.json`: skills, hooks, `mcpServers`, `channels`, `monitors`, mod hooks module [V] |
| **Codex CLI** (Apache-2.0; 137k; 2026-12-06) | stdio, streamable HTTP [V] | `codex app-server` JSON-RPC: `turn/steer`, `thread/inject_items`; `--listen ws://` is experimental, unsupported; `codex --remote ws://` attaches a TUI [V]. Server tracks per-connection "subscribers", so a second client may steer a TUI thread [U]. `codex mcp-server` **removed** [V]. Background hooks never start an idle turn [V] | `turn/interrupt` [V] | `tool_timeout_sec` default **60 s** [V] | Agent Plugins `plugin.json` + `skills/` + `mcp.json`; `.codex-plugin/` fallback; hooks only in manually installed desktop plugins [V] |
| **Gemini CLI** (Apache-2.0; 110k; 2026-12-06) | yes [V] | Model steering (experimental) is the user's own typing [V]. `gemini --acp` JSON-RPC stdio [V] | ACP cancel [U] | `timeout` default **600 000 ms** [V] | `gemini-extension.json`: mcpServers, hooks, skills, commands [V] |
| **Grok Build** (xAI; Apache-2.0; 28k; 2026-09-29) | stdio, HTTP [V] | `grok agent stdio` is an ACP server; headless stream-json is read-only, "bidirectional flows use ACP" [V] | `StopCancelled` hook on client stop [V]; ACP cancel [U] | `tool_timeout_sec` default **6000 s** [V] | Plugin marketplaces bundle skills, agents, hooks, MCP [V] |
| **Muse Code** (Meta, beta Aug 2026) | `mcp_servers`, stdio + streamable_http [V] | **None documented.** Session messaging is agent-to-agent, same machine; `muse exec --json` one-shot [V] | SIGINT exit 130 only [V] | Not documented [V absent] | Skills, `.muse/hooks.json`; plugins only as skill source [V] |
| **OpenClaw** (`openclaw/openclaw`; MIT; 396k; 2026-12-06) | MCP client + registry [V] | Gateway WS; opt-in OpenAI-compatible `/v1/chat/completions` and `/v1/responses` (bearer, `x-openclaw-session-key`); A2A 1.0 channel; webhooks; `openclaw mcp serve` bridge [V] | Default `steer` queue injects at tool boundaries, does not cancel a running tool; UI "Send now" interrupts supported tools [V] | Not read [U] | ClawHub plugins/skills; `openclaw plugins init` [V] |

**Identifications.** OpenClaw: self-hosted Gateway assistant connecting 20+ chat channels to swappable agent harnesses [V]. **Muse** = Meta's Muse Code CLI (dev.meta.ai docs [V]); closed source [S]. Its only ACP listing is an "unofficial" project [V]. **"Grok bot"** = most likely xAI's Grok Build, the only Grok coding harness found [V]; that you meant it [U]. Hermes Agent and Pi (in the local superpowers cache) are on the ACP list [V].

## 2. Cross-harness protocols

| Protocol | Adoption today | UI to running agent? |
|---|---|---|
| **ACP** (Apache-2.0, 4.8k) | Native: Gemini CLI, Grok Build, Copilot CLI, Cursor, Hermes, OpenCode. Adapters: `claude-agent-acp`, `codex-acp`. OpenClaw bridge. Meta Muse absent [V] | **Yes**: client owns session (Prompt Turn, Request Cancellation pages [V]; method names unread [U]). Best portable path, but the board server must spawn the agent |
| **MCP Apps** (spec 2026-01-26; repo licence `NOASSERTION`) | ChatGPT, Claude, VS Code, Goose, OpenClaw opt-in [V]. Claude Code treats `ui://` as host-rendered and hides it from resource lists [V]; rendering in the CLI [U] | `ui/message` posts to host chat [V], only where the iframe renders |
| **MCP Events** (Beta) | OpenCode, Hermes, OpenClaw, ChatGPT [V]; Claude Code [U] | Server-to-client push only |
| **AG-UI** (MIT, 22.7k, 1.0) | Agent frameworks incl. Claude Agent SDK; **no coding CLI listed** [V] | Yes if you host via the Agent SDK; extra layer |
| **A2A** (Apache-2.0, 26.9k) | OpenClaw channel [V] | Agent-to-agent, wrong shape |

No protocol gives "dashboard to an *already running* interactive harness". Hence per-harness adapters.

## 3. Recommended architecture

```
Browser dashboard (canvas, transcript+TTS, chat box, Stop, Mic)
     | WS/HTTP on 127.0.0.1, Host/Origin check
Board server (Node) -- event queue (ids, acks) -- MCP stdio face
     | inbound adapters per harness              | agent calls board_* tools
```

MCP tools, identical everywhere: `board_apply(ops)`, `say(text, section)`, `board_state()`, `next_user_event(wait_s)`. Every result also returns `pending_user_events[]` and `stop_requested`.

**Dashboard to agent**

| Harness | Primary | Fallbacks |
|---|---|---|
| Claude Code | **Mod**: `$.http.fetch` or `$.process.spawn` on the board's event stream, then `$.prompt.submit({text, asUser:true})` (idle wake [V]; no flag; v2.1.287+) | Channel on the same MCP server. Dev flag needs an interactive dialog every launch and is ignored under `-p` [V]. **Zero-dialog option**: board server relays into `fakechat` (Apache-2.0, in `anthropics/claude-plugins-official`, on the default allowlist, `--channels plugin:fakechat@claude-plugins-official`). It listens on `127.0.0.1:8787/ws` and accepts `{id,text}` with no token or Origin check [V]; replies leave via its `reply` tool [V]; end-to-end untested. Also `asyncRewake` (raise `timeout` past 600 s) and `monitors` |
| Codex, Gemini, Grok, Claude | Host mode: board server spawns the agent over ACP or app-server | Stop / `AfterAgent` hook long-poll returning block/deny with user text as the next prompt: Gemini [V], Claude [V], Grok [V], Codex [U], Muse [U]. Idle costs zero tokens (hook blocks outside the model) |
| Muse, others | Piggyback | `next_user_event` short poll |

**Piggyback.** The presentation is a sequence of tool calls, each a checkpoint. A question arrives in the next `board_apply` result. The skill or AGENTS.md says: "if `pending_user_events` is non-empty, stop narrating, answer, update board and transcript." No hooks, flags or blocking.

**Idle cost.** A short-poll loop is a full model request per return. At 50 s that is ~70 requests an hour, each re-reading cached context; each hit resets the cache timer (5 min or 1 h TTL) [V]. Mod, channel and `asyncRewake` spend nothing while idle, but the first event after the TTL re-bills the context. On Claude Code, use short-poll only as a last resort; keep `wait_s` under 110 s (auto-background) and at most 50 s on Codex. Progress notifications every ~20 s reset Claude's idle timer, not its wall clock [V]. Whether an auto-backgrounded call's completion wakes an idle session [U].

**Agent to dashboard.** MCP tool calls. TTS runs from `say()` text held by the board server, not harness stdout. Canvas ops go to a canvas MCP (yctimlin/mcp_excalidraw, prior). Do not depend on MCP Apps or a mod pane: pane elements are terminal text, Markdown, code, diffs and Raster/Image [V]. Use a status band and a `Link` to the dashboard.

**Interrupt, three tiers.** (1) Dashboard Stop pauses TTS and canvas instantly, no harness needed. (2) Soft: `stop_requested` in the next tool result; on Claude Code a mod also answers the next `tool.call` and `turn.step` with "user stopped" (boundary latency; the in-flight model stream is not aborted [U]). (3) Hard, host mode only: SDK `interrupt()` [V], Codex `turn/interrupt` [V], OpenClaw "Send now" [V], ACP cancel [U]. In an attached TUI the user presses Esc; the mod sees `turn.complete.isAborted` and tells the dashboard to go quiet [V].

**Degradation:** Claude Code (mod + piggyback + channel) > host mode over ACP > hook long-poll > piggyback only (Muse).

## 4. Risks

1. **Channels are a research preview.** Custom channels need the dev flag; `allowedChannelPlugins` is Team/Enterprise only; Pro/Max skip org checks [V]. A server negotiating MCP revision 2026-07-28 is **silently not registered**; set `MCP_PROTOCOL_NEGOTIATION=legacy` [V]. Events arrive grouped on the next turn, never mid-turn [V].
2. **Mods are new** (v2.1.287+), remotely disable-able, and run with your full permissions [V]. Localhost fetch limits [U].
3. **Blocking traps.** Claude backgrounds at 2 min and the agent gets a task id. Codex cuts at 60 s. A blocked call looks hung. Esc cancelling a blocked call server-side [U].
4. **Permission prompts stall** an unattended session. Pre-allow `mcp__specboard__*`, or use channel permission relay (any allowlisted sender can approve tools [V]).
5. **Prompt injection by design.** Speech-to-text and typed text become agent input; any web page can reach a localhost port. Copy the official Host/Origin guard [V]; treat input as untrusted.
6. **Licence and policy.** Claude Code is proprietary. Agent SDK doc: third parties may not offer claude.ai login, use an API key [V]. `codex-acp`, MCP spec, ext-apps and Agent Plugins spec show `NOASSERTION` on GitHub; check before depending. tldraw caveat is in prior.
7. **Young harnesses.** Muse has no documented inbound path or timeout. Grok Build blog coverage conflicts [S]; only its repo and docs were used.
8. **Latency.** Event to first tool call is seconds. Barge-in feel must come from the dashboard layer.

## Repo metadata (gh, 2026-12-06; all `archived: false`)

| Repo | Licence | Stars | Pushed |
|---|---|---|---|
| anthropics/claude-plugins-official | Apache-2.0 | 49,288 | 2026-12-06 |
| yctimlin/mcp_excalidraw | MIT | 2,724 | 2026-11-28 |
| agentclientprotocol/claude-agent-acp | Apache-2.0 | 2,838 | 2026-12-06 |
| agentclientprotocol/codex-acp | **NOASSERTION** | 616 | 2026-12-05 |
| agentclientprotocol/agent-client-protocol | Apache-2.0 | 4,831 | 2026-12-04 |

## Unconfirmed

Monitor lines waking an idle Claude session; Esc cancelling a blocked MCP call; a mod-driven stop aborting an in-flight stream; Codex second client steering a TUI thread; Codex and Muse Stop-hook continuation; ACP cancel method names; MCP Apps in Claude Code; MCP Events in Claude Code; OpenClaw and Muse MCP timeouts; "Grok bot" = Grok Build.
