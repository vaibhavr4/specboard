// WebSocket hub: pushes board state to local browsers & remote E2EE Relay peers, enforces RBAC/moderation,
// manages per-user tab hushing, presenter baton, ephemeral presence, canonical host-only snapshots, and agent status.
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { diffBoard, type BoardPatch } from '../shared/patch.js';
import {
  ClientMsgSchema,
  Id,
  LIMITS,
  type ActorRef,
  type AgentStatus,
  type Board,
  type ClientMsg,
  type Cue,
  type Participant,
  type ParticipantActivity,
  type PendingInboxItem,
  type Playback,
  type PresenceUpdate,
  type Role,
  type ServerMsg,
  type StageBeat,
  type TrustTier,
  type UserEvent,
} from '../shared/protocol.js';
import type { RelayPeerInfo } from '../shared/relay-protocol.js';
import { planEdits, type EditPlan } from './edits.js';
import type { EventQueue, PushResult } from './events.js';
import { OpError } from './model.js';
import { RelayBridge } from './relay.js';
import { HOST_COLOR, peerUserId, type GuestRole, type RoomManager } from './room.js';
import { isRemoteActor, sanitizeText, sanitizeTextWithCount, uniqueDisplayName } from './sanitize.js';
import { isPngBuffer } from './security.js';
import type { BoardStore } from './store.js';

const MAX_CLIENTS = 64;
const MAX_CLIENTS_PER_BOARD = 16;
const MAX_LOCAL_TABS_PER_GUEST = 3;
const HEARTBEAT_MS = 30_000;
const MAX_PRESENCE_BUFFERED = 64 * 1024;
const MAX_CACHED_REQ_IDS = 200;
const REQ_CACHE_TTL_MS = 5 * 60_000;
const RESYNC_THROTTLE_MS = 1_500;
const PENDING_AUTOPLAY_TTL_MS = 60_000;
const FORCE_TERMINATE_MS = 150;

const ROLE_RANK: Record<Role, number> = { viewer: 1, commenter: 2, editor: 3, host: 4 };

function clampGuestRole(requested: Role, maxRole: GuestRole): GuestRole {
  if (requested === 'host') return maxRole;
  return ROLE_RANK[requested] <= ROLE_RANK[maxRole] ? requested : maxRole;
}

