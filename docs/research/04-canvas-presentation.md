# 04 - Canvas presentation primitives (read 2026-12-06)

Tags: [V] verified live (gh, raw source, npm registry, docs fetched today), [S] secondary (search summary), [U] unconfirmed. "Prior" = 00-prior-research-2026-12-05.txt. Nothing was cloned, installed or run, so every runtime behaviour below is read from source or docs, not observed.

## Answer

Use **Excalidraw (MIT) as the canvas, and fork drawloop** (`amrtawfik160/drawloop`, MIT) as the starting shell. Drawloop is already an Excalidraw page, a WebSocket sync, an agent poll loop that returns your edits as sentences, a `focus` camera tool, frames, and per-board `.excalidraw` files [V]. Nobody exposes a laser, an agent cursor, a cue script, or a pluggable panel. Those all have to be added inside the page, so a fork of the web app is unavoidable whichever MCP product you pick.

Do not build on tldraw. Its licence forbids production use without a key (see section 8).

Risk: drawloop was created and last pushed on the same day (2026-11-28), with 0 stars, 14 commits and one author [V]. It has had no activity since creation, so treat it as a one-time snapshot to fork, not an upstream to track. The bet is acceptable because the heavy lifting is Excalidraw's API and the fork touches about 10 source files. Fall-back upstream: yctimlin/mcp_excalidraw.

## Comparison

| Primitive | mcp_excalidraw 2.2.0 | drawloop 0.1.1 | Next AI Draw.io (MCP 0.4.15) | Excalidraw lib 0.18.1 (own page) |
|---|---|---|---|---|
| 1 Camera | MCP `set_viewport` (fit all, fit ids, centre one, zoom or offset). Page calls `scrollToContent({animate:true})` [V src]. Needs a browser tab. | MCP `focus(ids)`, `scrollToContent` with `animate:true`, `maxZoom:1.4`. Also auto-follows agent writes [V src]. | No camera tool in the 15-tool table [V]. | `scrollToContent(els,{fitToViewport,viewportZoomFactor,animate,duration})`, `updateScene`, `scrollConstraints` (next build only) [V]. |
| 2 Attention | None. `get_selection` is a read, not a cue. | `Overlay.jsx` draws boxes over agent-changed shapes and chat-chip hovers. No laser, no spotlight [V src]. | Agent edits outlined for a few seconds, never in exports [V]. | Laser and agent cursor via `collaborators` (below) [V]. |
| 3 Step model | Batch create only. No script. | `draw` is incremental by id. No script, no timing. | None. | Build yourself. Drawcast's format is the reference. |
| 4 Hierarchy and tags | Native frames via `frameId` (CLI/REST); `screenshot --frame`. MCP `ElementSchema` has no `customData` or `frameId` and no passthrough, so zod would strip them [V src; runtime U]. REST schema uses `.passthrough()` [V]. | `frame` type, `frameId`, `link`, `name`, agent-chosen ids; ELK layout of frames. `customData` NOT in `PASSTHROUGH_KEYS`, used only internally for icon/chart/html [V src]. | draw.io pages; custom links with `data:page/id,` and JSON actions that pan and highlight [S/V docs]. Not agent-callable. | `customData: Record<string,any>`, `link`, `onLinkOpen` with `preventDefault`, `generateLinkForSelection` [V]. |
| 5 Hand-edit read-back | Pull only. Tab to server debounce 1200 ms (`AUTO_SYNC_DEBOUNCE_MS`) [V src]. Selection pushed by WS. Agent calls `query_elements`, `describe_scene` or screenshot. No diff. | Tab patches the server every 120 ms. Server diffs against a "baseline" and `poll` returns `canvas_edits` sentences ("Moved diamond "Queue" by (+10,+50)") plus notes pinned to element ids. Delivered only when the user presses Send, by design [V doc]. Best fidelity. | `get_diagram` returns XML including browser edits; `get_selection`. Page polls the server. No diff, no push [V README]. | `onChange`, `onIncrement`, `onPointerUpdate` callbacks [V]. |
| 6 Repo file | `export_scene` writes `.excalidraw` only on explicit call. README claims byte-stable exports [V claim, untested]. Named snapshots. State in memory unless `EXCALIDRAW_DATA_DIR` [V]. | Every change saved to the board's `.excalidraw`. Chat, baseline and checkpoints in `~/.drawloop/state`, out of the repo. Server-side history rounds [V]. Seeds and unnamed ids from `Math.random`, so no byte-stability promise [V src]. | `.drawio` in `~/.next-ai-drawio/` (20 versions). Export to a repo path on request [V]. | Your choice. |
| 7 Dashboard | 127.0.0.1:3000, Express + `ws`, REST. No auth, permissive CORS. Fixed React `App.tsx` [V]. | 127.0.0.1:4747, Express + `ws`, one page per board at `/b/<key>`. Host and Origin allow-list [V]. | 127.0.0.1:6002 (to 6020), HTTP polling with token. `DRAWIO_ALLOW_EMBED=true` lets localhost pages frame it [V]. | n/a |
| Custom panels without a fork | No. `dist/frontend` is a fixed build. | No plugin hook. Chat panel is `web/src/Chat.jsx`. | Only by iframe. | Yes. Sibling DOM or React children. |
| Licence, activity, archived (gh) | MIT, 2,724 stars, pushed 2026-11-28, not archived, v2.2.0 2026-11-10 | MIT, 0 stars, created and pushed 2026-11-28, not archived, v0.1.1 | Apache-2.0, 37,385 stars, pushed 2026-12-06, not archived | MIT, 137,003 stars, pushed 2026-12-06, not archived, npm 0.18.1 (2026-04-20) |

