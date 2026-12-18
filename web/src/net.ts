import {
  buildAad,
  decryptPayload,
  deriveRoomKeys,
  encryptPayload,
  importHostVerifyKey,
  roomIdFromPubKey,
  type EncryptedEnvelope,
  type RoomKeys,
} from '@shared/crypto';
import type {
  ClientMsg,
  ParticipantActivity,
  PresenceUpdate,
  Role,
  ServerMsg,
} from '@shared/protocol';
import type { PeerToRelayFrame, RelayToPeerFrame } from '@shared/relay-protocol';
import type { AuthFetch } from './voice';

export type SessionMode = 'host' | 'local_guest' | 'relay_guest';
export type LinkStatus = 'connecting' | 'open' | 'closed' | 'unauthorized' | 'ended';

export type RelayControlEvent =
  | { t: 'session'; peerId: string; role: Role; epoch: number }
  | { t: 'waiting_room'; message: string }
  | { t: 'host_reconnecting'; graceMs: number }
  | { t: 'host_reconnected' }
  | { t: 'kicked'; reason?: string }
  | { t: 'room_closed'; reason?: string }
  | { t: 'decrypt_error'; message: string }
  | { t: 'auth_error'; message: string }
  | { t: 'error'; message: string };

export interface JoinResult {
  ok: boolean;
  error?: string;
  waiting?: boolean;
  role?: Role;
  peerId?: string;
}

export interface RouteTarget {
  mode: SessionMode;
  id: string;
}

const BOARD_RE = /^\/b\/([A-Za-z0-9][A-Za-z0-9_.-]{0,63})(?:\/|$)/;
const RELAY_RE = /^\/r\/([A-Za-z0-9][A-Za-z0-9_.-]{0,63})(?:\/|$)/;
const VALID_ACTIVITIES = new Set<ParticipantActivity>(['idle', 'typing', 'dictating', 'editing']);
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const MAX_CONSECUTIVE_DECRYPT_FAILURES = 3;
const MAX_COORD = 1e6;
const MAX_SELECTED = 30;
const MAX_REF_LEN = 130;

let sessionMode: SessionMode = 'host';
let targetId = 'main';
/** Invite token held strictly in JS memory until JoinCard submits it (never persisted). */
let pendingInvite: string | null = null;
let joined = false;
/** Direction-separated AES-256-GCM subkeys derived from #k= via HKDF-SHA256 (memory only). */
let roomKeys: RoomKeys | null = null;
/** Ed25519 Host verification key imported from #h= and verified against roomId (memory only). */
let hostVerifyKey: CryptoKey | null = null;
let keyError: string | null = null;
/** Host CSRF token returned by POST /api/session, held strictly in JS memory (never localStorage). */
let hostCsrfToken: string | null = null;
/** Guest's relay-assigned peerId & connection epoch (from POST /r/:id/api/join and WS `session` frame). */
let myPeerId: string | null = null;
let myConnEpoch = 0;
let initialized = false;

function detectRoute(): { mode: SessionMode; id: string; hashParams: URLSearchParams; hasSecretHash: boolean } {
  const path = location.pathname;
  const search = new URLSearchParams(location.search);
  const rawHash = location.hash.replace(/^#/, '');
  const hashParams = new URLSearchParams(rawHash);
  const hasSecretHash = hashParams.has('c') || hashParams.has('k') || hashParams.has('h') || hashParams.has('i');

  const relayMatch = RELAY_RE.exec(path);
  if (relayMatch) {
    return { mode: 'relay_guest', id: relayMatch[1]!, hashParams, hasSecretHash };
  }
  const boardMatch = BOARD_RE.exec(path);
  const id = boardMatch?.[1] ?? 'main';
  const isGuest = search.get('guest') === '1' || hashParams.has('i');
  return { mode: isGuest ? 'local_guest' : 'host', id, hashParams, hasSecretHash };
}

/**
 * Exchanges a single-use Host launch code (#c=) for an HttpOnly session cookie + in-memory CSRF token.
 */
export async function exchangeLaunchCode(code: string): Promise<boolean> {
  try {
    const r = await fetch('/api/session', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'X-Specboard-Req': '1' },
      body: JSON.stringify({ code }),
    });
    if (!r.ok) return false;
    const body = (await r.json().catch(() => ({}))) as { ok?: boolean; csrfToken?: unknown };
    if (typeof body.csrfToken === 'string' && body.csrfToken) {
      hostCsrfToken = body.csrfToken;
    }
    return body.ok !== false;
  } catch {
    return false;
  }
}

