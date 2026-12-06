# 02 - Voice layer: Architecture A vs B, and the stack to build

Researched 2026-12-06. "Prior" = 00-prior-research-2026-12-05. Tags: [V] verified live (repo, docs or API read today), [S] secondary (blog, forum, search summary), [U] unconfirmed. Repo figures are from `gh api` today.

## Answer first

1. **Do not adopt an existing voice MCP as the dashboard voice layer.** VoiceMode is the best of them, but it plays audio from a Python process behind a blocking `converse` tool. Its web/LiveKit frontend was removed. Its barge-in is a key or keyword on a control channel, not VAD [V]. The dashboard page has to own the mic and speakers.
2. **Choose a hybrid: the harness writes the say+do script, the dashboard performs it, and only off-script questions go back to the harness.** Architecture A's slow turn then costs latency only on Q&A, not while presenting. A speech-to-speech model is an optional front end for Q&A, never the thing that draws.
3. **Zero-key default:** a localhost page plus a small Node server, Silero VAD in the browser, Moonshine or whisper.cpp for STT, and Kokoro-FastAPI `/dev/captioned_speech` for TTS with word timestamps. A self-contained script of say+do steps drives sync from the audio clock.
4. **gpt-live, gemini-live and grok-live are voice front ends, not harnesses.** OpenAI's GPT-Live docs say so: "GPT-Live handles conversation... With client delegation, connect any model, agent harness, or service your application runs" [V]. The coding agent is the delegation backend.

## 1. Existing voice MCPs and plugins

| Project | Licence / activity | What it does | Verdict |
|---|---|---|---|
| mbailey/voicemode (1,503 stars, v9.2.1 on 2026-12-01, pushed 2026-12-02) | MIT [V] | MCP `converse` tool; local whisper.cpp + Kokoro via OpenAI-compatible APIs, or OpenAI keys; silence detection; Claude Code plugin; "other MCP capable agents" [V] | Reference only. LiveKit and its web frontend were removed (CHANGELOG). Barge-in is `voicemode control stop/skip-forward` via a Unix socket, "deterministically rather than via voice-activity guessing" [V]. No browser feed. |
| johnmatthewtennant/mcp-voice-hooks (130 stars, pushed 2026-07-31) | **No licence** [V] | Claude Code hooks plus a localhost:5111 page. The browser does STT (Chrome/Safari; Edge fails on Apple Silicon) and TTS. You can speak while Claude works [V] | The closest pattern: a browser page as the voice endpoint. Cannot be reused (unlicensed). |
| CodingButter/simple-voice-mcp (0 stars, MIT) | MIT | ElevenLabs plus Web Speech [S] | Skip. |
| Claude Code `/voice` | Built in | Push-to-talk dictation into the prompt. Audio streams to Anthropic for transcription, needs a claude.ai login (not API key, Bedrock or Vertex), and does not work over SSH or cloud sessions [V] | Input only. No TTS, no barge-in, no dashboard feed. |
| Codex voice | Built in | Push-to-talk and a Realtime/WebRTC conversational mode; GPT-Live in newer builds [S]. Version history conflicts between blogs [S] | Not scriptable from our dashboard. |

No voice plugin for Gemini CLI, OpenClaw or Muse was found [U].

## 2. Local STT on Apple Silicon

