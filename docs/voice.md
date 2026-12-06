# Voice: speaking and listening

## Default (no setup)

The page uses the browser's built-in speech synthesis for the narration and the Web Speech API for the mic. Quality and availability depend on the browser (Chrome, Edge and Safari work best; Firefox lacks speech recognition). Browsers only allow audio after a click, so the first Play must be pressed by the user.

The mic is **push-to-talk**: hold the button while speaking, release to send. Pressing it also pauses the presenter first, so the microphone never hears the speaker.

## Better, local or private voice

Point the daemon at any server that implements the OpenAI audio API. The settings are environment variables on the daemon process (see `.env.example`); they are never exposed to the page.

| Direction | Variables | Endpoint specboard calls |
|---|---|---|
| Speech to text | `SPECBOARD_STT_URL`, `SPECBOARD_STT_MODEL`, `SPECBOARD_STT_LANGUAGE`, `SPECBOARD_STT_KEY` | `POST` multipart file, as in OpenAI `/v1/audio/transcriptions` |
| Text to speech | `SPECBOARD_TTS_URL`, `SPECBOARD_TTS_MODEL`, `SPECBOARD_TTS_VOICE`, `SPECBOARD_TTS_KEY` | `POST` JSON `{model, voice, input}`, as in OpenAI `/v1/audio/speech` (mp3 back) |

Examples of compatible servers: OpenAI itself (`https://api.openai.com/v1/audio/transcriptions` with `whisper-1`, and `/v1/audio/speech` with `tts-1`), faster-whisper style servers that expose `/v1/audio/transcriptions`, and Kokoro-FastAPI for TTS at `/v1/audio/speech`. Check your server's documentation for its exact URL, model and voice names. The keys are optional; local servers usually need none.

When STT is configured the mic records in the browser (`MediaRecorder`) and uploads to the daemon, which forwards to your server. When TTS is configured a "Server voice" option appears and narration is fetched one sentence ahead so playback stays smooth. If a TTS request fails the player falls back to a timed caption so a presentation never stalls.

Limits: audio uploads up to 10 MB, TTS text up to 2000 characters, upstream calls time out at 60 s, redirects are refused, and upstream error bodies are never relayed (only the status), so a misbehaving server cannot leak its details to the page.

## Not built yet

- Realtime "live" voice models (GPT-Live, Gemini Live, Grok) as a full-duplex conversation. They would plug in as another speaker/listener behind the same event protocol; v0 uses push-to-talk to sidestep echo and barge-in until that is verified with real devices.
- Hands-free voice activity detection.