export function setHostCsrfToken(token: string | null): void {
  hostCsrfToken = token && token.length > 0 ? token : null;
}

/** Revokes the current Host browser session cookie on the daemon and clears the in-memory CSRF token. */
export async function logoutHostSession(): Promise<boolean> {
  try {
    const r = await authFetch('/api/session', { method: 'DELETE' });
    return r.ok;
  } catch {
    return false;
  } finally {
    hostCsrfToken = null;
  }
}

/**
 * Initializes the page session for Mode A (Loopback Host), Mode B (Loopback Local Guest),
 * or Mode C (Remote Relay E2EE Guest). Immediately strips secrets (#c=, #k=, #h=, #i=) from the
 * address bar via history.replaceState before any async work and never stores secrets in storage.
 */
export async function initSession(): Promise<void> {
  if (initialized) return;
  initialized = true;

  const { mode, id, hashParams, hasSecretHash } = detectRoute();
  sessionMode = mode;
  targetId = id;
  pendingInvite = null;
  joined = false;
  roomKeys = null;
  hostVerifyKey = null;
  keyError = null;
  myPeerId = null;
  myConnEpoch = 0;

  const code = hashParams.get('c');
  const invite = hashParams.get('i');
  const keyB64 = hashParams.get('k');
  const hostPub = hashParams.get('h');

  if (hasSecretHash) {
    history.replaceState(null, '', location.pathname + location.search);
  }

  if (mode === 'host') {
    if (!code) return; // Rely on existing HttpOnly cookie if already authenticated.
    await exchangeLaunchCode(code);
    return;
  }

  if (mode === 'local_guest') {
    if (invite) pendingInvite = invite;
    return;
  }

  // Mode C: Remote Relay E2EE Guest (/r/<roomId>#k=<key>&h=<hostPub>&i=<invite>)
  if (invite) pendingInvite = invite;

  if (!globalThis.crypto?.subtle) {
    keyError = 'WebCrypto is unavailable on insecure HTTP origins. Open this relay over HTTPS or localhost.';
    return;
  }
  if (!keyB64) {
    keyError = 'This encrypted invite link is missing its #k= decryption key. Keys are kept strictly in memory and never stored on the relay — ask the Host to resend the full link.';
    return;
  }
  if (!hostPub) {
    keyError = 'Room link verification failed (missing Host key #h= in link). Ask the Host to resend the full invite link.';
    return;
  }

  try {
    const derivedRoomId = await roomIdFromPubKey(hostPub);
    if (derivedRoomId !== id) {
      keyError = 'Room link verification failed (roomId does not match Host key).';
      return;
    }
  } catch {
    keyError = 'Room link verification failed (roomId does not match Host key).';
    return;
  }

  let keys: RoomKeys;
  try {
    keys = await deriveRoomKeys(keyB64, id);
  } catch {
    keyError = 'The encryption key (#k=) in this link is invalid or corrupted. Ask the Host to resend the invite link.';
    return;
  }

  try {
    hostVerifyKey = await importHostVerifyKey(hostPub);
    roomKeys = keys;
  } catch {
    roomKeys = null;
    hostVerifyKey = null;
    keyError = 'Room link verification failed (Host key #h= is invalid or unsupported by this browser).';
  }
}

export function getSessionMode(): SessionMode {
  return sessionMode;
}

export function getRouteTarget(): RouteTarget {
  return { mode: sessionMode, id: targetId };
}

export function hasPendingInvite(): boolean {
  return pendingInvite !== null && !joined;
}

