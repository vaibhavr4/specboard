// Stateless Passive-E2EE Thin Relay for live-spec-board multi-user rooms.
//
// Security & operational invariants:
// - ZERO disk persistence: all room state lives strictly in process RAM and vanishes when closed
//   or when the Host's reconnect grace timer expires.
// - Passive-relay E2EE routing: never decrypts or inspects board, chat, or cursor payloads; routes
//   opaque AES-256-GCM EncryptedEnvelope frames only. (Self-host for full trust since the relay
//   serves the browser SPA.)
// - Room-ID squatting defense: roomId MUST match SHA-256(hostPub), and closed/expired rooms leave
//   a 24 h secret-hash tombstone so only the original Host bridgeSecret can re-register them.
// - Hashed invite tokens only: the Host sends SHA-256(inviteToken) (`tokenHash`), never plaintext.
// - Uses only Node 20 built-ins + ws (no extra npm dependencies).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer, type RawData } from 'ws';

// Wire constants & types — kept 100% identical to src/shared/{crypto,protocol,relay-protocol}.ts.
export const PROTOCOL_VERSION = 2;
export const GUEST_SESSION_COOKIE = 'sb_guest_sid';
export const RELAY_GRACE_MS = 60_000;

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 4780;
const DEFAULT_MAX_ROOMS = 200;
const DEFAULT_MAX_ROOMS_PER_IP = 5;
const DEFAULT_MAX_PARTICIPANTS = 25;
const DEFAULT_MAX_PENDING_PER_IP = 5;
const DEFAULT_PENDING_TTL_MS = 15_000;
const DEFAULT_HEARTBEAT_MS = 30_000;
const DEFAULT_TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TOMBSTONES = 5000;
const REGISTER_TIMEOUT_MS = 10_000;

const HOST_MAX_PAYLOAD = 2 * 1024 * 1024; // 2 MiB max Host frame (large gzipped boards fit easily)
const GUEST_MAX_PAYLOAD = 128 * 1024; // 128 KiB max Guest frame
const MAX_PRESENCE_BYTES = 4096; // 4 KiB max encrypted presence frame
const HOST_BACKPRESSURE_BYTES = 1024 * 1024; // 1 MiB Host tunnel drop threshold for guest frames
const PRESENCE_BACKPRESSURE_BYTES = 65_536; // 64 KiB fan-out drop threshold for slow peers
const PEER_SLOW_CONSUMER_BYTES = 2 * 1024 * 1024; // 2 MiB slow-peer disconnect threshold (matches HOST_MAX_PAYLOAD)
const DEFAULT_BROADCAST_BYTES_PER_SEC = 5 * 1024 * 1024; // 5 MiB/s per-room egress byte budget
const PRESENCE_BUDGET_RESERVE_BYTES = 1024 * 1024; // reserve 1 MiB/s for non-presence frames
const DISCONNECTED_SESSION_TTL_MS = 5 * 60_000; // allow brief Wi-Fi reconnects using existing cookie
const TERMINATE_GRACE_MS = 150;

const ROOM_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const HOST_HEADER_RE = /^[a-z0-9.\[\]:-]+$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export type Role = 'host' | 'editor' | 'commenter' | 'viewer';
export type GuestRole = 'editor' | 'commenter' | 'viewer';
export type SecurityMode = 'team' | 'moderated';

const VALID_GUEST_ROLES = new Set<string>(['editor', 'commenter', 'viewer']);
const VALID_MODES = new Set<string>(['team', 'moderated']);

export interface EncryptedEnvelope {
  iv: string;
  ct: string;
  c?: number;
  e?: number;
  gz?: boolean;
  sig?: string;
}

export interface RelayInviteRecord {
  id: string;
  tokenHash: string;
  role: Role;
  expiresAt: number;
  singleUse?: boolean;
}

export interface RelayPeerInfo {
  peerId: string;
  role: Role;
  inviteId: string;
  name: string;
  admitted: boolean;
  epoch: number;
}

export type HostToRelayMsg =
  | { t: 'register'; invites: RelayInviteRecord[]; mode: SecurityMode; hostPub: string }
  | { t: 'update_invites'; invites: RelayInviteRecord[]; mode: SecurityMode }
  | { t: 'to_peer'; peerId: string; env: EncryptedEnvelope }
  | { t: 'broadcast'; env: EncryptedEnvelope; excludePeerId?: string }
  | { t: 'admit_peer'; peerId: string; role: Role }
  | { t: 'deny_peer'; peerId: string; reason?: string }
  | { t: 'kick_peer'; peerId: string; reason?: string }
  | { t: 'kick_invite'; inviteId: string; reason?: string }
  | { t: 'close_room' };

export type RelayToHostMsg =
  | { t: 'registered'; roomId: string; protocolVersion: number; reconnected?: boolean; peers?: RelayPeerInfo[] }
  | { t: 'peer_join'; peerId: string; role: Role; inviteId: string; name: string; epoch: number }
  | { t: 'peer_msg'; peerId: string; env: EncryptedEnvelope }
  | { t: 'peer_presence'; peerId: string; env: EncryptedEnvelope }
  | { t: 'peer_leave'; peerId: string }
  | { t: 'error'; message: string };

export type PeerToRelayFrame =
  | { t: 'e2ee'; env: EncryptedEnvelope }
  | { t: 'e2ee_presence'; env: EncryptedEnvelope };

export type RelayToPeerFrame =
  | { t: 'session'; peerId: string; role: Role; epoch: number }
  | { t: 'e2ee'; env: EncryptedEnvelope; scope: 'peer' | 'all' }
  | { t: 'e2ee_presence'; peerId: string; env: EncryptedEnvelope }
  | { t: 'waiting_room'; message: string }
  | { t: 'host_reconnecting'; graceMs: number }
  | { t: 'host_reconnected' }
  | { t: 'kicked'; reason?: string }
  | { t: 'room_closed'; reason?: string }
  | { t: 'error'; message: string };

export interface RelayOptions {
  host?: string;
  port?: number;
  webRoot?: string;
  publicHost?: string;
  graceMs?: number;
  heartbeatMs?: number;
  maxRooms?: number;
  maxRoomsPerIp?: number;
  maxParticipants?: number;
  maxPendingPerIp?: number;
  pendingTtlMs?: number;
  tombstoneTtlMs?: number;
  broadcastBytesPerSec?: number;
  authToken?: string;
  trustProxy?: boolean;
}

export interface RelayServer {
  server: Server;
  host: string;
  port: number;
  roomCount(): number;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.map': 'application/json',
  '.wasm': 'application/wasm',
  '.ico': 'image/x-icon',
};

/** Byte-for-byte identical to src/shared/crypto.ts roomIdFromPubKey(). */
export function roomIdFromPubKey(pubB64: string): string {
  if (!pubB64 || !/^[A-Za-z0-9_-]+$/.test(pubB64)) throw new Error('invalid base64url');
  const raw = Buffer.from(pubB64, 'base64url');
  if (raw.byteLength !== 32 || raw.toString('base64url') !== pubB64) {
    throw new Error('host public key must be 256 bits');
  }
  const digest = createHash('sha256').update(raw).digest();
  return `r_${digest.subarray(0, 16).toString('base64url')}`;
}

/** Byte-for-byte identical to src/shared/crypto.ts sha256Hex(). */
export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

