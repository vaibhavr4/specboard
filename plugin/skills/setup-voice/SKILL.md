---
name: setup-voice
description: Give specboard a natural voice that runs on the user's machine (Kokoro), or check, start or stop it. Use when board_open's result has "voice_setup", when the user says the board's voice sounds robotic or unnatural, or when they ask for a better, local or private voice.
---

# Natural local voice for specboard

specboard speaks with the browser's built-in voice until Kokoro is set up. Kokoro is never installed without the user's yes.

## 1. Ask first

When board_open's result has `voice_setup` (or the user asks about the voice and Kokoro is not set up), ask the user once, in plain words, before doing anything:

> The board is using your browser's built-in voice. I can install Kokoro, a natural-sounding voice that runs on your machine. It's a one-time download of several hundred MB and takes a few minutes. It may also install `espeak-ng` with Homebrew. Should I install it?

- **Yes:** go to step 2.
- **No:** run `specboard voice kokoro decline`. board_open then stops suggesting it, so you never ask again. Present with the browser voice.
- If the user already asked for a natural voice in this conversation, that is the yes: do not ask again.

Do not hold up a presentation for the answer: if the user wants to start right away, present with the browser voice and set Kokoro up afterwards.

## 2. Install

Run it in a shell **with a timeout of at least 10 minutes** (600000 ms), or in the background, because the first run takes several minutes and a short default timeout stops it before it turns the voice on:

```bash
specboard voice kokoro setup --yes
```

Tell the user it is installing and will take a few minutes. It installs Kokoro-FastAPI (pinned, its model hash-checked) under `~/.specboard/kokoro`, starts it on 127.0.0.1:8880 only, checks it speaks, and turns on "Server voice". `--yes` lets it install `espeak-ng` with Homebrew on macOS, which the question above covered.

- **It stopped before printing "Done"** (timeout, or the shell was closed): run the same command again. Kokoro keeps loading in the background and setup picks up where it stopped; board_open says so too (`voice_setup` mentions an unfinished setup).
- **It says `git` or `uv` is missing:** tell the user how to install it (uv: https://docs.astral.sh/uv/getting-started/installation/) rather than installing it yourself, then run setup again once they have.

**GitHub stars:** at the end it credits Kokoro and Kokoro-FastAPI. It can star both repos with the user's `gh` login, but only with `--star` (you have no terminal, so it will not ask). Stars are public: ask the user, and pass `--star` only if they say yes.

Afterwards tell the user to reload the board page and choose **Server voice** in the voice menu. The **speed** menu next to it (0.75x to 2x) makes Kokoro itself speak faster, so the voice stays natural.

## Where the `specboard` command lives

In Claude Code, `specboard` is on the shell's PATH while the plugin is enabled. In other harnesses (Codex, Kiro, Copilot CLI and others that install specboard as an Agent Plugin) it usually is not. There, run `node <plugin folder>/launcher.mjs` with the same arguments, for example `node <plugin folder>/launcher.mjs voice kokoro setup --yes`. The plugin folder is the one that holds `launcher.mjs`, two levels above this skill file.

## Other commands

`specboard voice kokoro status`, `specboard voice kokoro stop`, `specboard voice kokoro start` (after a reboot: it was installed already, so no need to ask), `specboard voice kokoro decline`. Options: `--port`, `--voice` (e.g. `af_bella`, `af_sky`, or a blend `af_bella+af_sky`).

Tested on macOS on Apple Silicon. On Linux it is untested; on Windows it does not run (Kokoro-FastAPI's Docker image is the way there, see docs/voice.md in the specboard repo), and board_open does not suggest it there.
