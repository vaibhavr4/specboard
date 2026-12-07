# specboard

**Review a spec by watching it presented, not by reading it.**

An AI agent (Claude Code, Codex, Gemini CLI, OpenClaw, anything that speaks MCP or can run a shell command) draws a design on a live whiteboard and presents it the way a colleague would: high level first, then drill into the details, narrated aloud with a synced transcript. You can stop it at any moment, ask a question by voice or text, and the agent answers and **redraws the board while you watch**.

![The presenter reveals the design step by step](docs/img/presenting.png)

![A question from the user, the agent's answer, and a live refinement of the diagram](docs/img/refine-loop.png)

## Why this exists

Reviewing long specs causes text fatigue, and chat is a poor medium for architecture. Existing projects cover pieces (agent-drawn whiteboards, voice loops, narrated walkthroughs), but none combine a spec-first presenter with a two-way voice loop that works across harnesses. specboard composes proven parts instead of reinventing them:

| Concern | Built on |
|---|---|
| Canvas | [Excalidraw](https://github.com/excalidraw/excalidraw) (MIT) |
| Agent interface | MCP (stdio) via the official TypeScript SDK, plus a CLI and plain HTTP |
| Auto layout | [dagre](https://github.com/dagrejs/dagre) |
| Speech in/out | Browser Web Speech by default; optional any OpenAI-compatible STT/TTS server (whisper.cpp / faster-whisper servers, Kokoro, OpenAI, ...) |

Ideas borrowed from prior art (no code copied): the say-plus-do cue format from Drawcast, and the Claude Code whiteboard-walkthrough and chalkroom plugins' narrate-while-drawing pattern. See `docs/research/` for the survey that led here.

## Quick start

Requires Node 20+.

```bash
npm install
npm run build
npm test                      # unit + integration + a real MCP client round trip

examples/demo.sh              # draws and presents a sample design (starts the daemon if needed)
node dist/cli/index.js open demo
```

Press **Play**. Click the **mic** once (or type) to interrupt with a question: talk, and it sends after a 2-second pause. **Esc** or **Cancel** abandons it. In another terminal, play the agent:

```bash
node dist/cli/index.js events demo --wait 25          # receive the question
node dist/cli/index.js call board_say  --board demo --args '{"text":"Good question. Adding a retry guard."}'
node dist/cli/index.js call board_draw --board demo --args '{"ops":[{"op":"node","id":"guard","label":"Retry guard","kind":"note"}]}'
```

## Install as a Claude Code plugin

```
/plugin install specboard --marketplace vaibhavr4/specboard
```

One step on Claude Code 2.1.275 or later (older versions: `/plugin marketplace add vaibhavr4/specboard`, then `/plugin install specboard@specboard`). You get the eight board tools, a `specboard` command Claude can run, and two skills: `present-spec` and `setup-voice` (ask for a more natural voice and it sets up Kokoro). On first use the plugin downloads the built app from this repo's GitHub release (about 20 MB, once per version) and refuses it unless its sha256 matches the one pinned in the plugin. Needs Node 20+. Works in Claude Code; claude.ai does not accept plugins that add commands to PATH.

## Install in Codex, Kiro and other agents

The `plugin` folder is also an [Agent Plugins](https://agent-plugins.org) 1.0 package (`plugin/plugin.json` and `plugin/mcp.json`), so clients that support that open format install the same board tools and skills.

- **Codex:** `codex plugin marketplace add vaibhavr4/specboard` adds this repo's marketplace (`.agents/plugins/marketplace.json`); then install **specboard** from the plugin browser.
- **Kiro:** Powers panel, **Add Custom Power**, **Import power from a repository URL**, and enter `https://github.com/vaibhavr4/specboard/tree/main/plugin`.
- **Other Agent Plugins clients** (VS Code, Copilot CLI and others): install from the `plugin` folder of this repo the way that client installs plugins.

Two differences from Claude Code:

- **No prefetch hook.** Agent Plugins 1.0 has no hooks, so the app (about 20 MB) downloads when the MCP server first starts. If your client gives up on that first start, restart it once the download is done, or fetch it ahead with `node plugin/launcher.mjs --prefetch`.
- **No `specboard` command on PATH.** The skills tell the agent to run `node <plugin folder>/launcher.mjs` instead.

These installs follow each client's published docs and have not been tested end to end yet.

## Connect your agent

specboard runs one local daemon (127.0.0.1 only). The MCP server and CLI are thin clients that start it on demand, so every harness sees the same board.

```bash
# Claude Code
claude mcp add specboard -- node /absolute/path/to/specboard/dist/mcp/server.js
```

Any other MCP client: register a stdio server with `command: "node"` and `args: ["/absolute/path/to/specboard/dist/mcp/server.js"]` (config file location varies by harness). Harnesses without MCP can use `specboard call <tool> --args '<json>'` from a shell. Details and the webhook option are in [docs/harnesses.md](docs/harnesses.md).

Then ask your agent: *"Present this spec on a specboard: overview first, then one section per component, and take my questions as you go."* The server instructions teach the agent the workflow; run `specboard guide` to read them.

### The tools

| Tool | Purpose |
|---|---|
| `board_open` | Create/open a board and show it in the browser |
| `board_draw` | Add or change sections, nodes and edges (auto-laid-out, atomic, undoable) |
| `board_present` | Set the narrated script: steps of `{say, section, show, cues}` |
| `board_say` | Speak and log an ad-hoc reply (answering a question) |
| `board_cue` | Zoom, point, pulse, play, pause, jump |
| `board_get` | Read the board outline (and any user events) |
| `board_events` | Wait (up to 25 s) for the user's next question or action |
| `board_snapshot` | PNG of the board including the user's own sketches |

## How the feedback loop works

User actions (questions, Stop/Resume, dragging a node, Send to agent, finishing the script) become events. The agent receives them three ways, so any harness architecture works: attached to **every tool result** as `user_events`; by calling **`board_events`** to wait; or pushed to your own **webhook**. A question carries the step it was asked on and the nodes the user had selected. Nodes the user drags are pinned: the agent's later edits never move them.

## Editing the board with the agent

You can work on the board together. Press **Stop**, then change the board yourself: draw a box (and type its name inside), draw an arrow from one box to another, double-click a box or arrow to rename it, or delete one. The chat box then shows what you changed and its button turns into **Send to agent**. Type a note if you like ("rate limit before the gateway") and press it.

Your edits become real board items straight away, pinned where you drew them, and the agent gets them as one `board_edits` event with your note. It acknowledges in a line, folds the change into the design in place (and into the spec file, if it presents from one), rewrites the rest of the script and carries on presenting. Freehand strokes and arrows that end on nothing stay on your screen only. The agent can `undo` your edits like its own.

## Voice

Out of the box the page uses the browser's speech recognition and speech synthesis (best in Chrome, Edge and Safari). For a natural voice that runs on your own machine, one command installs [Kokoro](https://github.com/hexgrad/kokoro) through [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI), starts it and turns it on:

```bash
node dist/cli/index.js voice kokoro setup        # then reload the board and pick "Server voice"
```

Agents that use the plugin offer this themselves: when the board has no natural voice, `board_open` tells the agent, and it asks you once whether to install Kokoro (it never installs without a yes, and `specboard voice kokoro decline` stops the question). The **speed** menu in the page (0.75x to 2x) makes the narration faster; with Kokoro the model itself speaks faster, so the voice stays natural.

Tested on macOS (Apple Silicon); the Linux path is written but untested, and Windows is not supported by the command. Or point the daemon at any OpenAI-compatible STT/TTS server. Keys live only in the daemon's environment and nothing about the voice servers is sent to the browser. See [docs/voice.md](docs/voice.md).

## Security

Localhost only, a per-install random access token that is never put in a URL (the browser logs in with a single-use launch code), proof-of-token before any client sends it, Host/Origin checks against DNS rebinding, a strict CSP on every page, size, connection and rate limits, and no secrets ever returned to the page or the agent. The full model is in [docs/security.md](docs/security.md).

## Status: v0

Verified by automated tests and a real browser run: drawing and layout, progressive reveal, camera and pointer cues, the question and answer loop, node pinning, a full MCP round trip using the official MCP TypeScript SDK client against the stdio server, auth and origin checks, the STT/TTS proxies against fake upstreams.

**Not verified yet**, because they need a human at a microphone or a real harness: real human speech in and out. The mic flow is verified in a real Chromium with a stand-in for Web Speech and with a synthetic tone through the real recorder, pause detector and upload to a fake Whisper server; it has not been tried with a person talking, and the browser's speech voices are untested, and Codex / Gemini CLI / OpenClaw configuration (they speak the same MCP protocol, but only the SDK client is exercised; Claude Code is the expected first target and its `claude mcp add` command is the documented one). Known gaps: user annotations on the canvas live in the page (the agent can see them via `board_snapshot`), no hands-free barge-in while the presenter is speaking (the mic opens only when you click it, and the presenter is silenced meanwhile), no realtime live-voice mode (GPT/Gemini/Grok live models) yet, and an agent can only react to a question when it next makes a tool call or waits in `board_events`.

## Known limits and next steps

- Updates are deltas: after one full board, the daemon sends numbered patches holding only what changed (on a 60-node board, a transcript line is about 210 bytes instead of 17 KB), and the page re-converts only the changed shapes and their arrows. A page that misses a patch asks for the whole board again. A new script still sends the whole board once.
- `web/src/App.tsx` mixes wiring, audio and scene sync through a ref mirror of state; the planned split moves board, playback and the player into one controller behind `useSyncExternalStore`.
- Section frames can shift right as a unit when a neighbouring section grows; nodes you drag keep their place within their section.
- Boxes are sized to their labels with the page font's real character widths, and columns are spaced so edge labels fit on their arrows. Nodes drawn before this change keep their stored size until their label is updated. Very long labels still make large boxes: the `present-spec` skill and the server guide tell agents to keep labels short.
- The author email in git history is whatever your `git config user.email` is; use a GitHub noreply address before making a repository public.

## Layout

```
src/shared   protocol + tool definitions + graph helpers (used by daemon, MCP, CLI and the page)
src/daemon   board model, layout, store, HTTP/WS server, voice proxies, security
src/mcp      MCP stdio server       src/cli   command line
web/         React + Excalidraw page (renderer, player, voice, camera, overlay)
test/        vitest suites          docs/     guides and research
```

## Credits

specboard stands on other people's work:

- **Voice:** [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) by hexgrad (Apache-2.0 weights; inference library [hexgrad/kokoro](https://github.com/hexgrad/kokoro)), served by [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI) by remsky (Apache-2.0). Neither is bundled: `specboard voice kokoro setup` fetches them from their own sources, and offers to star both on GitHub (only if you say yes).
- **Board:** [Excalidraw](https://github.com/excalidraw/excalidraw) for the hand-drawn canvas, [dagre](https://github.com/dagrejs/dagre) for layout.
- **Plumbing:** the [Model Context Protocol SDK](https://github.com/modelcontextprotocol/typescript-sdk), [ws](https://github.com/websockets/ws), [zod](https://github.com/colinhacks/zod), React and Vite.

## License

MIT
