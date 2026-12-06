# 03 Delta falsification of the prior "nothing exists" conclusion

Run date 2026-12-06. Prior = `00-prior-research-2026-12-05.txt`. Tags: [verified live] = read from gh/curl/docs today; [secondary] = search-result or third-party summary; [unconfirmed] = not checked. Nothing was cloned, installed or run, so every behaviour below ("barge-in works", "draws live") is a README or code-presence claim, not observed behaviour.

## Answer

**The prior's "no" does not hold as written.** Its own reversal test was "a voice mode added to an MCP canvas project". That exact thing was not found, but four repos the prior missed each join live voice, an agent-drawn board and code context. All were created on or before 2026-11-23, so they predate the prior; they are misses, not new releases.

**What still holds:** none of them is spec-first, and none rewrites a spec or design file live from the conversation (loop step 5). review-agents exports notes and a Markdown report, nothing more [verified live, README]. The plan should move from "build" to "fork or mine, then add the spec layer".

**Correction to the prior:** Realtime Whiteboard is not verifiably MIT. GitHub's licence field is null and the repo root holds only `.gitignore`, `README.md`, `frontend`; the MIT claim is one README sentence [verified live]. Treat it as unlicensed. This weakens the prior's "fork Realtime Whiteboard" first step.

## Ranked finds

