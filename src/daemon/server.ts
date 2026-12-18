// The daemon: ONE long-lived process per user. Holds boards, serves the page, speaks WS to local browsers
// and an optional outbound E2EE Relay, and exposes the tool API that MCP / CLI / curl use. Binds to 127.0.0.1 only.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import { z } from 'zod';
import { AudioModeSchema, Id, LIMITS, RoleSchema, SecurityModeSchema, type UserEvent } from '../shared/protocol.js';
import { TOOL_NAMES } from '../shared/tools.js';
import { VERSION } from './config.js';
import { OutboundDlp } from './dlp.js';
import { EventQueue } from './events.js';
import { HOST_ACTOR, Hub, type ClientAuth } from './hub.js';
import { RoomManager } from './room.js';
import {
  HOST_CSRF_HEADER,
  HOST_SESSION_COOKIE,
  HostSessionStore,
  NONCE,
  RateLimiter,
  bearer,
  hasSameOrigin,
  healthProof,
  hostAllowed,
  originAllowed,
  parseCookies,
  tokenOk,
} from './security.js';
import { BoardStore } from './store.js';
import { ToolError, callTool, type Ctx } from './tools.js';
import { TtsCache, VoiceError, synthesizeCached, transcribe, voiceState, type VoiceConfig } from './voice.js';

export interface DaemonOptions {
  dataDir: string;
  port: number;
  token: string;
  voice: VoiceConfig;
  webRoot: string;
  webhook?: { url: string; token?: string };
  /** Default relay URL when sharing rooms (optional; local zero-relay mode works when unset). */
  relayUrl?: string;
  /** Extra allowed browser Origin, for the Vite dev server only. */
  devOrigin?: string;
  /** Override for tests; default opens the system browser. */
  openBrowser?: (url: string) => void;
  /** Override for tests; default is this machine's. Decides whether Kokoro setup is offered. */
  platform?: NodeJS.Platform;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.woff': 'font/woff',
  '.ttf': 'font/ttf', '.map': 'application/json', '.wasm': 'application/wasm', '.ico': 'image/x-icon',
};

const ShareBodySchema = z.object({
  relayUrl: z.string().max(2048).optional(),
  mode: SecurityModeSchema.optional(),
  audioMode: AudioModeSchema.optional(),
  role: z.enum(['editor', 'commenter', 'viewer']).optional(),
  ttlMinutes: z.number().finite().min(1).max(24 * 60).optional(),
  singleUse: z.boolean().optional(),
  force: z.boolean().optional(),
});

const InviteBodySchema = z.object({
  role: RoleSchema.optional(),
  ttlMinutes: z.number().finite().min(1).max(24 * 60).optional(),
  singleUse: z.boolean().optional(),
});

const ModeBodySchema = z.object({
  mode: SecurityModeSchema.optional(),
  audioMode: AudioModeSchema.optional(),
  standby: z.boolean().optional(),
  presenterId: z.string().min(1).max(64).optional(),
});

const JoinLocalBodySchema = z.object({
  invite: z.string().min(1).max(200),
  name: z.string().max(64).optional(),
});

const KickBodySchema = z.object({
  userId: z.string().min(1).max(64),
  revokeInvite: z.boolean().optional(),
});

export interface Daemon {
  server: Server;
  port: number;
  store: BoardStore;
  events: EventQueue;
  hub: Hub;
  room: RoomManager;
  close(): Promise<void>;
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name.toLowerCase()];
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v[0];
  return undefined;
}

function clientIp(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? 'local';
}

