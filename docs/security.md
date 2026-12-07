# Security model

specboard is a local developer tool that runs a small web server and holds a microphone-adjacent UI, so the defaults are conservative.

## Threats and controls

| Threat | Control |
|---|---|
| Another machine reaches the daemon | Binds to `127.0.0.1` only. |
| A web page you visit calls the daemon (CSRF, DNS rebinding) | Every request must carry a loopback `Host` for our port and either no `Origin` or our own. Requests that fail get 403. WebSockets are checked the same way, and the request target is parsed without ever throwing, so a malformed upgrade cannot crash the daemon (this was a real bug in the first cut: `GET //` killed it; it is covered by a regression test). |
| A local process or page without the secret uses the API | A random 32-byte token, created on first run in `~/.specboard/auth.json` (mode 0600), is required as `Authorization: Bearer` on every `/api/*` route except `/api/health`. Compared in constant time. WebSockets take it as a query parameter (browsers cannot set headers there), and query tokens are rejected on HTTP routes. |
| The token leaks into an agent's context, logs, process arguments or browser history | The token is never put in a URL. `board_open` makes the daemon open the browser with a **single-use launch code** (60 s, 192 bits) in the URL fragment; the page strips it from the address bar immediately and trades it once over `POST /api/session` for the token, which then lives only in that tab's `sessionStorage`. A used or expired code is useless, so it is harmless in `ps` output, history or an agent's context. `specboard open --print-url` prints such a code link. Tool results, errors and logs never include the token. |
| A look-alike process on the port harvests the token | Clients send a random nonce to `/api/health` and require a proof (`HMAC(token, nonce)`) only the token holder can compute **before** they send the token anywhere. A squatter fails the check and the client refuses to talk to it. `daemon stop` uses the same proof (and the reported pid) so it never signals a recycled pid. |
| Provider API keys leak | STT/TTS keys are read from the daemon's environment only. URLs come from the environment too, or, for text to speech only, from `voice.json` in the data directory (mode 0600, written by `specboard voice kokoro setup`; it never holds a key, a key from the environment is never sent to a URL it names, and it is checked like the environment values). They are never accepted from a client (so no SSRF through the voice proxy). Keys are validated at startup (printable ASCII, no spaces or control characters) so they can never be reflected in a library error message; error logs carry the error class only, never messages from upstream; upstream error bodies are not relayed; only `audio/*` upstream responses are passed on (with `nosniff`). |
| XSS in the page | All board text is rendered through React or Excalidraw as text, never as HTML. A strict CSP (`default-src 'self'`, no inline script, no external connections, `frame-ancestors 'none'`) is sent on **every** HTML response, however it is reached (`/`, `/b/x`, `/index.html`). |
| Path traversal | Board ids are validated against `[A-Za-z0-9][A-Za-z0-9_.-]{0,63}` and the resolved path is checked to stay inside the data directory. Static files are resolved and checked against the web root. |
| Resource exhaustion | Caps on nodes, edges, sections, ops per call, steps, label and text sizes, coordinates (±1e6), event queue length, request bodies (413 when exceeded), audio size, WebSocket frame size (256 KB), connections (16 per board, 64 total) and a per-connection message rate limit. Persistence is debounced and atomic. A corrupt board file is moved aside (`.corrupt-<time>`) and never takes the daemon down; a last-resort handler flushes boards and exits cleanly rather than losing edits. |
| Ids that collide with JavaScript internals | Ids that match `Object.prototype` members (`constructor`, `toString`, ...) or the reserved reference `all` are rejected, because ids key plain objects inside the layout library. |
| Prompt injection through board text | Board content comes from your own agent. Text the user types or speaks is delivered to the agent as an event with its provenance (`via`), and specboard never executes anything from board content. Your harness's usual tool-permission prompts still apply to whatever the agent decides to do. |

## Things to know

- The data directory (`~/.specboard`, override with `SPECBOARD_HOME`) holds your boards, the access token and the daemon pid. Boards may contain your design content and the transcript of your questions: do not commit this directory (`.gitignore` excludes it, including `auth.json`, `daemon.json` and `boards/` if you point `SPECBOARD_HOME` inside a repo). Permissions (0700 directory, 0600 files) are re-applied on every start, not only on creation. `specboard export` writes the full board **including the transcript**: read it before committing the file.
- The `/api/tools/*` endpoint is a full-control channel for anything that has the token. Treat `auth.json` like an SSH key; delete it to rotate (the daemon recreates it on next start, restart the daemon too).
- `SPECBOARD_DEV_ORIGIN` adds one extra allowed Origin for local front-end development. Leave it unset otherwise.
- The webhook sends board events (question text, step ids) to the URL you configure. Point it only at a receiver you control, preferably on loopback.
- `npm audit` reports advisories only inside Excalidraw's bundled client tree (lodash-es, nanoid, mermaid, katex and friends); the server runtime (`npm audit --omit=dev`) is clean. None of them takes attacker input in this app. There is no non-breaking fix (npm's suggestion downgrades Excalidraw), so this is tracked upstream. The built page also contains Excalidraw's own public Firebase client config for its collaboration feature; that is not a secret of yours and is never contacted because the CSP blocks it.
- The CSP blocks Excalidraw's built-in CDN font fallback, so the browser console shows blocked `esm.sh` font requests. This is expected: fonts are served from the daemon, and nothing is fetched from a third party.
- This is not designed to be exposed to the internet or shared between users. For remote or multi-user use you would need real authentication, TLS and per-user boards.

## Reporting

Open a private security advisory on the repository.