class TokenBucket {
  private buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    private capacity: number,
    private refillPerSec: number,
    private maxKeys = 1024,
  ) {}

  allow(key: string): boolean {
    const now = Date.now();
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxKeys) {
        const oldest = this.buckets.keys().next().value;
        if (oldest !== undefined) this.buckets.delete(oldest);
      }
      b = { tokens: this.capacity, at: now };
      this.buckets.set(key, b);
    }
    b.tokens = Math.min(this.capacity, b.tokens + ((now - b.at) / 1000) * this.refillPerSec);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }
}

class ByteBudget {
  private tokens: number;
  private at: number;

  constructor(
    private capacity: number,
    private refillPerSec: number,
  ) {
    this.tokens = capacity;
    this.at = Date.now();
  }

  consume(bytes: number, minReserve = 0): boolean {
    if (bytes <= 0) return true;
    const now = Date.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.at) / 1000) * this.refillPerSec);
    this.at = now;
    if (this.tokens - bytes < minReserve) return false;
    this.tokens -= bytes;
    return true;
  }
}

interface PeerState {
  peerId: string;
  sid: string;
  role: GuestRole;
  inviteId: string;
  singleUse: boolean;
  inviteExpiresAt: number;
  name: string;
  admitted: boolean;
  epoch: number;
  ws: WebSocket | null;
  alive: boolean;
  joinIp: string;
  joinedAt: number;
  disconnectedAt: number | null;
  msgLimiter: TokenBucket;
  presenceLimiter: TokenBucket;
}

interface RoomState {
  roomId: string;
  bridgeSecret: string;
  bridgeEpoch: number;
  hostIp: string;
  hostPub: string | null;
  registered: boolean;
  pendingReconnectNotify: boolean;
  hostWs: WebSocket | null;
  hostOnline: boolean;
  hostAlive: boolean;
  mode: SecurityMode;
  invites: RelayInviteRecord[];
  consumedInvites: Set<string>;
  singleUseOwner: Map<string, string>; // inviteId -> peerId
  revokedInvites: Set<string>;
  peers: Map<string, PeerState>;
  sessions: Map<string, string>; // sid -> peerId
  egressBudget: ByteBudget;
  graceTimer: NodeJS.Timeout | undefined;
  registerTimer: NodeJS.Timeout | undefined;
  closed: boolean;
}

interface TombstoneEntry {
  secretHash: string;
  expiresAt: number;
}

class BodyError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function defaultWebRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../../../web/dist', '../../web/dist', '../web/dist']) {
    const candidate = resolve(here, rel);
    if (existsSync(join(candidate, 'index.html'))) return candidate;
  }
  return resolve(here, '../../../web/dist');
}