export async function startDaemon(opts: DaemonOptions): Promise<Daemon> {
  let actualPort = opts.port;
  const localBase = () => `http://127.0.0.1:${actualPort}`;
  const pageUrl = (board: string) => `${localBase()}/b/${board}`;

  const hostSessions = new HostSessionStore();
  const room = new RoomManager(opts.dataDir, localBase);
  const store = new BoardStore(opts.dataDir);
  const events = new EventQueue();
  const ttsCache = new TtsCache();
  const dlp = new OutboundDlp(() =>
    [opts.token, opts.voice.stt?.key, opts.voice.tts?.key, opts.webhook?.token, ...room.activeRoomKeys()]
      .filter((s): s is string => typeof s === 'string' && s.length > 0),
  );

  const pushEvent = (board: string, ev: UserEvent, evOpts?: { wake?: boolean }) => {
    const res = events.pushChecked(board, ev, evOpts);
    if (res.accepted && opts.webhook) void notify(opts.webhook, board, ev);
    return res;
  };
  const hub = new Hub(store, pushEvent, room, events);

  // Active-aware LRU eviction: never evict boards with viewers, shared rooms, or active agent polls/standby waits.
  store.setActivityCheck((boardId) => hub.viewers(boardId) > 0 || room.isShared(boardId) || events.isWaiting(boardId));
  events.setWaitChangeListener((boardId, state) => {
    if (!room.isStandby(boardId)) hub.setAgentStatus(boardId, { state });
  });

  // Generous per-endpoint rate limiters to resist local abuse without tripping legitimate bursts or tests.
  const hostSessionLimiter = new RateLimiter(40, 10);
  const guestJoinLimiter = new RateLimiter(40, 10);
  const authFloodLimiter = new RateLimiter(400, 150);
  const voiceLimiter = new RateLimiter(120, 20);
  const roomLimiter = new RateLimiter(120, 20);

  // Single-use, short-lived codes let the page trade for a scoped HttpOnly Host-UI cookie, so the master token
  // never enters a browser URL, history, sessionStorage, or an agent's context.
  const launchCodes = new Map<string, number>();
  const mintLaunchCode = (): string => {
    const now = Date.now();
    for (const [c, exp] of launchCodes) if (exp < now) launchCodes.delete(c);
    if (launchCodes.size >= 20) launchCodes.delete(launchCodes.keys().next().value!);
    const code = randomBytes(24).toString('base64url');
    launchCodes.set(code, now + 60_000);
    return code;
  };
  const redeemLaunchCode = (code: unknown): boolean => {
    if (typeof code !== 'string') return false;
    const exp = launchCodes.get(code);
    launchCodes.delete(code);
    return exp !== undefined && exp >= Date.now();
  };

  const ctx: Ctx = {
    store,
    events,
    hub,
    rooms: room,
    dlp,
    url: pageUrl,
    voice: () => voiceState(opts.voice, opts.dataDir, opts.platform),
    openBrowser: (board) => {
      const url = `${pageUrl(board)}#c=${mintLaunchCode()}`;
      if (opts.openBrowser) { opts.openBrowser(url); return true; }
      return launchBrowser(url);
    },
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (e instanceof BodyError && !res.headersSent) return json(res, e.status, { ok: false, error: e.message });
      console.error('[specboard] unhandled request error:', (e as Error).name);
      if (!res.headersSent) json(res, 500, { ok: false, error: 'internal error' });
      else res.end();
    });
  });

  /** Resolve WS authentication strictly — NEVER defaults to host auth. Cookie WS upgrades require same-origin Origin. */
  function resolveWsAuth(req: IncomingMessage, url: URL, board: string): ClientAuth | null {
    const cookieOriginOk = hasSameOrigin(req.headers.origin, actualPort, opts.devOrigin);
    if (url.searchParams.get('guest') === '1') {
      if (!cookieOriginOk) return null;
      const guest = room.resolveGuestSession(req.headers.cookie, board);
      return guest
        ? { userId: guest.userId, actor: guest.actor, guestSid: guest.sid, admitted: guest.admitted }
        : null;
    }
    if (tokenOk(bearer(req.headers.authorization) ?? url.searchParams.get('token'), opts.token)) {
      return { userId: 'host', actor: HOST_ACTOR, isMaster: true };
    }
    if (cookieOriginOk && hostSessions.valid(req.headers.cookie)) {
      const hostSid = parseCookies(req.headers.cookie)[HOST_SESSION_COOKIE];
      return { userId: 'host', actor: HOST_ACTOR, hostSid };
    }
    if (cookieOriginOk) {
      const guest = room.resolveGuestSession(req.headers.cookie, board);
      if (guest) {
        return { userId: guest.userId, actor: guest.actor, guestSid: guest.sid, admitted: guest.admitted };
      }
    }
    return null;
  }

  function hostCookieMutationAllowed(req: IncomingMessage): boolean {
    return (
      hasSameOrigin(req.headers.origin, actualPort, opts.devOrigin) ||
      hostSessions.csrfValid(req.headers.cookie, header(req, HOST_CSRF_HEADER))
    );
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!hostAllowed(req.headers.host, actualPort)) return json(res, 403, { ok: false, error: 'forbidden host' });
    if (!originAllowed(req.headers.origin, actualPort, opts.devOrigin)) return json(res, 403, { ok: false, error: 'forbidden origin' });
    const url = parseUrl(req.url);
    if (!url) return json(res, 400, { ok: false, error: 'bad request' });
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (path === '/api/health') {
      // With a nonce, also prove we hold the token, so clients never hand it to a look-alike on this port.
      const nonce = url.searchParams.get('nonce') ?? '';
      return json(res, 200, {
        ok: true,
        name: 'specboard',
        version: VERSION,
        pid: process.pid,
        ...(NONCE.test(nonce) ? { proof: healthProof(opts.token, nonce) } : {}),
      });
    }

    if (path === '/api/session' && method === 'POST') {
      const key = `session:${clientIp(req)}`;
      if (!authFloodLimiter.allow(key)) return json(res, 429, { ok: false, error: 'too many requests' });
      // Trade a single-use 192-bit launch code for a scoped HttpOnly SameSite=Strict Host-UI session cookie + CSRF token.
      // NEVER return the master token to browser JavaScript. Failed attempts are rate-limited without locking out valid codes.
      const body = (await readJson(req, 1024)) as { code?: unknown };
      if (!redeemLaunchCode(body?.code)) {
        hostSessionLimiter.charge(key);
        if (hostSessionLimiter.isLimited(key)) return json(res, 429, { ok: false, error: 'too many requests' });
        return json(res, 401, { ok: false, error: 'invalid or expired launch code' });
      }
      const { sid, csrfToken } = hostSessions.mint();
      return json(res, 200, { ok: true, role: 'host', csrfToken }, { 'set-cookie': hostSessions.cookieHeader(sid) });
    }

    if (path === '/api/session' && method === 'DELETE') {
      const isMaster = tokenOk(bearer(req.headers.authorization), opts.token);
      if (!isMaster && hostSessions.valid(req.headers.cookie) && !hostCookieMutationAllowed(req)) {
        return json(res, 403, { ok: false, error: 'missing valid same-origin Origin or X-Specboard-CSRF token' });
      }
      hostSessions.revoke(req.headers.cookie);
      return json(res, 200, { ok: true }, { 'set-cookie': hostSessions.clearCookieHeader() });
    }

    // Loopback zero-relay guest join endpoint: trades a board invite token for a scoped guest cookie.
    const joinLocal = /^\/api\/rooms\/([^/]+)\/join-local$/.exec(path);
    if (joinLocal && method === 'POST') {
      const parsedBoard = Id.safeParse(decodeSegment(joinLocal[1]!));
      if (!parsedBoard.success) return json(res, 400, { ok: false, error: 'invalid board id' });
      const key = `join-local:${parsedBoard.data}:${clientIp(req)}`;
      if (!authFloodLimiter.allow(key)) return json(res, 429, { ok: false, error: 'too many requests' });
      const rawBody = await readJson(req, 2048);
      const parsedBody = JoinLocalBodySchema.safeParse(rawBody);
      if (!parsedBody.success) return json(res, 400, { ok: false, error: z.prettifyError(parsedBody.error) });
      const redeemed = room.redeemLocalInvite(parsedBoard.data, parsedBody.data.invite, parsedBody.data.name ?? 'Guest', {
        connectedUserIds: hub.connectedUserIds(parsedBoard.data),
        existingNames: hub.participantNames(parsedBoard.data),
        existingCookie: req.headers.cookie,
      });
      if (!redeemed) {
        guestJoinLimiter.charge(key);
        if (guestJoinLimiter.isLimited(key)) return json(res, 429, { ok: false, error: 'too many requests' });
        return json(res, 401, { ok: false, error: 'invalid or expired invite' });
      }
      return json(
        res,
        200,
        {
          ok: true,
          userId: redeemed.userId,
          actor: redeemed.actor,
          role: redeemed.actor.role,
          waiting: redeemed.waiting,
          board: parsedBoard.data,
        },
        { 'set-cookie': redeemed.cookie },
      );
    }

    if (path.startsWith('/api/')) {
      return api(req, res, url);
    }

    if (method !== 'GET' && method !== 'HEAD') return json(res, 405, { ok: false, error: 'method not allowed' });
    return serveStatic(res, path);
  }

  async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const path = url.pathname;
    const method = req.method ?? 'GET';
    const isMaster = tokenOk(bearer(req.headers.authorization), opts.token);
    const isHostCookie = !isMaster && hostSessions.valid(req.headers.cookie);
    const hostSid = isHostCookie ? parseCookies(req.headers.cookie)[HOST_SESSION_COOKIE] : undefined;
    const isGuestCookie = !isMaster && !isHostCookie && !!room.resolveGuestSession(req.headers.cookie);

    // Strict Authorization Boundary 1: /api/tools/* and /api/launch require master Bearer token ONLY.
    if (path.startsWith('/api/tools/') || path === '/api/launch') {
      if (!isMaster) {
        return json(
          res,
          isHostCookie || isGuestCookie ? 403 : 401,
          { ok: false, error: isHostCookie || isGuestCookie ? 'forbidden: browser sessions cannot access tool endpoints' : 'unauthorized' },
        );
      }
      if (method === 'POST' && path.startsWith('/api/tools/')) {
        const name = path.slice('/api/tools/'.length);
        if (!TOOL_NAMES.includes(name)) return json(res, 404, { ok: false, error: `unknown tool '${name}'` });
        const args = await readJson(req, 1024 * 1024);
        const ac = new AbortController();
        res.on('close', () => ac.abort());
        try {
          return json(res, 200, {
            ok: true,
            ...(await callTool(ctx, name, args, ac.signal, { attachEvents: req.headers['x-specboard-events'] !== 'none' })),
          });
        } catch (e) {
          if (e instanceof ToolError) return json(res, 400, { ok: false, error: e.message });
          throw e;
        }
      }
      if (method === 'POST' && path === '/api/launch') {
        return json(res, 200, { ok: true, code: mintLaunchCode(), expires_in: 60 });
      }
      return json(res, 405, { ok: false, error: 'method not allowed' });
    }

    // Strict Authorization Boundary 2: Host UI routes accept master Bearer OR valid HostSessionStore cookie (NEVER guest cookie).
    if (!isMaster && !isHostCookie) {
      return json(res, isGuestCookie ? 403 : 401, { ok: false, error: isGuestCookie ? 'forbidden' : 'unauthorized' });
    }
    if (isHostCookie && (method === 'POST' || method === 'DELETE' || method === 'PATCH' || method === 'PUT')) {
      if (!hostCookieMutationAllowed(req)) {
        return json(res, 403, { ok: false, error: 'missing valid same-origin Origin or X-Specboard-CSRF token' });
      }
    }

    if (method === 'GET' && path === '/api/config') {
      return json(res, 200, {
        ok: true,
        version: VERSION,
        voice: { stt: !!opts.voice.stt, tts: !!opts.voice.tts },
        ...(opts.relayUrl ? { relayUrl: opts.relayUrl } : {}),
      });
    }

    if (method === 'POST' && path === '/api/stt') {
      if (!voiceLimiter.allow('stt')) return json(res, 429, { ok: false, error: 'rate limit exceeded' });
      try {
        const audio = await readBody(req, LIMITS.maxAudioBytes);
        const text = await transcribe(opts.voice.stt, audio, req.headers['content-type'] ?? '');
        return json(res, 200, { ok: true, text });
      } catch (e) { return voiceError(res, e); }
    }

    if (method === 'POST' && path === '/api/tts') {
      if (!voiceLimiter.allow('tts')) return json(res, 429, { ok: false, error: 'rate limit exceeded' });
      try {
        const body = (await readJson(req, 16 * 1024)) as { text?: unknown; speed?: unknown };
        if (typeof body.text !== 'string') throw new VoiceError(400, 'text is required');
        if (body.speed !== undefined && typeof body.speed !== 'number') throw new VoiceError(400, 'speed must be a number');
        const { audio, contentType, cached } = await synthesizeCached(ttsCache, opts.voice.tts, body.text, body.speed ?? 1);
        res.writeHead(200, {
          'content-type': contentType,
          'content-length': audio.length,
          'cache-control': cached ? 'private, max-age=3600' : 'no-store',
          'x-content-type-options': 'nosniff',
        });
        return void res.end(audio);
      } catch (e) { return voiceError(res, e); }
    }

    const snap = /^\/api\/snapshots\/([0-9a-f-]{36})$/.exec(path);
    if (method === 'POST' && snap) {
      const png = await readBody(req, 8 * 1024 * 1024);
      const outcome = hub.resolveSnapshot(snap[1]!, png, { isMaster, hostSid });
      if (outcome === 'ok') return json(res, 200, { ok: true });
      if (outcome === 'invalid_png') return json(res, 400, { ok: false, error: 'invalid PNG payload' });
      if (outcome === 'forbidden') return json(res, 403, { ok: false, error: 'forbidden snapshot uploader' });
      return json(res, 404, { ok: false, error: 'unknown snapshot request' });
    }

    if (path.startsWith('/api/rooms/')) {
      if (!roomLimiter.allow('rooms')) return json(res, 429, { ok: false, error: 'rate limit exceeded' });
      return handleRoomsApi(req, res, path, method);
    }

    return json(res, 404, { ok: false, error: 'not found' });
  }

  async function handleRoomsApi(req: IncomingMessage, res: ServerResponse, path: string, method: string): Promise<void> {
    const rest = path.slice('/api/rooms/'.length).split('/');
    const rawBoard = rest[0] ? decodeSegment(rest[0]) : '';
    const parsedBoard = Id.safeParse(rawBoard);
    if (!parsedBoard.success) return json(res, 400, { ok: false, error: 'invalid board id' });
    const board = parsedBoard.data;
    const sub = rest[1];
    const subId = rest[2] ? decodeSegment(rest[2]) : undefined;

    if (method === 'GET' && !sub) {
      return json(res, 200, {
        ok: true,
        room: room.info(board),
        participants: hub.participants(board),
        invites: room.listInvites(board),
        inbox: room.getInbox(board),
        knocks: room.getKnocks(board),
      });
    }

    if (method === 'POST' && sub === 'share' && !subId) {
      const parsed = ShareBodySchema.safeParse(await readJson(req, 8192));
      if (!parsed.success) return json(res, 400, { ok: false, error: z.prettifyError(parsed.error) });
      const currentBoard = store.open(board);
      if (parsed.data.force !== true) {
        const dlpMatch = dlp.scanBoard(currentBoard);
        if (dlpMatch) {
          return json(res, 400, {
            ok: false,
            error: `Blocked by outbound secret DLP (${dlpMatch.ruleClass}): remove sensitive credentials from the board before sharing (or pass force: true).`,
            dlpRule: dlpMatch.ruleClass,
          });
        }
      }
      try {
        const resShare = await room.share(board, {
          relayUrl: parsed.data.relayUrl ?? opts.relayUrl,
          mode: parsed.data.mode,
          audioMode: parsed.data.audioMode,
          defaultRole: parsed.data.role,
          ttlMinutes: parsed.data.ttlMinutes,
          singleUse: parsed.data.singleUse,
          sharedFromLogId: currentBoard.nextLogId,
        });
        if (resShare.relayChanged) {
          hub.detachBridge(board, true);
        }
        if (resShare.room.relayUrl) {
          if (!hub.hasBridge(board)) {
            hub.attachBridge(board, resShare.room.relayUrl);
          } else {
            hub.syncBridgeInvites(board);
          }
        }
        hub.broadcastRoom(board);
        return json(res, 200, {
          ok: true,
          room: room.info(board),
          shareUrl: resShare.invite.shareUrl,
          role: resShare.invite.role,
          mode: resShare.room.mode,
          audioMode: resShare.room.audioMode,
          invite: resShare.invite,
          invites: room.listInvites(board),
          reused: resShare.reused,
        });
      } catch (e) {
        return json(res, 400, { ok: false, error: (e as Error).message });
      }
    }

    if ((method === 'POST' && sub === 'unshare' && !subId) || (method === 'DELETE' && !sub)) {
      hub.detachBridge(board, true);
      hub.disconnectNonHost(board, 'Room sharing stopped by Host');
      room.unshare(board);
      events.wakeStandby(board);
      hub.cleanupBoard(board);
      hub.broadcastRoom(board);
      return json(res, 200, { ok: true, room: room.info(board) });
    }

    if (method === 'POST' && sub === 'invites' && !subId) {
      if (!room.isShared(board)) return json(res, 400, { ok: false, error: `board '${board}' is not shared` });
      const parsed = InviteBodySchema.safeParse(await readJson(req, 4096));
      if (!parsed.success) return json(res, 400, { ok: false, error: z.prettifyError(parsed.error) });
      const role = parsed.data.role ?? 'editor';
      if (role === 'host') return json(res, 400, { ok: false, error: 'cannot create a host invite' });
      const invite = await room.createInvite(board, role, parsed.data.ttlMinutes, parsed.data.singleUse);
      hub.syncBridgeInvites(board);
      hub.broadcastRoom(board);
      return json(res, 200, { ok: true, invite, invites: room.listInvites(board) });
    }

    if (method === 'DELETE' && sub === 'invites' && subId) {
      const { removed, revokedUserIds } = room.revokeInvite(board, subId);
      if (!removed) return json(res, 404, { ok: false, error: 'invite not found' });
      hub.disconnectUsers(board, revokedUserIds, 'Invite revoked');
      hub.kickBridgeInvite(board, subId, 'Invite revoked');
      hub.syncBridgeInvites(board);
      hub.broadcastRoom(board);
      return json(res, 200, { ok: true, invites: room.listInvites(board) });
    }

    if ((method === 'POST' && sub === 'mode' && !subId) || (method === 'PATCH' && !sub)) {
      if (!room.isShared(board)) return json(res, 400, { ok: false, error: `board '${board}' is not shared` });
      const parsed = ModeBodySchema.safeParse(await readJson(req, 4096));
      if (!parsed.success) return json(res, 400, { ok: false, error: z.prettifyError(parsed.error) });
      if (parsed.data.presenterId) {
        const gp = hub.grantPresenter(board, parsed.data.presenterId);
        if (!gp.ok) return json(res, 400, { ok: false, error: gp.error ?? 'invalid presenter' });
      }
      if (parsed.data.mode) {
        room.setMode(board, parsed.data.mode);
        hub.syncBridgeInvites(board);
      }
      if (parsed.data.audioMode) room.setAudioMode(board, parsed.data.audioMode);
      if (parsed.data.standby !== undefined) {
        room.setStandby(board, parsed.data.standby);
        if (!parsed.data.standby) events.wakeStandby(board);
        hub.setAgentStatus(board, { state: parsed.data.standby ? 'standby' : 'idle' });
      }
      hub.broadcastRoom(board);
      return json(res, 200, { ok: true, room: room.info(board) });
    }

    if (method === 'POST' && sub === 'kick' && !subId) {
      const parsed = KickBodySchema.safeParse(await readJson(req, 4096));
      if (!parsed.success) return json(res, 400, { ok: false, error: z.prettifyError(parsed.error) });
      if (parsed.data.userId === 'host') return json(res, 400, { ok: false, error: 'cannot kick host' });
      hub.kickUser(board, parsed.data.userId, 'Removed by Host', { revokeInvite: parsed.data.revokeInvite });
      return json(res, 200, { ok: true, participants: hub.participants(board) });
    }

    return json(res, 404, { ok: false, error: 'not found' });
  }

  function serveStatic(res: ServerResponse, path: string): void {
    const root = resolve(opts.webRoot);
    if (!existsSync(join(root, 'index.html'))) {
      return void text(res, 503, 'The web UI is not built. Run: npm run build:web');
    }
    const spa = path === '/' || path.startsWith('/b/');
    let rel = 'index.html';
    if (!spa) {
      try { rel = normalize(decodeURIComponent(path)).replace(/^([/\\])+/, ''); } catch { return void text(res, 400, 'bad request'); }
    }
    const file = resolve(root, rel);
    if (!file.startsWith(`${root}/`) || !existsSync(file) || !statSync(file).isFile()) return void text(res, 404, 'not found');
    const type = MIME[extname(file).toLowerCase()] ?? 'application/octet-stream';
    const isHtml = type.startsWith('text/html');
    const headers: Record<string, string> = {
      'content-type': type,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'cache-control': isHtml ? 'no-store' : 'public, max-age=3600',
    };
    if (isHtml) {
      headers['content-security-policy'] = [
        "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:", "font-src 'self' data:", "media-src 'self' blob:",
        `connect-src 'self' ws://127.0.0.1:${actualPort} ws://localhost:${actualPort}`,
        "worker-src 'self' blob:", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'",
      ].join('; ');
    }
    res.writeHead(200, headers);
    res.end(readFileSync(file));
  }

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => { /* client vanished mid-handshake */ });
    const url = parseUrl(req.url);
    const board = url?.searchParams.get('board') ?? 'main';
    const hostOk = !!url && url.pathname === '/ws' && hostAllowed(req.headers.host, actualPort)
      && originAllowed(req.headers.origin, actualPort, opts.devOrigin);
    const auth = hostOk && url ? resolveWsAuth(req, url, board) : null;
    if (!auth) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    hub.upgrade(req, socket, head, board, auth);
  });

  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(opts.port, '127.0.0.1', () => { server.off('error', fail); ok(); });
  });
  const addr = server.address();
  actualPort = typeof addr === 'object' && addr ? addr.port : opts.port;

  return {
    server,
    port: actualPort,
    store,
    events,
    hub,
    room,
    close: async () => {
      store.flush();
      hub.close();
      room.close();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function decodeSegment(s: string): string {
  try { return decodeURIComponent(s); } catch { return ''; }
}

/** Parse a request target without ever throwing. Always origin-form ("/..."); never lets the target pick the host. */
function parseUrl(raw: string | undefined): URL | null {
  if (!raw || raw[0] !== '/') return null;
  try { return new URL(`http://127.0.0.1${raw}`); } catch { return null; }
}

function json(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(data);
}
function text(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(body);
}
function voiceError(res: ServerResponse, e: unknown): void {
  if (e instanceof VoiceError) return json(res, e.status, { ok: false, error: e.message });
  if (e instanceof BodyError) return json(res, e.status, { ok: false, error: e.message });
  console.error('[specboard] voice error:', (e as Error).name);
  json(res, 502, { ok: false, error: 'voice request failed' });
}

class BodyError extends Error { constructor(public status: number, m: string) { super(m); } }

async function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > max) throw new BodyError(413, 'request body too large');
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    total += (c as Buffer).length;
    if (total > max) throw new BodyError(413, 'request body too large');
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}
async function readJson(req: IncomingMessage, max: number): Promise<unknown> {
  const buf = await readBody(req, max);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { throw new BodyError(400, 'invalid JSON'); }
}

function launchBrowser(url: string): boolean {
  const [cmd, args]: [string, string[]] | [null, never[]] =
    process.platform === 'darwin' ? ['open', [url]]
      : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
        : process.platform === 'linux' ? ['xdg-open', [url]] : [null, []];
  if (!cmd) return false;
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => { /* no browser available */ });
    child.unref();
    return true;
  } catch { return false; }
}

async function notify(w: { url: string; token?: string }, board: string, event: UserEvent): Promise<void> {
  try {
    await fetch(w.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(w.token ? { authorization: `Bearer ${w.token}` } : {}) },
      body: JSON.stringify({ source: 'specboard', board, event, ts: Date.now() }),
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
  } catch (e) {
    console.error(`[specboard] webhook failed: ${(e as Error).name}`);
  }
}
