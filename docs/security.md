# Security model

specboard is a local developer tool that runs a small web server and holds a microphone-adjacent UI, so the defaults are conservative.

## Threats and controls

| Threat | Control |
|---|---|
| Another machine reaches the daemon | Binds to `127.0.0.1` only. |
| A web page you visit calls the daemon (CSRF, DNS rebinding) | Every request must carry a loopback `Host` for our port and either no `Origin` or our own. Requests that fail get 403. WebSockets are checked the same way. |
| A local process or page without the secret uses the API | A random 32-byte token, created on first run in `~/.specboard/auth.json` (mode 0600), is required as `Authorization: Bearer` on every `/api/*` route except `/api/health`. Compared in constant time. WebSockets take it as a query parameter (browsers cannot set headers there), and query tokens are rejected on HTTP routes. |
| The token leaks into an agent's context or logs | `board_open` makes the daemon open the browser itself and returns a URL **without** the token. The token reaches the page in the URL fragment (`#t=`), which is never sent to a server and is stripped from the address bar immediately. `specboard open --print-url` is the explicit opt-in to print a link containing it. Tool results, errors and logs never include it. |
| Provider API keys leak | STT/TTS URLs and keys are read from the daemon's environment only. They are never sent to the page, never accepted from a client (so no SSRF through the voice proxy), never logged, and upstream error bodies are not relayed. |
| XSS in the page | All board text is rendered through React or Excalidraw as text, never as HTML. A strict CSP (`default-src 'self'`, no inline script, no external connections, `frame-ancestors 'none'`) is sent with the page. |
| Path traversal | Board ids are validated against `[A-Za-z0-9][A-Za-z0-9_.-]{0,63}` and the resolved path is checked to stay inside the data directory. Static files are resolved and checked against the web root. |
| Resource exhaustion | Caps on nodes, edges, sections, ops per call, steps, label and text sizes, event queue length, request bodies, audio size, WebSocket frame size (256 KB) and a per-connection message rate limit. Persistence is debounced and atomic. |
| Prompt injection through board text | Board content comes from your own agent. Text the user types or speaks is delivered to the agent as an event with its provenance (`via`), and specboard never executes anything from board content. Your harness's usual tool-permission prompts still apply to whatever the agent decides to do. |

## Things to know

- The data directory (`~/.specboard`, override with `SPECBOARD_HOME`) holds your boards, the access token and the daemon pid. Boards may contain your design content: do not commit this directory. `.gitignore` excludes it.
- The `/api/tools/*` endpoint is a full-control channel for anything that has the token. Treat `auth.json` like an SSH key; delete it to rotate (the daemon recreates it on next start, restart the daemon too).
- `SPECBOARD_DEV_ORIGIN` adds one extra allowed Origin for local front-end development. Leave it unset otherwise.
- The webhook sends board events (question text, step ids) to the URL you configure. Point it only at a receiver you control, preferably on loopback.
- This is not designed to be exposed to the internet or shared between users. For remote or multi-user use you would need real authentication, TLS and per-user boards.

## Reporting

Open a private security advisory on the repository.