export function needsJoin(): boolean {
  return sessionMode !== 'host' && pendingInvite !== null && !joined;
}

export function hasRoomKey(): boolean {
  return sessionMode !== 'relay_guest' || (roomKeys !== null && hostVerifyKey !== null);
}

export function getKeyError(): string | null {
  return keyError;
}

/**
 * Submits the guest's display name + in-memory invite token to exchange for an HttpOnly guest cookie.
 * Works identically for Mode B (local guest) and Mode C (remote E2EE relay guest).
 */
export async function joinRoom(name: string): Promise<JoinResult> {
  const cleanName = name.trim();
  if (!cleanName) return { ok: false, error: 'Please enter a display name.' };
  if (sessionMode === 'relay_guest' && (!roomKeys || !hostVerifyKey)) {
    return { ok: false, error: keyError ?? 'Missing room encryption key.' };
  }
  if (!pendingInvite) {
    return { ok: false, error: 'No invite token found. Ask the Host for a fresh invite link.' };
  }

  const endpoint = sessionMode === 'relay_guest'
    ? `/r/${encodeURIComponent(targetId)}/api/join`
    : `/api/rooms/${encodeURIComponent(targetId)}/join-local`;

  try {
    const r = await fetch(endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'X-Specboard-Req': '1' },
      body: JSON.stringify({ invite: pendingInvite, name: cleanName }),
    });
    const body = (await r.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      waiting?: boolean;
      role?: Role;
      peerId?: string;
      actor?: { role?: Role };
    };
    if (!r.ok || body.ok === false) {
      return { ok: false, error: body.error ?? `Could not join room (HTTP ${r.status}).` };
    }
    if (typeof body.peerId === 'string' && body.peerId) {
      myPeerId = body.peerId;
    }
    pendingInvite = null;
    joined = true;
    return {
      ok: true,
      waiting: !!body.waiting,
      role: body.role ?? body.actor?.role,
      peerId: body.peerId,
    };
  } catch {
    return { ok: false, error: 'Could not reach the server. Check your connection and try again.' };
  }
}

export const submitJoin = joinRoom;

export const authFetch: AuthFetch = (path, init = {}) => {
  const headers = new Headers(init.headers);
  headers.set('X-Specboard-Req', '1');
  const method = (init.method ?? 'GET').toUpperCase();
  if (sessionMode === 'host' && hostCsrfToken && MUTATING_METHODS.has(method)) {
    headers.set('X-Specboard-Csrf', hostCsrfToken);
  }
  return fetch(path, { ...init, credentials: 'same-origin', headers });
};

function isValidEnvelopeShape(env: unknown): env is EncryptedEnvelope {
  if (!env || typeof env !== 'object') return false;
  const e = env as Record<string, unknown>;
  return typeof e.iv === 'string' && e.iv.length > 0 && typeof e.ct === 'string' && e.ct.length > 0;
}

function validateInboundPresence(data: unknown, peerId: string): PresenceUpdate | null {
  if (!data || typeof data !== 'object') return null;
  const rec = data as Record<string, unknown>;
  // Never accept presence_leave, nested `update` spoofing wrappers, or arbitrary types over peer presence fanout.
  if (rec.t !== undefined && rec.t !== 'presence') return null;
  if ('update' in rec) return null;
  // Never trust sender-supplied `userId`, `name`, or `color`.

  let pointer: PresenceUpdate['pointer'] | undefined;
  if (rec.pointer === null) {
    pointer = null;
  } else if (rec.pointer !== undefined) {
    if (typeof rec.pointer !== 'object') return null;
    const p = rec.pointer as Record<string, unknown>;
    if (
      typeof p.x !== 'number' || !Number.isFinite(p.x) || p.x < -MAX_COORD || p.x > MAX_COORD ||
      typeof p.y !== 'number' || !Number.isFinite(p.y) || p.y < -MAX_COORD || p.y > MAX_COORD
    ) {
      return null;
    }
    const tool = p.tool === 'laser' ? 'laser' : 'pointer';
    pointer = { x: p.x, y: p.y, tool };
  }

  let selected: string[] | undefined;
  if (rec.selected !== undefined) {
    if (!Array.isArray(rec.selected)) return null;
    selected = [];
    for (const item of rec.selected) {
      if (typeof item !== 'string' || item.length < 1 || item.length > MAX_REF_LEN) continue;
      selected.push(item);
      if (selected.length >= MAX_SELECTED) break;
    }
  }

  const activity = typeof rec.activity === 'string' && VALID_ACTIVITIES.has(rec.activity as ParticipantActivity)
    ? (rec.activity as ParticipantActivity)
    : undefined;

  return {
    userId: peerId,
    name: '',
    color: '',
    ...(pointer !== undefined ? { pointer } : {}),
    ...(selected !== undefined ? { selected } : {}),
    ...(activity !== undefined ? { activity } : {}),
  };
}