| # | Repo | Licence / stars / last push / archived | What it is | Verdict |
|---|---|---|---|---|
| 1 | [zzxzz12345/review-agents](https://github.com/zzxzz12345/review-agents) | MIT, 2 stars, 2026-11-24, not archived [verified live] | VS Code extension. Agent walks a PR, branch or the current project: L1 to L2 to L3 Mermaid whiteboard, centred source jumps of 10 lines or fewer, call-chain sidebar. Voice in and out with barge-in. Works through ACP with claude-code-acp, codex-acp, `gemini --experimental-acp`, agy or a custom server. | **Fork or mine the core** |
| 2 | [kotebibo/chalkroom](https://github.com/kotebibo/chalkroom) | MIT, 0 stars, 2026-10-13, not archived [verified live] | Claude Code plugin plus MCP server plus browser UI on 127.0.0.1:4747. Claude draws a board stroke by stroke in sync with `speak`; push-to-talk; the course is a watched folder of Markdown and JSON with a replayable `events.jsonl`. | **Borrow architecture; possible fork** |
| 3 | [ETM-Code/wiley](https://github.com/ETM-Code/wiley) | Apache-2.0, 2 stars, 2026-08-21, not archived [verified live] | Voice coworker at a shared Excalidraw board. OpenAI Realtime over WebRTC; narrates while working; "talks you through" a finished diagram; interrupt at every layer. | **Borrow board gateway and UX; do not adopt** |
| 4 | [ussumant/agents-on-whiteboard](https://github.com/ussumant/agents-on-whiteboard) | MIT, 0 stars, 2026-11-20, not archived [verified live] | Excalidraw board served on 127.0.0.1, MCP or Claude Code plugin. Human comments on a box; agent replies with `board_say`, `board_point`, draws, and runs a `tour` step by step. Works with Claude Code, Codex, Cursor or any MCP client through blocking `board_wait`. Keeps a plain `.excalidraw` file. No voice (README grep for voice, speech, tts, narration found nothing). | **Building block (canvas and comment loop)** |
| 5 | [mbailey/voicemode](https://github.com/mbailey/voicemode) | MIT, 1,503 stars, 2026-12-02, not archived [verified live] | Voice conversation MCP and Claude Code plugin; installs local voice services. Only the README head was read. | **Building block (voice layer)** |

### Why the order

**review-agents** is the closest presenter loop and the only one that is harness-neutral by protocol.
- Code is present, not just README: `src/acp/AcpClientManager.ts` sends `session/cancel`; `src/orchestrator/ReviewSession.ts` has `vadBargeInMs` and `onBargeIn`; `src/speech/` has host mic recorder, system-native and OpenAI-compatible STT, Edge, system and OpenAI-compatible TTS [verified live, source read]. The README adds an `<interruption_context>` snapshot of what was already spoken versus cut off, and local `whisper-cli` with `sox`.
- Gaps: bound to VS Code; Mermaid only, no Excalidraw; PR source is Bitbucket or local git, not GitHub; no spec-ingestion mode beyond a free-text "Custom Instruction"; defaults are zh-CN voice and STT locale; 7 commits over 2 days, one author; `msedge-tts` is its only runtime dependency, which presumably calls Microsoft's online voices, so "offline" holds only for the macOS `say` fallback [unconfirmed].
- It also has a standalone HTML walkthrough exporter (commit 2026-11-24), a seed for a browser dashboard.

**chalkroom** has the most reusable fact. Its `docs/design.md` records that Claude Code channel events only queue until the turn ends, so interrupts are delivered inside the next tool result, while the browser stops TTS and pauses the board at once [verified live]. That is the interrupt mechanism a Claude Code-native build needs. Limits: a tutor, not a spec presenter; Claude Code only (channels need v2.1.80 or later, and `--dangerously-load-development-channels` until allowlisted); 3 commits.

**wiley**: Claude Code and Codex are "code-only" workers with no board access and no voice; its own Pi orchestrator is the harness. That is the wrong shape for a harness-native plugin. It needs an OpenAI key and was last pushed 3.5 months ago.

## Borrow UX only, or idea only

| Repo | Licence / stars / push | Take-away |
|---|---|---|
| [djdub/whiteboard-walkthrough](https://github.com/djdub/whiteboard-walkthrough) | MIT, 0, 2026-11-25 | Claude Code plugin: design or decision to one narrated whiteboard page with 8 to 12 steps that light up their part. Layout fits "high level first": lanes for where things run, columns for when, new/existing/changed parts, failure path, closing decision. Local voice is Qwen3-TTS through mlx-audio on Apple Silicon (Apache-2.0 model, about 4.5 GB), or macOS `say`, browser, ElevenLabs. Pre-rendered, no mic, no Q&A. |
| [markhuot/codewalk](https://github.com/markhuot/codewalk) | MIT, 0, 2026-07-17 | `walk present` puts one step on stage and blocks until the human replies; the reply returns on stdout. A harness-neutral block-and-resume loop. No voice. |
| [nishimoto265/etoki](https://github.com/nishimoto265/etoki) | MIT, 0, 2026-11-19 | Claude Code and Codex plugin: step-lit diagram with local Kokoro narration, no key. Pre-rendered. |
| [yunusemrealpak/claude-voice](https://github.com/yunusemrealpak/claude-voice) | **No licence**, 0, 2026-10-20 | Voice daemon with barge-in feeding Claude Code through its Monitor tool. Idea only (unlicensed, cloud Deepgram and ElevenLabs). |
| [fstandhartinger/mindority-report](https://github.com/fstandhartinger/mindority-report) | MIT, 0, 2026-07-26 | VS Code, Gemini Live, Mermaid, code cards, narrated tours. Needs a Gemini key. Overlaps review-agents. |
| [devdotfast/whiteboard](https://github.com/devdotfast/whiteboard) | MIT, 3,592, 2026-12-05 | Large desktop canvas where Claude Code or Codex draws a branch review (Show HN, 412 points per a secondary source). Zero voice, speech or narration hits in its issues [verified live]. Borrow the review-canvas UX. |
| [kunchenguid/autopreso](https://github.com/kunchenguid/autopreso), [ztemerbekov/micdraw](https://github.com/ztemerbekov/micdraw) | MIT, 459 and 1 stars, 2026-09-25 and 2026-12-01 | Human speaks, agent draws Excalidraw. Opposite direction (listener, not presenter). micdraw adds local Moonshine STT with Ollama. Borrow the STT-to-canvas plumbing only. |

Other voice I/O MCPs seen, all building blocks and none presenters: [EtanHey/voicelayer](https://github.com/EtanHey/voicelayer) (Apache-2.0, whisper.cpp plus edge-tts, `voice_speak` and `voice_ask`), [pchalasani/claude-code-tools](https://github.com/pchalasani/claude-code-tools) (MIT, 2,044 stars, voice plugin).

## Per-question results

**Q2, voice added to prior candidates: no.** Issue and PR search in `yctimlin/mcp_excalidraw` returned 0 hits each for voice, speech, tts, microphone, narration, and its README has none. `DayuanJiang/next-ai-draw-io` returned 2 voice hits, both dependency-bump noise, and none for the other terms. `amrtawfik160/drawloop` (MIT, 0 stars, pushed 2026-11-28) has no voice terms in its README. Realtime Whiteboard last pushed 2026-05-03 with no voice-related issues. Drawcast moved to `drawcast-org/drawcast.me` (118 stars, pushed 2026-12-05); only stars and push date were rechecked, not features. Lumina-AI was not located by search today [unconfirmed].

**Q3, spec-driven viewers: no voice or presenter.** Spec Kit (MIT, 154k stars), OpenSpec (MIT, 76.5k) and BMAD-METHOD (licence field NOASSERTION, 56k; check its terms before reuse) show voice and TTS issue hits that are either noise (fiction presets) or TTS-only. BMAD has an AgentVibes TTS integration (#2181, closed) and a closed `/bmad-podcast` proposal (#1731) to turn markdown specs into Kokoro audio. Dashboards are read-only: `spec-visualizer` (`npx`, reads Spec Kit, OpenSpec and Kiro projects, per spec-kit PR #5549 [secondary]) and an open OpenSpec dashboard request (#1525). Kiro itself was not checked [unconfirmed].

**Q4, narrated tours and slides: batch video only.** Slidev, Marp and reveal.js hits (`slidev-addon-tts`, `grokify/videoascode`, `CodeOfficer/roughcut`) turn notes into TTS or MP4, with no mic and no live redraw. NotebookLM-style clones (`mahmoud-emad/notabit`, `Vozonda/vozonda`) generate narrated decks or podcasts from sources, non-interactive. Whether any has a "join and ask" mode was not checked [unconfirmed].

**Q5, communities.** Two web searches and a grep of two awesome lists. No Show HN or Reddit thread matching voice, whiteboard, MCP and agent-presents surfaced; the nearest were the dev.fast Whiteboard Show HN and Agent Draw (already in prior) [secondary]. `awesome-claude-code` has a "Remote Control, Notifications & Voice I/O" section; `awesome-mcp-servers` has TTS and STT sections plus several Excalidraw MCPs. The grep showed no presenter-plus-voice-plus-canvas entry (first hits only).

**Q6, closed or commercial (UX to copy, not candidates).**
- PR Explainer: a VS Code extension where a voice walks through each change while code highlights, with pause, rewind and skip. Free, 10 free tours, not open source; the page states no Q&A [verified live, Product Hunt].
- Augment SwipeReview, Coldtea PR Lens, Scrimba Explain: [secondary], not opened.
- Unpaged: hosted whiteboard with MIT plugins for Claude Code, Copilot, Codex and Antigravity ("review your agent's plan before it writes code"); no voice terms in the plugin README. Copy its plan-review framing.
- drawthesystem.com: hosted twin of an MIT repo, $20 pass; it is voice-interview practice.
- Claude Code's own `/voice` dictation streams audio to Anthropic, needs a Claude.ai login, and does not work with API-key, Bedrock or Vertex setups, or over SSH [verified live, official docs]. It cannot be the STT for a multi-harness product.

## Implication for the plan

1. **Harness-neutral route (matches the target list):** fork review-agents' ACP bridge, `ReviewSession` and `SpeechRegistry`, lift them out of VS Code into a browser dashboard, swap Mermaid for the agents-on-whiteboard or mcp_excalidraw canvas, add spec ingestion and file writeback.
2. **Claude Code-native route:** chalkroom's MCP-plus-channel pattern with `speak` and `board_run`, plus voicemode or voicelayer.
3. **MCP-only fallback for Codex and others without push:** the blocking `board_wait` or `walk present` pattern.

## Search limits

- GitHub repo search covers name, description and topics, not READMEs, so repos without voice terms in their description were missed.
- Queries of four or more words often returned 0; the search API rate limit (30 a minute) hit mid-run.
- The task text said "on or after 2025-12-05", but the prior is dated 2026-12-05. I used `pushed:>=2025-12-05`, a superset; every hit created in 2026.
- No Reddit or Hacker News site search was possible beyond two WebSearch queries.

## Tools used

Bash with gh, curl and jq; WebSearch and WebFetch (loaded via ToolSearch); advisor. About 40 calls.
