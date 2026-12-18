// Outbound E2EE Relay bridge: maintains 1 outbound WSS connection per shared board to the stateless Relay.
// Uses direction-separated HKDF subkeys (h2g, g2h, presence), structured AAD with monotonic counters,
// Ed25519 Host signatures, and per-peer FIFO inbound decryption queues.
import WebSocket from 'ws';
import {
  buildAad,
  decryptPayload,
  encryptPayload,
  type EncryptedEnvelope,
  type HostKeypair,
  type RoomKeys,
} from '../shared/crypto.js';
import {
  ClientMsgSchema,
  PROTOCOL_VERSION,
  RoleSchema,
  type ClientMsg,
  type PresenceUpdate,
  type Role,
  type SecurityMode,
  type ServerMsg,
} from '../shared/protocol.js';
import {
  RELAY_GRACE_MS,
  type HostToRelayMsg,
  type RelayInviteRecord,
  type RelayPeerInfo,
  type RelayToHostMsg,
} from '../shared/relay-protocol.js';

const HOST_ONLY_TYPES = new Set<ClientMsg['t']>([
  'set_standby',
  'set_audio_mode',
  'set_security_mode',
  'grant_presenter',
  'inbox_action',
  'knock_action',
  'kick',
]);

const PEER_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const FATAL_CLOSE_CODES = new Set([4001, 4003, 4004, 4009, 4010, 4403, 4409, 4410, 4426]);
const FATAL_HTTP_STATUSES = new Set([403, 409, 410, 426]);

const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_PRESENCE_BUFFERED = 64 * 1024;
const HEARTBEAT_MS = 25_000;
const INITIAL_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 8_000;
const GRACE_EXPIRE_MS = RELAY_GRACE_MS + 10_000;

export type RelayStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface RelayBridgeConfig {
  roomId: string;
  roomKeys: RoomKeys;
  hostKeypair: HostKeypair;
  bridgeSecret: string;
  relayUrl: string;
  getInvites: () => RelayInviteRecord[];
  getMode: () => SecurityMode;
  nextEpoch: () => number;
}

export interface RelayBridgeCallbacks {
  onStatus: (state: RelayStatus) => void;
  onRosterSync?: (peers: RelayPeerInfo[]) => void;
  onPeerJoin: (peer: { peerId: string; role: Role; inviteId: string; name: string; epoch: number }) => void;
  onPeerMsg: (peerId: string, msg: ClientMsg) => void;
  onPeerPresence: (peerId: string, msg: Extract<ClientMsg, { t: 'presence' }>) => void;
  onPeerLeave: (peerId: string) => void;
  onError?: (message: string) => void;
  onFatalError?: (reason: string) => void;
}

interface CounterCursor {
  e: number;
  c: number;
}

function toWsBase(httpUrl: string): string {
  const clean = httpUrl.replace(/\/+$/, '');
  if (clean.startsWith('https://')) return `wss://${clean.slice('https://'.length)}`;
  if (clean.startsWith('http://')) return `ws://${clean.slice('http://'.length)}`;
  return clean;
}

function isValidPeerId(v: unknown): v is string {
  return typeof v === 'string' && PEER_ID_RE.test(v);
}

function isValidEnvelope(env: unknown): env is EncryptedEnvelope {
  if (!env || typeof env !== 'object') return false;
  const e = env as Record<string, unknown>;
  return typeof e.iv === 'string' && typeof e.ct === 'string';
}

function validCounterAndEpoch(env: EncryptedEnvelope): { e: number; c: number } | null {
  if (typeof env.c !== 'number' || !Number.isInteger(env.c) || env.c <= 0) return null;
  if (typeof env.e !== 'number' || !Number.isInteger(env.e) || env.e < 0) return null;
  return { e: env.e, c: env.c };
}

function isMonotonic(prev: CounterCursor | undefined, next: CounterCursor): boolean {
  if (!prev) return true;
  if (next.e < prev.e) return false;
  if (next.e === prev.e && next.c <= prev.c) return false;
  return true;
}

