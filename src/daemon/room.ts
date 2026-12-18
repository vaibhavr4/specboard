// Authoritative RoomManager per daemon: owns shared room keys, Ed25519 host identity, invites,
// local guest sessions, Team Chat, moderation inbox, waiting-room knocks, revocation, and ~/.specboard/active-rooms.json.
import { randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  deriveRoomKeys,
  generateHostKeypair,
  generateRoomKey,
  roomIdFromPubKey,
  sha256Hex,
  type HostKeypair,
  type RoomKeys,
} from '../shared/crypto.js';
import {
  LIMITS,
  type ActorRef,
  type AudioMode,
  type PendingInboxItem,
  type Role,
  type RoomInfo,
  type SecurityMode,
  type TeamMessage,
  type WaitingKnock,
} from '../shared/protocol.js';
import { GUEST_SESSION_COOKIE, type InviteSummary, type RelayInviteRecord } from '../shared/relay-protocol.js';
import { sanitizeDisplayName, sanitizeText, uniqueDisplayName } from './sanitize.js';
import { parseCookies, tokenOk } from './security.js';

export const HOST_COLOR = '#0b7285';

/** Colorblind-friendly (Okabe-Ito inspired) palette distinct from Host teal. */
const PARTICIPANT_COLORS = [
  '#d97706', // amber
  '#2563eb', // blue
  '#7c3aed', // violet
  '#db2777', // magenta
  '#059669', // emerald
  '#dc2626', // vermilion
  '#0284c7', // sky
  '#ca8a04', // ochre
] as const;

const DEFAULT_INVITE_TTL_MIN = 240;
const MAX_INVITE_TTL_MIN = 24 * 60;
const MAX_INVITES_PER_ROOM = 50;
const MAX_REQUEST_IDS = 500;
const MAX_LOCAL_SESSIONS = LIMITS.maxParticipants * 2;
const ACTIVE_ROOMS_HEARTBEAT_MS = 60_000;

export type GuestRole = Exclude<Role, 'host'>;

/** Canonical userId for a relay peerId. */
export function peerUserId(peerId: string): string {
  return peerId.startsWith('p_') ? peerId : `p_${peerId}`;
}

export interface InviteRecord {
  id: string;
  /** Plaintext invite secret — kept strictly on the Host daemon (never sent to the Relay). */
  token: string;
  /** SHA-256 hex digest of `token` — safe to send to the Relay. */
  tokenHash: string;
  role: GuestRole;
  expiresAt: number;
  singleUse?: boolean;
  used?: boolean;
}

export interface LocalGuestSession {
  sid: string;
  userId: string;
  inviteId: string;
  actor: ActorRef;
  board: string;
  exp: number;
  admitted: boolean;
}

export interface RoomKnock extends WaitingKnock {
  peerId: string;
  userId: string;
  inviteId?: string;
  source: 'local' | 'relay';
}

export interface RoomState {
  board: string;
  roomId: string;
  roomKeyB64: string;
  roomKeys: RoomKeys;
  hostKeypair: HostKeypair;
  bridgeSecret: string;
  bridgeEpoch: number;
  relayUrl?: string;
  mode: SecurityMode;
  audioMode: AudioMode;
  presenterId: string;
  standby: boolean;
  relayState: NonNullable<RoomInfo['relayState']>;
  sharedFromLogId: number;
  /** Team Chat nextChatId snapshot at share time so guests never see pre-share solo notes. */
  sharedFromChatId: number;
  invites: Map<string, InviteRecord>;
  /** Tracks userId -> inviteId provenance for relay peers so kick/revoke can cascade cleanly. */
  peerInviteIds: Map<string, string>;
  /** Tracks userId -> invite role/expiry so single-use peers can reconnect after their invite is marked used. */
  peerInviteMeta: Map<string, { inviteId: string; role: GuestRole; expiresAt: number }>;
  teamChat: TeamMessage[];
  nextChatId: number;
  inbox: PendingInboxItem[];
  knocks: Map<string, RoomKnock>;
  revokedUsers: Set<string>;
  clientRequestIds: Set<string>;
  activeSessions: Map<string, LocalGuestSession>;
  taintedByRemoteInput: boolean;
}