| Option | Licence, version, activity | Notes |
|---|---|---|
| Moonshine Voice | MIT code and models by default; legacy non-English non-streaming models are non-commercial. GitHub shows NOASSERTION. v0.1.6 (2026-11-06), 11,677 stars [V] | Streaming. Word timestamps from cross-attention [V]. Python, JS/WASM (`@moonshine-ai/moonshine-js` 0.1.29 MIT), macOS. Vendor table, MacBook Pro (model not stated), post-endpoint latency: Medium Streaming 59 ms, Small 38 ms, Tiny 18 ms, versus Whisper Large v3 11,286 ms and Whisper Small 1,940 ms [V, vendor benchmark]. English WER is 6.65% for Medium Streaming. |
| whisper.cpp | MIT, v1.9.6 (2026-11-23), 55,955 stars | Metal on the GPU; the Core ML encoder on the ANE is "more than x3 faster" than CPU [V]. Fixed 30 s window, so utterance-level only (Moonshine doc [V]). Large-v3-turbo runs about 14-18x realtime on M5 Pro [S, undisclosed method]. |
| mlx-whisper | MIT, 0.4.3 (2025-08-29); repo ml-explore/mlx-examples last pushed 2026-04-06 | Stale. Prefer the Whisper support in mlx-audio. |
| mlx-audio (Blaizzy) | MIT, v0.6.9 (2026-11-30), 8,391 stars | One MLX package with an OpenAI-compatible server (the README says so [V]) covering Whisper, Parakeet, Qwen3-ASR, NVIDIA Nemotron streaming ASR and **Qwen3-ForcedAligner** [V]. |
| parakeet-mlx | Apache-2.0, v0.8.0 (2026-11-28), 1,008 stars. Weights parakeet-tdt-0.6b-v3 are **CC-BY-4.0** (attribution) [V] | Word timestamps in SRT/VTT [V]. Live-streaming latency [U]. |
| faster-whisper | MIT, v1.2.1 (2025-10-31) | No Metal GPU path verified, so avoid on Mac [U]. |
| Apple SpeechAnalyzer (macOS 26) | System API, Swift only | Volatile (partial) results are opt-in. Forum reports say only final results carry word-level `audioTimeRange` [S, beta-era]. Needs a Swift helper process. No Node or browser binding verified [U]. |
| Browser: transformers.js | Apache-2.0, 4.3.2, 16,481 stars | WebGPU and WASM. `xenova/whisper-web` has **no licence** and was last pushed 2024-10-01. Do not fork it. |
| Web Speech API recognition | Browser feature | Works in Chrome and Safari; Edge fails on Apple Silicon [V, mcp-voice-hooks README]. Whether audio leaves the machine: [U]. |

Realistic default: Moonshine streaming for live questions (short utterances). Use whisper.cpp large-v3-turbo or Parakeet via mlx-audio only if accuracy on code identifiers disappoints.

## 3. Local TTS

| Option | Licence, version | Streaming | Timestamps | Mac notes |
|---|---|---|---|---|
| Kokoro-82M via **Kokoro-FastAPI** | Apache-2.0; v0.10.0 (2026-11-08), 5,768 stars. Weights Apache-2.0 | OpenAI-compatible streaming; ElevenLabs and Cartesia-compatible websockets with cancel (plugs into Pipecat and LiveKit) [V] | **Word-level** via `/dev/captioned_speech`, streaming or not; "where Kokoro has them (English, espeak languages)" [V] | Native Apple GPU (MPS) only via `./start-gpu_mac.sh`; Docker is CPU-only on Mac [V]. M-series speed is not published [U]. |
| kokoro-js 1.2.1 | Apache-2.0 | `tts.stream(TextSplitterStream)` yields `{text, phonemes, audio}` per chunk [V]. WebGPU or WASM in the browser | Chunk-level only | Fully in-browser, no server. |
| Kokoro in mlx-audio | MIT | `--stream` [V] | Not found [U] | MLX native. Same package also carries Qwen3-TTS, CSM, Dia and Chatterbox. |
| Moonshine TTS | MIT | Text-in streaming; each chunk carries the text it covers [V] | Chunk-level | Uses Piper voices. |
| Piper (OHF piper1-gpl v1.9.0, 2026-12-03) | **GPL-3.0**; per-voice dataset licences; original rhasspy/piper is archived (MIT) | Split encoder/decoder streaming [V] | Experimental per-phoneme sample counts, needs a patched ONNX [V] | You must add phoneme-to-word glue. |
| Orpheus (Apache-2.0, last push 2025-12) | 3B Llama, uses vLLM; "~200 ms" is a vendor claim [V] | Yes | None | Heavy and CUDA-oriented. Skip on Mac. |
| Chatterbox (MIT, 28,523 stars) | README says archive-only: no support or updates [V] | | | Skip. |

