# Voice: speaking and listening

## Default (no setup)

The page uses the browser's built-in speech synthesis for the narration and the Web Speech API for the mic. Quality and availability depend on the browser (Chrome, Edge and Safari work best; Firefox lacks speech recognition). Browsers only allow audio after a click, so the first Play must be pressed by the user.

## Talking to the board

**Click the mic once and talk.** It sends after you pause (2 seconds by default); you never hold anything down. Clicking it again, or pressing Enter, sends right away. **Esc** or the **Cancel** button abandons the dictation and puts back exactly what you had typed.

- **Your typed text is never lost.** Dictation is appended after whatever is in the box and the combined message is sent. If you type while it is listening it stops, leaves your text alone and does not send. A message that could not be delivered (the page shows "reconnecting") stays in the box.
- **Pause length** is a setting in the header: 1.2 s, 2 s (default), 3 s, or **Review before sending**, where a pause ends dictation, puts the cursor in the box, and you press Enter.
- **Silence is never sent.** If nothing is heard for 8 seconds it stops and says so. A recording with no detected speech is not uploaded at all, because speech models invent words such as "Thank you." from silence. A recording is capped at 60 seconds.
- **With server speech-to-text** you cannot see the words while you talk, so the transcript appears in the box for a moment before it is sent. **Edit** (or Esc) in that moment stops the send and leaves the text for you to fix.
- **The presenter is silenced** when the mic opens and stays quiet until it closes: agent replies and agent "play" commands wait, so the microphone never hears the speaker. If you ask or press Stop meanwhile, a waiting "play" is dropped.
- Pause detection: with Web Speech the text itself is the signal (each update restarts the pause). With server speech-to-text the page measures the microphone level against the room's background noise, so a pause is real silence.

Tested with fakes and a synthetic tone, not yet with a person at a microphone: see the README.

## A natural voice on your own machine: Kokoro, in one command

```bash
specboard voice kokoro setup        # from a clone without `npm link`: node dist/cli/index.js voice kokoro setup
```

Then reload the board page and choose **Server voice** in the voice menu. Setup:

1. Checks for `git` and [`uv`](https://docs.astral.sh/uv/) and says what to install if either is missing. On macOS it offers to install `espeak-ng` with Homebrew (`--yes` skips the question).
2. Fetches [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI) into `~/.specboard/kokoro`, **pinned to the revision specboard was tested with**, so an upstream change cannot alter what you install. That revision downloads the [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) weights from a pinned Hugging Face commit and checks them against a hardcoded sha256 before using them. (In November 2026 researchers briefly took over the model's Hugging Face account to show that unpinned downloads could be swapped; Kokoro-FastAPI's pin and hash check would have refused the swap.)
3. Creates its own Python 3.12 environment (its pinned packages may not install on the newest Python) and starts it **bound to 127.0.0.1 only**. Its start script would otherwise listen on every network interface, with no password.
4. Waits until it answers, speaks one test sentence through it, and writes `~/.specboard/voice.json` (mode 0600; a URL, a model and a voice, never a key). The daemon reads this when no `SPECBOARD_TTS_*` variable is set, and setup restarts a running daemon on the same port so it takes effect. Open pages reconnect by themselves.
5. Credits the projects and, in a terminal, asks whether to star them on GitHub with your `gh` login. It never stars without a yes: without a terminal it only prints the links, `--star` answers yes in advance and `--no-star` skips the question.

The first start downloads its packages and the model, which takes several minutes; later starts take seconds. Options: `--port` (default 8880), `--voice` (default `af_bella`; Kokoro lists its voices at `http://127.0.0.1:8880/v1/audio/voices`, and `a+b` blends two), `--dir` to use a Kokoro-FastAPI checkout you already have.

```bash
specboard voice kokoro status       # is it running, and what voice.json says
specboard voice kokoro stop         # stops a Kokoro that specboard started (never one started some other way)
specboard voice kokoro start        # start it again, e.g. after a reboot
specboard voice kokoro decline      # you don't want it: agents stop offering to install it
```

## Narration speed

The **speed** menu in the page header (0.75x, 1x, 1.25x, 1.5x, 1.75x, 2x; remembered per browser) sets how fast the presentation is narrated, including the agent's spoken replies:

- **Server voice:** the speed goes to the voice server as the OpenAI audio API's `speed` field. Kokoro-FastAPI implements it in the model (its `/v1/audio/speech` request accepts `speed` from 0.25 to 4.0, and the Kokoro library's `KPipeline` takes a `speed` argument), so faster speech keeps a natural pitch rather than sounding sped up. OpenAI's TTS accepts the same field. At 1x the field is left out, so a server that does not know it sees the same request as before.
- **Browser voice:** the utterance's `rate`.
- **Captions only:** captions advance faster.