function normalizePublicHost(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let h = raw.trim();
  if (!h) return undefined;
  if (/^https?:\/\//i.test(h)) {
    try {
      h = new URL(h).host;
    } catch {
      throw new Error(`invalid publicHost '${raw}'`);
    }
  }
  h = h.replace(/\/+$/, '').toLowerCase();
  if (!HOST_HEADER_RE.test(h) || h.length > 255) {
    throw new Error(`invalid publicHost '${raw}'`);
  }
  return h;
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

function singleHeader(v: string | string[] | undefined): string | undefined {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v[0];
  return undefined;
}

function extractBearer(header: string | undefined): string | undefined {
  const m = /^Bearer (\S+)$/.exec(header ?? '');
  return m?.[1];
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function parseOriginFormUrl(raw: string | undefined): URL | null {
  if (!raw || raw[0] !== '/') return null;
  try {
    return new URL(`http://relay.local${raw}`);
  } catch {
    return null;
  }
}

function parseEncryptedEnvelope(v: unknown, maxPayloadBytes: number): EncryptedEnvelope | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const e = v as Record<string, unknown>;
  if (typeof e.iv !== 'string' || e.iv.length < 12 || e.iv.length > 64) return null;
  if (typeof e.ct !== 'string' || e.ct.length < 16 || e.ct.length > maxPayloadBytes) return null;
  if (e.c !== undefined && (typeof e.c !== 'number' || !Number.isSafeInteger(e.c) || e.c < 0)) return null;
  if (e.e !== undefined && (typeof e.e !== 'number' || !Number.isSafeInteger(e.e) || e.e < 0)) return null;
  if (e.gz !== undefined && typeof e.gz !== 'boolean') return null;
  if (e.sig !== undefined && (typeof e.sig !== 'string' || e.sig.length < 64 || e.sig.length > 128)) return null;
  const out: EncryptedEnvelope = { iv: e.iv, ct: e.ct };
  if (e.c !== undefined) out.c = e.c;
  if (e.e !== undefined) out.e = e.e;
  if (e.gz === true) out.gz = true;
  if (e.sig !== undefined) out.sig = e.sig;
  return out;
}

function sanitizeInvites(raw: unknown): RelayInviteRecord[] | null {
  if (!Array.isArray(raw) || raw.length > 50) return null;
  const out: RelayInviteRecord[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const r = item as Record<string, unknown>;
    if (typeof r.id !== 'string' || r.id.length < 1 || r.id.length > 64) return null;
    if (typeof r.tokenHash !== 'string' || !SHA256_HEX_RE.test(r.tokenHash)) return null;
    if (typeof r.role !== 'string' || !VALID_GUEST_ROLES.has(r.role)) return null;
    if (typeof r.expiresAt !== 'number' || !Number.isFinite(r.expiresAt)) return null;
    if (r.singleUse !== undefined && typeof r.singleUse !== 'boolean') return null;
    out.push({
      id: r.id,
      tokenHash: r.tokenHash.toLowerCase(),
      role: r.role as GuestRole,
      expiresAt: r.expiresAt,
      ...(r.singleUse ? { singleUse: true } : {}),
    });
  }
  return out;
}

function rawDataByteLength(data: RawData): number {
  if (typeof data === 'string') return Buffer.byteLength(data, 'utf8');
  if (Buffer.isBuffer(data)) return data.byteLength;
  if (Array.isArray(data)) return data.reduce((sum, b) => sum + b.byteLength, 0);
  return data.byteLength;
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function baseSecurityHeaders(secure: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    'x-robots-tag': 'noindex, nofollow, noarchive, nosnippet',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cross-origin-opener-policy': 'same-origin',
    'permissions-policy': 'camera=(), microphone=(self), geolocation=()',
  };
  if (secure) {
    headers['strict-transport-security'] = 'max-age=31536000; includeSubDomains';
  }
  return headers;
}

function htmlCsp(host: string, secure: boolean): string {
  const wsProto = secure ? 'wss:' : 'ws:';
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' blob:",
    `connect-src 'self' ${wsProto}//${host}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  secure: boolean,
  extraHeaders?: Record<string, string>,
  headOnly = false,
): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    ...baseSecurityHeaders(secure),
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(data)),
    'cache-control': 'no-store, private',
    ...extraHeaders,
  });
  res.end(headOnly ? undefined : data);
}

function sendText(
  res: ServerResponse,
  status: number,
  body: string,
  secure: boolean,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(status, {
    ...baseSecurityHeaders(secure),
    'content-type': 'text/plain; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    'cache-control': 'no-store, private',
    ...extraHeaders,
  });
  res.end(body);
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
  } catch {
    /* ignore broken socket */
  }
  socket.destroy();
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) throw new BodyError(413, 'request body too large');
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > maxBytes) throw new BodyError(413, 'request body too large');
    chunks.push(buf);
  }
  const full = Buffer.concat(chunks);
  if (!full.length) return {};
  try {
    return JSON.parse(full.toString('utf8'));
  } catch {
    throw new BodyError(400, 'invalid JSON');
  }
}

function closeWithTerminate(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
    return;
  }
  const t = setTimeout(() => {
    try {
      if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
    } catch {
      /* ignore */
    }
  }, TERMINATE_GRACE_MS);
  t.unref?.();
}

/** Send to Host tunnel — NEVER closes the Host socket due to bufferedAmount backpressure. */
function safeSendHost(ws: WebSocket | null, payload: string): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(payload);
    return true;
  } catch {
    return false;
  }
}

function sendHostFrame(ws: WebSocket | null, msg: RelayToHostMsg): boolean {
  return safeSendHost(ws, JSON.stringify(msg));
}

/** Send to a Guest peer — drops presence above 64 KiB and closes slow peers above 512 KiB. */
function safeSendPeer(ws: WebSocket | null, payload: string, isPresence = false): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  if (isPresence && ws.bufferedAmount > PRESENCE_BACKPRESSURE_BYTES) {
    return false;
  }
  if (ws.bufferedAmount > PEER_SLOW_CONSUMER_BYTES) {
    closeWithTerminate(ws, 1008, 'slow consumer');
    return false;
  }
  try {
    ws.send(payload);
    return true;
  } catch {
    return false;
  }
}

function sendPeerFrame(ws: WebSocket | null, msg: RelayToPeerFrame): boolean {
  return safeSendPeer(ws, JSON.stringify(msg), msg.t === 'e2ee_presence');
}

export async function startRelay(opts: RelayOptions = {}): Promise<RelayServer> {
  const bindHost = opts.host ?? DEFAULT_HOST;
  const requestedPort = opts.port ?? DEFAULT_PORT;
  const webRoot = resolve(opts.webRoot ?? defaultWebRoot());
  const publicHost = normalizePublicHost(opts.publicHost);
  const graceMs = opts.graceMs ?? RELAY_GRACE_MS;
  const heartbeatMs = opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const maxRooms = opts.maxRooms ?? DEFAULT_MAX_ROOMS;
  const maxRoomsPerIp = opts.maxRoomsPerIp ?? parsePositiveIntEnv(process.env.SPECBOARD_RELAY_MAX_ROOMS_PER_IP, DEFAULT_MAX_ROOMS_PER_IP);
  const maxParticipants = opts.maxParticipants ?? DEFAULT_MAX_PARTICIPANTS;
  const maxPendingPerIp = opts.maxPendingPerIp ?? DEFAULT_MAX_PENDING_PER_IP;
  const pendingTtlMs = opts.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS;
  const tombstoneTtlMs = opts.tombstoneTtlMs ?? DEFAULT_TOMBSTONE_TTL_MS;
  const broadcastBytesPerSec = opts.broadcastBytesPerSec ?? DEFAULT_BROADCAST_BYTES_PER_SEC;
  const authToken = opts.authToken !== undefined
    ? (opts.authToken || undefined)
    : (process.env.SPECBOARD_RELAY_AUTH_TOKEN || undefined);
  const trustProxy = opts.trustProxy ?? (process.env.SPECBOARD_RELAY_TRUST_PROXY === '1');

  const rooms = new Map<string, RoomState>();
  const tombstones = new Map<string, TombstoneEntry>();
  const httpLimiter = new TokenBucket(200, 60);
  const joinLimiter = new TokenBucket(30, 5);
  const wsUpgradeLimiter = new TokenBucket(60, 10);

  let actualPort = requestedPort;

  function clientIp(req: IncomingMessage): string {
    if (trustProxy) {
      const xff = singleHeader(req.headers['x-forwarded-for']);
      if (xff) {
        const first = xff.split(',')[0]?.trim();
        if (first && first.length <= 64) return first;
      }
    }
    return req.socket.remoteAddress ?? 'unknown';
  }

  function isSecureRequest(req: IncomingMessage): boolean {
    if (trustProxy) {
      const xfp = singleHeader(req.headers['x-forwarded-proto']);
      if (xfp) {
        const first = xfp.split(',')[0]?.trim().toLowerCase();
        if (first === 'https') return true;
        if (first === 'http') return false;
      }
    }
    return Boolean((req.socket as { encrypted?: boolean }).encrypted);
  }

  function validateHost(req: IncomingMessage, allowLoopbackHealth = false): string | null {
    const rawHost = singleHeader(req.headers.host)?.trim().toLowerCase();
    if (!rawHost || rawHost.length > 255 || !HOST_HEADER_RE.test(rawHost)) return null;
    if (publicHost) {
      if (rawHost === publicHost) return publicHost;
      if (
        allowLoopbackHealth &&
        (rawHost === `127.0.0.1:${actualPort}` || rawHost === `localhost:${actualPort}` || rawHost === `[::1]:${actualPort}`)
      ) {
        return rawHost;
      }
      return null;
    }
    return rawHost;
  }

  function originMatches(req: IncomingMessage, validatedHost: string): boolean {
    const origin = singleHeader(req.headers.origin);
    if (!origin) return false;
    const scheme = isSecureRequest(req) ? 'https' : 'http';
    try {
      const expected = new URL(`${scheme}://${validatedHost}`).origin;
      return origin === expected;
    } catch {
      return false;
    }
  }

  function pruneTombstones(now = Date.now()): void {
    for (const [id, entry] of tombstones) {
      if (entry.expiresAt <= now) tombstones.delete(id);
    }
  }

  function recordTombstone(roomId: string, bridgeSecret: string, now = Date.now()): void {
    pruneTombstones(now);
    if (!tombstones.has(roomId) && tombstones.size >= MAX_TOMBSTONES) {
      const oldest = tombstones.keys().next().value;
      if (oldest !== undefined) tombstones.delete(oldest);
    }
    tombstones.set(roomId, {
      secretHash: sha256Hex(bridgeSecret),
      expiresAt: now + tombstoneTtlMs,
    });
  }

  function pruneStalePeers(room: RoomState, now = Date.now()): void {
    for (const [peerId, peer] of room.peers) {
      if (peer.ws) continue;
      if (peer.disconnectedAt !== null && now - peer.disconnectedAt > DISCONNECTED_SESSION_TTL_MS) {
        room.peers.delete(peerId);
        room.sessions.delete(peer.sid);
      } else if (peer.disconnectedAt === null && now - peer.joinedAt > pendingTtlMs) {
        room.peers.delete(peerId);
        room.sessions.delete(peer.sid);
      }
    }
  }

  /** Count ONLY connected admitted peers toward maxParticipants (unconnected pending joins never fill a room). */
  function admittedConnectedCount(room: RoomState): number {
    pruneStalePeers(room);
    let count = 0;
    for (const peer of room.peers.values()) {
      if (peer.ws !== null && peer.admitted) count++;
    }
    return count;
  }

  function waitingConnectedCount(room: RoomState): number {
    let count = 0;
    for (const peer of room.peers.values()) {
      if (peer.ws !== null && !peer.admitted) count++;
    }
    return count;
  }

  function pendingJoinCounts(room: RoomState, ip: string): { forIp: number; total: number } {
    pruneStalePeers(room);
    let forIp = 0;
    let total = 0;
    for (const peer of room.peers.values()) {
      if (peer.ws === null && peer.disconnectedAt === null) {
        total++;
        if (peer.joinIp === ip) forIp++;
      }
    }
    return { forIp, total };
  }

  function roomsForIp(ip: string): number {
    let count = 0;
    for (const r of rooms.values()) {
      if (!r.closed && r.hostIp === ip) count++;
    }
    return count;
  }

  function peerInviteStillValid(room: RoomState, peer: PeerState, now = Date.now()): boolean {
    if (room.revokedInvites.has(peer.inviteId)) return false;
    const inv = room.invites.find((i) => i.id === peer.inviteId);
    if (inv) {
      return inv.expiresAt > now;
    }
    // Single-use invites may be pruned from room.invites once consumed, while remaining valid for the bound peer until expiry/revocation.
    if (peer.singleUse && room.singleUseOwner.get(peer.inviteId) === peer.peerId) {
      return peer.inviteExpiresAt > now;
    }
    return false;
  }

  function connectedPeersRoster(room: RoomState): RelayPeerInfo[] {
    const list: RelayPeerInfo[] = [];
    for (const peer of room.peers.values()) {
      if (peer.ws && peer.ws.readyState === WebSocket.OPEN) {
        list.push({
          peerId: peer.peerId,
          role: peer.role,
          inviteId: peer.inviteId,
          name: peer.name,
          admitted: peer.admitted,
          epoch: peer.epoch,
        });
      }
    }
    return list;
  }

  function discardUnregisteredRoom(room: RoomState): void {
    if (room.closed) return;
    room.closed = true;
    room.hostOnline = false;
    if (room.registerTimer) {
      clearTimeout(room.registerTimer);
      room.registerTimer = undefined;
    }
    if (room.graceTimer) {
      clearTimeout(room.graceTimer);
      room.graceTimer = undefined;
    }
    room.hostWs = null;
    if (rooms.get(room.roomId) === room) {
      rooms.delete(room.roomId);
    }
  }

  function destroyRoom(room: RoomState, reason: string): void {
    if (room.closed) return;
    room.closed = true;
    room.hostOnline = false;
    if (room.registerTimer) {
      clearTimeout(room.registerTimer);
      room.registerTimer = undefined;
    }
    if (room.graceTimer) {
      clearTimeout(room.graceTimer);
      room.graceTimer = undefined;
    }
    if (room.registered) {
      recordTombstone(room.roomId, room.bridgeSecret);
    }
    const closedPayload = JSON.stringify({ t: 'room_closed', reason } satisfies RelayToPeerFrame);
    for (const peer of room.peers.values()) {
      if (peer.ws && peer.ws.readyState === WebSocket.OPEN) {
        try {
          peer.ws.send(closedPayload);
        } catch {
          /* ignore */
        }
        closeWithTerminate(peer.ws, 4410, reason);
      }
      peer.ws = null;
    }
    room.peers.clear();
    room.sessions.clear();
    if (room.hostWs) {
      const hws = room.hostWs;
      room.hostWs = null;
      closeWithTerminate(hws, 1000, reason);
    }
    if (rooms.get(room.roomId) === room) {
      rooms.delete(room.roomId);
    }
  }

  function removePeer(room: RoomState, peer: PeerState, kickReason?: string, closeCode = 4403): void {
    const ws = peer.ws;
    const wasConnected = ws !== null;
    peer.ws = null;
    room.peers.delete(peer.peerId);
    room.sessions.delete(peer.sid);
    // Emit peer_leave once here because clearing peer.ws suppresses ws.on('close') below, preventing roster ghosts.
    if (wasConnected && !room.closed && room.hostWs && room.hostOnline) {
      sendHostFrame(room.hostWs, { t: 'peer_leave', peerId: peer.peerId });
    }
    if (ws && ws.readyState === WebSocket.OPEN) {
      if (kickReason !== undefined) {
        try {
          ws.send(JSON.stringify({ t: 'kicked', reason: kickReason } satisfies RelayToPeerFrame));
        } catch {
          /* ignore */
        }
      }
      closeWithTerminate(ws, closeCode, kickReason ?? 'removed');
    } else if (ws) {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }
  }

  function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string, cspHost: string, secure: boolean): void {
    const indexFile = join(webRoot, 'index.html');
    if (!existsSync(indexFile)) {
      return sendText(res, 503, 'The web UI is not built. Run: npm run build:web', secure);
    }

    const isRoomSpa = /^\/r\/([A-Za-z0-9_-]{8,64})\/?$/.test(pathname);
    let rel = 'index.html';
    if (!isRoomSpa && pathname !== '/') {
      try {
        rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
      } catch {
        return sendText(res, 400, 'bad request', secure);
      }
    }

    const file = resolve(webRoot, rel);
    if (file !== webRoot && !file.startsWith(webRoot + sep)) {
      return sendText(res, 404, 'not found', secure);
    }
    if (!existsSync(file) || !statSync(file).isFile()) {
      return sendText(res, 404, 'not found', secure);
    }

    const type = MIME[extname(file).toLowerCase()] ?? 'application/octet-stream';
    const isHtml = type.startsWith('text/html');
    const headers: Record<string, string> = {
      ...baseSecurityHeaders(secure),
      'content-type': type,
      'cache-control': isHtml ? 'no-store, private' : 'public, max-age=3600',
    };
    if (isHtml) {
      headers['content-security-policy'] = htmlCsp(cspHost, secure);
    }

    const body = readFileSync(file);
    headers['content-length'] = String(body.byteLength);
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
    } else {
      res.end(body);
    }
  }

  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const secure = isSecureRequest(req);
    const url = parseOriginFormUrl(req.url);
    if (!url) return sendJson(res, 400, { ok: false, error: 'bad request' }, secure);
    const pathname = url.pathname;
    const isHealth = pathname === '/health';

    const validatedHost = validateHost(req, isHealth);
    if (!validatedHost) return sendJson(res, 403, { ok: false, error: 'forbidden host' }, secure);

    const ip = clientIp(req);
    if (!httpLimiter.allow(ip)) return sendJson(res, 429, { ok: false, error: 'rate limited' }, secure);

    if (isHealth && (req.method === 'GET' || req.method === 'HEAD')) {
      return sendJson(
        res,
        200,
        {
          ok: true,
          name: 'specboard-relay',
          protocolVersion: PROTOCOL_VERSION,
          rooms: rooms.size,
          uptimeSec: Math.floor(process.uptime()),
        },
        secure,
        undefined,
        req.method === 'HEAD',
      );
    }

    if (pathname === '/robots.txt' && (req.method === 'GET' || req.method === 'HEAD')) {
      const body = 'User-agent: *\nDisallow: /r/\n';
      res.writeHead(200, {
        ...baseSecurityHeaders(secure),
        'content-type': 'text/plain; charset=utf-8',
        'content-length': String(Buffer.byteLength(body)),
        'cache-control': 'public, max-age=3600',
      });
      return void (req.method === 'HEAD' ? res.end() : res.end(body));
    }

    const statusMatch = /^\/r\/([A-Za-z0-9_-]{8,64})\/api\/status$/.exec(pathname);
    if (statusMatch && req.method === 'GET') {
      const roomId = statusMatch[1]!;
      const room = rooms.get(roomId);
      if (!room || room.closed || !room.registered) {
        return sendJson(res, 200, {
          ok: true,
          exists: false,
          protocolVersion: PROTOCOL_VERSION,
          hostOnline: false,
        }, secure);
      }
      return sendJson(res, 200, {
        ok: true,
        exists: true,
        mode: room.mode,
        protocolVersion: PROTOCOL_VERSION,
        hostOnline: room.hostOnline,
      }, secure);
    }

    const joinMatch = /^\/r\/([A-Za-z0-9_-]{8,64})\/api\/join$/.exec(pathname);
    if (joinMatch && req.method === 'POST') {
      if (!joinLimiter.allow(ip)) return sendJson(res, 429, { ok: false, error: 'rate limited' }, secure);
      if (!originMatches(req, validatedHost)) return sendJson(res, 403, { ok: false, error: 'forbidden origin' }, secure);
      if (singleHeader(req.headers['x-specboard-req']) !== '1') {
        return sendJson(res, 403, { ok: false, error: 'missing X-Specboard-Req header' }, secure);
      }

      const roomId = joinMatch[1]!;
      const room = rooms.get(roomId);
      if (!room || room.closed || !room.registered) return sendJson(res, 404, { ok: false, error: 'room not found' }, secure);
      if (!room.hostOnline) return sendJson(res, 503, { ok: false, error: 'host is reconnecting' }, secure);

      const rawBody = await readJsonBody(req, 4096);
      if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
        return sendJson(res, 400, { ok: false, error: 'request body must be a JSON object' }, secure);
      }
      const body = rawBody as Record<string, unknown>;
      const invite = typeof body.invite === 'string' ? body.invite : '';
      const rawName = typeof body.name === 'string' ? body.name.trim() : '';
      if (invite.length < 8 || invite.length > 256) {
        return sendJson(res, 403, { ok: false, error: 'invalid or expired invite' }, secure);
      }
      if (!rawName || rawName.length > 64) {
        return sendJson(res, 400, { ok: false, error: 'name is required (1-64 chars)' }, secure);
      }

      // Constant-time scan over SHA-256 tokenHash of all invites (no short-circuit leak).
      const now = Date.now();
      const inviteHash = sha256Hex(invite);
      let matched: RelayInviteRecord | null = null;
      for (const inv of room.invites) {
        const eq = safeEqual(inviteHash, inv.tokenHash);
        if (eq && !matched && VALID_GUEST_ROLES.has(inv.role)) {
          matched = inv;
        }
      }
      if (!matched || matched.expiresAt <= now || room.revokedInvites.has(matched.id)) {
        return sendJson(res, 403, { ok: false, error: 'invalid or expired invite' }, secure);
      }
      if (matched.singleUse && room.consumedInvites.has(matched.id)) {
        return sendJson(res, 403, { ok: false, error: 'This single-use invite has already been used' }, secure);
      }

      if (admittedConnectedCount(room) >= maxParticipants) {
        return sendJson(res, 429, { ok: false, error: 'room is full' }, secure);
      }

      const pending = pendingJoinCounts(room, ip);
      if (pending.forIp >= maxPendingPerIp || pending.total >= maxParticipants * 2) {
        return sendJson(res, 429, { ok: false, error: 'too many pending joins' }, secure);
      }

      // Cap total stored sessions (including disconnected grace entries) to prevent RAM bloat.
      while (room.peers.size >= maxParticipants * 3) {
        let evicted = false;
        for (const [oldId, p] of room.peers) {
          if (!p.ws && p.disconnectedAt !== null) {
            room.peers.delete(oldId);
            room.sessions.delete(p.sid);
            evicted = true;
            break;
          }
        }
        if (!evicted) break;
      }

      const peerId = `p_${randomBytes(6).toString('hex')}`;
      const sid = randomBytes(24).toString('base64url');
      const role = matched.role as GuestRole;
      if (matched.singleUse) {
        if (room.consumedInvites.size >= 500) {
          const oldest = room.consumedInvites.values().next().value;
          if (oldest !== undefined) room.consumedInvites.delete(oldest);
        }
        room.consumedInvites.add(matched.id);
        room.singleUseOwner.set(matched.id, peerId);
      }

      const peer: PeerState = {
        peerId,
        sid,
        role,
        inviteId: matched.id,
        singleUse: Boolean(matched.singleUse),
        inviteExpiresAt: matched.expiresAt,
        name: rawName,
        admitted: room.mode !== 'moderated',
        epoch: 0,
        ws: null,
        alive: true,
        joinIp: ip,
        joinedAt: now,
        disconnectedAt: null,
        msgLimiter: new TokenBucket(40, 15, 1),
        presenceLimiter: new TokenBucket(25, 25, 1),
      };
      room.peers.set(peerId, peer);
      room.sessions.set(sid, peerId);

      const cookie = `${GUEST_SESSION_COOKIE}=${sid}; HttpOnly; SameSite=Lax; Path=/r/${roomId}${secure ? '; Secure' : ''}`;
      return sendJson(
        res,
        200,
        {
          ok: true,
          peerId,
          role,
          mode: room.mode,
          waiting: room.mode === 'moderated',
          roomId,
          protocolVersion: PROTOCOL_VERSION,
        },
        secure,
        { 'set-cookie': cookie },
      );
    }

    if (pathname.startsWith('/r/') && pathname.includes('/api/')) {
      return sendJson(res, 404, { ok: false, error: 'not found' }, secure);
    }
    if (pathname.startsWith('/relay/')) {
      return sendJson(res, 404, { ok: false, error: 'not found' }, secure);
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { ok: false, error: 'method not allowed' }, secure);
    }

    return serveStatic(req, res, pathname, publicHost ?? validatedHost, secure);
  }

  const hostWss = new WebSocketServer({ noServer: true, maxPayload: HOST_MAX_PAYLOAD });
  const guestWss = new WebSocketServer({ noServer: true, maxPayload: GUEST_MAX_PAYLOAD });

  function attachHost(ws: WebSocket, roomId: string, secret: string, epoch: number, hostIp: string): void {
    const existing = rooms.get(roomId);
    let room: RoomState;
    let isReconnect = false;

    if (existing) {
      if (existing.closed || !safeEqual(secret, existing.bridgeSecret) || epoch <= existing.bridgeEpoch) {
        closeWithTerminate(ws, 4001, 'epoch fenced or unauthorized');
        return;
      }
      isReconnect = true;
      room = existing;
      if (room.graceTimer) {
        clearTimeout(room.graceTimer);
        room.graceTimer = undefined;
      }
      const prev = room.hostWs;
      room.hostWs = ws;
      room.bridgeEpoch = epoch;
      room.hostOnline = true;
      room.hostAlive = true;
      room.pendingReconnectNotify = true;
      if (prev && prev !== ws) {
        closeWithTerminate(prev, 4001, 'superseded');
      }
    } else {
      room = {
        roomId,
        bridgeSecret: secret,
        bridgeEpoch: epoch,
        hostIp,
        hostPub: null,
        registered: false,
        pendingReconnectNotify: false,
        hostWs: ws,
        hostOnline: true,
        hostAlive: true,
        mode: 'team',
        invites: [],
        consumedInvites: new Set(),
        singleUseOwner: new Map(),
        revokedInvites: new Set(),
        peers: new Map(),
        sessions: new Map(),
        egressBudget: new ByteBudget(broadcastBytesPerSec, broadcastBytesPerSec),
        graceTimer: undefined,
        registerTimer: undefined,
        closed: false,
      };
      room.registerTimer = setTimeout(() => {
        if (!room.closed && !room.registered) {
          discardUnregisteredRoom(room);
          closeWithTerminate(ws, 4008, 'registration timeout');
        }
      }, REGISTER_TIMEOUT_MS);
      room.registerTimer.unref?.();
      rooms.set(roomId, room);
    }

    ws.on('pong', () => {
      if (room.hostWs === ws) room.hostAlive = true;
    });

    ws.on('message', (data) => {
      if (room.closed || room.hostWs !== ws) return;
      let msg: HostToRelayMsg;
      try {
        msg = JSON.parse(rawDataToString(data)) as HostToRelayMsg;
      } catch {
        sendHostFrame(ws, { t: 'error', message: 'invalid JSON' });
        return;
      }
      if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') {
        sendHostFrame(ws, { t: 'error', message: 'invalid message' });
        return;
      }

      switch (msg.t) {
        case 'register': {
          // 1. Tombstone check for fresh registrations (prevents post-close roomId squatting).
          if (!room.registered) {
            pruneTombstones();
            const tomb = tombstones.get(room.roomId);
            if (tomb && tomb.expiresAt > Date.now()) {
              const secretHash = sha256Hex(room.bridgeSecret);
              if (!safeEqual(secretHash, tomb.secretHash)) {
                sendHostFrame(ws, { t: 'error', message: 'Room ID is reserved' });
                discardUnregisteredRoom(room);
                closeWithTerminate(ws, 4009, 'Room ID is reserved');
                return;
              }
            }
          }

          // 2. Cryptographic roomId = H(hostPub) binding check.
          let expectedRoomId: string | null = null;
          if (typeof msg.hostPub === 'string') {
            try {
              expectedRoomId = roomIdFromPubKey(msg.hostPub);
            } catch {
              expectedRoomId = null;
            }
          }
          if (!expectedRoomId || expectedRoomId !== room.roomId || (room.hostPub && !safeEqual(msg.hostPub, room.hostPub))) {
            sendHostFrame(ws, { t: 'error', message: 'roomId does not match hostPub' });
            if (!room.registered) {
              discardUnregisteredRoom(room);
            }
            closeWithTerminate(ws, 4003, 'roomId does not match hostPub');
            return;
          }

          const invites = sanitizeInvites(msg.invites);
          if (!invites || !VALID_MODES.has(msg.mode)) {
            sendHostFrame(ws, { t: 'error', message: 'invalid register payload' });
            return;
          }

          if (room.registerTimer) {
            clearTimeout(room.registerTimer);
            room.registerTimer = undefined;
          }
          room.hostPub = msg.hostPub;
          room.registered = true;
          room.invites = invites;
          room.mode = msg.mode;

          const peers = connectedPeersRoster(room);
          sendHostFrame(ws, {
            t: 'registered',
            roomId: room.roomId,
            protocolVersion: PROTOCOL_VERSION,
            ...(isReconnect ? { reconnected: true } : {}),
            peers,
          });

          if (room.pendingReconnectNotify) {
            room.pendingReconnectNotify = false;
            const reconnectedPayload = JSON.stringify({ t: 'host_reconnected' } satisfies RelayToPeerFrame);
            for (const peer of room.peers.values()) {
              if (peer.ws) safeSendPeer(peer.ws, reconnectedPayload);
            }
          }
          return;
        }
        case 'update_invites': {
          if (!room.registered) {
            sendHostFrame(ws, { t: 'error', message: 'not registered' });
            return;
          }
          const invites = sanitizeInvites(msg.invites);
          if (!invites || !VALID_MODES.has(msg.mode)) {
            sendHostFrame(ws, { t: 'error', message: 'invalid update_invites payload' });
            return;
          }
          room.invites = invites;
          room.mode = msg.mode;
          return;
        }
        case 'to_peer': {
          if (!room.registered) return;
          if (typeof msg.peerId !== 'string') return;
          const env = parseEncryptedEnvelope(msg.env, HOST_MAX_PAYLOAD);
          if (!env) return;
          const peer = room.peers.get(msg.peerId);
          // Defense in depth: NEVER deliver to_peer to an unadmitted waiting-room peer.
          if (!peer?.ws || !peer.admitted) return;
          const payload = JSON.stringify({ t: 'e2ee', env, scope: 'peer' } satisfies RelayToPeerFrame);
          // Do not charge unicast to_peer frames (welcome/state/resync/ack) against the shared broadcast egress budget,
          // so a burst of simultaneous joins cannot silently drop a guest's initial state.
          safeSendPeer(peer.ws, payload);
          return;
        }
        case 'broadcast': {
          if (!room.registered) return;
          const env = parseEncryptedEnvelope(msg.env, HOST_MAX_PAYLOAD);
          if (!env) return;
          const payload = JSON.stringify({ t: 'e2ee', env, scope: 'all' } satisfies RelayToPeerFrame);
          const targets: WebSocket[] = [];
          for (const peer of room.peers.values()) {
            if (peer.peerId === msg.excludePeerId) continue;
            if (!peer.admitted || !peer.ws || peer.ws.readyState !== WebSocket.OPEN) continue;
            targets.push(peer.ws);
          }
          if (targets.length === 0) return;
          const totalBytes = Buffer.byteLength(payload, 'utf8') * targets.length;
          if (!room.egressBudget.consume(totalBytes)) {
            sendHostFrame(ws, { t: 'error', message: 'room broadcast rate limit exceeded' });
            return;
          }
          for (const targetWs of targets) {
            safeSendPeer(targetWs, payload);
          }
          return;
        }
        case 'admit_peer': {
          if (!room.registered) return;
          if (typeof msg.peerId !== 'string' || !VALID_GUEST_ROLES.has(msg.role)) return;
          const peer = room.peers.get(msg.peerId);
          if (!peer) return;
          peer.admitted = true;
          peer.role = msg.role as GuestRole;
          return;
        }
        case 'deny_peer': {
          if (!room.registered) return;
          if (typeof msg.peerId !== 'string') return;
          const peer = room.peers.get(msg.peerId);
          if (!peer) return;
          removePeer(room, peer, typeof msg.reason === 'string' ? msg.reason.slice(0, 200) : 'Entry denied by Host', 4403);
          return;
        }
        case 'kick_peer': {
          if (!room.registered) return;
          if (typeof msg.peerId !== 'string') return;
          const peer = room.peers.get(msg.peerId);
          if (!peer) return;
          removePeer(room, peer, typeof msg.reason === 'string' ? msg.reason.slice(0, 200) : 'Removed by Host', 4403);
          return;
        }
        case 'kick_invite': {
          if (!room.registered) return;
          if (typeof msg.inviteId !== 'string' || msg.inviteId.length < 1 || msg.inviteId.length > 64) return;
          const reason = typeof msg.reason === 'string' ? msg.reason.slice(0, 200) : 'Invite revoked by Host';
          if (room.revokedInvites.size >= 500) {
            const oldest = room.revokedInvites.values().next().value;
            if (oldest !== undefined) room.revokedInvites.delete(oldest);
          }
          room.revokedInvites.add(msg.inviteId);
          room.singleUseOwner.delete(msg.inviteId);
          room.invites = room.invites.filter((i) => i.id !== msg.inviteId);
          for (const peer of [...room.peers.values()]) {
            if (peer.inviteId === msg.inviteId) {
              removePeer(room, peer, reason, 4003);
            }
          }
          return;
        }
        case 'close_room': {
          destroyRoom(room, 'host_closed');
          return;
        }
        default:
          sendHostFrame(ws, { t: 'error', message: 'unknown message type' });
      }
    });

    ws.on('close', () => {
      if (room.closed || room.hostWs !== ws) return;
      if (!room.registered) {
        discardUnregisteredRoom(room);
        return;
      }
      room.hostWs = null;
      room.hostOnline = false;
      const reconnectingPayload = JSON.stringify({ t: 'host_reconnecting', graceMs } satisfies RelayToPeerFrame);
      for (const peer of room.peers.values()) {
        if (peer.ws) safeSendPeer(peer.ws, reconnectingPayload);
      }
      room.graceTimer = setTimeout(() => {
        if (!room.closed && !room.hostOnline) {
          destroyRoom(room, 'host_disconnected');
        }
      }, graceMs);
      room.graceTimer.unref?.();
    });

    ws.on('error', () => {
      /* handled by close */
    });
  }

  function attachPeer(ws: WebSocket, room: RoomState, peer: PeerState): void {
    if (room.closed || !room.registered || !room.peers.has(peer.peerId)) {
      closeWithTerminate(ws, 4401, 'session invalid');
      return;
    }

    const prev = peer.ws;
    peer.ws = ws;
    peer.alive = true;
    peer.disconnectedAt = null;
    peer.epoch += 1;

    if (prev && prev !== ws) {
      closeWithTerminate(prev, 4002, 'replaced');
      // Notify Host of previous socket departure BEFORE the new peer_join (prevents duplicate knocks / F-wr).
      if (room.hostWs && room.hostOnline) {
        sendHostFrame(room.hostWs, { t: 'peer_leave', peerId: peer.peerId });
      }
    }

    // In moderated mode, Host is ALWAYS the sole admission authority on every new WS connect.
    peer.admitted = room.mode !== 'moderated';

    // Send session metadata immediately as the VERY FIRST frame to the peer.
    sendPeerFrame(ws, {
      t: 'session',
      peerId: peer.peerId,
      role: peer.role,
      epoch: peer.epoch,
    });

    if (room.hostWs && room.hostOnline) {
      sendHostFrame(room.hostWs, {
        t: 'peer_join',
        peerId: peer.peerId,
        role: peer.role,
        inviteId: peer.inviteId,
        name: peer.name,
        epoch: peer.epoch,
      });
    }

    if (room.mode === 'moderated' && !peer.admitted) {
      sendPeerFrame(ws, { t: 'waiting_room', message: 'Waiting for the Host to admit you...' });
    }
    if (!room.hostOnline) {
      sendPeerFrame(ws, { t: 'host_reconnecting', graceMs });
    }

    ws.on('pong', () => {
      if (peer.ws === ws) peer.alive = true;
    });

    ws.on('message', (data) => {
      if (room.closed || peer.ws !== ws) return;
      const byteLen = rawDataByteLength(data);
      let frame: PeerToRelayFrame;
      try {
        frame = JSON.parse(rawDataToString(data)) as PeerToRelayFrame;
      } catch {
        sendPeerFrame(ws, { t: 'error', message: 'invalid JSON' });
        return;
      }
      if (!frame || typeof frame !== 'object') return;
      const env = parseEncryptedEnvelope((frame as { env?: unknown }).env, GUEST_MAX_PAYLOAD);
      if (!env) return;

      // Strictly hold/drop all frames from unadmitted waiting-room peers until Host sends admit_peer.
      if (!peer.admitted) return;

      if (frame.t === 'e2ee_presence') {
        if (byteLen > MAX_PRESENCE_BYTES) return;
        if (!peer.presenceLimiter.allow(peer.peerId)) return;

        // 1-hop encrypted presence fan-out to admitted peers with headroom, respecting egress budget
        // (reserves 1 MiB/s for real board frames so excess presence is always dropped first).
        const fanout = JSON.stringify({
          t: 'e2ee_presence',
          peerId: peer.peerId,
          env,
        } satisfies RelayToPeerFrame);
        const fanoutBytes = Buffer.byteLength(fanout, 'utf8');
        const targets: WebSocket[] = [];
        for (const other of room.peers.values()) {
          if (other.peerId === peer.peerId || !other.admitted || !other.ws) continue;
          if (other.ws.readyState !== WebSocket.OPEN) continue;
          if (other.ws.bufferedAmount >= PRESENCE_BACKPRESSURE_BYTES) continue;
          targets.push(other.ws);
        }
        if (targets.length > 0 && room.egressBudget.consume(fanoutBytes * targets.length, PRESENCE_BUDGET_RESERVE_BYTES)) {
          for (const otherWs of targets) {
            safeSendPeer(otherWs, fanout, true);
          }
        }

        // Forward encrypted presence to Host ONLY when Host tunnel is not congested (never kill Host).
        if (room.hostWs && room.hostOnline && room.hostWs.bufferedAmount <= HOST_BACKPRESSURE_BYTES) {
          sendHostFrame(room.hostWs, { t: 'peer_presence', peerId: peer.peerId, env });
        }
        return;
      }

      if (frame.t === 'e2ee') {
        if (!peer.msgLimiter.allow(peer.peerId)) {
          sendPeerFrame(ws, { t: 'error', message: 'rate limited' });
          return;
        }
        if (room.hostWs && room.hostOnline) {
          // Stop guest-induced Host tunnel DoS: drop guest frame if Host buffer is congested.
          if (room.hostWs.bufferedAmount > HOST_BACKPRESSURE_BYTES) {
            sendPeerFrame(ws, { t: 'error', message: 'Room temporarily busy, please retry' });
            return;
          }
          sendHostFrame(room.hostWs, { t: 'peer_msg', peerId: peer.peerId, env });
        }
      }
    });

    ws.on('close', () => {
      if (peer.ws !== ws) return;
      peer.ws = null;
      peer.disconnectedAt = Date.now();
      if (!room.closed && room.hostWs && room.hostOnline) {
        sendHostFrame(room.hostWs, { t: 'peer_leave', peerId: peer.peerId });
      }
    });

    ws.on('error', () => {
      /* handled by close */
    });
  }

  const server = createServer((req, res) => {
    const secure = isSecureRequest(req);
    handleHttp(req, res).catch((err) => {
      if (err instanceof BodyError && !res.headersSent) {
        return sendJson(res, err.status, { ok: false, error: err.message }, secure);
      }
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: 'internal error' }, secure);
      } else {
        res.end();
      }
    });
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {
      /* client disconnected mid-handshake */
    });

    const validatedHost = validateHost(req, false);
    if (!validatedHost) return rejectUpgrade(socket, 403, 'Forbidden');

    const ip = clientIp(req);
    if (!wsUpgradeLimiter.allow(ip)) return rejectUpgrade(socket, 429, 'Too Many Requests');

    const url = parseOriginFormUrl(req.url);
    if (!url) return rejectUpgrade(socket, 400, 'Bad Request');

    if (url.pathname === '/relay/host-tunnel') {
      // Host tunnels come from local Node daemons, never from browsers.
      if (req.headers.origin !== undefined) return rejectUpgrade(socket, 403, 'Forbidden');

      if (authToken) {
        const provided = extractBearer(singleHeader(req.headers.authorization));
        if (!provided || !safeEqual(provided, authToken)) {
          return rejectUpgrade(socket, 401, 'Unauthorized');
        }
      }

      const roomId = singleHeader(req.headers['x-specboard-room'])?.trim() ?? '';
      const secret = singleHeader(req.headers['x-specboard-secret']) ?? '';
      const epochRaw = singleHeader(req.headers['x-specboard-epoch'])?.trim() ?? '';
      const pvRaw = singleHeader(req.headers['x-specboard-pv'])?.trim() ?? '';

      if (!ROOM_ID_RE.test(roomId)) return rejectUpgrade(socket, 400, 'Invalid Room ID');
      if (secret.length < 32 || secret.length > 256) return rejectUpgrade(socket, 401, 'Invalid Secret');
      if (pvRaw !== String(PROTOCOL_VERSION)) return rejectUpgrade(socket, 426, 'Protocol Version Mismatch');
      if (!/^[1-9][0-9]{0,14}$/.test(epochRaw)) return rejectUpgrade(socket, 400, 'Invalid Epoch');
      const epoch = Number(epochRaw);
      if (!Number.isSafeInteger(epoch) || epoch < 1) return rejectUpgrade(socket, 400, 'Invalid Epoch');

      const existing = rooms.get(roomId);
      if (existing) {
        if (existing.closed) return rejectUpgrade(socket, 410, 'Room Closed');
        if (!safeEqual(secret, existing.bridgeSecret)) return rejectUpgrade(socket, 403, 'Forbidden');
        if (epoch <= existing.bridgeEpoch) return rejectUpgrade(socket, 409, 'Stale Epoch');
      } else {
        if (rooms.size >= maxRooms) {
          return rejectUpgrade(socket, 503, 'Relay Capacity Reached');
        }
        if (roomsForIp(ip) >= maxRoomsPerIp) {
          return rejectUpgrade(socket, 429, 'Too Many Rooms For IP');
        }
      }

      hostWss.handleUpgrade(req, socket, head, (ws) => attachHost(ws, roomId, secret, epoch, ip));
      return;
    }

    const peerWsMatch = /^\/r\/([A-Za-z0-9_-]{8,64})\/ws$/.exec(url.pathname);
    if (peerWsMatch) {
      // Exact Origin match eliminates CSWSH completely.
      if (!originMatches(req, validatedHost)) return rejectUpgrade(socket, 403, 'Forbidden Origin');

      const roomId = peerWsMatch[1]!;
      const room = rooms.get(roomId);
      if (!room || room.closed || !room.registered) return rejectUpgrade(socket, 404, 'Room Not Found');

      const sid = parseCookies(singleHeader(req.headers.cookie))[GUEST_SESSION_COOKIE];
      if (!sid) return rejectUpgrade(socket, 401, 'Unauthorized');
      const peerId = room.sessions.get(sid);
      const peer = peerId ? room.peers.get(peerId) : undefined;
      if (!peer) return rejectUpgrade(socket, 401, 'Unauthorized');

      // Re-verify that the peer's invite is still active and not expired/revoked.
      if (!peerInviteStillValid(room, peer)) {
        room.peers.delete(peer.peerId);
        room.sessions.delete(peer.sid);
        return rejectUpgrade(socket, 403, 'Invite Revoked Or Expired');
      }

      if (!peer.ws) {
        if (admittedConnectedCount(room) >= maxParticipants) {
          return rejectUpgrade(socket, 429, 'Room Full');
        }
        if (room.mode === 'moderated' && waitingConnectedCount(room) >= maxParticipants) {
          return rejectUpgrade(socket, 429, 'Waiting Room Full');
        }
      }

      guestWss.handleUpgrade(req, socket, head, (ws) => attachPeer(ws, room, peer));
      return;
    }

    rejectUpgrade(socket, 404, 'Not Found');
  });

  const heartbeat = setInterval(() => {
    const now = Date.now();
    pruneTombstones(now);
    for (const room of rooms.values()) {
      pruneStalePeers(room, now);
      if (room.hostWs && room.hostWs.readyState === WebSocket.OPEN) {
        // NEVER terminate hostWs due to peer-induced bufferedAmount; only check liveness.
        if (!room.hostAlive) {
          room.hostWs.terminate();
        } else {
          room.hostAlive = false;
          try {
            room.hostWs.ping();
          } catch {
            room.hostWs.terminate();
          }
        }
      }
      for (const peer of room.peers.values()) {
        if (!peer.ws || peer.ws.readyState !== WebSocket.OPEN) continue;
        if (peer.ws.bufferedAmount > PEER_SLOW_CONSUMER_BYTES || !peer.alive) {
          peer.ws.terminate();
        } else {
          peer.alive = false;
          try {
            peer.ws.ping();
          } catch {
            peer.ws.terminate();
          }
        }
      }
    }
  }, heartbeatMs);
  heartbeat.unref?.();

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(requestedPort, bindHost, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort;

  return {
    server,
    host: bindHost,
    port: actualPort,
    roomCount: () => rooms.size,
    close: async () => {
      clearInterval(heartbeat);
      for (const room of [...rooms.values()]) {
        destroyRoom(room, 'relay_shutdown');
      }
      rooms.clear();
      await Promise.all([
        new Promise<void>((done) => hostWss.close(() => done())),
        new Promise<void>((done) => guestWss.close(() => done())),
      ]);
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

function isDirectInvocation(): boolean {
  if (!process.argv[1]) return false;
  try {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  const host = process.env.SPECBOARD_RELAY_HOST || DEFAULT_HOST;
  const portRaw = process.env.SPECBOARD_RELAY_PORT;
  const port = portRaw !== undefined && portRaw !== '' ? Number(portRaw) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`[specboard-relay] invalid SPECBOARD_RELAY_PORT '${portRaw}'`);
    process.exit(1);
  }
  const webRoot = process.env.SPECBOARD_RELAY_WEB_ROOT || undefined;
  const publicHost = process.env.SPECBOARD_RELAY_PUBLIC_HOST || undefined;
  const trustProxy = process.env.SPECBOARD_RELAY_TRUST_PROXY === '1';
  const authToken = process.env.SPECBOARD_RELAY_AUTH_TOKEN || undefined;
  const maxRoomsPerIp = parsePositiveIntEnv(process.env.SPECBOARD_RELAY_MAX_ROOMS_PER_IP, DEFAULT_MAX_ROOMS_PER_IP);

  startRelay({ host, port, webRoot, publicHost, trustProxy, authToken, maxRoomsPerIp })
    .then((relay) => {
      console.log(`[specboard-relay] listening on http://${relay.host}:${relay.port}`);
      const shutdown = () => {
        relay.close().finally(() => process.exit(0));
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error(`[specboard-relay] failed to start: ${(err as Error).message}`);
      process.exit(1);
    });
}
