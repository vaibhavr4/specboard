---
name: setup-voice
description: Give specboard a natural voice that runs on the user's machine (Kokoro), or check, start or stop it. Use when the user says the board's voice sounds robotic or unnatural, or asks for a better, local or private voice.
---

# Natural local voice for specboard

Run, from the Bash tool:

```bash
specboard voice kokoro setup --yes
```

It installs Kokoro-FastAPI (pinned, its model hash-checked) under `~/.specboard/kokoro`, starts it on 127.0.0.1:8880 only, checks it speaks, and turns on "Server voice". The first run downloads packages and the model and can take several minutes; tell the user that before you start. `--yes` lets it install `espeak-ng` with Homebrew on macOS: ask the user first if they have not already agreed to installing software.

It needs `git` and `uv`. If setup says one is missing, tell the user how to install it rather than installing it yourself.

**GitHub stars:** at the end it credits Kokoro and Kokoro-FastAPI. It can star both repos with the user's `gh` login, but only with `--star` (you have no terminal, so it will not ask). Stars are public: ask the user, and pass `--star` only if they say yes.

Afterwards tell the user to reload the board page and choose **Server voice** in the voice menu.

Other commands: `specboard voice kokoro status`, `specboard voice kokoro stop`, `specboard voice kokoro start` (after a reboot). Options: `--port`, `--voice` (e.g. `af_bella`, `af_sky`, or a blend `af_bella+af_sky`).

Tested on macOS on Apple Silicon. On Linux it is untested; on Windows it does not run (Kokoro-FastAPI's Docker image is the way there, see docs/voice.md in the specboard repo).