## Details that change the design

**Camera.** Excalidraw's `scrollToContent` animates (default 500 ms, `duration` settable); docs warn large scenes may stutter [V]. For custom easing, tween `appState.scrollX/scrollY/zoom` via `updateScene` [U]. The official `excalidraw/excalidraw-mcp` (5,732 stars, pushed 2026-03-24, not archived) puts a `cameraUpdate` pseudo-element in the draw stream ("camera moves first, then content appears") [V src], a useful ordering pattern. It has no LICENSE file and GitHub SPDX is null, though its README says MIT [V]. Flag before reuse.

**Laser and agent cursor (the only real find).** `Collaborator.pointer = {x, y, tool: "pointer"|"laser", renderCursor?, laserColor?}`, plus `button: "up"|"down"`, `username`, `color`, `avatarUrl` and `isSpeaking`, is in the 0.18.1 types [V]. `updateScene({collaborators: Map})` accepts it [V docs]. The released 0.18.1 bundle (`dist/dev/index.js`) contains `updateCollabTrails()`. For each collaborator with `pointer.tool === "laser"` it starts a trail on `button:"down"`, appends points, ends on `"up"`, and fills with `pointer.laserColor` [V runtime code, read today; executed behaviour untested]. So an "agent collaborator" with a laser path is programmable without patching Excalidraw. The `interaction` config (`enabled.tools.laser`, `navigation`, `links`) and `scrollConstraints` would give a locked "presenting" mode that keeps the laser. They exist only in the `next` npm build, not `latest` [V].

**Step model: Drawcast** (`drawcast-org/drawcast.me`, MIT, 118 stars, pushed 2026-12-05, not archived [V]; the old `gaojude/drawcast.me` path now 404s). The script is `{drawcast:1, steps:[{say, do:[action], pause?}]}`. Actions are `add | update | remove | camera | point | send | pulse`. Each action may carry `at` (a phrase copied from `say`, or seconds) plus `duration`. `camera` takes `{fit:[ids]|"all", padding}` or `{x,y,width}`, and `point` is a laser circling an id or `[x,y]` [V docs/format.md]. Timing is estimated at 4.2 syllables/s. With TTS the picture waits for the sentence to end, and `fitStep(say, duration)` fits per-token times to a real recording length [V src]. Recorded per-step audio is supported (`fetchRecordings`, `layTrack`) [V src].

**Reusability.** Drawcast's player is a pure function from time to a frame (`compile.ts`) drawn with `exportToCanvas`. It never touches the interactive editor, so the **renderer cannot be reused** for a live, editable board [V]. Reusable: the format spec, `check.ts`, `shared/text.ts`, `timing.ts` [V]; whether `check.ts` runs standalone is [U]. Default voice is browser `speechSynthesis`.