function sameStringArray(a?: string[], b?: string[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export const HOST_ACTOR: ActorRef = {
  id: 'host',
  name: 'Host',
  role: 'host',
  trustTier: 'trusted_host',
  color: HOST_COLOR,
};

export interface ClientAuth {
  userId: string;
  actor: ActorRef;
  hostSid?: string;
  guestSid?: string;
  admitted?: boolean;
  isMaster?: boolean;
}

export type SnapshotResolveResult = 'ok' | 'not_found' | 'forbidden' | 'invalid_png';

interface Client {
  id: string;
  userId: string;
  actor: ActorRef;
  board: string;
  source: 'local' | 'relay';
  peerId?: string;
  ws?: WebSocket;
  hostSid?: string;
  guestSid?: string;
  isMaster?: boolean;
  alive: boolean;
  tokens: number;
  refilled: number;
  presenceTokens: number;
  presenceRefilled: number;
  lastResyncAt?: number;
  order: number;
  rank: number;
  hushed: number;
  visible: boolean;
  activity?: ParticipantActivity;
}

interface PendingSnapshot {
  resolve: (png: Buffer) => void;
  reject: (err: Error) => void;
  shared: boolean;
  expectedHostSid?: string;
  cleanup: () => void;
}

interface CachedSendResult {
  refs: string[];
  summary: string;
  queued?: boolean;
  expiresAt: number;
}

/** Who presents among a user's tabs: last acted in > visible > newest. */
const outranks = (a: Client, b: Client): boolean =>
  a.rank !== b.rank ? a.rank > b.rank : a.visible !== b.visible ? a.visible : a.order > b.order;

/** Cues that produce sound or advance the script: only the presenter's active tab runs them. */
const audible = (c: Cue): boolean => c.cue === 'play' || c.cue === 'goto';

const isTrustedHost = (c: Client): boolean => c.actor.role === 'host' && c.actor.trustTier === 'trusted_host';

const isAuthTrustedHost = (auth: ClientAuth): boolean => auth.actor.role === 'host' && auth.actor.trustTier === 'trusted_host';

const isClientOpen = (c: Client): boolean => c.source === 'relay' || c.ws?.readyState === WebSocket.OPEN;

function filterBoardForGuest(board: Board, minLogId: number): Board {
  if (minLogId <= 1) return board;
  return { ...board, log: board.log.filter((l) => l.id >= minLogId) };
}

function filterPatchForGuest(patch: BoardPatch, minLogId: number): BoardPatch {
  if (!patch.log || minLogId <= 1) return patch;
  if ('all' in patch.log) {
    return { ...patch, log: { all: patch.log.all.filter((l) => l.id >= minLogId) } };
  }
  return {
    ...patch,
    log: {
      from: Math.max(patch.log.from, minLogId),
      add: patch.log.add.filter((l) => l.id >= minLogId),
    },
  };
}

export class Hub {
  private wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  private clients = new Set<Client>();
  /** Local guest tabs waiting for Host admission in moderated rooms. */
  private waitingLocal = new Set<Client>();
  private bridges = new Map<string, RelayBridge>();
  private snapshots = new Map<string, PendingSnapshot>();
  private seq = 0;
  private closing = false;
  private heartbeat: NodeJS.Timeout;
  /** Per board: the board as pages last received it (a copy: the store may swap references), and that message's number. */
  private sent = new Map<string, { board: Board; seq: number }>();
  private agentStatuses = new Map<string, AgentStatus>();
  private stageBeats = new Map<string, StageBeat>();
  private pendingAutoplay = new Map<string, number>();
  private requestCache = new Map<string, Map<string, CachedSendResult>>();

  constructor(
    private store: BoardStore,
    private onUserEvent: (board: string, ev: UserEvent, opts?: { wake?: boolean }) => PushResult | void,
    private rooms?: RoomManager,
    private events?: EventQueue,
  ) {
    store.on('change', (id: string, board: Board, playback: Playback, reset: boolean) => this.changed(id, board, playback, reset));
    this.heartbeat = setInterval(() => this.pingLocals(), HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  private pingLocals(): void {
    for (const c of [...this.clients]) {
      if (c.source !== 'local' || !c.ws) continue;
      if (!this.isClientSessionValid(c)) {
        this.forceCloseLocal(c, 'Session expired or revoked');
        continue;
      }
      if (c.ws.readyState !== WebSocket.OPEN) continue;
      if (!c.alive) { c.ws.terminate(); continue; }
      c.alive = false;
      try { c.ws.ping(); } catch { c.ws.terminate(); }
    }
    for (const c of [...this.waitingLocal]) {
      if (!c.ws) { this.waitingLocal.delete(c); continue; }
      if (!this.rooms?.isShared(c.board) || !this.rooms.isLocalSessionValid(c.board, c.guestSid)) {
        this.forceCloseWaiting(c, 'Session expired or revoked');
        continue;
      }
      if (c.ws.readyState !== WebSocket.OPEN) continue;
      if (!c.alive) { c.ws.terminate(); continue; }
      c.alive = false;
      try { c.ws.ping(); } catch { c.ws.terminate(); }
    }
  }

  private isClientSessionValid(c: Client): boolean {
    if (!this.clients.has(c)) return false;
    if (this.rooms?.isRevoked(c.board, c.userId)) return false;
    if (c.source === 'local' && !isTrustedHost(c)) {
      if (!this.rooms || !this.rooms.isShared(c.board) || !this.rooms.isLocalSessionValid(c.board, c.guestSid)) {
        return false;
      }
    }
    return true;
  }

  private forceCloseLocal(c: Client, reason: string, code = 4003): void {
    const ws = c.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ t: 'kicked', reason } satisfies ServerMsg)); } catch { /* ignore */ }
    }
    this.detach(c);
    if (ws) {
      try { ws.close(code, reason.slice(0, 120)); } catch { /* ignore */ }
      setTimeout(() => { try { ws.terminate(); } catch { /* ignore */ } }, FORCE_TERMINATE_MS).unref();
    }
  }

  private forceCloseWaiting(c: Client, reason: string, code = 4003): void {
    const ws = c.ws;
    this.waitingLocal.delete(c);
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ t: 'kicked', reason } satisfies ServerMsg)); } catch { /* ignore */ }
    }
    if (ws) {
      try { ws.close(code, reason.slice(0, 120)); } catch { /* ignore */ }
      setTimeout(() => { try { ws.terminate(); } catch { /* ignore */ } }, FORCE_TERMINATE_MS).unref();
    }
    if (!this.hasWaitingLocalForUser(c.board, c.userId)) {
      if (this.rooms?.removeKnockByPeer(c.board, c.userId)) {
        this.broadcastInbox(c.board);
        this.broadcastRoom(c.board);
      }
    }
  }

  private hasWaitingLocalForUser(board: string, userId: string): boolean {
    for (const c of this.waitingLocal) {
      if (c.board === board && c.userId === userId) return true;
    }
    return false;
  }

  private localHostViewers(board: string): number {
    let n = 0;
    for (const c of this.clients) {
      if (c.board === board && c.source === 'local' && isTrustedHost(c) && c.ws?.readyState === WebSocket.OPEN) n++;
    }
    return n;
  }

  private localGuestViewers(board: string): number {
    let n = 0;
    for (const c of this.clients) {
      if (c.board === board && c.source === 'local' && !isTrustedHost(c) && c.ws?.readyState === WebSocket.OPEN) n++;
    }
    for (const c of this.waitingLocal) {
      if (c.board === board && c.ws?.readyState === WebSocket.OPEN) n++;
    }
    return n;
  }

  private localTabsForUser(board: string, userId: string): number {
    let n = 0;
    for (const c of this.clients) {
      if (c.board === board && c.source === 'local' && c.userId === userId && c.ws?.readyState === WebSocket.OPEN) n++;
    }
    for (const c of this.waitingLocal) {
      if (c.board === board && c.userId === userId && c.ws?.readyState === WebSocket.OPEN) n++;
    }
    return n;
  }

  private totalHostClients(): number {
    let n = 0;
    for (const c of this.clients) if (isTrustedHost(c)) n++;
    return n;
  }

  /** Called by the HTTP server after Host/Origin/auth checks. `auth` is strictly required (never defaults to host). */
  upgrade(
    req: IncomingMessage,
    socket: import('node:stream').Duplex,
    head: Buffer,
    boardId: string,
    auth: ClientAuth,
  ): void {
    const parsed = Id.safeParse(boardId);
    if (!parsed.success || !auth || !auth.userId || !auth.actor) {
      socket.destroy();
      return;
    }
    const board = parsed.data;
    if (this.rooms?.isRevoked(board, auth.userId)) {
      socket.destroy();
      return;
    }

    const host = isAuthTrustedHost(auth);
    if (host) {
      // Host connections are exempt from the non-host guest cap so guests can never lock Host out of their own board,
      // while still bounding runaway Host tab loops at MAX_CLIENTS_PER_BOARD per board.
      if (this.totalHostClients() >= MAX_CLIENTS || this.localHostViewers(board) >= MAX_CLIENTS_PER_BOARD) {
        socket.destroy();
        return;
      }
    } else {
      if (
        this.clients.size + this.waitingLocal.size >= MAX_CLIENTS ||
        this.localGuestViewers(board) >= MAX_CLIENTS_PER_BOARD ||
        this.localTabsForUser(board, auth.userId) >= MAX_LOCAL_TABS_PER_GUEST
      ) {
        socket.destroy();
        return;
      }
      if (!this.distinctUserIds(board).has(auth.userId) && this.distinctUserIds(board).size >= LIMITS.maxParticipants) {
        socket.destroy();
        return;
      }
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => this.attachLocal(ws, board, auth));
  }

  private wireLocalMessageHandler(ws: WebSocket, client: Client): void {
    ws.on('pong', () => { client.alive = true; });
    ws.on('close', () => {
      if (this.waitingLocal.has(client)) {
        this.waitingLocal.delete(client);
        if (!this.hasWaitingLocalForUser(client.board, client.userId)) {
          if (this.rooms?.removeKnockByPeer(client.board, client.userId)) {
            this.broadcastInbox(client.board);
            this.broadcastRoom(client.board);
          }
        }
        return;
      }
      this.detach(client);
    });
    ws.on('error', () => {
      if (this.waitingLocal.has(client)) {
        this.waitingLocal.delete(client);
        return;
      }
      this.detach(client);
    });
    ws.on('message', (data, isBinary) => {
      try {
        if (isBinary) return;
        // Waiting-room local guests may not send any commands until admitted.
        if (this.waitingLocal.has(client)) {
          if (!this.rooms?.isShared(client.board) || !this.rooms.isLocalSessionValid(client.board, client.guestSid)) {
            this.forceCloseWaiting(client, 'Session expired or revoked');
          }
          return;
        }
        let msg: ClientMsg;
        try {
          msg = ClientMsgSchema.parse(JSON.parse(data.toString()));
        } catch {
          this.send(client, { t: 'error', message: 'Invalid message' });
          return;
        }
        if (msg.t === 'presence') {
          if (!this.allowPresence(client)) return;
        } else if (!this.allow(client)) {
          return;
        }
        this.handle(client, msg);
      } catch {
        this.send(client, { t: 'error', message: 'Invalid message' });
      }
    });
  }

  private attachLocal(ws: WebSocket, board: string, auth: ClientAuth): void {
    const now = Date.now();
    const client: Client = {
      id: randomUUID(),
      userId: auth.userId,
      actor: auth.actor,
      board,
      source: 'local',
      ws,
      hostSid: auth.hostSid,
      guestSid: auth.guestSid,
      isMaster: auth.isMaster,
      alive: true,
      tokens: 60,
      refilled: now,
      presenceTokens: 40,
      presenceRefilled: now,
      order: ++this.seq,
      rank: 0,
      hushed: 0,
      visible: true,
    };

    this.wireLocalMessageHandler(ws, client);

    const host = isTrustedHost(client);
    const room = this.rooms?.get(board);
    // Moderated-room waiting room for local guests (mirrors Relay waiting room).
    if (!host && room && auth.admitted === false) {
      const sess = this.rooms?.getLocalSessionBySid(board, auth.guestSid);
      this.waitingLocal.add(client);
      const knock = this.rooms!.addKnock(board, client.userId, client.actor.name, client.actor.role, {
        source: 'local',
        inviteId: sess?.inviteId,
      });
      if (!knock) {
        this.forceCloseWaiting(client, 'Waiting room is full');
        return;
      }
      this.send(client, { t: 'error', code: 'waiting_room', message: 'Waiting for Host approval...' });
      this.broadcastInbox(board);
      this.broadcastRoom(board);
      return;
    }

    this.clients.add(client);
    // Send welcome BEFORE state so the page knows its role/room before adopting playback.
    this.sendWelcome(client);
    this.sendState(client, true);
    this.maybeFirePendingAutoplay(client);
    if (this.isMultiUser(board)) this.broadcastRoom(board);
  }

  private attachRemotePeer(
    board: string,
    peerId: string,
    rawName: string,
    role: Role,
    trustTier: TrustTier,
  ): Client | undefined {
    const safeRole: Role = role === 'host' ? 'commenter' : role;
    const safeTier: TrustTier = trustTier === 'trusted_host' ? 'untrusted_guest' : trustTier;
    const userId = peerUserId(peerId);
    const prev = this.findRelayPeer(board, peerId);
    if (!prev && !this.distinctUserIds(board).has(userId) && this.distinctUserIds(board).size >= LIMITS.maxParticipants) {
      this.bridges.get(board)?.denyPeer(peerId, 'Room is full');
      return undefined;
    }
    const existingNames = this.participantNames(board, prev?.userId);
    if (prev) this.clients.delete(prev);
    const name = uniqueDisplayName(rawName, existingNames, 'Guest');
    const actor: ActorRef = {
      id: userId,
      name,
      role: safeRole,
      trustTier: safeTier,
      color: this.rooms?.colorFor(userId) ?? '#2563eb',
    };
    const now = Date.now();
    const client: Client = {
      id: randomUUID(),
      userId,
      actor,
      board,
      source: 'relay',
      peerId,
      alive: true,
      tokens: 60,
      refilled: now,
      presenceTokens: 40,
      presenceRefilled: now,
      order: ++this.seq,
      rank: 0,
      hushed: 0,
      visible: true,
    };
    this.clients.add(client);
    // Send welcome BEFORE state.
    this.sendWelcome(client);
    this.sendState(client, true);
    this.broadcastRoom(board);
    return client;
  }

  hasBridge(board: string): boolean {
    return this.bridges.has(board);
  }

  /** Attach an outbound E2EE Relay bridge for a shared board. */
  attachBridge(board: string, relayUrl: string): RelayBridge {
    this.detachBridge(board, false);
    const room = this.rooms?.get(board);
    if (!room) throw new Error(`board '${board}' is not shared`);
    const bridge = new RelayBridge(
      {
        roomId: room.roomId,
        roomKeys: room.roomKeys,
        hostKeypair: room.hostKeypair,
        bridgeSecret: room.bridgeSecret,
        relayUrl,
        getInvites: () => this.rooms?.relayInvites(board) ?? [],
        getMode: () => this.rooms?.get(board)?.mode ?? 'team',
        nextEpoch: () => this.rooms?.nextBridgeEpoch(board) ?? 1,
      },
      {
        onStatus: (state) => {
          this.rooms?.setRelayState(board, state);
          this.broadcastRoom(board);
        },
        onRosterSync: (peers) => {
          this.reconcileRelayPeers(board, peers);
        },
        onPeerJoin: ({ peerId, role, inviteId, name }) => {
          const r = this.rooms?.get(board);
          if (!r) { bridge.denyPeer(peerId, 'Room is no longer shared'); return; }
          if (role === 'host') { bridge.denyPeer(peerId, 'Invalid role'); return; }
          const userId = peerUserId(peerId);
          if (r.revokedUsers.has(userId)) { bridge.kickPeer(peerId, 'Access revoked'); return; }

          const existing = this.findRelayPeer(board, peerId);
          if (existing && r.mode !== 'moderated') {
            // Reconnecting peer already validated on this Host session.
            bridge.admitPeer(peerId, existing.actor.role);
            this.attachRemotePeer(board, peerId, existing.actor.name, existing.actor.role, existing.actor.trustTier);
            return;
          }

          // Strictly validate inviteId against Host's authoritative invite table,
          // falling back to this peer's own prior binding so single-use invite guests can reconnect cleanly.
          const invite = this.rooms!.getValidInvite(board, inviteId);
          const known = !invite ? this.rooms!.getPeerInviteMeta(board, userId) : undefined;
          const validKnown = known && known.inviteId === inviteId && known.expiresAt > Date.now() ? known : undefined;
          if (!invite && !validKnown) {
            bridge.kickPeer(peerId, 'Invite revoked or expired');
            return;
          }
          const boundInviteId = invite ? invite.id : validKnown!.inviteId;
          const safeRole = clampGuestRole(role, invite ? invite.role : validKnown!.role);

          if (!this.distinctUserIds(board).has(userId) && this.distinctUserIds(board).size >= LIMITS.maxParticipants) {
            bridge.denyPeer(peerId, 'Room is full');
            return;
          }

          if (invite) {
            this.rooms!.trackPeerInvite(board, userId, invite.id, invite.role, invite.expiresAt);
            if (invite.singleUse) {
              this.rooms!.markInviteUsed(board, invite.id);
              this.syncBridgeInvites(board);
            }
          }

          if (r.mode === 'moderated') {
            const knock = this.rooms!.addKnock(board, peerId, name, safeRole, { source: 'relay', inviteId: boundInviteId });
            if (!knock) { bridge.denyPeer(peerId, 'Waiting room is full'); return; }
            this.broadcastInbox(board);
            this.broadcastRoom(board);
            return;
          }
          bridge.admitPeer(peerId, safeRole);
          this.attachRemotePeer(board, peerId, name, safeRole, 'teammate');
        },
        onPeerMsg: (peerId, msg) => {
          const client = this.findRelayPeer(board, peerId);
          if (!client || !this.allow(client)) return;
          this.handle(client, msg);
        },
        onPeerPresence: (peerId, msg) => {
          const client = this.findRelayPeer(board, peerId);
          if (!client || !this.allowPresence(client)) return;
          this.handlePresence(client, msg);
        },
        onPeerLeave: (peerId) => {
          if (this.rooms?.removeKnockByPeer(board, peerId)) {
            this.broadcastInbox(board);
            this.broadcastRoom(board);
          }
          const client = this.findRelayPeer(board, peerId);
          if (client) this.detach(client);
        },
        onError: (message) => {
          console.error(`[specboard] relay error (${board}): ${message}`);
        },
        onFatalError: (reason) => {
          console.error(`[specboard] relay fatal (${board}): ${reason}`);
          if (this.bridges.get(board) === bridge) this.bridges.delete(board);
          this.rooms?.setRelayState(board, 'disconnected');
          for (const c of [...this.clients]) {
            if (c.board === board && c.source === 'relay') this.detach(c);
          }
          for (const c of this.clients) {
            if (c.board === board && c.source === 'local' && isTrustedHost(c)) {
              this.send(c, { t: 'error', code: 'relay_fatal', message: reason });
            }
          }
          this.broadcastRoom(board);
        },
      },
    );
    this.bridges.set(board, bridge);
    bridge.start();
    return bridge;
  }

  /** Reconcile local relay client roster with the Relay's authoritative peer list upon Host reconnect. */
  private reconcileRelayPeers(board: string, peers: RelayPeerInfo[]): void {
    const r = this.rooms?.get(board);
    const bridge = this.bridges.get(board);
    if (!r || !bridge) return;

    const peerMap = new Map<string, RelayPeerInfo>();
    for (const p of peers) peerMap.set(p.peerId, p);

    // 1. Detach local relay clients that are no longer present (or no longer admitted) on the Relay.
    for (const c of [...this.clients]) {
      if (c.board !== board || c.source !== 'relay' || !c.peerId) continue;
      const remote = peerMap.get(c.peerId);
      if (!remote || !remote.admitted || r.revokedUsers.has(c.userId)) {
        this.detach(c);
      }
    }

    // 2. Remove stale relay knocks for peers no longer on the Relay or already admitted.
    for (const k of this.rooms!.getRawKnocks(board)) {
      if (k.source !== 'relay') continue;
      const remote = peerMap.get(k.peerId);
      if (!remote || remote.admitted) {
        this.rooms!.removeKnockByPeer(board, k.peerId);
      }
    }

    // 3. Re-sync or attach each peer reported by the Relay.
    for (const p of peers) {
      const userId = peerUserId(p.peerId);
      if (r.revokedUsers.has(userId)) {
        bridge.kickPeer(p.peerId, 'Access revoked');
        continue;
      }
      const existing = this.findRelayPeer(board, p.peerId);
      if (p.admitted) {
        if (existing) {
          this.send(existing, { t: 'host_reconnected', resyncRequired: true });
          this.sendWelcome(existing);
          this.sendState(existing, true);
        } else {
          const invite = this.rooms!.getValidInvite(board, p.inviteId);
          const known = !invite ? this.rooms!.getPeerInviteMeta(board, userId) : undefined;
          const validKnown = known && known.inviteId === p.inviteId && known.expiresAt > Date.now() ? known : undefined;
          if (!invite && !validKnown) {
            bridge.kickPeer(p.peerId, 'Invite revoked or expired');
            continue;
          }
          const safeRole: GuestRole = clampGuestRole(p.role === 'host' ? 'commenter' : p.role, invite ? invite.role : validKnown!.role);
          if (invite) this.rooms!.trackPeerInvite(board, userId, invite.id, invite.role, invite.expiresAt);
          bridge.sendToPeer(p.peerId, { t: 'host_reconnected', resyncRequired: true });
          this.attachRemotePeer(
            board,
            p.peerId,
            p.name,
            safeRole,
            r.mode === 'team' ? 'teammate' : 'untrusted_guest',
          );
        }
      } else {
        const invite = this.rooms!.getValidInvite(board, p.inviteId);
        const known = !invite ? this.rooms!.getPeerInviteMeta(board, userId) : undefined;
        const validKnown = known && known.inviteId === p.inviteId && known.expiresAt > Date.now() ? known : undefined;
        if (!invite && !validKnown) {
          bridge.denyPeer(p.peerId, 'Invite revoked or expired');
          continue;
        }
        const safeRole: GuestRole = clampGuestRole(p.role === 'host' ? 'commenter' : p.role, invite ? invite.role : validKnown!.role);
        if (r.mode === 'moderated') {
          this.rooms!.addKnock(board, p.peerId, p.name, safeRole, { source: 'relay', inviteId: p.inviteId });
        } else {
          if (invite) this.rooms!.trackPeerInvite(board, userId, invite.id, invite.role, invite.expiresAt);
          bridge.admitPeer(p.peerId, safeRole);
          this.attachRemotePeer(board, p.peerId, p.name, safeRole, 'teammate');
        }
      }
    }

    this.broadcastInbox(board);
    this.broadcastRoom(board);
  }

  detachBridge(board: string, notifyRelay = true): void {
    const existing = this.bridges.get(board);
    if (existing) {
      this.bridges.delete(board);
      existing.close(notifyRelay);
    }
    let removedAny = false;
    for (const c of [...this.clients]) {
      if (c.board === board && c.source === 'relay') {
        this.detach(c);
        removedAny = true;
      }
    }
    if (removedAny) this.broadcastRoom(board);
  }

  syncBridgeInvites(board: string): void {
    const bridge = this.bridges.get(board);
    const room = this.rooms?.get(board);
    if (!bridge || !room) return;
    bridge.syncInvites(this.rooms!.relayInvites(board), room.mode);
  }

  kickBridgeInvite(board: string, inviteId: string, reason = 'Invite revoked'): void {
    this.bridges.get(board)?.kickInvite(inviteId, reason);
  }

  /** Disconnect all non-host clients (and waiting-room guests) on a board (used on unshare). */
  disconnectNonHost(board: string, reason = 'Room sharing ended'): void {
    for (const c of [...this.waitingLocal]) {
      if (c.board === board) this.forceCloseWaiting(c, reason);
    }
    for (const c of [...this.clients]) {
      if (c.board !== board || isTrustedHost(c)) continue;
      if (c.source === 'relay' && c.peerId) {
        this.bridges.get(board)?.kickPeer(c.peerId, reason);
        this.detach(c);
      } else if (c.source === 'local') {
        this.forceCloseLocal(c, reason);
      }
    }
  }

  /** Disconnect specific userIds (used when an invite is revoked). */
  disconnectUsers(board: string, userIds: string[], reason = 'Invite revoked'): number {
    if (!userIds.length) return 0;
    const targetSet = new Set(userIds.filter((id) => id !== 'host'));
    if (!targetSet.size) return 0;
    let count = 0;

    for (const uid of targetSet) {
      this.events?.dropActor(board, uid);
    }
    for (const c of [...this.waitingLocal]) {
      if (c.board === board && targetSet.has(c.userId)) {
        this.forceCloseWaiting(c, reason);
        count++;
      }
    }
    const kickedRelayPeers = new Set<string>();
    for (const c of [...this.clients]) {
      if (c.board !== board || !targetSet.has(c.userId)) continue;
      count++;
      if (c.source === 'relay' && c.peerId) {
        kickedRelayPeers.add(c.userId);
        this.bridges.get(board)?.kickPeer(c.peerId, reason);
        this.detach(c);
      } else if (c.source === 'local') {
        this.forceCloseLocal(c, reason);
      }
    }
    // Also send kick_peer for any relay userId not currently attached (orphan/reconnecting peer).
    const bridge = this.bridges.get(board);
    if (bridge) {
      for (const uid of targetSet) {
        if (!kickedRelayPeers.has(uid) && uid.startsWith('p_')) {
          bridge.kickPeer(uid, reason);
        }
      }
    }

    this.broadcastInbox(board);
    this.broadcastRoom(board);
    return count;
  }

  /**
   * Revoke and disconnect a specific non-host user, purging their buffered events and pending inbox items.
   * By default leaves other guests on a shared invite connected; pass `{ revokeInvite: true }` to revoke
   * the invite and disconnect every local and relay session minted from it.
   */
  kickUser(board: string, userId: string, reason = 'Removed by Host', opts?: { revokeInvite?: boolean }): boolean {
    if (userId === 'host') return false;
    const { revokedInviteId, revokedUserIds } = this.rooms?.kickUser(board, userId, opts) ?? { revokedUserIds: [userId] };
    const targetIds = new Set<string>([userId, ...revokedUserIds]);
    for (const uid of targetIds) this.events?.dropActor(board, uid);

    let kicked = false;
    const kickedRelayPeers = new Set<string>();
    for (const c of [...this.waitingLocal]) {
      if (c.board === board && targetIds.has(c.userId)) {
        kicked = true;
        this.forceCloseWaiting(c, reason);
      }
    }
    for (const c of [...this.clients]) {
      if (c.board !== board || !targetIds.has(c.userId)) continue;
      kicked = true;
      if (c.source === 'relay' && c.peerId) {
        kickedRelayPeers.add(c.peerId);
        this.bridges.get(board)?.kickPeer(c.peerId, reason);
        this.detach(c);
      } else if (c.source === 'local') {
        this.forceCloseLocal(c, reason);
      }
    }

    const bridge = this.bridges.get(board);
    if (bridge) {
      // Fix orphan kick: always notify Relay for any target peer without a local Hub Client entry.
      if (!kickedRelayPeers.has(userId)) {
        bridge.kickPeer(userId, reason);
      }
      if (revokedInviteId) {
        bridge.kickInvite(revokedInviteId, reason);
        this.syncBridgeInvites(board);
      }
    }

    this.broadcastInbox(board);
    this.broadcastRoom(board);
    return kicked;
  }

  /** Grant presenter baton to `'host'` or a connected `'editor'`, hushing the previous presenter's tabs. */
  grantPresenter(board: string, userId: string): { ok: boolean; error?: string } {
    if (userId !== 'host') {
      const target = [...this.clients].find(
        (o) => o.board === board && o.userId === userId && o.actor.role === 'editor' && isClientOpen(o),
      );
      if (!target) {
        return { ok: false, error: 'Presenter must be Host or a connected Editor' };
      }
    }
    const prevPresenter = this.presenterId(board);
    if (prevPresenter !== userId) {
      const epoch = ++this.seq;
      for (const o of this.clients) {
        if (o.board === board && o.userId === prevPresenter && isClientOpen(o)) {
          o.hushed = epoch;
          this.send(o, { t: 'hush', epoch });
        }
      }
      this.rooms?.setPresenter(board, userId);
      this.broadcastRoom(board);
    }
    return { ok: true };
  }

  /** Prune per-board transient state when unshared or empty. */
  cleanupBoard(board: string): void {
    this.requestCache.delete(board);
    this.pendingAutoplay.delete(board);
    if (!this.viewers(board)) {
      this.sent.delete(board);
      this.stageBeats.delete(board);
      this.agentStatuses.delete(board);
    } else if (!this.rooms?.isShared(board)) {
      this.stageBeats.delete(board);
      const cur = this.agentStatuses.get(board);
      if (cur?.state === 'standby') {
        this.setAgentStatus(board, { state: 'idle' });
      }
    }
  }

  private findRelayPeer(board: string, peerId: string): Client | undefined {
    for (const c of this.clients) {
      if (c.board === board && c.source === 'relay' && c.peerId === peerId) return c;
    }
    return undefined;
  }

  private presenterId(board: string): string {
    return this.rooms?.get(board)?.presenterId ?? 'host';
  }

  /** Strict presenter check: when shared, ONLY the current `presenterId` holds the baton (no host bypass). */
  private isPresenter(c: Client): boolean {
    const room = this.rooms?.get(c.board);
    if (!room) return isTrustedHost(c);
    return c.userId === (room.presenterId ?? 'host');
  }

  private distinctUserIds(board: string): Set<string> {
    const ids = new Set<string>();
    for (const c of this.clients) {
      if (c.board === board && isClientOpen(c)) ids.add(c.userId);
    }
    return ids;
  }

  connectedUserIds(board: string): Set<string> {
    const ids = this.distinctUserIds(board);
    for (const c of this.waitingLocal) {
      if (c.board === board && c.ws?.readyState === WebSocket.OPEN) ids.add(c.userId);
    }
    return ids;
  }

  participantNames(board: string, excludeUserId?: string): string[] {
    const names: string[] = [];
    const seen = new Set<string>();
    for (const c of this.clients) {
      if (c.board !== board || !isClientOpen(c)) continue;
      if (excludeUserId && c.userId === excludeUserId) continue;
      if (!seen.has(c.userId)) {
        seen.add(c.userId);
        names.push(c.actor.name);
      }
    }
    return names;
  }

  isMultiUser(board: string): boolean {
    return (this.rooms?.isShared(board) ?? false) || this.distinctUserIds(board).size > 1;
  }

  participants(board: string): Participant[] {
    const byUser = new Map<string, Participant>();
    for (const c of this.clients) {
      if (c.board !== board || !isClientOpen(c)) continue;
      const existing = byUser.get(c.userId);
      if (!existing) {
        byUser.set(c.userId, {
          id: c.userId,
          name: c.actor.name,
          role: c.actor.role,
          trustTier: c.actor.trustTier,
          color: c.actor.color ?? this.rooms?.colorFor(c.userId) ?? HOST_COLOR,
          connected: true,
          ...(c.activity ? { activity: c.activity } : {}),
        });
      } else if (c.activity && c.activity !== 'idle') {
        existing.activity = c.activity;
      }
    }
    return [...byUser.values()];
  }

  getAgentStatus(board: string): AgentStatus {
    return this.agentStatuses.get(board) ?? { state: this.rooms?.isStandby(board) ? 'standby' : 'idle', since: Date.now() };
  }

  setAgentStatus(board: string, status: Omit<AgentStatus, 'since'> & { since?: number }): void {
    const prev = this.agentStatuses.get(board);
    if (
      prev &&
      prev.state === status.state &&
      prev.queuedCount === status.queuedCount &&
      sameStringArray(prev.addressing, status.addressing)
    ) {
      return;
    }
    const next: AgentStatus = { ...status, since: status.since ?? Date.now() };
    this.agentStatuses.set(board, next);
    if (this.viewers(board) > 0) this.broadcast(board, { t: 'agent_status', status: next });
  }

  markPendingAutoplay(board: string): void {
    this.pendingAutoplay.set(board, Date.now());
  }

  private maybeFirePendingAutoplay(c: Client): void {
    const markedAt = this.pendingAutoplay.get(c.board);
    if (markedAt === undefined) return;
    if (Date.now() - markedAt > PENDING_AUTOPLAY_TTL_MS) {
      this.pendingAutoplay.delete(c.board);
      return;
    }
    if (c.userId !== this.presenterId(c.board)) return;
    this.pendingAutoplay.delete(c.board);
    this.send(c, { t: 'cues', cues: [{ cue: 'play' }] });
  }

  private sharedMinLogId(board: string): number {
    return this.rooms?.get(board)?.sharedFromLogId ?? 1;
  }

  /** Send pages only what changed. Redacts pre-share transcript entries for non-host clients. */
  private changed(id: string, board: Board, playback: Playback, reset: boolean): void {
    const last = this.sent.get(id);
    if (!this.viewers(id)) { this.sent.delete(id); return; }
    const seq = (last?.seq ?? 0) + 1;
    const minLogId = this.sharedMinLogId(id);

    const hostMsg: ServerMsg = last && !reset
      ? { t: 'patch', patch: diffBoard(last.board, board), playback, seq }
      : { t: 'state', board, playback, reset, seq };
    const guestMsg: ServerMsg = minLogId > 1
      ? (hostMsg.t === 'patch'
          ? { ...hostMsg, patch: filterPatchForGuest(hostMsg.patch, minLogId) }
          : { ...hostMsg, board: filterBoardForGuest(board, minLogId) })
      : hostMsg;

    this.sent.set(id, { board: structuredClone(board), seq });

    let hasRelayPeers = false;
    for (const c of this.clients) {
      if (c.board !== id || !isClientOpen(c)) continue;
      if (c.source === 'relay') { hasRelayPeers = true; continue; }
      this.send(c, isTrustedHost(c) ? hostMsg : guestMsg);
    }
    if (hasRelayPeers) {
      this.bridges.get(id)?.broadcast(guestMsg);
    }
  }

  /** The whole board, numbered so the page can check that the patches that follow continue from it. */
  private sendState(c: Client, reset: boolean): void {
    const rawBoard = this.store.open(c.board);
    let last = this.sent.get(c.board);
    if (!last) this.sent.set(c.board, (last = { board: structuredClone(rawBoard), seq: 0 }));
    const board = isTrustedHost(c) ? rawBoard : filterBoardForGuest(rawBoard, this.sharedMinLogId(c.board));
    this.send(c, { t: 'state', board, playback: this.store.playback(c.board), reset, seq: last.seq });
  }

  private sendWelcome(c: Client): void {
    const host = isTrustedHost(c);
    const room = this.rooms?.info(c.board, { redactShareUrl: !host })
      ?? { shared: false, mode: 'team' as const, audioMode: 'captions' as const, presenterId: 'host', standby: false };
    const minChatId = host ? 1 : (this.rooms?.get(c.board)?.sharedFromChatId ?? 1);
    this.send(c, {
      t: 'welcome',
      me: c.actor,
      room,
      participants: this.participants(c.board),
      agentStatus: this.getAgentStatus(c.board),
      teamChat: this.rooms?.getTeamChat(c.board, minChatId) ?? [],
      ...(host && this.rooms ? { inbox: this.rooms.getInbox(c.board), knocks: this.rooms.getKnocks(c.board) } : {}),
      stageBeat: this.stageBeats.get(c.board) ?? null,
    });
  }

  broadcastRoom(board: string): void {
    if (!this.viewers(board)) return;
    const participants = this.participants(board);
    const fullRoom = this.rooms?.info(board, { redactShareUrl: false })
      ?? { shared: false, mode: 'team' as const, audioMode: 'captions' as const, presenterId: 'host', standby: false };
    const redactedRoom = this.rooms?.info(board, { redactShareUrl: true }) ?? fullRoom;
    let hasRelayPeers = false;
    for (const c of this.clients) {
      if (c.board !== board || !isClientOpen(c)) continue;
      if (c.source === 'relay') { hasRelayPeers = true; continue; }
      this.send(c, { t: 'room', room: isTrustedHost(c) ? fullRoom : redactedRoom, participants });
    }
    if (hasRelayPeers) {
      this.bridges.get(board)?.broadcast({ t: 'room', room: redactedRoom, participants });
    }
  }

  private broadcastInbox(board: string): void {
    if (!this.rooms) return;
    const msg: ServerMsg = { t: 'inbox', items: this.rooms.getInbox(board), knocks: this.rooms.getKnocks(board) };
    for (const c of this.clients) {
      if (c.board === board && c.source === 'local' && isTrustedHost(c)) this.send(c, msg);
    }
  }

  private sendToUser(board: string, userId: string, msg: ServerMsg): void {
    for (const c of this.clients) {
      if (c.board === board && c.userId === userId && isClientOpen(c)) {
        this.send(c, msg);
      }
    }
  }

  private detach(c: Client): void {
    if (!this.clients.has(c)) return;
    const presenter = this.presenterId(c.board);
    const wasPresenting = c.userId === presenter && this.speakerForUser(c.board, presenter, true) === c;
    this.clients.delete(c);

    const stillConnected = [...this.clients].some((o) => o.board === c.board && o.userId === c.userId && isClientOpen(o));
    const remainingViewers = this.viewers(c.board);

    if (!remainingViewers) {
      this.sent.delete(c.board);
      this.stageBeats.delete(c.board);
      if (!this.rooms?.isShared(c.board)) {
        this.agentStatuses.delete(c.board);
        this.pendingAutoplay.delete(c.board);
        this.requestCache.delete(c.board);
      }
    }

    // "playing" means someone is talking: when the presenting tab goes away nobody is, so do not leave viewers stuck on playing.
    if (wasPresenting && !this.closing) {
      const pb = this.store.playback(c.board);
      if (pb.status === 'playing') this.store.setPlayback(c.board, { ...pb, status: 'paused' });
      if (!stillConnected) {
        const beat = this.stageBeats.get(c.board);
        if (beat && beat.status === 'playing') {
          const pausedBeat: StageBeat = { ...beat, epoch: beat.epoch + 1, status: 'paused' };
          this.stageBeats.set(c.board, pausedBeat);
          if (remainingViewers > 0) this.broadcast(c.board, { t: 'stage_beat', beat: pausedBeat });
        }
      }
    }

    if (!stillConnected && !this.closing) {
      if (c.userId !== 'host' && this.rooms?.get(c.board)?.presenterId === c.userId) {
        this.rooms.setPresenter(c.board, 'host');
      }
      if (remainingViewers > 0) {
        this.broadcast(c.board, { t: 'presence_leave', userId: c.userId });
        if (this.isMultiUser(c.board)) this.broadcastRoom(c.board);
      }
    }
  }

  /** Token bucket: 60 burst, 30 msgs/second sustained. */
  private allow(c: Client): boolean {
    const now = Date.now();
    c.tokens = Math.min(60, c.tokens + ((now - c.refilled) / 1000) * 30);
    c.refilled = now;
    if (c.tokens < 1) return false;
    c.tokens -= 1;
    return true;
  }

  /** Dedicated presence bucket: 40 burst, 25 msgs/second sustained. */
  private allowPresence(c: Client): boolean {
    const now = Date.now();
    c.presenceTokens = Math.min(40, c.presenceTokens + ((now - c.presenceRefilled) / 1000) * 25);
    c.presenceRefilled = now;
    if (c.presenceTokens < 1) return false;
    c.presenceTokens -= 1;
    return true;
  }

  private validStepId(boardId: string, stepId?: string, trustedHost = false): string | undefined {
    if (!stepId) return undefined;
    if (trustedHost) return stepId;
    const b = this.store.open(boardId);
    return b.script.some((s) => s.id === stepId) ? stepId : undefined;
  }

  private validSelection(boardId: string, selection?: string[], trustedHost = false): string[] | undefined {
    if (!selection?.length) return undefined;
    if (trustedHost) return selection;
    const b = this.store.open(boardId);
    const valid = new Set([...b.nodes.map((n) => n.id), ...b.sections.map((s) => s.id)]);
    const filtered = selection.filter((x) => valid.has(x));
    return filtered.length ? filtered : undefined;
  }

  private emitUserEvent(c: Client | undefined, board: string, ev: UserEvent, opts?: { wake?: boolean }): boolean {
    const res = this.onUserEvent(board, ev, opts);
    if (res && res.accepted === false && res.reason === 'quota') {
      if (c) {
        this.send(c, {
          t: 'error',
          code: 'rate_limited',
          message: 'You have too many unread requests queued. Wait for the presenter to respond.',
        });
      }
      return false;
    }
    return true;
  }

  private handle(c: Client, msg: ClientMsg): void {
    // Strict zombie socket & revocation guard on every inbound message.
    if (!this.isClientSessionValid(c)) {
      if (c.source === 'local') this.forceCloseLocal(c, 'Session revoked or expired');
      else this.detach(c);
      return;
    }

    const id = c.board;
    const role = c.actor.role;
    const host = isTrustedHost(c);
    const presenter = this.isPresenter(c);
    const room = this.rooms?.get(id);

    switch (msg.t) {
      case 'resync': {
        const now = Date.now();
        if (c.lastResyncAt !== undefined && now - c.lastResyncAt < RESYNC_THROTTLE_MS) return;
        c.lastResyncAt = now;
        this.sendState(c, false);
        return;
      }
      case 'visible': {
        c.visible = msg.visible;
        return;
      }
      case 'presence': {
        this.handlePresence(c, msg);
        return;
      }
      case 'team_chat': {
        const text = sanitizeText(msg.text, 1500).trim();
        if (!text) return;
        const stepId = this.validStepId(id, msg.stepId, host);
        const message = this.rooms
          ? this.rooms.addTeamChat(id, c.actor, text, stepId)
          : { id: ++this.seq, actor: c.actor, text, ts: Date.now(), ...(stepId ? { stepId } : {}) };
        this.broadcast(id, { t: 'team_chat', message });
        return;
      }
      case 'escalate_chat': {
        if (role === 'viewer') {
          this.send(c, { t: 'error', code: 'forbidden', message: 'Viewers cannot escalate chat to the AI' });
          return;
        }
        const orig = this.rooms?.getTeamChatMessage(id, msg.messageId);
        if (!orig || orig.escalated === true) return;
        if (!host && room && orig.id < room.sharedFromChatId) return;

        const noteSan = msg.note ? sanitizeTextWithCount(msg.note, 500) : { text: '', stripped: 0 };
        const note = noteSan.text.trim();
        const stepId = this.validStepId(id, orig.stepId);
        const origRemote = isRemoteActor(orig.actor);

        if (origRemote || !host) this.rooms?.recordRemoteInput(id);

        // Moderated mode: non-host escalation goes to the moderation inbox rather than straight to EventQueue.
        if (room && room.mode === 'moderated' && !host) {
          const text = note ? `${note} — ${orig.text}` : orig.text;
          const queued = this.rooms!.enqueueInbox(id, {
            actor: c.actor,
            kind: 'question',
            text,
            via: 'text',
            ...(stepId ? { stepId } : {}),
            ...(noteSan.stripped > 0 ? { strippedHidden: noteSan.stripped } : {}),
          });
          if (!queued) {
            this.send(c, { t: 'error', code: 'inbox_full', message: 'Moderation inbox is full; please wait for the Host.' });
            return;
          }
          orig.escalated = true;
          this.broadcast(id, { t: 'team_chat', message: orig });
          this.broadcastInbox(id);
          this.broadcastRoom(id);
          this.send(c, { t: 'sent', ok: true, queued: true });
          return;
        }

        const multi = this.isMultiUser(id);
        let evText: string;
        if (host && origRemote) {
          // NEVER embed raw guest text inside Host's unframed `text`: keep guest content strictly in `quotedText`.
          evText = note || 'Host escalated a teammate message (see quotedText)';
        } else if (!host) {
          evText = origRemote
            ? (note || orig.text)
            : (note ? `${note} — regarding ${orig.actor.name}: "${orig.text}"` : orig.text);
        } else {
          evText = note ? `${note}: ${orig.text}` : orig.text;
        }

        const ev: UserEvent = {
          type: 'question',
          text: evText,
          via: 'text',
          ...(stepId ? { stepId } : {}),
          ...(multi || origRemote ? { actor: c.actor } : {}),
          ...(origRemote ? { quotedActor: orig.actor, quotedText: orig.text, escalatedBy: c.actor } : {}),
        };
        if (!this.emitUserEvent(c, id, ev)) return;

        orig.escalated = true;
        this.broadcast(id, { t: 'team_chat', message: orig });

        const took = this.claim(c);
        if (host && took) {
          const pb = this.store.playback(id);
          if (pb.status === 'playing') this.store.setPlayback(id, { ...pb, status: 'paused' });
        }
        const logText = host && origRemote
          ? (note ? `${note} — ${orig.actor.name}: "${orig.text}"` : `${orig.actor.name}: "${orig.text}"`)
          : evText;
        this.store.addLog(id, 'user', logText, {
          via: 'text',
          ...(stepId ? { stepId } : {}),
          ...(multi ? { actor: c.actor } : {}),
          origin: origRemote || !host ? 'remote' : 'host',
        });
        return;
      }
      case 'event': {
        if (role === 'viewer') {
          this.send(c, { t: 'error', code: 'forbidden', message: 'Viewers cannot ask or control the AI directly' });
          return;
        }
        const ev = msg.event;
        if (ev.type === 'question') {
          this.handleQuestion(c, ev);
          return;
        }
        // In moderated mode, non-host cannot directly stop/resume playback.
        if (room && room.mode === 'moderated' && !host) {
          this.send(c, { t: 'error', code: 'forbidden', message: 'In moderated mode, only the Host can control playback.' });
          return;
        }
        // stop / resume require active presenter baton, EXCEPT Host can always press Stop as an emergency brake.
        if (!presenter && !(host && ev.type === 'stop')) return;
        if (host && !presenter && ev.type === 'stop') {
          this.grantPresenter(id, 'host');
        }
        const stepId = this.validStepId(id, ev.stepId, host);
        const multi = this.isMultiUser(id);
        const outEv: UserEvent = {
          type: ev.type,
          ...(stepId ? { stepId } : {}),
          ...(multi ? { actor: c.actor } : {}),
        };
        if (!this.emitUserEvent(c, id, outEv)) return;
        const took = this.claim(c);
        if (ev.type === 'stop' || took) {
          const pb = this.store.playback(id);
          if (pb.status === 'playing') this.store.setPlayback(id, { ...pb, status: 'paused' });
          const prevBeat = this.stageBeats.get(id);
          if (ev.type === 'stop' && prevBeat && prevBeat.status === 'playing') {
            const pausedBeat: StageBeat = { ...prevBeat, status: 'paused' };
            this.stageBeats.set(id, pausedBeat);
            this.broadcast(id, { t: 'stage_beat', beat: pausedBeat });
          }
        }
        if (!host) this.rooms?.recordRemoteInput(id);
        return;
      }
      case 'playback': {
        if (!presenter) {
          if (host && msg.playback.status === 'paused' && this.store.playback(id).status === 'playing') {
            this.grantPresenter(id, 'host');
          } else {
            return;
          }
        }
        if ((msg.seen ?? 0) < c.hushed) return;
        if (msg.playback.status === 'playing') this.claim(c);
        else if (this.speakerForUser(id, c.userId) !== c && this.store.playback(id).status === 'playing') return;
        const prev = this.store.playback(id);
        this.store.setPlayback(id, msg.playback);
        const e = msg.entry;
        if (e) {
          // NEVER trust client-supplied entry.text: always look up the server's canonical step.say!
          const board = this.store.open(id);
          const step = board.script.find((s) => s.id === e.stepId);
          if (step) {
            const last = [...board.log].reverse().find((l) => l.role === 'agent');
            if (!(last && last.stepId === step.id && last.text === step.say)) {
              this.store.addLog(id, 'agent', step.say, { stepId: step.id });
            }
          }
        }
        if (msg.playback.status === 'done' && prev.status !== 'done') {
          const multi = this.isMultiUser(id);
          this.emitUserEvent(c, id, { type: 'done', ...(multi ? { actor: c.actor } : {}) });
        }
        return;
      }
      case 'stage_beat': {
        if (!presenter) return;
        this.stageBeats.set(id, msg.beat);
        const out: ServerMsg = { t: 'stage_beat', beat: msg.beat };
        for (const o of this.clients) {
          if (o !== c && o.board === id && o.source === 'local') this.send(o, out);
        }
        if (this.hasRelayPeers(id, c.peerId)) {
          this.bridges.get(id)?.broadcast(out, c.peerId);
        }
        return;
      }
      case 'send': {
        if (role !== 'host' && role !== 'editor') {
          this.send(c, {
            t: 'sent',
            ok: false,
            error: 'Your role cannot edit the board.',
            ...(msg.clientRequestId ? { clientRequestId: msg.clientRequestId } : {}),
          });
          return;
        }
        this.receiveEdits(c, msg);
        return;
      }
      case 'moved': {
        if (role !== 'host' && role !== 'editor') return;
        // In moderated mode, non-host cannot mutate board node positions directly.
        if (room && room.mode === 'moderated' && !host) return;
        const multi = this.isMultiUser(id);
        const moved = this.store.moveNodes(id, msg.moves);
        if (moved.length) {
          if (!host) this.rooms?.recordRemoteInput(id);
          const who = multi ? c.actor.name : 'user';
          // Multi-user drags are passive (wake: false) so they never spin the AI turn loop.
          this.emitUserEvent(
            c,
            id,
            {
              type: 'edited',
              ids: moved,
              summary: `${who} moved ${moved.length} node(s): ${moved.slice(0, 5).join(', ')}`,
              ...(multi ? { actor: c.actor } : {}),
            },
            { wake: !multi },
          );
        }
        return;
      }
      // -------------------------------------------------- Host-only controls
      case 'set_standby': {
        if (!host) { this.send(c, { t: 'error', code: 'forbidden', message: 'host-only action' }); return; }
        this.rooms?.setStandby(id, msg.standby);
        if (!msg.standby) this.events?.wakeStandby(id);
        this.setAgentStatus(id, { state: msg.standby ? 'standby' : 'idle' });
        this.broadcastRoom(id);
        return;
      }
      case 'set_audio_mode': {
        if (!host) { this.send(c, { t: 'error', code: 'forbidden', message: 'host-only action' }); return; }
        this.rooms?.setAudioMode(id, msg.audioMode);
        this.broadcastRoom(id);
        return;
      }
      case 'set_security_mode': {
        if (!host) { this.send(c, { t: 'error', code: 'forbidden', message: 'host-only action' }); return; }
        if (this.rooms?.setMode(id, msg.mode)) {
          this.syncBridgeInvites(id);
          this.broadcastRoom(id);
        }
        return;
      }
      case 'grant_presenter': {
        if (!host) { this.send(c, { t: 'error', code: 'forbidden', message: 'host-only action' }); return; }
        const res = this.grantPresenter(id, msg.userId);
        if (!res.ok) {
          this.send(c, { t: 'error', code: 'invalid_presenter', message: res.error ?? 'Invalid presenter' });
        }
        return;
      }
      case 'inbox_action': {
        if (!host) { this.send(c, { t: 'error', code: 'forbidden', message: 'host-only action' }); return; }
        this.handleInboxAction(id, msg);
        return;
      }
      case 'knock_action': {
        if (!host) { this.send(c, { t: 'error', code: 'forbidden', message: 'host-only action' }); return; }
        this.handleKnockAction(id, msg);
        return;
      }
      case 'kick': {
        if (!host) { this.send(c, { t: 'error', code: 'forbidden', message: 'host-only action' }); return; }
        this.kickUser(id, msg.userId, 'Removed by Host', { revokeInvite: msg.revokeInvite });
        return;
      }
    }
  }

  private handlePresence(c: Client, msg: Extract<ClientMsg, { t: 'presence' }>): void {
    if (!this.isClientSessionValid(c)) {
      if (c.source === 'local') this.forceCloseLocal(c, 'Session revoked or expired');
      else this.detach(c);
      return;
    }
    const id = c.board;
    if (msg.activity !== undefined) c.activity = msg.activity;
    const update: PresenceUpdate = {
      userId: c.userId,
      name: c.actor.name,
      color: c.actor.color ?? this.rooms?.colorFor(c.userId) ?? HOST_COLOR,
      ...(msg.pointer !== undefined ? { pointer: msg.pointer } : {}),
      ...(msg.selected !== undefined ? { selected: msg.selected } : {}),
      ...(msg.activity !== undefined ? { activity: msg.activity } : {}),
    };
    const frame = JSON.stringify({ t: 'presence', update } satisfies ServerMsg);
    for (const o of this.clients) {
      if (o === c || o.board !== id || o.source !== 'local' || !o.ws) continue;
      if (o.ws.readyState === WebSocket.OPEN && o.ws.bufferedAmount <= MAX_PRESENCE_BUFFERED) {
        o.ws.send(frame);
      }
    }
    // Relay already performs 1-hop encrypted presence fan-out between remote peers,
    // so only local presence (Host/local guests) needs to be pushed out over the bridge.
    if (c.source === 'local' && this.hasRelayPeers(id)) {
      this.bridges.get(id)?.broadcastPresence(update);
    }
  }

  private handleQuestion(
    c: Client,
    ev: { type: 'question'; text: string; via: 'voice' | 'text'; stepId?: string; selection?: string[] },
  ): void {
    const id = c.board;
    const host = isTrustedHost(c);
    const san = sanitizeTextWithCount(ev.text, 2000);
    const text = san.text.trim();
    if (!text) return;
    const stepId = this.validStepId(id, ev.stepId, host);
    const selection = this.validSelection(id, ev.selection, host);
    const room = this.rooms?.get(id);
    if (!host) this.rooms?.recordRemoteInput(id);

    if (room && room.mode === 'moderated' && !host) {
      const queued = this.rooms!.enqueueInbox(id, {
        actor: c.actor,
        kind: 'question',
        text,
        via: ev.via,
        ...(stepId ? { stepId } : {}),
        ...(selection ? { selection } : {}),
        ...(san.stripped > 0 ? { strippedHidden: san.stripped } : {}),
      });
      if (!queued) {
        this.send(c, { t: 'error', code: 'inbox_full', message: 'Moderation inbox is full; please wait for the Host.' });
        return;
      }
      this.broadcastInbox(id);
      this.broadcastRoom(id);
      this.send(c, { t: 'sent', ok: true, queued: true });
      return;
    }

    const multi = this.isMultiUser(id);
    const outEv: UserEvent = {
      type: 'question',
      text,
      via: ev.via,
      ...(stepId ? { stepId } : {}),
      ...(selection ? { selection } : {}),
      ...(multi ? { actor: c.actor } : {}),
    };
    if (!this.emitUserEvent(c, id, outEv)) return;

    const took = this.claim(c);
    if (host && took) {
      const pb = this.store.playback(id);
      if (pb.status === 'playing') this.store.setPlayback(id, { ...pb, status: 'paused' });
    }
    this.store.addLog(id, 'user', text, {
      via: ev.via,
      ...(stepId ? { stepId } : {}),
      ...(multi ? { actor: c.actor } : {}),
    });
  }

  private getCachedRequest(board: string, key: string): CachedSendResult | undefined {
    const map = this.requestCache.get(board);
    if (!map) return undefined;
    const now = Date.now();
    const entry = map.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt < now) {
      map.delete(key);
      return undefined;
    }
    return entry;
  }

  private setCachedRequest(board: string, key: string, res: Omit<CachedSendResult, 'expiresAt'>): void {
    let map = this.requestCache.get(board);
    if (!map) { map = new Map(); this.requestCache.set(board, map); }
    const now = Date.now();
    for (const [k, v] of map) if (v.expiresAt < now) map.delete(k);
    if (map.size >= MAX_CACHED_REQ_IDS) map.delete(map.keys().next().value!);
    map.set(key, { ...res, expiresAt: now + REQ_CACHE_TTL_MS });
  }

  /**
   * "Send to agent": the user paused, edited the board by hand and sent it. Their edits become board items at once
   * (or enter the moderation inbox in moderated rooms), and the agent hears what changed and the note.
   */
  private receiveEdits(c: Client, msg: Extract<ClientMsg, { t: 'send' }>): void {
    const id = c.board;
    const host = isTrustedHost(c);
    const multi = this.isMultiUser(id);
    const reqKey = msg.clientRequestId ? `${c.userId}:${msg.clientRequestId}` : undefined;
    if (reqKey) {
      const cached = this.getCachedRequest(id, reqKey);
      if (cached) {
        this.send(c, {
          t: 'sent',
          ok: true,
          ...(cached.queued ? { queued: true } : { refs: cached.refs }),
          summary: cached.summary,
          clientRequestId: msg.clientRequestId,
        });
        return;
      }
    }

    let plan: EditPlan;
    try {
      plan = planEdits(this.store.open(id), msg.edits, {
        baseRev: msg.baseRev,
        editBaseRevs: msg.editBaseRevs,
        actor: multi ? c.actor : undefined,
      });
    } catch (e) {
      if (!(e instanceof OpError)) throw e;
      this.send(c, {
        t: 'sent',
        ok: false,
        error: `Not sent: ${e.message}`,
        ...(msg.clientRequestId ? { clientRequestId: msg.clientRequestId } : {}),
      });
      return;
    }

    if (plan.conflict) {
      this.send(c, {
        t: 'sent',
        ok: false,
        conflict: true,
        ...(plan.conflictIds?.length ? { conflictIds: plan.conflictIds } : {}),
        error: plan.conflict,
        ...(msg.clientRequestId ? { clientRequestId: msg.clientRequestId } : {}),
      });
      return;
    }

    const noteSan = msg.note ? sanitizeTextWithCount(msg.note, 2000) : { text: '', stripped: 0 };
    const note = noteSan.text.trim() || undefined;
    const strippedHidden = plan.strippedHidden + noteSan.stripped;
    const stepId = this.validStepId(id, msg.stepId, host);

    if (!plan.ops.length && !note) {
      this.send(c, {
        t: 'sent',
        ok: false,
        refs: plan.refs,
        error: plan.skipped.length ? 'The board changed while you were editing, so there was nothing left to send.' : 'Nothing to send.',
        ...(msg.clientRequestId ? { clientRequestId: msg.clientRequestId } : {}),
      });
      return;
    }

    const room = this.rooms?.get(id);
    if (!host) this.rooms?.recordRemoteInput(id);

    if (room && room.mode === 'moderated' && !host) {
      const summary = plan.summary || 'no board changes';
      const queued = this.rooms!.enqueueInbox(id, {
        actor: c.actor,
        kind: 'board_edits',
        edits: msg.edits,
        ...(note ? { note } : {}),
        ...(stepId ? { stepId } : {}),
        summary,
        ...(msg.baseRev !== undefined ? { baseRev: msg.baseRev } : {}),
        ...(msg.editBaseRevs ? { editBaseRevs: msg.editBaseRevs } : {}),
        ...(msg.clientRequestId ? { clientRequestId: msg.clientRequestId } : {}),
        ...(strippedHidden > 0 ? { strippedHidden } : {}),
      });
      if (!queued) {
        this.send(c, {
          t: 'sent',
          ok: false,
          error: 'Moderation inbox is full; please wait for the Host.',
          ...(msg.clientRequestId ? { clientRequestId: msg.clientRequestId } : {}),
        });
        return;
      }
      if (reqKey) this.setCachedRequest(id, reqKey, { refs: [], summary, queued: true });
      this.broadcastInbox(id);
      this.broadcastRoom(id);
      this.send(c, {
        t: 'sent',
        ok: true,
        queued: true,
        summary,
        ...(msg.clientRequestId ? { clientRequestId: msg.clientRequestId } : {}),
      });
      return;
    }

    // Pre-check unread quota before mutating the board so a rate-limited guest cannot mutate without event delivery.
    if (this.events && !this.events.canAccept(id, multi ? c.actor : undefined)) {
      this.send(c, {
        t: 'error',
        code: 'rate_limited',
        message: 'You have too many unread requests queued. Wait for the presenter to respond.',
      });
      this.send(c, {
        t: 'sent',
        ok: false,
        error: 'You have too many unread requests queued. Wait for the presenter to respond.',
        ...(msg.clientRequestId ? { clientRequestId: msg.clientRequestId } : {}),
      });
      return;
    }

    this.claim(c);
    if (host) {
      const pb = this.store.playback(id);
      if (pb.status === 'playing') this.store.setPlayback(id, { ...pb, status: 'paused' });
    }
    if (plan.ops.length) {
      try {
        this.store.apply(id, plan.ops, multi ? c.actor : undefined);
      } catch (e) {
        if (!(e instanceof OpError)) throw e;
        this.send(c, {
          t: 'sent',
          ok: false,
          error: `Not sent: ${e.message}`,
          ...(msg.clientRequestId ? { clientRequestId: msg.clientRequestId } : {}),
        });
        return;
      }
    }
    const summary = plan.summary || 'no board changes';
    if (reqKey) this.setCachedRequest(id, reqKey, { refs: plan.refs, summary });
    this.store.addLog(id, 'user', note ? `${note} (board edits: ${summary})` : `Board edits: ${summary}`, {
      via: 'text',
      ...(stepId ? { stepId } : {}),
      ...(multi ? { actor: c.actor } : {}),
    });
    this.emitUserEvent(c, id, {
      type: 'board_edits',
      summary,
      ...(note ? { note } : {}),
      ...(stepId ? { stepId } : {}),
      ...(multi ? { actor: c.actor } : {}),
      added: plan.added,
      connected: plan.connected,
      renamed: plan.renamed,
      removed: plan.removed,
      ...(plan.skipped.length ? { skipped: plan.skipped } : {}),
    });
    this.send(c, {
      t: 'sent',
      ok: true,
      refs: plan.refs,
      summary,
      ...(msg.clientRequestId ? { clientRequestId: msg.clientRequestId } : {}),
    });
  }

  private handleInboxAction(board: string, msg: Extract<ClientMsg, { t: 'inbox_action' }>): void {
    if (!this.rooms) return;
    if (msg.action === 'drop') {
      const dropped = msg.itemId ? this.rooms.popInbox(board, msg.itemId) : undefined;
      if (dropped) {
        this.sendToUser(board, dropped.actor.id, {
          t: 'inbox_resolved',
          itemId: dropped.id,
          action: 'dropped',
          ...(dropped.clientRequestId ? { clientRequestId: dropped.clientRequestId } : {}),
        });
      }
      this.broadcastInbox(board);
      this.broadcastRoom(board);
      return;
    }

    // Inspect target items in place first so conflicted board_edits stay in the inbox rather than being silently dropped.
    const targets: PendingInboxItem[] = msg.action === 'approve_all'
      ? this.rooms.getInbox(board)
      : msg.itemId
        ? [this.rooms.getInboxItem(board, msg.itemId)].filter((x): x is PendingInboxItem => !!x)
        : [];

    for (const item of targets) {
      if (item.kind === 'question') {
        const text = sanitizeText(
          msg.action === 'approve' && msg.editedText !== undefined ? msg.editedText : (item.text ?? ''),
          2000,
        ).trim();
        this.rooms.popInbox(board, item.id);
        if (!text) continue;
        const stepId = this.validStepId(board, item.stepId);
        const selection = this.validSelection(board, item.selection);
        this.store.addLog(board, 'user', text, {
          via: item.via ?? 'text',
          ...(stepId ? { stepId } : {}),
          actor: item.actor,
          origin: 'remote',
        });
        this.emitUserEvent(undefined, board, {
          type: 'question',
          text,
          via: item.via ?? 'text',
          ...(stepId ? { stepId } : {}),
          ...(selection ? { selection } : {}),
          actor: item.actor,
        });
        this.sendToUser(board, item.actor.id, {
          t: 'inbox_resolved',
          itemId: item.id,
          action: 'approved',
          ...(item.clientRequestId ? { clientRequestId: item.clientRequestId } : {}),
        });
      } else if (item.kind === 'board_edits' && item.edits) {
        let plan: EditPlan;
        try {
          plan = planEdits(this.store.open(board), item.edits, {
            baseRev: item.baseRev,
            editBaseRevs: item.editBaseRevs,
            actor: item.actor,
          });
        } catch (e) {
          const errMsg = e instanceof Error ? e.message : 'Could not apply edits';
          item.lastError = errMsg;
          this.sendToUser(board, item.actor.id, {
            t: 'inbox_resolved',
            itemId: item.id,
            action: 'conflict',
            ...(item.clientRequestId ? { clientRequestId: item.clientRequestId } : {}),
            error: errMsg,
          });
          continue;
        }

        if (plan.conflict) {
          item.lastError = plan.conflict;
          this.sendToUser(board, item.actor.id, {
            t: 'inbox_resolved',
            itemId: item.id,
            action: 'conflict',
            ...(item.clientRequestId ? { clientRequestId: item.clientRequestId } : {}),
            error: plan.conflict,
          });
          continue;
        }

        const note = item.note;
        if (!plan.ops.length && !note) {
          const errMsg = 'The board changed while waiting for approval, leaving no edits to apply.';
          item.lastError = errMsg;
          this.sendToUser(board, item.actor.id, {
            t: 'inbox_resolved',
            itemId: item.id,
            action: 'conflict',
            ...(item.clientRequestId ? { clientRequestId: item.clientRequestId } : {}),
            error: errMsg,
          });
          continue;
        }

        if (plan.ops.length) {
          try {
            this.store.apply(board, plan.ops, item.actor);
          } catch (e) {
            const errMsg = e instanceof Error ? e.message : 'Could not apply edits';
            item.lastError = errMsg;
            this.sendToUser(board, item.actor.id, {
              t: 'inbox_resolved',
              itemId: item.id,
              action: 'conflict',
              ...(item.clientRequestId ? { clientRequestId: item.clientRequestId } : {}),
              error: errMsg,
            });
            continue;
          }
        }

        this.rooms.popInbox(board, item.id);
        const summary = plan.summary || 'no board changes';
        const stepId = this.validStepId(board, item.stepId);
        if (item.clientRequestId) {
          this.setCachedRequest(board, `${item.actor.id}:${item.clientRequestId}`, { refs: plan.refs, summary });
        }
        this.store.addLog(board, 'user', note ? `${note} (board edits: ${summary})` : `Board edits: ${summary}`, {
          via: 'text',
          ...(stepId ? { stepId } : {}),
          actor: item.actor,
          origin: 'remote',
        });
        this.emitUserEvent(undefined, board, {
          type: 'board_edits',
          summary,
          ...(note ? { note } : {}),
          ...(stepId ? { stepId } : {}),
          actor: item.actor,
          added: plan.added,
          connected: plan.connected,
          renamed: plan.renamed,
          removed: plan.removed,
          ...(plan.skipped.length ? { skipped: plan.skipped } : {}),
        });
        this.sendToUser(board, item.actor.id, {
          t: 'inbox_resolved',
          itemId: item.id,
          action: 'approved',
          ...(item.clientRequestId ? { clientRequestId: item.clientRequestId } : {}),
          refs: plan.refs,
          summary,
        });
      }
    }
    this.broadcastInbox(board);
    this.broadcastRoom(board);
  }

  private handleKnockAction(board: string, msg: Extract<ClientMsg, { t: 'knock_action' }>): void {
    if (!this.rooms) return;
    const knock = this.rooms.resolveKnock(board, msg.knockId);
    if (!knock) return;

    const finalRole: GuestRole = msg.role && msg.role !== 'host'
      ? msg.role
      : (knock.requestedRole === 'host' ? 'commenter' : knock.requestedRole);

    if (knock.source === 'local') {
      const waiting = [...this.waitingLocal].filter((c) => c.board === board && c.userId === knock.userId);
      if (msg.action === 'admit') {
        if (!this.distinctUserIds(board).has(knock.userId) && this.distinctUserIds(board).size >= LIMITS.maxParticipants) {
          this.rooms.denyLocalSession(board, knock.userId);
          for (const c of waiting) this.forceCloseWaiting(c, 'Room is full');
        } else {
          this.rooms.admitLocalSession(board, knock.userId, finalRole);
          for (const c of waiting) {
            this.waitingLocal.delete(c);
            c.actor = { ...c.actor, role: finalRole, trustTier: 'untrusted_guest' };
            this.clients.add(c);
            this.sendWelcome(c);
            this.sendState(c, true);
          }
        }
      } else {
        this.rooms.denyLocalSession(board, knock.userId);
        for (const c of waiting) this.forceCloseWaiting(c, 'Entry declined by Host');
      }
      this.broadcastInbox(board);
      this.broadcastRoom(board);
      return;
    }

    const bridge = this.bridges.get(board);
    if (msg.action === 'admit' && bridge) {
      if (!this.distinctUserIds(board).has(knock.userId) && this.distinctUserIds(board).size >= LIMITS.maxParticipants) {
        bridge.denyPeer(knock.peerId, 'Room is full');
      } else {
        if (knock.inviteId) this.rooms.trackPeerInvite(board, knock.userId, knock.inviteId);
        bridge.admitPeer(knock.peerId, finalRole);
        this.attachRemotePeer(board, knock.peerId, knock.name, finalRole, 'untrusted_guest');
      }
    } else if (bridge) {
      bridge.denyPeer(knock.peerId, 'Entry declined by Host');
    }
    this.broadcastInbox(board);
    this.broadcastRoom(board);
  }

  /** Active tab for a specific user on a board. */
  speakerForUser(board: string, userId: string, includeClosing = false): Client | undefined {
    let best: Client | undefined;
    for (const c of this.clients) {
      if (c.board !== board || c.userId !== userId) continue;
      if (!includeClosing && !isClientOpen(c)) continue;
      if (!best || outranks(c, best)) best = c;
    }
    return best;
  }

  /**
   * Active presenting tab on a board: the active tab of the current presenter (`host` in solo mode).
   */
  speaker(board: string, includeClosing = false): Client | undefined {
    return this.speakerForUser(board, this.presenterId(board), includeClosing);
  }

  /** Host's active loopback browser tab (for canonical snapshots in shared rooms). */
  private hostClient(board: string): Client | undefined {
    let best: Client | undefined;
    for (const c of this.clients) {
      if (c.board !== board || c.source !== 'local' || !isTrustedHost(c)) continue;
      if (c.ws?.readyState !== WebSocket.OPEN) continue;
      if (!best || outranks(c, best)) best = c;
    }
    return best;
  }

  /**
   * The user acted in this page: it presents for that user from now on, and that user's OTHER tabs go quiet.
   * Scoped per userId so non-host participants never hush Host or hijack presenterId.
   */
  private claim(c: Client): boolean {
    const changed = this.speakerForUser(c.board, c.userId) !== c;
    c.rank = ++this.seq;
    if (!changed) return false;
    for (const o of this.clients) {
      if (o === c || o.board !== c.board || o.userId !== c.userId) continue;
      o.hushed = ++this.seq;
      this.send(o, { t: 'hush', epoch: o.hushed });
    }
    return true;
  }

  /**
   * Send spoken replies to the active tab of each distinct participant on the board.
   * In solo mode (1 user across N tabs), reaches only that user's presenting tab.
   */
  narrate(board: string, msg: ServerMsg): number {
    const users = this.distinctUserIds(board);
    let n = 0;
    for (const uid of users) {
      const active = this.speakerForUser(board, uid);
      if (!active) continue;
      this.send(active, msg);
      n++;
    }
    return n;
  }

  /** Visual cues reach every viewer; audible/playback cues reach only the active presenter tab. */
  sendCues(board: string, cues: Cue[]): number {
    const lead = this.speaker(board);
    const visual = cues.filter((c) => !audible(c));
    let n = 0;
    let relayPeers = 0;
    for (const c of this.clients) {
      if (c.board !== board || !isClientOpen(c)) continue;
      if (c.source === 'relay') { relayPeers++; continue; }
      const mine = c === lead ? cues : visual;
      if (!mine.length) continue;
      this.send(c, { t: 'cues', cues: mine });
      n++;
    }
    if (relayPeers > 0) {
      const bridge = this.bridges.get(board);
      if (bridge) {
        if (lead?.source === 'relay' && lead.peerId) {
          bridge.sendToPeer(lead.peerId, { t: 'cues', cues });
          n++;
          if (visual.length && relayPeers > 1) {
            bridge.broadcast({ t: 'cues', cues: visual }, lead.peerId);
            n += relayPeers - 1;
          }
        } else if (visual.length) {
          bridge.broadcast({ t: 'cues', cues: visual });
          n += relayPeers;
        }
      }
    }
    return n;
  }

  private hasRelayPeers(board: string, excludePeerId?: string): boolean {
    for (const c of this.clients) {
      if (c.board === board && c.source === 'relay' && c.peerId !== excludePeerId) return true;
    }
    return false;
  }

  private send(c: Client, msg: ServerMsg): void {
    if (c.source === 'relay') {
      if (c.peerId) this.bridges.get(c.board)?.sendToPeer(c.peerId, msg);
      return;
    }
    if (c.ws?.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify(msg));
  }

  broadcast(board: string, msg: ServerMsg): number {
    let n = 0;
    let relayPeers = 0;
    for (const c of this.clients) {
      if (c.board !== board || !isClientOpen(c)) continue;
      if (c.source === 'relay') { relayPeers++; continue; }
      this.send(c, msg);
      n++;
    }
    if (relayPeers > 0) {
      this.bridges.get(board)?.broadcast(msg);
      n += relayPeers;
    }
    return n;
  }

  private localViewers(board: string): number {
    let n = 0;
    for (const c of this.clients) {
      if (c.board === board && c.source === 'local' && c.ws?.readyState === WebSocket.OPEN) n++;
    }
    return n;
  }

  viewers(board: string): number {
    let n = 0;
    for (const c of this.clients) if (c.board === board && isClientOpen(c)) n++;
    return n;
  }

  /**
   * Ask a connected page to render the board to PNG.
   * In shared rooms, routes strictly to Host's active loopback browser with `canonicalOnly: true` and fails closed if none is open.
   */
  requestSnapshot(board: string, timeoutMs = 10_000, signal?: AbortSignal): Promise<Buffer> {
    if (signal?.aborted) return Promise.reject(new Error('snapshot request cancelled'));
    const shared = this.rooms?.isShared(board) ?? false;
    let targetHost: Client | undefined;
    if (shared) {
      targetHost = this.hostClient(board);
      if (!targetHost) {
        return Promise.reject(new Error('Host browser is not open on this shared board: cannot capture canonical snapshot'));
      }
    } else if (!this.localViewers(board)) {
      return Promise.reject(new Error('no browser is viewing this board: run board_open first'));
    }

    const reqId = randomUUID();
    return new Promise<Buffer>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(t);
        signal?.removeEventListener('abort', onAbort);
        this.snapshots.delete(reqId);
      };
      const onAbort = () => {
        cleanup();
        reject(new Error('snapshot request cancelled'));
      };
      const t = setTimeout(() => {
        cleanup();
        reject(new Error('the page did not return a snapshot in time'));
      }, timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });

      this.snapshots.set(reqId, {
        resolve,
        reject,
        shared,
        expectedHostSid: targetHost?.hostSid,
        cleanup,
      });

      if (shared && targetHost) {
        this.send(targetHost, { t: 'snapshot', reqId, canonicalOnly: true });
      } else {
        this.broadcast(board, { t: 'snapshot', reqId });
      }
    });
  }

  resolveSnapshot(
    reqId: string,
    png: Buffer,
    auth?: { hostSid?: string; isMaster?: boolean },
  ): SnapshotResolveResult {
    const pending = this.snapshots.get(reqId);
    if (!pending) return 'not_found';
    if (pending.shared) {
      if (pending.expectedHostSid && !auth?.isMaster && auth?.hostSid !== pending.expectedHostSid) {
        return 'forbidden';
      }
      if (!isPngBuffer(png)) return 'invalid_png';
    }
    pending.cleanup();
    pending.resolve(png);
    return 'ok';
  }

  close(): void {
    this.closing = true;
    clearInterval(this.heartbeat);
    for (const pending of this.snapshots.values()) {
      pending.cleanup();
      pending.reject(new Error('daemon shutting down'));
    }
    this.snapshots.clear();
    for (const bridge of this.bridges.values()) bridge.close(true);
    this.bridges.clear();
    for (const c of this.waitingLocal) {
      c.ws?.close();
    }
    this.waitingLocal.clear();
    for (const c of this.clients) {
      if (c.source === 'local') c.ws?.close();
    }
    this.clients.clear();
    this.wss.close();
  }
}