export interface ShareOptions {
  relayUrl?: string;
  mode?: SecurityMode;
  audioMode?: AudioMode;
  defaultRole?: GuestRole;
  ttlMinutes?: number;
  singleUse?: boolean;
  /** Board's nextLogId at share time so guests never receive private pre-share transcript entries. */
  sharedFromLogId?: number;
}

export interface ActiveRoomsSnapshot {
  updatedAt: number;
  activeSharedRooms: number;
  boards: string[];
  taintedByRemoteInput: boolean;
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

export function normalizeRelayUrl(raw: string | undefined): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new Error('relayUrl must be a valid http(s) URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('relayUrl must use https:// (or http:// on loopback)');
  }
  if (u.username || u.password) {
    throw new Error('relayUrl must not contain credentials');
  }
  if (!isLoopbackHost(u.hostname) && u.protocol !== 'https:') {
    throw new Error('Remote relay URL must use https://');
  }
  return u.toString().replace(/\/+$/, '');
}

function clampTtlMinutes(raw?: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_INVITE_TTL_MIN;
  return Math.max(1, Math.min(MAX_INVITE_TTL_MIN, Math.floor(raw)));
}

export class RoomManager {
  private rooms = new Map<string, RoomState>();
  private soloChat = new Map<string, { nextId: number; messages: TeamMessage[] }>();
  private activeRoomsTimer?: NodeJS.Timeout;

  constructor(private dataDir: string, private localBaseUrl?: () => string) {
    this.writeActiveRoomsFile();
  }