**Tagging.** `customData` is the right place for spec section ids on a self-hosted page. On drawloop without a fork, use agent-chosen element ids (e.g. `spec-3-2-cache`) or the passthrough `link` field. Both are stable across edits.

## 8. Excalidraw vs tldraw

| | Excalidraw | tldraw |
|---|---|---|
| Licence | MIT (npm `license: MIT`) [V] | Custom "tldraw license". Development only by default. Production needs a trial key (100 days), a commercial licence, or a hobby key with a watermark. No standalone redistribution. Telemetry for compliance. GitHub SPDX is `NOASSERTION` [V] |
| Camera | `scrollToContent` with animate and duration | `zoomToBounds`, `zoomToFit` with `animation{duration,easing}`; user-following of a collaborator's viewport [V docs] |
| Agent kit | none official, but see laser above | `agent-template` (MIT, 40 stars, pushed 2026-12-02, not archived): "move its viewport" action. Still needs the SDK key [V] |

tldraw's camera and following are nicer. But a plugin that ships to other people would force every user to obtain a tldraw key (watermark on the hobby tier). Treat that as a distribution blocker. The reading that a localhost dashboard counts as "production" is mine, not tldraw's, and is [U]. Ask tldraw if you want tldraw.

## Recommended base and glue

**Base:** Excalidraw `@excalidraw/excalidraw` 0.18.1 inside a fork of drawloop's `web/` and `src/server/`.

Thin glue to write (none exists):
1. Cue-script schema plus validator (Drawcast subset: `say`, `at`, `add`, `update`, `camera`, `point`, `pulse`, plus `section`).
2. Cue player in the page. The audio clock fires actions by phrase or time and supports pause, stop, seek and resume. Apply actions idempotently by element id so the agent can re-issue from step k after an interrupt. Suppress drawloop's auto-scroll to agent writes (`shouldFollow()` in `web/src/sync.js`, which calls `scrollToContent` on every agent patch [V src]) while presenting, or it will fight the cue camera.
3. Laser and agent-cursor driver through the `collaborators` map, plus a spotlight overlay (extend `Overlay.jsx`).
4. Section navigator: `customData.specId`, frames as zoom levels, `onLinkOpen` drill-down between frames or boards, breadcrumb zoom-out.
5. Transcript panel (current sentence, click to seek) and floating chat with Stop and Mic. Plain DOM, so no Excalidraw API needed.
6. Interrupt bridge: Stop/Mic/typed question to server queue, picked up by the agent's poll. Include current step id, selected ids and the last hand-edit sentences.
7. TTS timing adapter: per-token times from `fitStep`-style scaling when the open-source TTS gives only a duration.
8. A `present(script)` MCP tool, a `customData` entry in `PASSTHROUGH_KEYS`, and a sidecar `<board>.script.json` committed next to the `.excalidraw`.

**Configure, don't fork:** port (`DRAWLOOP_PORT`), allowed hosts, board path, ELK layout, icon libraries, checkpoints, the Claude Code plugin install, `focus`.
**Fork required:** everything inside the page (2, 3, 4, 5, 6 UI), the new server tools, and `PASSTHROUGH_KEYS`.

**No-fork shell, partial:** your own page with the drawloop board in an iframe plus your own transcript and chat. It gets only `focus`, and no laser or cues, so it is a stopgap [U: iframe and cross-port Origin behaviour not tested]. Next AI Draw.io officially permits framing (`DRAWIO_ALLOW_EMBED`) but has no camera tool, so it is a poor fit.

## Unconfirmed
- Executed behaviour of the collaborator laser and of animated camera on large scenes (code read, nothing run).
- Next AI Draw.io hand-edit read-back latency: the poll interval was not found in the files read.
- Whether MCP `create_element` in mcp_excalidraw actually strips `customData` (schema read only).
- Whether Drawcast `check.ts` runs standalone.
- Drawloop iframe embedding and Origin handling on another port.
- Exact draw.io embed actions for agent-driven pan or highlight (docs show `viewbox` and custom-link actions only).
- tldraw licence reading for a localhost tool.

## Tools used
Used: Bash with gh, curl and jq; WebSearch (loaded via ToolSearch, one query); Read; Write. Available but unused: WebFetch, Context7.