export class RelayBridge {
  private ws: WebSocket | null = null;
  private closed = false;
  private epoch = 1;
  private backoffMs = INITIAL_BACKOFF_MS;
  private reconnectTimer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;
  private alive = true;
  private hasEverConnected = false;
  private disconnectedSince?: number;
  /** Strictly monotonic across the entire room lifetime (never reset on WS reconnect). */
  private hostSendCounter = 0;
  /** FIFO promise queue so async AES-GCM encryptions + counters never reorder frames on the wire. */
  private sendChain: Promise<void> = Promise.resolve();
  /** Per-peer FIFO inbound decrypt chains so async WebCrypto never reorders messages from a peer. */
  private peerRecvChains = new Map<string, Promise<void>>();
  private peerMsgCounters = new Map<string, CounterCursor>();
  private peerPresenceCounters = new Map<string, CounterCursor>();

  constructor(private cfg: RelayBridgeConfig, private cb: RelayBridgeCallbacks) {}

  start(): void {
    if (this.closed || this.ws) return;
    this.connect(false);
  }

  private connect(isReconnect: boolean): void {
    if (this.closed) return;
    this.epoch = this.cfg.nextEpoch();
    this.cb.onStatus(isReconnect ? 'reconnecting' : 'connecting');

    const url = `${toWsBase(this.cfg.relayUrl)}/relay/host-tunnel`;
    const ws = new WebSocket(url, {
      maxPayload: MAX_PAYLOAD_BYTES,
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
      headers: {
        'x-specboard-room': this.cfg.roomId,
        'x-specboard-secret': this.cfg.bridgeSecret,
        'x-specboard-epoch': String(this.epoch),
        'x-specboard-pv': String(PROTOCOL_VERSION),
      },
    });
    this.ws = ws;
    this.alive = true;
    let settled = false;

    ws.on('open', () => {
      if (this.closed || this.ws !== ws) { ws.close(); return; }
      this.backoffMs = INITIAL_BACKOFF_MS;
      this.sendRaw({
        t: 'register',
        invites: this.cfg.getInvites(),
        mode: this.cfg.getMode(),
        hostPub: this.cfg.hostKeypair.pubB64,
      });
      this.startHeartbeat(ws);
    });

    ws.on('pong', () => {
      if (this.ws === ws) this.alive = true;
    });

    ws.on('message', (data, isBinary) => {
      if (isBinary || this.closed || this.ws !== ws) return;
      this.handleRelayFrame(data.toString());
    });

    ws.on('unexpected-response', (_req, res) => {
      res.resume();
      if (settled) return;
      settled = true;
      this.stopHeartbeat();
      if (this.ws === ws) this.ws = null;
      try { ws.terminate(); } catch { /* ignore */ }
      if (this.closed) {
        this.cb.onStatus('disconnected');
        return;
      }
      const status = res.statusCode ?? 0;
      if (FATAL_HTTP_STATUSES.has(status)) {
        this.failFatal(`Relay rejected connection (HTTP ${status})`);
        return;
      }
      this.handleDisconnect();
    });

    ws.on('error', () => {
      // 'close' fires right after and schedules reconnect.
    });

    ws.on('close', (code, reasonBuf) => {
      if (settled) return;
      settled = true;
      this.stopHeartbeat();
      if (this.ws === ws) this.ws = null;
      if (this.closed) {
        this.cb.onStatus('disconnected');
        return;
      }
      if (FATAL_CLOSE_CODES.has(code)) {
        const reason = reasonBuf.toString('utf8').trim() || `Relay closed connection (${code})`;
        this.failFatal(reason);
        return;
      }
      this.handleDisconnect();
    });
  }

  private handleDisconnect(): void {
    const now = Date.now();
    if (this.disconnectedSince === undefined) this.disconnectedSince = now;
    if (this.hasEverConnected && now - this.disconnectedSince > GRACE_EXPIRE_MS) {
      this.failFatal('Relay grace window expired');
      return;
    }
    this.scheduleReconnect();
  }