Supply chain: in Nov 2026 researchers took over the hexgrad HF account in a demonstration. Kokoro-FastAPI pins a sha256 for the weights [V]. Whether kokoro-js pins hashes is [U]. Pin and verify weights.

## 4. CRITICAL: timestamps for narration and drawing sync

Reliability ranking for a Drawcast-style say+do script (prior):

| Rank | Source | Granularity | Reliability |
|---|---|---|---|
| 1 | Own-segment synthesis: synthesize each say-step as its own buffer and schedule it on the `AudioContext` clock; fire do-cues at segment start, at end, or at a word offset from Kokoro-FastAPI `captioned_speech` | word, offsets inside one buffer | Deterministic. Drift cannot accumulate beyond one segment. |
| 2 | kokoro-js or Moonshine TTS chunks | sentence | Deterministic, coarse. |
| 3 | Piper phoneme sample counts | phoneme | Experimental, GPL, extra glue. |
| 4 | Post-hoc forced alignment: Moonshine word timestamps, whisperX (BSD-2, 26,547 stars, v3.8.6), Qwen3-ForcedAligner in mlx-audio | word | Accurate but adds a pass. Only needed when audio comes from a provider that gives no timing. |
| 5 | Speech-to-speech transcript deltas. GPT-Live `session.output_transcript.delta` carries `start_ms`/`end_ms`, but the docs call them "approximate fragment timing rather than exact word boundaries" and say to keep them separate from playback. WebSocket audio deltas have no timing fields [V] | fragment | Do not cue from these. Cue by tool-call order. |
| 6 | Web Speech `boundary` events | word | Not Baseline. Reported not to fire for Chrome's Google network voices [S]. Avoid. |