  /** Deterministic colorblind-friendly color for a participant id. */
  colorFor(userId: string): string {
    if (userId === 'host') return HOST_COLOR;
    let h = 2166136261;
    for (let i = 0; i < userId.length; i++) {
      h ^= userId.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return PARTICIPANT_COLORS[(h >>> 0) % PARTICIPANT_COLORS.length]!;
  }

  /** Sanitize and disambiguate a participant display name within a board. */
  updateParticipantName(rawName: string, existingNames: Iterable<string>, fallback = 'Guest'): string {
    return uniqueDisplayName(rawName, existingNames, fallback);
  }

  get(board: string): RoomState | undefined {
    return this.rooms.get(board);
  }

  isShared(board: string): boolean {
    return this.rooms.has(board);
  }

  isStandby(board: string): boolean {
    return this.rooms.get(board)?.standby ?? false;
  }

  /** Runtime secrets for OutboundDlp so room keys, bridge secrets and invite tokens can never be drawn onto a board. */
  activeRoomKeys(): string[] {
    const out: string[] = [];
    for (const r of this.rooms.values()) {
      out.push(r.roomKeyB64, r.bridgeSecret);
      for (const inv of r.invites.values()) out.push(inv.token);
    }
    return out;
  }

  shareUrlFor(room: RoomState, invite: InviteRecord): string {
    if (room.relayUrl) {
      return `${room.relayUrl}/r/${room.roomId}#k=${room.roomKeyB64}&h=${room.hostKeypair.pubB64}&i=${invite.token}`;
    }
    const base = (this.localBaseUrl?.() ?? 'http://127.0.0.1:4777').replace(/\/+$/, '');
    return `${base}/b/${encodeURIComponent(room.board)}?guest=1#i=${invite.token}`;
  }

  private summarizeInvite(room: RoomState, inv: InviteRecord): InviteSummary {
    return {
      id: inv.id,
      role: inv.role,
      shareUrl: this.shareUrlFor(room, inv),
      expiresAt: inv.expiresAt,
      ...(inv.singleUse ? { singleUse: true } : {}),
    };
  }

  async share(
    board: string,
    opts: ShareOptions = {},
  ): Promise<{ room: RoomState; info: RoomInfo; invite: InviteSummary; reused: boolean; relayChanged: boolean }> {
    const relayUrl = normalizeRelayUrl(opts.relayUrl);
    const desiredRole: GuestRole = opts.defaultRole ?? 'editor';
    const existing = this.rooms.get(board);

    if (existing && existing.relayUrl === relayUrl) {
      // Idempotent share on same relayUrl: preserve keys, roomId, sessions, sharedFromLogId, and connected peers.
      if (opts.mode) existing.mode = opts.mode;
      if (opts.audioMode) existing.audioMode = opts.audioMode;
      this.pruneInvites(existing);

      const wantsFresh = opts.singleUse === true || opts.ttlMinutes !== undefined;
      let matching: InviteRecord | undefined;
      if (!wantsFresh) {
        for (const inv of existing.invites.values()) {
          if (inv.role === desiredRole && !inv.singleUse && !inv.used) { matching = inv; break; }
        }
      }
      const invite = matching
        ? this.summarizeInvite(existing, matching)
        : await this.createInvite(board, desiredRole, opts.ttlMinutes, opts.singleUse);
      this.writeActiveRoomsFile();
      this.syncActiveRoomsHeartbeat();
      return { room: existing, info: this.info(board), invite, reused: true, relayChanged: false };
    }

    const relayChanged = !!existing && existing.relayUrl !== relayUrl;
    const priorChat = existing
      ? { nextId: existing.nextChatId, messages: [...existing.teamChat] }
      : this.soloChat.get(board);

    const hostKeypair = await generateHostKeypair();
    const roomId = await roomIdFromPubKey(hostKeypair.pubB64);
    const roomKeyB64 = generateRoomKey();
    const roomKeys = await deriveRoomKeys(roomKeyB64, roomId);
    const bridgeSecret = randomBytes(32).toString('base64url');

    const room: RoomState = {
      board,
      roomId,
      roomKeyB64,
      roomKeys,
      hostKeypair,
      bridgeSecret,
      bridgeEpoch: 0,
      relayUrl,
      mode: opts.mode ?? existing?.mode ?? 'team',
      audioMode: opts.audioMode ?? existing?.audioMode ?? 'captions',
      presenterId: 'host',
      standby: false,
      relayState: relayUrl ? 'connecting' : 'disconnected',
      sharedFromLogId: opts.sharedFromLogId ?? existing?.sharedFromLogId ?? 1,
      sharedFromChatId: priorChat ? priorChat.nextId : 1,
      invites: new Map(),
      peerInviteIds: new Map(),
      peerInviteMeta: new Map(),
      teamChat: priorChat ? [...priorChat.messages] : [],
      nextChatId: priorChat ? priorChat.nextId : 1,
      inbox: [],
      knocks: new Map(),
      revokedUsers: new Set(),
      clientRequestIds: new Set(),
      activeSessions: new Map(),
      taintedByRemoteInput: false,
    };
    this.rooms.set(board, room);
    this.soloChat.delete(board);
    const invite = await this.createInvite(board, desiredRole, opts.ttlMinutes, opts.singleUse);
    this.writeActiveRoomsFile();
    this.syncActiveRoomsHeartbeat();
    return { room, info: this.info(board), invite, reused: false, relayChanged };
  }

  unshare(board: string): TeamMessage[] | null {
    const existing = this.rooms.get(board);
    if (!existing) return null;
    // Preserve Team Chat for solo Host so stopping sharing never wipes discussion history.
    if (existing.teamChat.length > 0) {
      this.soloChat.set(board, { nextId: existing.nextChatId, messages: [...existing.teamChat] });
    }
    this.rooms.delete(board);
    this.writeActiveRoomsFile();
    this.syncActiveRoomsHeartbeat();
    return [...existing.teamChat];
  }

  private pruneInvites(room: RoomState): void {
    const now = Date.now();
    for (const [id, inv] of room.invites) {
      if (inv.expiresAt < now || (inv.singleUse && inv.used)) {
        room.invites.delete(id);
      }
    }
  }

  async createInvite(board: string, role: Role, ttlMinutes?: number, singleUse?: boolean): Promise<InviteSummary> {
    const room = this.rooms.get(board);
    if (!room) throw new Error(`board '${board}' is not shared`);
    if (role === 'host') throw new Error('cannot create a host invite');
    this.pruneInvites(room);
    if (room.invites.size >= MAX_INVITES_PER_ROOM) {
      room.invites.delete(room.invites.keys().next().value!);
    }
    const token = randomBytes(18).toString('base64url');
    const tokenHash = await sha256Hex(token);
    const rec: InviteRecord = {
      id: `inv_${randomBytes(6).toString('base64url')}`,
      token,
      tokenHash,
      role,
      expiresAt: Date.now() + clampTtlMinutes(ttlMinutes) * 60_000,
      ...(singleUse ? { singleUse: true } : {}),
    };
    room.invites.set(rec.id, rec);
    return this.summarizeInvite(room, rec);
  }

  getValidInvite(board: string, inviteId: string): InviteRecord | undefined {
    const room = this.rooms.get(board);
    if (!room || !inviteId) return undefined;
    this.pruneInvites(room);
    const inv = room.invites.get(inviteId);
    if (!inv || (inv.singleUse && inv.used)) return undefined;
    return inv;
  }

  markInviteUsed(board: string, inviteId: string): boolean {
    const room = this.rooms.get(board);
    if (!room) return false;
    const inv = room.invites.get(inviteId);
    if (!inv || !inv.singleUse) return false;
    inv.used = true;
    room.invites.delete(inviteId);
    return true;
  }

  trackPeerInvite(board: string, userId: string, inviteId: string, role?: GuestRole, expiresAt?: number): void {
    const room = this.rooms.get(board);
    if (!room || !userId || !inviteId) return;
    room.peerInviteIds.set(userId, inviteId);
    if (role !== undefined && expiresAt !== undefined) {
      room.peerInviteMeta.set(userId, { inviteId, role, expiresAt });
    }
  }

  getPeerInviteMeta(board: string, userId: string): { inviteId: string; role: GuestRole; expiresAt: number } | undefined {
    const room = this.rooms.get(board);
    if (!room || room.revokedUsers.has(userId)) return undefined;
    return room.peerInviteMeta.get(userId);
  }

  untrackPeerInvite(board: string, userId: string): void {
    const room = this.rooms.get(board);
    if (!room) return;
    room.peerInviteIds.delete(userId);
    room.peerInviteMeta.delete(userId);
  }

  /**
   * Revoke an invite and cascade to all local sessions, relay peers, and pending knocks associated with it.
   * Returns `{ removed, revokedUserIds }` so Hub/Server can immediately disconnect them and kickInvite on the Relay.
   */
  revokeInvite(board: string, inviteId: string): { removed: boolean; revokedUserIds: string[] } {
    const room = this.rooms.get(board);
    if (!room) return { removed: false, revokedUserIds: [] };
    const hadInvite = room.invites.delete(inviteId);
    const revokedSet = new Set<string>();

    for (const [sid, sess] of room.activeSessions) {
      if (sess.inviteId === inviteId) {
        room.activeSessions.delete(sid);
        room.revokedUsers.add(sess.userId);
        revokedSet.add(sess.userId);
        if (room.presenterId === sess.userId) room.presenterId = 'host';
      }
    }
    for (const [uid, invId] of room.peerInviteIds) {
      if (invId === inviteId) {
        room.peerInviteIds.delete(uid);
        room.peerInviteMeta.delete(uid);
        room.revokedUsers.add(uid);
        revokedSet.add(uid);
        if (room.presenterId === uid) room.presenterId = 'host';
      }
    }
    for (const [uid, meta] of room.peerInviteMeta) {
      if (meta.inviteId === inviteId) {
        room.peerInviteMeta.delete(uid);
        room.revokedUsers.add(uid);
        revokedSet.add(uid);
        if (room.presenterId === uid) room.presenterId = 'host';
      }
    }
    for (const [kid, knock] of room.knocks) {
      if (knock.inviteId === inviteId || revokedSet.has(knock.userId)) {
        room.knocks.delete(kid);
        revokedSet.add(knock.userId);
      }
    }

    return { removed: hadInvite || revokedSet.size > 0, revokedUserIds: [...revokedSet] };
  }

  listInvites(board: string): InviteSummary[] {
    const room = this.rooms.get(board);
    if (!room) return [];
    this.pruneInvites(room);
    return [...room.invites.values()].map((inv) => this.summarizeInvite(room, inv));
  }

  /** Safe invite list for the Relay containing ONLY SHA-256 token hashes — never plaintext tokens. */
  relayInvites(board: string): RelayInviteRecord[] {
    const room = this.rooms.get(board);
    if (!room) return [];
    this.pruneInvites(room);
    return [...room.invites.values()].map((inv) => ({
      id: inv.id,
      tokenHash: inv.tokenHash,
      role: inv.role,
      expiresAt: inv.expiresAt,
      ...(inv.singleUse ? { singleUse: true } : {}),
    }));
  }

  /** Alias for `relayInvites` (strictly hashed tokens only). */
  getInviteRecords(board: string): RelayInviteRecord[] {
    return this.relayInvites(board);
  }

  redeemLocalInvite(
    board: string,
    inviteToken: string,
    rawName: string,
    opts?: { connectedUserIds?: ReadonlySet<string>; existingNames?: Iterable<string>; existingCookie?: string },
  ): { sid: string; userId: string; inviteId: string; actor: ActorRef; cookie: string; waiting: boolean } | null {
    const room = this.rooms.get(board);
    if (!room || !inviteToken) return null;
    this.pruneInvites(room);
    const now = Date.now();

    // If the caller already presents a valid, non-revoked guest session cookie for this board,
    // reuse that identity instead of minting a duplicate userId on repeated /join-local calls.
    if (opts?.existingCookie) {
      const existing = this.resolveGuestSession(opts.existingCookie, board);
      if (existing) {
        const exp = Math.min(existing.exp, now + 12 * 60 * 60 * 1000);
        const maxAge = Math.max(1, Math.floor((exp - now) / 1000));
        const cookie = `${GUEST_SESSION_COOKIE}=${existing.sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
        return {
          sid: existing.sid,
          userId: existing.userId,
          inviteId: existing.inviteId,
          actor: existing.actor,
          cookie,
          waiting: !existing.admitted,
        };
      }
    }

    let matched: InviteRecord | undefined;
    for (const inv of room.invites.values()) {
      if (inv.singleUse && inv.used) continue;
      if (tokenOk(inviteToken, inv.token)) { matched = inv; break; }
    }
    if (!matched) return null;

    for (const [k, s] of room.activeSessions) {
      if (s.exp < now || room.revokedUsers.has(s.userId)) room.activeSessions.delete(k);
    }
    // Never evict a currently connected session when at cap; only evict disconnected sessions.
    if (room.activeSessions.size >= MAX_LOCAL_SESSIONS) {
      let evictKey: string | undefined;
      for (const [k, s] of room.activeSessions) {
        if (!opts?.connectedUserIds?.has(s.userId)) { evictKey = k; break; }
      }
      if (!evictKey) return null;
      room.activeSessions.delete(evictKey);
    }

    if (matched.singleUse) {
      matched.used = true;
      room.invites.delete(matched.id);
    }

    const usedNames: string[] = [];
    if (opts?.existingNames) {
      for (const n of opts.existingNames) usedNames.push(n);
    }
    for (const s of room.activeSessions.values()) usedNames.push(s.actor.name);

    const userId = `u_${randomBytes(8).toString('base64url')}`;
    const sid = randomBytes(24).toString('base64url');
    const name = uniqueDisplayName(rawName, usedNames, 'Guest');
    const admitted = room.mode !== 'moderated';
    const actor: ActorRef = {
      id: userId,
      name,
      role: matched.role,
      trustTier: room.mode === 'team' ? 'teammate' : 'untrusted_guest',
      color: this.colorFor(userId),
    };
    const exp = Math.min(matched.expiresAt, now + 12 * 60 * 60 * 1000);
    const maxAge = Math.max(1, Math.floor((exp - now) / 1000));
    room.activeSessions.set(sid, { sid, userId, inviteId: matched.id, actor, board, exp, admitted });
    const cookie = `${GUEST_SESSION_COOKIE}=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
    return { sid, userId, inviteId: matched.id, actor, cookie, waiting: !admitted };
  }

  resolveGuestSession(cookieHeader: string | undefined, board?: string): LocalGuestSession | null {
    const sid = parseCookies(cookieHeader)[GUEST_SESSION_COOKIE];
    if (!sid) return null;
    const now = Date.now();
    const targets = board ? (this.rooms.get(board) ? [this.rooms.get(board)!] : []) : [...this.rooms.values()];
    for (const room of targets) {
      const s = room.activeSessions.get(sid);
      if (!s) continue;
      if (s.exp < now || room.revokedUsers.has(s.userId)) {
        room.activeSessions.delete(sid);
        return null;
      }
      return s;
    }
    return null;
  }

  isLocalSessionValid(board: string, sid?: string): boolean {
    if (!sid) return false;
    const room = this.rooms.get(board);
    if (!room) return false;
    const s = room.activeSessions.get(sid);
    if (!s) return false;
    if (s.exp < Date.now() || room.revokedUsers.has(s.userId)) {
      room.activeSessions.delete(sid);
      return false;
    }
    return true;
  }

  getLocalSessionBySid(board: string, sid?: string): LocalGuestSession | undefined {
    if (!sid) return undefined;
    return this.rooms.get(board)?.activeSessions.get(sid);
  }

  admitLocalSession(board: string, userId: string, role?: GuestRole): LocalGuestSession | undefined {
    const room = this.rooms.get(board);
    if (!room) return undefined;
    let updated: LocalGuestSession | undefined;
    for (const s of room.activeSessions.values()) {
      if (s.userId !== userId) continue;
      s.admitted = true;
      if (role) s.actor = { ...s.actor, role };
      updated = s;
    }
    return updated;
  }

  denyLocalSession(board: string, userId: string): void {
    const room = this.rooms.get(board);
    if (!room) return;
    for (const [sid, s] of room.activeSessions) {
      if (s.userId === userId) room.activeSessions.delete(sid);
    }
  }

  info(board: string, opts: { redactShareUrl?: boolean } = {}): RoomInfo {
    const r = this.rooms.get(board);
    if (!r) {
      return { shared: false, mode: 'team', audioMode: 'captions', presenterId: 'host', standby: false };
    }
    this.pruneInvites(r);
    const primary = r.invites.values().next().value;
    const shareUrl = !opts.redactShareUrl && primary ? this.shareUrlFor(r, primary) : undefined;
    return {
      shared: true,
      roomId: r.roomId,
      ...(shareUrl ? { shareUrl } : {}),
      ...(r.relayUrl ? { relayUrl: r.relayUrl } : {}),
      mode: r.mode,
      audioMode: r.audioMode,
      presenterId: r.presenterId,
      standby: r.standby,
      relayState: r.relayState,
      pendingInboxCount: r.inbox.length,
      waitingCount: r.knocks.size,
    };
  }

  setRelayState(board: string, state: NonNullable<RoomInfo['relayState']>): void {
    const r = this.rooms.get(board);
    if (r) r.relayState = state;
  }

  setMode(board: string, mode: SecurityMode): boolean {
    const r = this.rooms.get(board);
    if (!r) return false;
    r.mode = mode;
    return true;
  }

  setAudioMode(board: string, audioMode: AudioMode): boolean {
    const r = this.rooms.get(board);
    if (!r) return false;
    r.audioMode = audioMode;
    return true;
  }

  setStandby(board: string, standby: boolean): boolean {
    const r = this.rooms.get(board);
    if (!r) return false;
    r.standby = standby;
    return true;
  }

  setPresenter(board: string, userId: string): boolean {
    const r = this.rooms.get(board);
    if (!r) return false;
    r.presenterId = userId;
    return true;
  }

  nextBridgeEpoch(board: string): number {
    const r = this.rooms.get(board);
    if (!r) return 1;
    r.bridgeEpoch += 1;
    return r.bridgeEpoch;
  }

  /** Append to human-only Team Chat (capped at LIMITS.maxTeamChat; NEVER routed to EventQueue). */
  addTeamChat(board: string, actor: ActorRef, text: string, stepId?: string): TeamMessage {
    const clean = sanitizeText(text, 1500).trim();
    const r = this.rooms.get(board);
    if (r) {
      const msg: TeamMessage = { id: r.nextChatId++, actor, text: clean, ts: Date.now(), ...(stepId ? { stepId } : {}) };
      r.teamChat.push(msg);
      if (r.teamChat.length > LIMITS.maxTeamChat) r.teamChat.splice(0, r.teamChat.length - LIMITS.maxTeamChat);
      return msg;
    }
    let solo = this.soloChat.get(board);
    if (!solo) { solo = { nextId: 1, messages: [] }; this.soloChat.set(board, solo); }
    const msg: TeamMessage = { id: solo.nextId++, actor, text: clean, ts: Date.now(), ...(stepId ? { stepId } : {}) };
    solo.messages.push(msg);
    if (solo.messages.length > LIMITS.maxTeamChat) solo.messages.splice(0, solo.messages.length - LIMITS.maxTeamChat);
    return msg;
  }

  getTeamChat(board: string, minId = 1): TeamMessage[] {
    const r = this.rooms.get(board);
    const list = r ? r.teamChat : (this.soloChat.get(board)?.messages ?? []);
    return minId > 1 ? list.filter((m) => m.id >= minId) : [...list];
  }

  getTeamChatMessage(board: string, messageId: number): TeamMessage | undefined {
    const list = this.rooms.get(board)?.teamChat ?? this.soloChat.get(board)?.messages;
    return list?.find((m) => m.id === messageId);
  }

  markTeamChatEscalated(board: string, messageId: number): TeamMessage | undefined {
    const found = this.getTeamChatMessage(board, messageId);
    if (!found || found.escalated) return undefined;
    found.escalated = true;
    return found;
  }

  enqueueInbox(board: string, item: Omit<PendingInboxItem, 'id' | 'ts'>): PendingInboxItem | null {
    const r = this.rooms.get(board);
    if (!r || r.inbox.length >= LIMITS.maxInbox) return null;
    const full: PendingInboxItem = {
      ...item,
      id: `in_${randomBytes(6).toString('base64url')}`,
      ts: Date.now(),
    };
    r.inbox.push(full);
    return full;
  }

  getInbox(board: string): PendingInboxItem[] {
    return [...(this.rooms.get(board)?.inbox ?? [])];
  }

  getInboxItem(board: string, itemId: string): PendingInboxItem | undefined {
    return this.rooms.get(board)?.inbox.find((i) => i.id === itemId);
  }

  popInbox(board: string, itemId: string): PendingInboxItem | undefined {
    const r = this.rooms.get(board);
    if (!r) return undefined;
    const idx = r.inbox.findIndex((i) => i.id === itemId);
    if (idx < 0) return undefined;
    return r.inbox.splice(idx, 1)[0];
  }

  drainInbox(board: string): PendingInboxItem[] {
    const r = this.rooms.get(board);
    if (!r) return [];
    return r.inbox.splice(0, r.inbox.length);
  }

  /** Add or replace a waiting-room knock (deduped by peerId so reconnects never flood the waiting room). */
  addKnock(
    board: string,
    peerId: string,
    rawName: string,
    role: Role,
    opts?: { inviteId?: string; source?: 'local' | 'relay' },
  ): RoomKnock | null {
    const r = this.rooms.get(board);
    if (!r) return null;
    const source = opts?.source ?? 'relay';
    const userId = source === 'relay' ? peerUserId(peerId) : peerId;
    const safeRole: Role = role === 'host' ? 'commenter' : role;

    // Deduplicate by peerId: replace existing knock rather than appending duplicates.
    for (const [existingId, existing] of r.knocks) {
      if (existing.peerId === peerId) {
        r.knocks.delete(existingId);
      }
    }

    if (r.knocks.size >= LIMITS.maxParticipants * 2) return null;
    const knock: RoomKnock = {
      knockId: `kn_${randomBytes(6).toString('base64url')}`,
      peerId,
      userId,
      ...(opts?.inviteId ? { inviteId: opts.inviteId } : {}),
      source,
      name: sanitizeDisplayName(rawName, 'Guest'),
      requestedRole: safeRole,
      ts: Date.now(),
    };
    r.knocks.set(knock.knockId, knock);
    return knock;
  }

  getKnocks(board: string): WaitingKnock[] {
    const r = this.rooms.get(board);
    if (!r) return [];
    return [...r.knocks.values()].map(({ knockId, name, requestedRole, ts }) => ({ knockId, name, requestedRole, ts }));
  }

  getRawKnocks(board: string): RoomKnock[] {
    const r = this.rooms.get(board);
    if (!r) return [];
    return [...r.knocks.values()];
  }

  resolveKnock(board: string, knockId: string): RoomKnock | undefined {
    const r = this.rooms.get(board);
    if (!r) return undefined;
    const k = r.knocks.get(knockId);
    if (k) r.knocks.delete(knockId);
    return k;
  }

  removeKnockByPeer(board: string, peerId: string): boolean {
    const r = this.rooms.get(board);
    if (!r) return false;
    let removed = false;
    for (const [id, k] of r.knocks) {
      if (k.peerId === peerId || k.userId === peerId) { r.knocks.delete(id); removed = true; }
    }
    return removed;
  }

  /**
   * Kick & revoke a single non-host user by default (leaving innocent bystanders on a shared invite connected).
   * Deletes their local session(s), pending knocks, peer invite binding, and queued inbox items.
   * Pass `{ revokeInvite: true }` to explicitly revoke the invite and cascade to all sessions minted from it.
   */
  kickUser(board: string, userId: string, opts?: { revokeInvite?: boolean }): { revokedInviteId?: string; revokedUserIds: string[] } {
    const r = this.rooms.get(board);
    if (!r || userId === 'host') return { revokedUserIds: [] };
    r.revokedUsers.add(userId);
    const revokedSet = new Set<string>([userId]);

    let inviteId: string | undefined;
    for (const [sid, sess] of r.activeSessions) {
      if (sess.userId === userId) {
        if (!inviteId) inviteId = sess.inviteId;
        r.activeSessions.delete(sid);
      }
    }
    const peerInv = r.peerInviteIds.get(userId);
    if (peerInv) {
      if (!inviteId) inviteId = peerInv;
      r.peerInviteIds.delete(userId);
    }
    const peerMeta = r.peerInviteMeta.get(userId);
    if (peerMeta) {
      if (!inviteId) inviteId = peerMeta.inviteId;
      r.peerInviteMeta.delete(userId);
    }
    for (const [kid, k] of r.knocks) {
      if (k.userId === userId || k.peerId === userId) {
        if (!inviteId && k.inviteId) inviteId = k.inviteId;
        r.knocks.delete(kid);
      }
    }
    r.inbox = r.inbox.filter((it) => it.actor.id !== userId);
    if (r.presenterId === userId) r.presenterId = 'host';

    let revokedInviteId: string | undefined;
    if (opts?.revokeInvite === true && inviteId) {
      const cascaded = this.revokeInvite(board, inviteId);
      for (const uid of cascaded.revokedUserIds) revokedSet.add(uid);
      r.inbox = r.inbox.filter((it) => !revokedSet.has(it.actor.id));
      revokedInviteId = inviteId;
    }
    return { ...(revokedInviteId ? { revokedInviteId } : {}), revokedUserIds: [...revokedSet] };
  }

  revokeUser(board: string, userId: string): void {
    this.kickUser(board, userId, { revokeInvite: false });
  }

  isRevoked(board: string, userId: string): boolean {
    return this.rooms.get(board)?.revokedUsers.has(userId) ?? false;
  }

  /** Idempotency check for `send` clientRequestId; returns true if already seen, otherwise records it and returns false. */
  hasOrRecordRequestId(board: string, key: string): boolean {
    const r = this.rooms.get(board);
    if (!r) return false;
    if (r.clientRequestIds.has(key)) return true;
    if (r.clientRequestIds.size >= MAX_REQUEST_IDS) {
      r.clientRequestIds.delete(r.clientRequestIds.keys().next().value!);
    }
    r.clientRequestIds.add(key);
    return false;
  }

  /** Mark that this room received remote (non-host) input and update active-rooms.json for Claude Code PreToolUse hooks. */
  recordRemoteInput(board: string): void {
    const r = this.rooms.get(board);
    if (!r) return;
    if (!r.taintedByRemoteInput) {
      r.taintedByRemoteInput = true;
      this.writeActiveRoomsFile();
    }
  }

  activeRoomsSnapshot(): ActiveRoomsSnapshot {
    const boards = [...this.rooms.keys()];
    let tainted = false;
    for (const r of this.rooms.values()) {
      if (r.taintedByRemoteInput) { tainted = true; break; }
    }
    return {
      updatedAt: Date.now(),
      activeSharedRooms: boards.length,
      boards,
      taintedByRemoteInput: tainted,
    };
  }

  private syncActiveRoomsHeartbeat(): void {
    if (this.rooms.size > 0 && !this.activeRoomsTimer) {
      this.activeRoomsTimer = setInterval(() => this.writeActiveRoomsFile(), ACTIVE_ROOMS_HEARTBEAT_MS);
      this.activeRoomsTimer.unref();
    } else if (this.rooms.size === 0 && this.activeRoomsTimer) {
      clearInterval(this.activeRoomsTimer);
      this.activeRoomsTimer = undefined;
    }
  }

  private writeActiveRoomsFile(): void {
    try {
      mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
      const file = join(this.dataDir, 'active-rooms.json');
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.activeRoomsSnapshot(), null, 2), { mode: 0o600 });
      renameSync(tmp, file);
    } catch (err) {
      console.error(`[specboard] could not write active-rooms.json: ${(err as NodeJS.ErrnoException).code ?? (err as Error).name}`);
    }
  }

  close(): void {
    if (this.activeRoomsTimer) {
      clearInterval(this.activeRoomsTimer);
      this.activeRoomsTimer = undefined;
    }
    this.rooms.clear();
    this.soloChat.clear();
    this.writeActiveRoomsFile();
  }
}