  private failFatal(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
    this.stopHeartbeat();
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
    this.peerRecvChains.clear();
    this.peerMsgCounters.clear();
    this.peerPresenceCounters.clear();
    this.cb.onStatus('disconnected');
    this.cb.onFatalError?.(reason);
  }

  private startHeartbeat(ws: WebSocket): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      if (!this.alive) { ws.terminate(); return; }
      this.alive = false;
      try { ws.ping(); } catch { ws.terminate(); }
    }, HEARTBEAT_MS);
    this.heartbeatTimer.unref();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = undefined; }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    this.cb.onStatus('reconnecting');
    const jitter = 0.75 + Math.random() * 0.5;
    const delay = Math.max(100, Math.round(this.backoffMs * jitter));
    this.backoffMs = Math.min(MAX_BACKOFF_MS, this.backoffMs * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.closed) return;
      if (this.hasEverConnected && this.disconnectedSince !== undefined && Date.now() - this.disconnectedSince > GRACE_EXPIRE_MS) {
        this.failFatal('Relay grace window expired');
        return;
      }
      this.connect(true);
    }, delay);
    this.reconnectTimer.unref();
  }

  private enqueuePeerRecv(peerId: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.peerRecvChains.get(peerId) ?? Promise.resolve();
    const next = prev.then(fn).catch(() => { /* drop malformed/tampered frame */ });
    this.peerRecvChains.set(peerId, next);
    return next;
  }

  private handleRelayFrame(raw: string): void {
    let msg: RelayToHostMsg;
    try { msg = JSON.parse(raw) as RelayToHostMsg; } catch { return; }
    if (!msg || typeof msg.t !== 'string') return;

    switch (msg.t) {
      case 'registered': {
        this.hasEverConnected = true;
        this.disconnectedSince = undefined;
        this.backoffMs = INITIAL_BACKOFF_MS;
        this.cb.onStatus('connected');
        if (Array.isArray(msg.peers)) {
          const validPeers: RelayPeerInfo[] = [];
          for (const p of msg.peers) {
            if (!p || typeof p !== 'object' || !isValidPeerId(p.peerId)) continue;
            const parsedRole = RoleSchema.safeParse(p.role);
            if (!parsedRole.success || parsedRole.data === 'host') continue;
            validPeers.push({
              peerId: p.peerId,
              role: parsedRole.data,
              inviteId: typeof p.inviteId === 'string' ? p.inviteId : '',
              name: typeof p.name === 'string' ? p.name : 'Guest',
              admitted: Boolean(p.admitted),
              epoch: typeof p.epoch === 'number' && Number.isInteger(p.epoch) && p.epoch >= 0 ? p.epoch : 0,
            });
          }
          this.cb.onRosterSync?.(validPeers);
        }
        return;
      }
      case 'peer_join': {
        if (!isValidPeerId(msg.peerId)) return;
        const peerId = msg.peerId;
        const parsedRole = RoleSchema.safeParse(msg.role);
        // Never allow any remote peer to join as host.
        if (!parsedRole.success || parsedRole.data === 'host') {
          this.denyPeer(peerId, 'invalid role');
          return;
        }
        const role = parsedRole.data;
        const inviteId = typeof msg.inviteId === 'string' ? msg.inviteId : '';
        const name = typeof msg.name === 'string' ? msg.name : 'Guest';
        const epoch = typeof msg.epoch === 'number' && Number.isInteger(msg.epoch) && msg.epoch >= 0 ? msg.epoch : 0;
        // Serialize behind any queued peer_msg / peer_leave for the same peerId so reconnects never overtake leaves.
        this.enqueuePeerRecv(peerId, async () => {
          if (this.closed) return;
          this.cb.onPeerJoin({ peerId, role, inviteId, name, epoch });
        });
        return;
      }
      case 'peer_msg': {
        if (!isValidPeerId(msg.peerId) || !isValidEnvelope(msg.env)) return;
        const peerId = msg.peerId;
        const env = msg.env;
        this.enqueuePeerRecv(peerId, async () => {
          if (this.closed) return;
          const nextCursor = validCounterAndEpoch(env);
          if (!nextCursor) return;
          if (!isMonotonic(this.peerMsgCounters.get(peerId), nextCursor)) return;
          const aad = buildAad({
            roomId: this.cfg.roomId,
            dir: 'g2h',
            sender: peerId,
            recipient: 'host',
            counter: nextCursor.c,
            epoch: nextCursor.e,
          });
          let plain: unknown;
          try {
            plain = await decryptPayload(this.cfg.roomKeys.g2h, env, aad);
          } catch {
            return; // tampered, replayed, or wrong key: do NOT advance counter
          }
          this.peerMsgCounters.set(peerId, nextCursor);
          const parsed = ClientMsgSchema.safeParse(plain);
          if (!parsed.success) return;
          // Inbound bridge firewall: host-only commands are strictly dropped before reaching Hub.
          if (HOST_ONLY_TYPES.has(parsed.data.t)) return;
          this.cb.onPeerMsg(peerId, parsed.data);
        });
        return;
      }
      case 'peer_presence': {
        if (!isValidPeerId(msg.peerId) || !isValidEnvelope(msg.env)) return;
        const peerId = msg.peerId;
        const env = msg.env;
        this.enqueuePeerRecv(peerId, async () => {
          if (this.closed) return;
          const nextCursor = validCounterAndEpoch(env);
          if (!nextCursor) return;
          if (!isMonotonic(this.peerPresenceCounters.get(peerId), nextCursor)) return;
          const aad = buildAad({
            roomId: this.cfg.roomId,
            dir: 'presence',
            sender: peerId,
            recipient: 'all',
            counter: nextCursor.c,
            epoch: nextCursor.e,
          });
          let plain: unknown;
          try {
            plain = await decryptPayload(this.cfg.roomKeys.presence, env, aad);
          } catch {
            return;
          }
          this.peerPresenceCounters.set(peerId, nextCursor);
          const parsed = ClientMsgSchema.safeParse(plain);
          if (!parsed.success || parsed.data.t !== 'presence') return;
          this.cb.onPeerPresence(peerId, parsed.data);
        });
        return;
      }
      case 'peer_leave': {
        if (!isValidPeerId(msg.peerId)) return;
        const peerId = msg.peerId;
        // Queue behind pending async decrypts so a peer's final message before disconnect is never dropped.
        const chain = this.enqueuePeerRecv(peerId, async () => {
          if (this.closed) return;
          this.peerMsgCounters.delete(peerId);
          this.peerPresenceCounters.delete(peerId);
          if (this.peerRecvChains.get(peerId) === chain) {
            this.peerRecvChains.delete(peerId);
          }
          this.cb.onPeerLeave(peerId);
        });
        return;
      }
      case 'error': {
        if (typeof msg.message === 'string') this.cb.onError?.(msg.message);
        return;
      }
    }
  }

  private sendRaw(frame: HostToRelayMsg): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(frame));
    }
  }

  private enqueue(fn: () => Promise<void>): void {
    this.sendChain = this.sendChain.then(fn).catch(() => { /* connection may have closed mid-encrypt */ });
  }

  sendToPeer(peerId: string, msg: ServerMsg): void {
    this.enqueue(async () => {
      if (this.closed || this.ws?.readyState !== WebSocket.OPEN) return;
      const c = ++this.hostSendCounter;
      const aad = buildAad({
        roomId: this.cfg.roomId,
        dir: 'h2g',
        sender: 'host',
        recipient: peerId,
        counter: c,
        epoch: 0,
      });
      const env = await encryptPayload(this.cfg.roomKeys.h2g, msg, aad, {
        counter: c,
        epoch: 0,
        signKey: this.cfg.hostKeypair.privateKey,
      });
      if (this.closed || this.ws?.readyState !== WebSocket.OPEN) return;
      this.sendRaw({ t: 'to_peer', peerId, env });
    });
  }

  broadcast(msg: ServerMsg, excludePeerId?: string): void {
    this.enqueue(async () => {
      if (this.closed || this.ws?.readyState !== WebSocket.OPEN) return;
      const c = ++this.hostSendCounter;
      const aad = buildAad({
        roomId: this.cfg.roomId,
        dir: 'h2g',
        sender: 'host',
        recipient: 'all',
        counter: c,
        epoch: 0,
      });
      const env = await encryptPayload(this.cfg.roomKeys.h2g, msg, aad, {
        counter: c,
        epoch: 0,
        signKey: this.cfg.hostKeypair.privateKey,
      });
      if (this.closed || this.ws?.readyState !== WebSocket.OPEN) return;
      this.sendRaw({ t: 'broadcast', env, ...(excludePeerId ? { excludePeerId } : {}) });
    });
  }

  /** Ephemeral presence from local clients: drops under backpressure while preserving strict h2g counter order. */
  broadcastPresence(update: PresenceUpdate, excludePeerId?: string): void {
    if (this.closed || this.ws?.readyState !== WebSocket.OPEN) return;
    if (this.ws.bufferedAmount > MAX_PRESENCE_BUFFERED) return;
    this.enqueue(async () => {
      if (this.closed || this.ws?.readyState !== WebSocket.OPEN) return;
      if (this.ws.bufferedAmount > MAX_PRESENCE_BUFFERED) return;
      const c = ++this.hostSendCounter;
      const aad = buildAad({
        roomId: this.cfg.roomId,
        dir: 'h2g',
        sender: 'host',
        recipient: 'all',
        counter: c,
        epoch: 0,
      });
      const env = await encryptPayload(
        this.cfg.roomKeys.h2g,
        { t: 'presence', update } satisfies ServerMsg,
        aad,
        { counter: c, epoch: 0, signKey: this.cfg.hostKeypair.privateKey },
      );
      if (this.closed || this.ws?.readyState !== WebSocket.OPEN) return;
      if (this.ws.bufferedAmount > MAX_PRESENCE_BUFFERED) return;
      this.sendRaw({ t: 'broadcast', env, ...(excludePeerId ? { excludePeerId } : {}) });
    });
  }

  admitPeer(peerId: string, role: Role): void {
    const safeRole: Role = role === 'host' ? 'commenter' : role;
    this.enqueue(async () => {
      this.sendRaw({ t: 'admit_peer', peerId, role: safeRole });
    });
  }

  denyPeer(peerId: string, reason?: string): void {
    this.enqueue(async () => {
      this.sendRaw({ t: 'deny_peer', peerId, ...(reason ? { reason } : {}) });
    });
  }

  kickPeer(peerId: string, reason?: string): void {
    this.enqueue(async () => {
      this.sendRaw({ t: 'kick_peer', peerId, ...(reason ? { reason } : {}) });
    });
  }

  kickInvite(inviteId: string, reason?: string): void {
    this.enqueue(async () => {
      this.sendRaw({ t: 'kick_invite', inviteId, ...(reason ? { reason } : {}) });
    });
  }

  syncInvites(invites: RelayInviteRecord[], mode: SecurityMode): void {
    this.enqueue(async () => {
      this.sendRaw({ t: 'update_invites', invites, mode });
    });
  }

  close(notifyRelay = true): void {
    if (this.closed) return;
    this.closed = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
    this.stopHeartbeat();
    this.peerRecvChains.clear();
    this.peerMsgCounters.clear();
    this.peerPresenceCounters.clear();
    if (this.ws) {
      if (notifyRelay && this.ws.readyState === WebSocket.OPEN) {
        try { this.ws.send(JSON.stringify({ t: 'close_room' } satisfies HostToRelayMsg)); } catch { /* ignore */ }
      }
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
    this.cb.onStatus('disconnected');
  }
}