The pause between steps shrinks with the speed too. A change applies from the next sentence (a sentence already fetched from the server keeps its speed).

**Agents ask before installing it.** When no server voice is set up, `board_open` tells the agent (`voice_setup` in its result) that Kokoro is available, and the agent asks you once whether to install it. Say no and it runs `specboard voice kokoro decline`, which records that in `voice.json` so no agent asks again; `setup` clears it. If a setup was started but never finished (for example the agent's shell timed out during the first, long run), `board_open` says so and the agent runs setup again, which carries on where it stopped.

If Kokoro is not running, the page falls back to timed captions; nothing breaks. Tested end to end on macOS on Apple Silicon. The Linux path (`start-cpu.sh`) is written but untested; on Windows run Kokoro-FastAPI with Docker and point the daemon at it as below.

## Any other voice server

Point the daemon at any server that implements the OpenAI audio API. The settings are environment variables on the daemon process (see `.env.example`); they are never exposed to the page.

| Direction | Variables | Endpoint specboard calls |
|---|---|---|
| Speech to text | `SPECBOARD_STT_URL`, `SPECBOARD_STT_MODEL`, `SPECBOARD_STT_LANGUAGE`, `SPECBOARD_STT_KEY` | `POST` multipart file, as in OpenAI `/v1/audio/transcriptions` |
| Text to speech | `SPECBOARD_TTS_URL`, `SPECBOARD_TTS_MODEL`, `SPECBOARD_TTS_VOICE`, `SPECBOARD_TTS_KEY` | `POST` JSON `{model, voice, input}`, as in OpenAI `/v1/audio/speech` (mp3 back) |

Examples of compatible servers: OpenAI itself (`https://api.openai.com/v1/audio/transcriptions` with `whisper-1`, and `/v1/audio/speech` with `tts-1`), faster-whisper style servers that expose `/v1/audio/transcriptions`, and Kokoro-FastAPI for TTS at `/v1/audio/speech`. Check your server's documentation for its exact URL, model and voice names. The keys are optional; local servers usually need none.

When STT is configured the mic records in the browser (`MediaRecorder`) and uploads to the daemon, which forwards to your server. When TTS is configured a "Server voice" option appears and narration is fetched one sentence ahead so playback stays smooth. If a TTS request fails the player falls back to a timed caption so a presentation never stalls.

Limits: audio uploads up to 10 MB, TTS text up to 2000 characters, upstream calls time out at 60 s, redirects are refused, and upstream error bodies are never relayed (only the status), so a misbehaving server cannot leak its details to the page.

## Not built yet

- Realtime "live" voice models (GPT-Live, Gemini Live, Grok) as a full-duplex conversation. They would plug in as another speaker/listener behind the same event protocol; the mic is click-to-talk with the presenter silenced meanwhile, to sidestep echo until that is verified with real devices.
- Hands-free barge-in: interrupting the presenter by just speaking, without clicking the mic. Echo from the speakers makes this unreliable without headphones.
- An auto-growing composer: a very long dictation scrolls inside the single-line box.
- Resuming the presentation automatically when you cancel a dictation.
