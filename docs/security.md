# Security model

specboard runs a loopback-only local Host daemon for your AI coding agent and browser UI, and optionally shares boards into multi-user rooms through a stateless thin relay. The defaults are conservative and designed around clear trust boundaries.

## 1. Local Host daemon & browser boundary

| Threat | Control |
|---|---|
| Another machine reaches the daemon | Binds to `127.0.0.1` only. |
| A web page you visit calls the daemon (CSRF, DNS rebinding) | Every request must carry a loopback `Host` for our port and either no `Origin` or our own. Requests that fail get `403`. WebSockets are checked the same way, and the request target is parsed in origin-form without throwing so malformed upgrades cannot crash the daemon. |
| A local process without the secret uses the API | A random 32-byte master token in `~/.specboard/auth.json` (mode `0600`, inside a `0700` directory) is required as `Authorization: Bearer` on `/api/tools/*` and `/api/launch`. Compared in constant time. |
| The master token leaks into browser JS, logs, process arguments or agent context | The master token is **never** sent to the browser or placed in a URL. `board_open` opens the browser with a **single-use launch code** (60 s, 192 bits) in the URL fragment (`#c=`); the page strips it immediately via `history.replaceState` and exchanges it once at `POST /api/session` for a **scoped `HttpOnly; SameSite=Strict; Path=/` Host session cookie (`sb_host_sid`)** (session-scoped, 4 h sliding server-side TTL) plus an opaque **per-session CSRF token** (`X-Specboard-CSRF` / `X-Specboard-Req`). Browser sessions can never invoke `/api/tools/*` or `/api/launch` (`403`). `specboard open --print-url` prints only a single-use launch code link. |
| A loopback guest tab shares the Host's browser session | Local guest tabs (`?guest=1`) trade an invite token at `/api/rooms/:board/join-local` for a separate guest cookie (`sb_guest_sid`), never inherit `sb_host_sid`, and receive `403` on Host-only routes and `/api/tools/*`. |
| A look-alike process on the port harvests the master token | Clients send a random nonce to `/api/health` and require a proof (`HMAC-SHA256(token, nonce)`) only the token holder can compute **before** sending the token anywhere. `specboard daemon stop` uses the same proof and reported PID so it never signals a recycled PID. |
| Provider API keys leak or SSRF via voice proxy | STT/TTS keys come strictly from the daemon's environment. Voice URLs come from the environment or (for TTS only) `voice.json` (mode `0600`, never holds keys, and environment keys are never sent to a URL from `voice.json`). Upstream URLs are never accepted from clients. Keys are validated at startup (printable ASCII, no whitespace) so they are never reflected in errors; only `audio/*` upstream responses are forwarded (with `X-Content-Type-Options: nosniff`). |
| XSS or clickjacking in the page | All board text is rendered via React or Excalidraw as text, never raw HTML. Every HTML response carries a strict CSP (`default-src 'self'`, `script-src 'self'`, `object-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`. |
| Path traversal | Board IDs are validated against `[A-Za-z0-9][A-Za-z0-9_.-]{0,63}` and resolved paths are verified to remain inside the data directory. Static files are resolved and verified against the web root. |
| Ids colliding with JS internals | IDs matching `Object.prototype` members (`constructor`, `toString`, etc.) or the reserved reference `all` are rejected. |
| Resource exhaustion | Strict caps on nodes, edges, sections, ops per call, steps, labels, text sizes, coordinates (±1e6), event queue length, request body sizes (`413`), audio size, WebSocket frame sizes, connection counts, and per-key token-bucket rate limits. Persistence is debounced and atomic; corrupt board files are moved aside (`.corrupt-<time>`). |

## 2. Multi-user rooms & Passive-Relay E2EE

When you share a board with `specboard share` (or the Share dialog), the local Host daemon opens a single outbound WebSocket tunnel to a stateless thin relay (`packages/relay/server.ts`). Guests connect to the relay in their browser; all board state, patches, chat, and presence payloads are encrypted end-to-end between the Host daemon and guest browsers.

### Honest threat model

Multi-user rooms are **end-to-end encrypted against a passive, honest-but-curious relay** — the relay routes opaque ciphertexts and cannot decrypt board content, transcript lines, chat messages, or cursors.

Because the relay serves the guest browser SPA that reads `#k=`, an **active malicious relay operator** (or compromised relay host/CDN) could serve tampered JavaScript to capture the room key from a guest browser. **Self-host the relay** (e.g. via [`packages/relay/Dockerfile`](../packages/relay/Dockerfile) behind a TLS-terminating reverse proxy you control) when you need full trust.

### Cryptographic & relay controls

- **URL-fragment room secret (`#k=`) & HKDF-SHA256 subkeys:** Each shared room generates a fresh 256-bit room secret carried strictly in the URL `#fragment` (never sent in HTTP requests, stripped immediately via `history.replaceState`, paired with `Referrer-Policy: no-referrer` and `X-Robots-Tag: noindex`). Both sides expand `#k=` via **HKDF-SHA256** (salted with `specboard-salt:<roomId>`) into separate non-extractable AES-256-GCM keys per direction: `h2g` (Host-to-guest), `g2h` (guest-to-Host), and `presence`.
- **Mandatory structured AAD with monotonic `(epoch, counter)`:** Every AES-256-GCM envelope binds non-empty canonical AAD:
  ```
  v2|<roomId>|<dir>|<sender>|<recipient>|<epoch>|<counter>
  ```
  Combined with a fresh CSPRNG 96-bit IV per frame and strictly monotonic per-sender counters and per-connection epochs (`session` frame), this prevents replay, reordering, reflection, and cross-peer re-attribution. Payloads over 8 KiB are transparently gzip-compressed before encryption with a strict 4 MiB decompression cap against zip bombs.
- **Ed25519 Host signing (`#h=`) & `roomId = H(hostPub)`:** Every shared room generates an ephemeral Ed25519 Host signing keypair. The 32-byte public key is pinned in the invite URL fragment (`#h=`), and `roomId` is deterministically derived as `r_<base64url(SHA-256(hostPub)[0..16])>`. Host-originated (`h2g`) frames are signed over `aad|iv|ct` and verified by guests **before** decryption. On `register`, the relay recomputes `roomIdFromPubKey(hostPub)` and rejects mismatches with close code `4003`.
- **Relay secret tombstones:** When a room closes or its reconnect grace window expires, the relay stores `SHA-256(bridgeSecret)` in an in-memory tombstone table (24 h TTL, bounded to 5,000 entries). Any attempt to re-register that `roomId` without proving the original `bridgeSecret` is rejected with close code `4009`, preventing room-ID squatting after a disconnect.
- **Hashed invite tokens (`tokenHash`), single-use invites, and revocation:** The Host sends only `tokenHash = SHA-256(inviteToken)` to the relay — plaintext invite tokens are never registered on the relay. Guest joins (`POST /r/:id/api/join`) hash the supplied token and scan in constant time, issuing a path-scoped `HttpOnly; SameSite=Lax` cookie (`Secure` over HTTPS). Invites support `--single-use` (one session per token), expiration, and live revocation (`kick_invite` disconnects all peers from that invite, terminates stubborn sockets after 150 ms, deletes their sessions, and removes the invite; WebSocket reconnects re-verify invite existence and expiry).
- **CLI `#k=` redaction:** When stdout is not an interactive TTY (such as an AI agent running a shell command), `specboard share` and `specboard invite` redact the `#k=` fragment unless `--print-link` is explicitly passed, preventing room keys from leaking into agent transcripts and logs.
- **Relay isolation, quotas, and HTTP hardening:**
  - Separate WebSocket payload limits: 2 MiB for the Host tunnel (fits large gzipped boards) and 128 KiB for guest peers.
  - Guest-induced backpressure protection: if the Host tunnel's send buffer exceeds 1 MiB, guest frames are dropped with a retry error rather than disconnecting the Host tunnel; slow peers (>512 KiB buffered) are disconnected independently.
  - Per-room egress byte rate budget (5 MiB/s rolling budget, dropping excess presence frames first while reserving headroom for board updates).
  - Unconnected pending `/api/join` sessions never count toward `maxParticipants` (25) and are capped at 5 per IP with a 15 s TTL; concurrent rooms per IP are capped (`SPECBOARD_RELAY_MAX_ROOMS_PER_IP`, default 5); optional Host bridge admission via `SPECBOARD_RELAY_AUTH_TOKEN` (`Authorization: Bearer`).
  - `X-Forwarded-For` and `X-Forwarded-Proto` are **ignored** unless `SPECBOARD_RELAY_TRUST_PROXY=1` is explicitly enabled.
  - Strict HTTP headers: scheme-narrowed CSP `connect-src` (`wss:` over HTTPS, `ws:` over HTTP), `Cross-Origin-Opener-Policy: same-origin`, `Permissions-Policy: camera=(), microphone=(self), geolocation=()`, `Strict-Transport-Security: max-age=31536000; includeSubDomains` over HTTPS, and exact `Origin` matching on join and WebSocket upgrades (eliminating CSWSH).

## 3. Agent safety & prompt-injection defenses

Because remote participants can ask questions, send board edits, and author node/edge labels, specboard treats all non-Host content as untrusted data rather than instructions:

- **Origin-based sticky provenance framing:** Every node label (`labelOrigin`), node detail (`detailOrigin`), edge label (`labelOrigin`), and transcript/event entry (`origin`) records its provenance (`host` | `agent` | `remote`) when written. Positional drags, Host touches, `unshare`, and daemon restarts do **not** launder remote text into trusted Host text. When returned to the agent via `board_open`, `board_get`, `board_events`, or piggybacked `user_events`, remote-authored text is sanitized (stripping control, bidi, zero-width, and Unicode Tag characters, and neutralizing lookalike tags) and wrapped in a per-response 64-bit random boundary tag named in `room_security.untrusted_boundary`. Escalating a guest's Team Chat message preserves the original guest's provenance and framing.
- **Server-enforced RBAC & moderation:** Roles (`host`, `editor`, `commenter`, `viewer`) and trust tiers (`trusted_host`, `teammate`, `untrusted_guest`) are assigned and enforced strictly on the Host daemon; Host-only room controls are rejected both at the relay bridge and in the hub. Team Chat is human-only (zero LLM turns unless explicitly escalated). In `moderated` mode, remote guests wait in a waiting room until admitted by the Host (reset on every reconnect so the Host remains sole admission authority), and remote questions and board edits are held in the Host's approval inbox before reaching the board or agent.
- **Queue Hold Guard & Standby:** Actionable unread events hold `board_cue` (`play`/`goto`) and `board_present` (`autoplay`) so the agent addresses pending feedback first; Standby pauses AI turns during human discussion; Host events are protected from guest-flood eviction.
- **Outbound secret DLP (best-effort defense-in-depth):** [`src/daemon/dlp.ts`](../src/daemon/dlp.ts) scans outbound tool writes (`board_draw`, `board_present`, `board_say`, `board_open`, `board_cue`) on shared boards — and performs a **pre-share full-board scan** before opening a room (`--force` available for false positives) — blocking:
  - Live runtime secrets (daemon auth token, STT/TTS API keys, webhook token, active room keys, bridge secrets, invite tokens),
  - PEM private key headers, database connection URIs with credentials, and unambiguous provider token prefixes (Anthropic, OpenAI, GitHub, GitLab, Stripe, AWS, Google, Slack, npm, Hugging Face, SendGrid),
  - Normalized, whitespace/zero-width-stripped, base64-decoded, and cross-field concatenated variants.
  - **Limitation:** Outbound DLP is a best-effort known-pattern and runtime-secret filter, not a formal barrier against a prompt-injected agent encoding arbitrary unknown secrets. Never run your coding harness in auto-approve or `--dangerously-skip-permissions` mode while sharing with guests.
- **Opt-in Claude Code `PreToolUse` guard hook:** [`plugin/hooks/security-guard.mjs`](../plugin/hooks/security-guard.mjs) is **opt-in** so ordinary development in unrelated repositories is never interrupted. Enable it by setting `SPECBOARD_GUARD=1` or creating `<dataDir>/guard.json` with `{ "enabled": true }` (using `SPECBOARD_HOME`, matching the daemon). When enabled and `<dataDir>/active-rooms.json` reports an active shared room:
  - Always allows specboard's own MCP tools (`mcp__specboard__*` and the installed plugin prefix `mcp__plugin_specboard_specboard__*`).
  - Hard-denies (`deny`) reading or writing sensitive secret paths (`.env*` excluding examples, SSH keys/config, `auth.json`, `.aws/credentials`, `.git-credentials`, `credentials.json`, `.npmrc`, `.netrc`, `.pypirc`, `.kube/config`, `gh/hosts.yml`, `.docker/config.json`, `.pgpass`, `*.pem`, `*.key`) by inspecting **only structured path/pattern fields** — never file contents, `old_string`/`new_string`, or commit messages.
  - Prompts (`ask`) before `Bash` invokes `specboard share`, `specboard invite`, or `/api/rooms/*/share|invites` even before remote input arrives.
  - Once remote input arrives (`taintedByRemoteInput: true`) — or fail-safe if `active-rooms.json` is stale (>10 minutes) while a room is marked active — prompts (`ask`) before running `Bash`, file writes/edits (`Write`, `Edit`, `MultiEdit`, `NotebookEdit`), web tools (`WebFetch`, `WebSearch`), subagents (`Task`, `Agent`), or external `mcp__*` tools.

## 4. RAM-only room state & data hygiene

- **RAM-only multi-user room state:** All shared room state — room secrets (`#k=`), Ed25519 signing keys, bridge secrets, invite records, guest sessions, waiting-room knocks, moderation inbox, and Team Chat — lives **strictly in process RAM** on both the Host daemon and the relay, and vanishes completely on `unshare` or daemon/relay exit. Restarting the daemon ends active rooms and invalidates existing invite links.
- **Local data directory (`~/.specboard`, override with `SPECBOARD_HOME`):** Persists boards (`boards/`), the master auth token (`auth.json`), optional `voice.json` / `guard.json`, `daemon.json`, and `active-rooms.json` (board names and taint flag only — never room keys or invite tokens). Permissions (`0700` directory, `0600` files) are re-applied on startup. Do not commit this directory (`.gitignore` excludes it). `specboard export` writes the full board including transcript — review it before committing.
- **Token rotation:** Treat `auth.json` like an SSH key; delete it and restart the daemon to rotate.
- **Dev & webhook settings:** Leave `SPECBOARD_DEV_ORIGIN` unset outside local front-end development. Point `SPECBOARD_WEBHOOK_URL` only at a receiver you control (ideally loopback); webhook payloads are unframed raw events.
- **Bundled client dependencies:** `npm audit` may report advisories solely inside Excalidraw's bundled client tree (`lodash-es`, `nanoid`, `mermaid`, `katex`), while the server runtime (`npm audit --omit=dev`) is clean. Excalidraw's built-in CDN font fallback requests (`esm.sh`) are blocked by our CSP as expected; all fonts and assets are served locally.

## Reporting

Open a private security advisory on the repository.
