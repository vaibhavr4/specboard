# Architecture

```
  Agent harness (Claude Code / Codex / Gemini CLI / OpenClaw / script)
        |  MCP stdio          |  shell            |  HTTP + webhook
  src/mcp/server.ts      src/cli/index.ts      (direct)
        \______________________|__________________/
                               v   POST /api/tools/:name   (Bearer token)
                  ┌───────────────────────────────────┐
                  │ daemon  (src/daemon, 127.0.0.1)   │
                  │  tools.ts   validate + dispatch   │
                  │  model.ts   ops, auto-layout      │
                  │  store.ts   boards, undo, persist │
                  │  events.ts  user -> agent queue   │
                  │  hub.ts     WebSocket per board   │
                  │  voice.ts   STT/TTS proxies       │
                  └──────────────┬────────────────────┘
                                 | WebSocket + static page
                         web/  (React + Excalidraw)
        render.ts  model -> Excalidraw    player.ts  step state machine
        camera.ts  tweened viewport       voice.ts   speak / listen adapters
        Overlay    pointer + pulse        App.tsx    chat, transcript, wiring
```

## Principles

- **One source of truth, on the server.** The board is a semantic model (sections, nodes, edges, script, log), not pixels. The page is a renderer; refreshing it loses nothing, and any number of pages can watch one board.
- **Tools are defined once** (`src/shared/tools.ts`, zod schemas) and surfaced identically by MCP, CLI and HTTP, so behaviour cannot drift between harnesses.
- **The agent never handles coordinates.** It names nodes and relationships; dagre lays out each section, and sections created by one call are anchored one after another, so a single big `board_draw` lays out exactly like the same sections sent one call at a time. New nodes are placed relative to existing ones, collisions are nudged, section frames are pushed apart, and anything the user has dragged is pinned and never moved by later edits.
- **Edits are atomic.** `board_draw` applies a batch to a copy and commits only if every op succeeds. The error names the failing op. The last 20 states are kept for `undo`.
- **One page presents at a time.** Any number of pages can watch a board, but only one talks. It is the page where the user last acted (pressed Play, asked, stopped); until they act, the newest page that is on screen (a background tab may not be allowed to speak). When the user acts in another page the daemon sends the rest a numbered `hush`: they stop talking without telling the agent, and any report they sent before they heard the hush is ignored. The agent's spoken replies (`board_say`) and the cues that play audio or move the script (`play`, `goto`, `autoplay`) go only to the presenting page, so a reply is never spoken twice. Visual cues and the transcript still reach every page, and while something is playing, a page that is not presenting cannot rewrite the shared playback state.
- **Presentation is client-driven, state is reported.** The page runs the script (speech timing lives where the audio is) and reports playback to the daemon, so the agent sees where the user is. The daemon only overrides the page when the agent rewrites the script.

## Data flow of a question

1. User clicks the mic (or types). The page pauses the presenter and sends `{t:'event', event:{type:'question', text, via, stepId, selection}}` over the WebSocket.
2. The hub validates and rate-limits it, logs it into the transcript, and pushes it to the event queue (and the webhook, if set).
3. The agent receives it attached to its next tool result, from `board_events`, or via the webhook.
4. It answers with `board_say` (spoken and logged), updates the board with `board_draw`, and optionally rewrites the remaining script with `board_present mode=replace_from`. Every change is broadcast as a numbered patch of only what changed (`src/shared/patch.ts`); a page that misses one sends `{t:'resync'}` and gets the whole board. The page re-converts only the changed shapes, each changed arrow together with its end shapes so Excalidraw binds it, and then recomputes every shape's list of bound arrows (`SceneCache` in `web/src/render.ts`). New nodes pulse and the camera follows unless the user has taken the camera.

## Data flow of Send to agent

1. The user stops the presentation and edits the canvas by hand. Every change of the canvas schedules a scan (`collectEdits` in `src/shared/edits.ts`), once the canvas matches the board's revision and step: it compares the canvas with the model and lists sketched shapes and loose text (`added`), arrows between boxes, sketched or not (`connected`, ends found by binding or by where the arrow stops), board nodes and arrows whose text changed (`renamed`), board items deleted (`removed`), and board arrows dragged onto other boxes (removed plus connected). Items hidden until a later step are never counted as deleted.
2. While anything is listed, the composer's button reads **Send to agent**. Pressing it sends `{t:'send', edits, note?, stepId?}`.
3. The hub (`receiveEdits`) pauses playback, turns the edits into ops (`planEdits` in `src/daemon/edits.ts`: ids from labels, positions pinned where drawn, a new node goes in the section frame it was drawn in or the section of a node it connects to) and applies them like any `board_draw`, so they are undoable. Edits that no longer fit (the board changed meanwhile) are skipped and listed.
4. The transcript gets one user line, the agent gets one `board_edits` event (what was added, connected, renamed, removed, plus the note), and the page gets `{t:'sent', ok, refs}`: it then deletes its hand-drawn copies of the items the board now holds.

## Persistence

One JSON file per board in `~/.specboard/boards/` (mode 0600), written atomically after a 250 ms debounce. `specboard export` writes the same model to a file you can commit as a living spec.

## Testing

`npm test` runs: model/layout/pinning, the event queue, security helpers, the player state machine, daemon HTTP+WebSocket behaviour against fake STT/TTS/webhook servers, and a full MCP SDK client round trip that auto-starts a real daemon.