/**
 * WebSocket transport supporting plain loopback Host/Guest sessions and authenticated
 * direction-separated AES-256-GCM + Ed25519 E2EE Relay sessions.
 */
export class Socket {
  private ws: WebSocket | null = null;
  private tries = 0;
  private everOpened = false;
  private closed = false;
  private terminalNotified = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sendChain: Promise<void> = Promise.resolve();
  private presSendChain: Promise<void> = Promise.resolve();
  private recvChain: Promise<void> = Promise.resolve();
  private readonly mode: SessionMode;

  private peerId: string | null = myPeerId;
  private connEpoch = myConnEpoch;
  private sessionReady = false;
  private pendingBeforeSession: ClientMsg[] = [];
  private g2hCounter = 0;
  private presCounter = 0;
  private lastHostEpoch = 0;
  private lastHostCounter = 0;
  private peerPresenceCounters = new Map<string, { epoch: number; counter: number }>();
  private consecutiveDecryptFailures = 0;

  constructor(
    private target: string,
    private onMsg: (m: ServerMsg) => void,
    private onStatus: (s: LinkStatus) => void,
    private onControl?: (c: RelayControlEvent) => void,
    mode: SessionMode = sessionMode,
  ) {
    this.mode = mode;
  }

  connect(): void {
    if (this.closed) return;
    if (this.mode === 'relay_guest' && (!roomKeys || !hostVerifyKey)) {
      this.closed = true;
      this.onStatus('unauthorized');
      return;
    }
    this.onStatus('connecting');
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const url = this.mode === 'relay_guest'
      ? `${proto}://${location.host}/r/${encodeURIComponent(this.target)}/ws`
      : this.mode === 'local_guest'
        ? `${proto}://${location.host}/ws?board=${encodeURIComponent(this.target)}&guest=1`
        : `${proto}://${location.host}/ws?board=${encodeURIComponent(this.target)}`;

    const ws = new WebSocket(url);
    this.ws = ws;
    this.sessionReady = false;
    this.pendingBeforeSession = [];

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.tries = 0;
      this.everOpened = true;
      this.onStatus('open');
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      this.handleRaw(String(e.data));
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.sessionReady = false;
      this.pendingBeforeSession = [];

      // 4002 = superseded by another connection for the same session: stop fighting in a loop.
      if (ev.code === 4002) {
        this.closed = true;
        if (!this.terminalNotified) {
          this.terminalNotified = true;
          this.onControl?.({ t: 'room_closed', reason: ev.reason || 'This session was opened in another tab.' });
        }
        this.onStatus('ended');
        return;
      }

      // Terminal close codes (1008 slow-consumer is intentionally NOT terminal).
      const isUnauthorized = ev.code === 4401;
      const isEnded = ev.code === 4003 || ev.code === 4403 || ev.code === 4404 || ev.code === 4410;
      if (isUnauthorized) {
        this.closed = true;
        if (!this.terminalNotified) {
          this.terminalNotified = true;
          this.onControl?.({
            t: 'auth_error',
            message: ev.reason || 'Your session expired or is unauthorized. Ask the Host for a fresh invite link.',
          });
        }
        this.onStatus('unauthorized');
        return;
      }
      if (isEnded) {
        this.closed = true;
        if (!this.terminalNotified) {
          this.terminalNotified = true;
          const fallback = ev.code === 4404
            ? 'This review room no longer exists.'
            : ev.code === 4410
              ? 'The Host ended this shared session.'
              : 'You were removed from this review session.';
          this.onControl?.({ t: 'room_closed', reason: ev.reason || fallback });
        }
        this.onStatus('ended');
        return;
      }

      // Already permanently closed (e.g. via kicked, room_closed, decrypt failure, or close()).
      if (this.closed) {
        if (this.terminalNotified) return;
        this.onStatus('closed');
        return;
      }

      // Initial upgrade rejection (e.g. local guest with expired cookie sees 1006).
      if (!this.everOpened && this.tries >= 2) {
        if (this.mode !== 'host') {
          this.closed = true;
          if (!this.terminalNotified) {
            this.terminalNotified = true;
            this.onControl?.({
              t: 'auth_error',
              message: 'Could not authorize your guest session. Ask the Host for a fresh invite link.',
            });
          }
          this.onStatus('unauthorized');
          return;
        }
        this.onStatus('unauthorized');
      } else {
        this.onStatus('closed');
      }

      // Backpressure close (1008): give the link a brief pause before reconnecting.
      if (ev.code === 1008 && this.tries < 1) this.tries = 1;
      const baseDelay = Math.min(8000, 400 * 2 ** this.tries++);
      const jitter = 0.75 + Math.random() * 0.5;
      const delay = Math.round(baseDelay * jitter);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connect();
      }, delay);
    };
  }

  private recordDecryptFailure(): void {
    this.consecutiveDecryptFailures++;
    if (this.consecutiveDecryptFailures >= MAX_CONSECUTIVE_DECRYPT_FAILURES && !this.closed) {
      this.closed = true;
      this.terminalNotified = true;
      if (this.reconnectTimer !== null) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      const ws = this.ws;
      this.ws = null;
      try { ws?.close(4000, 'decrypt failed'); } catch { /* ignore */ }
      this.onControl?.({
        t: 'decrypt_error',
        message: 'Unable to decrypt room messages (wrong or outdated link key).',
      });
      this.onStatus('unauthorized');
    }
  }

  private handleRaw(raw: string): void {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return; }
    if (!parsed || typeof parsed !== 'object' || !('t' in parsed)) return;

    if (this.mode === 'relay_guest') {
      const frame = parsed as RelayToPeerFrame;
      switch (frame.t) {
        case 'session': {
          if (typeof frame.peerId !== 'string' || !frame.peerId) return;
          const epoch = typeof frame.epoch === 'number' && Number.isInteger(frame.epoch) && frame.epoch >= 0
            ? frame.epoch
            : 0;
          this.peerId = frame.peerId;
          this.connEpoch = epoch;
          myPeerId = frame.peerId;
          myConnEpoch = epoch;
          this.g2hCounter = 0;
          this.presCounter = 0;
          this.sessionReady = true;
          this.onControl?.({ t: 'session', peerId: frame.peerId, role: frame.role, epoch });
          const queued = this.pendingBeforeSession;
          this.pendingBeforeSession = [];
          for (const q of queued) this.enqueueRelayMessage(q);
          return;
        }
        case 'e2ee': {
          const keys = roomKeys;
          const verifyKey = hostVerifyKey;
          if (!keys || !verifyKey) return;
          if (frame.scope !== 'peer' && frame.scope !== 'all') return;
          const env = frame.env;
          if (!isValidEnvelopeShape(env)) {
            this.recordDecryptFailure();
            return;
          }
          this.recvChain = this.recvChain.then(async () => {
            if (this.closed) return;
            if (typeof env.c !== 'number' || !Number.isInteger(env.c) || env.c <= 0) {
              this.recordDecryptFailure();
              return;
            }
            const epoch = typeof env.e === 'number' && Number.isInteger(env.e) && env.e >= 0 ? env.e : 0;
            // Strictly monotonic Host counter (also handles Host reconnect epoch bumps cleanly).
            const isNewer = epoch > this.lastHostEpoch
              || (epoch === this.lastHostEpoch && env.c > this.lastHostCounter);
            if (!isNewer) return; // stale / replayed frame

            const recipient = frame.scope === 'peer' ? this.peerId : 'all';
            if (!recipient) return;

            const aad = buildAad({
              roomId: this.target,
              dir: 'h2g',
              sender: 'host',
              recipient,
              counter: env.c,
              epoch,
            });
            try {
              const msg = await decryptPayload<ServerMsg>(keys.h2g, env, aad, { verifyKey });
              if (this.closed) return;
              // Re-check monotonicity after async await and advance ONLY after signature + AEAD verify.
              const stillNewer = epoch > this.lastHostEpoch
                || (epoch === this.lastHostEpoch && env.c > this.lastHostCounter);
              if (!stillNewer) return;
              this.lastHostEpoch = epoch;
              this.lastHostCounter = env.c;
              this.consecutiveDecryptFailures = 0;

              if (msg && typeof msg === 'object' && 't' in msg) {
                if (msg.t === 'kicked') {
                  this.closed = true;
                  this.terminalNotified = true;
                }
                this.onMsg(msg);
              }
            } catch {
              this.recordDecryptFailure();
            }
          });
          return;
        }
        case 'e2ee_presence': {
          const keys = roomKeys;
          if (!keys) return;
          const peerId = frame.peerId;
          if (typeof peerId !== 'string' || peerId.length < 1 || peerId.length > 64) return;
          if (this.peerId && peerId === this.peerId) return;
          const env = frame.env;
          if (!isValidEnvelopeShape(env)) return;
          if (typeof env.c !== 'number' || !Number.isInteger(env.c) || env.c <= 0) return;
          const counter = env.c;
          const epoch = typeof env.e === 'number' && Number.isInteger(env.e) && env.e >= 0 ? env.e : 0;
          const prev = this.peerPresenceCounters.get(peerId);
          if (prev && (epoch < prev.epoch || (epoch === prev.epoch && counter <= prev.counter))) {
            return; // stale or replayed presence frame
          }

          const aad = buildAad({
            roomId: this.target,
            dir: 'presence',
            sender: peerId,
            recipient: 'all',
            counter,
            epoch,
          });
          void decryptPayload<unknown>(keys.presence, env, aad).then((data) => {
            if (this.closed) return;
            const latest = this.peerPresenceCounters.get(peerId);
            if (latest && (epoch < latest.epoch || (epoch === latest.epoch && counter <= latest.counter))) {
              return;
            }
            const update = validateInboundPresence(data, peerId);
            if (!update) return;
            this.peerPresenceCounters.set(peerId, { epoch, counter });
            if (this.peerPresenceCounters.size > 128) {
              const oldest = this.peerPresenceCounters.keys().next().value;
              if (oldest !== undefined) this.peerPresenceCounters.delete(oldest);
            }
            this.onMsg({ t: 'presence', update });
          }).catch(() => { /* drop unreadable or spoofed presence frame */ });
          return;
        }
        case 'waiting_room':
          this.onControl?.({ t: 'waiting_room', message: frame.message });
          return;
        case 'host_reconnecting':
          this.onControl?.({ t: 'host_reconnecting', graceMs: frame.graceMs });
          this.onMsg({ t: 'host_reconnecting', graceMs: frame.graceMs });
          return;
        case 'host_reconnected':
          this.onControl?.({ t: 'host_reconnected' });
          this.onMsg({ t: 'host_reconnected', resyncRequired: true });
          this.send({ t: 'resync' });
          return;
        case 'kicked':
          this.closed = true;
          this.terminalNotified = true;
          this.onControl?.({ t: 'kicked', reason: frame.reason });
          this.onMsg({ t: 'kicked', reason: frame.reason });
          return;
        case 'room_closed':
          this.closed = true;
          this.terminalNotified = true;
          this.onControl?.({ t: 'room_closed', reason: frame.reason });
          this.onMsg({ t: 'kicked', reason: frame.reason ?? 'The Host ended this shared session.' });
          return;
        case 'error':
          this.onControl?.({ t: 'error', message: frame.message });
          this.onMsg({ t: 'error', message: frame.message });
          return;
      }
      return;
    }

    // Plain loopback Host / Local Guest JSON frames (also supports waiting_room / room_closed control frames).
    const msg = parsed as ServerMsg | RelayControlEvent;
    if (msg.t === 'waiting_room') {
      this.onControl?.(msg);
      return;
    }
    if (msg.t === 'room_closed') {
      this.closed = true;
      this.terminalNotified = true;
      this.onControl?.(msg);
      this.onMsg({ t: 'kicked', reason: msg.reason ?? 'The Host ended this shared session.' });
      return;
    }
    if (msg.t === 'kicked') {
      this.closed = true;
      this.terminalNotified = true;
      this.onControl?.({ t: 'kicked', reason: msg.reason });
    }
    if (msg.t === 'host_reconnected') {
      this.onMsg({ t: 'host_reconnected', resyncRequired: true });
      this.send({ t: 'resync' });
      return;
    }
    this.onMsg(msg as ServerMsg);
  }

  private enqueueRelayMessage(msg: ClientMsg): void {
    const ws = this.ws;
    const keys = roomKeys;
    if (!ws || ws.readyState !== WebSocket.OPEN || !keys) return;
    this.sendChain = this.sendChain.then(async () => {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN || !this.peerId) return;
      const counter = ++this.g2hCounter;
      const epoch = this.connEpoch;
      const aad = buildAad({
        roomId: this.target,
        dir: 'g2h',
        sender: this.peerId,
        recipient: 'host',
        counter,
        epoch,
      });
      const env = await encryptPayload(keys.g2h, msg, aad, { counter, epoch });
      if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
        const frame: PeerToRelayFrame = { t: 'e2ee', env };
        ws.send(JSON.stringify(frame));
      }
    }).catch(() => {});
  }

  /** Sends an ephemeral presence update (cursor, selection, activity only — never identity fields). */
  sendPresence(update: Omit<Extract<ClientMsg, { t: 'presence' }>, 't'>): boolean {
    return this.send({ t: 'presence', ...update });
  }

  /** `false` when the link is down and the message was NOT sent: callers that must not lose it keep it. */
  send(msg: ClientMsg): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;

    if (this.mode === 'relay_guest') {
      const keys = roomKeys;
      if (!keys || !hostVerifyKey) return false;
      if (msg.t === 'presence') {
        if (!this.sessionReady || !this.peerId) return true; // drop ephemeral presence until `session` arrives
        const cleanPresence = {
          t: 'presence' as const,
          ...(msg.pointer !== undefined ? { pointer: msg.pointer } : {}),
          ...(msg.selected !== undefined ? { selected: msg.selected.slice(0, MAX_SELECTED) } : {}),
          ...(msg.activity !== undefined ? { activity: msg.activity } : {}),
        };
        this.presSendChain = this.presSendChain.then(async () => {
          if (this.ws !== ws || ws.readyState !== WebSocket.OPEN || !this.peerId) return;
          const counter = ++this.presCounter;
          const epoch = this.connEpoch;
          const aad = buildAad({
            roomId: this.target,
            dir: 'presence',
            sender: this.peerId,
            recipient: 'all',
            counter,
            epoch,
          });
          const env = await encryptPayload(keys.presence, cleanPresence, aad, { counter, epoch });
          if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
            const frame: PeerToRelayFrame = { t: 'e2ee_presence', env };
            ws.send(JSON.stringify(frame));
          }
        }).catch(() => {});
        return true;
      }

      if (!this.sessionReady) {
        if (this.pendingBeforeSession.length < 32) {
          this.pendingBeforeSession.push(msg);
        }
        return true;
      }
      this.enqueueRelayMessage(msg);
      return true;
    }

    ws.send(JSON.stringify(msg));
    return true;
  }

  close(): void {
    this.closed = true;
    this.sessionReady = false;
    this.pendingBeforeSession = [];
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close();
    this.ws = null;
  }
}
