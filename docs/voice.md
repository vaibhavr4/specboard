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

- Realtime "live" voice models (GPT-Live, Gemini Live, Grok) as a full-duplex conversation. They would plug in as another speaker/listener behind the same event protocol; the mic is click-to-talk with the presenter silenced meanwhile, to sidestep echo until that is verified with real devices.
- Hands-free barge-in: interrupting the presenter by just speaking, without clicking the mic. Echo from the speakers makes this unreliable without headphones.
- An auto-growing composer: a very long dictation scrolls inside the single-line box.
- Resuming the presentation automatically when you cancel a dictation.