Pattern: the harness emits `[{say, do:[{at:"start"|"end"|wordIndex, tool, args}]}]`. The dashboard pre-synthesizes segment N+1 while N plays. It fires cues from the audio clock, with draw cues a few hundred ms early (the prior's StepWise board sync was about 300 ms into audio). A barge-in cancels pending cues and records the step index, so a refinement can resume or replace later steps.

## 5. Barge-in and turn-taking

- Pipecat v1.18.0 (BSD-2, 17,634 stars) and LiveKit Agents 1.9.1 (Apache-2.0, 15,492 stars): VAD fires start-of-speech, then the in-flight LLM and TTS are cancelled and local audio is flushed [V, Pipecat docs]. Pipecat `start_secs` defaults to 0.2 s. LiveKit adds adaptive interruption handling that separates true interruptions from backchannel, and a turn-detector model [V].
- A plain browser page **can** do this without a Python server: `@ricky0123/vad-web` runs Silero VAD (Silero MIT, v6.3; vad-web 0.0.31 is ISC on npm, but GitHub shows NOASSERTION) in WASM. On `onSpeechStart`, stop the audio source and cancel the TTS stream. You still need the Node process for MCP and any key. ten-vad is NOASSERTION: not evaluated.
- Smart Turn v3.2 (BSD-2, 8 MB int8 CPU model, 23 languages, "as little as 10 ms on some CPUs") is an optional end-of-turn upgrade. It is a Python/ONNX model, with no browser build verified [U].
- **Echo is the top risk.** Chrome reportedly cancels echo only for audio received over an `RTCPeerConnection`, not for plain Web Audio playback [S, older sources]. Local TTS through Web Audio may therefore hear itself and interrupt itself. Mitigations: headphones; a Stop button and push-to-talk as the first-class path; half-duplex gating (VAD ignored while speaking, unless the level is high); `echoCancellationType` on the track settings to see which canceller is active; or a loopback peer connection [U]. Test in the target browser before promising voice barge-in.

## 6. BYO-key realtime APIs (read from official docs today)

| Provider | Model | Transport and key flow | Tools and MCP | Price |
|---|---|---|---|---|
| OpenAI GPT-Live | `gpt-live-1.1` | WebRTC recommended. The browser makes an SDP offer, **your server** POSTs it to `/v1/live/sessions` with the project key [V] | The voice model delegates. Responses delegation: OpenAI runs a backend model with tools, including MCP. Client delegation: your harness. Function calls come from the delegated backend [V] | $0.05/min active, $0.02/min standby, plus backend usage; a WebRTC session start bills 15 s [V] |
| OpenAI Realtime | `gpt-realtime-2.1` (also `-mini`) | WebRTC or WebSocket; ephemeral client secret [S, search summary of docs] | `function` tools run client-side. `mcp` with `server_url` is executed by OpenAI, so it needs a public URL, or `tunnel_id` through Secure MCP Tunnel for a local server [V] | Audio $32 in / $64 out per 1M tokens [V] |
| Gemini Live | `gemini-4-live` (3.8 Live also listed; 3.1 Flash Live and 2.5 native audio legacy) | WebSocket only. Ephemeral token via `auth_tokens.create` (`v1beta`, default 1 min to open a session, 30 min lifetime) [V] | Function calling, sync and async. **No MCP mentioned** in the Live tools doc [V] | $3.00/M ($0.005/min) audio in, $12/M ($0.018/min) out, about $0.023/min [V] |
| xAI | `grok-voice-3.0` (`grok-voice-latest`; 2.0 deprecated) | WebSocket; a WebRTC example is linked. `POST /v1/realtime/client_secrets`; the browser passes `xai-client-secret.<token>` as the WS subprotocol [V] | `function`, `mcp` (remote, Streaming HTTP or SSE only), `web_search`, `x_search`, `file_search` [V] | $0.08/min (pricing page) [V]; an older $0.05 figure in blog results is stale [S] |

Key handling: local-first, the Node process holds the key and mints tokens. The page never sees it, so ephemeral tokens matter mainly for hosted deployments.

**Remote MCP is a trap for this project.** OpenAI and xAI call MCP servers from their cloud and cannot reach a `127.0.0.1` canvas. For B, expose canvas actions as function tools that the browser executes from data-channel events and forwards to the local canvas. That is thin glue and needs no tunnel.

## 7. Architecture verdict

- **A (harness as brain, voice as I/O):** has repo context and keeps one source of truth, but each turn costs a harness round trip. Harness latency per turn was not measured [U]. It is fine for the script-authoring step.
- **B (speech-to-speech model as brain):** native barge-in and fast replies, but no repo context. GPT-Live routes every tool call through its delegation backend [V], so it is slow for drawing and is a poor canvas driver on its own. Gemini and xAI have no repo access at all.
- **Hybrid (recommended):** harness authors and revises the script; the dashboard performs it with local TTS. Add GPT-Live (client delegation) or a Realtime model only for conversational Q&A, delegating repo questions to the harness. GPT-Live client delegation glue: the `session.delegation.created` event carries no utterance text, so your app must rebuild the request from transcript deltas [V].

**Zero-key stack:** browser page with vad-web (Silero), Moonshine STT, Kokoro-FastAPI TTS (captioned), `AudioContext` scheduler; Node server bridging MCP and the harness.
**BYO-key stack:** same page and script; swap STT/TTS for GPT-Live or `gpt-realtime-2.1` over WebRTC (or `grok-voice-3.0` over WebSocket) for Q&A; canvas via function tools.

## 8. Unresolved risks

1. Echo and self-interruption on non-WebRTC audio (see section 5).
2. Sync drift: bounded in the local stack; unbounded in speech-to-speech paths.
3. Harness-turn latency on Q&A. Fill with a short local "let me check" line.
4. How to inject a spoken question into an idle harness, which is harness-specific. mcp-voice-hooks shows a Claude Code hooks route; Codex, Gemini CLI and OpenClaw routes are [U].
5. Model churn. Gemini 3.1 and 2.5 audio previews and grok-voice-2.0 are already superseded, so keep model names in config.
6. Licence hygiene: Piper is GPL, Parakeet weights are CC-BY, mcp-voice-hooks and whisper-web have no licence, Moonshine's legacy models are non-commercial, and Chatterbox is archive-only.

Tools I had: Bash (gh, curl, jq), WebSearch, WebFetch (loaded via ToolSearch). Everything above is read-only.
