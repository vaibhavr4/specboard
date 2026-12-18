// Wire contract between the Host daemon (src/daemon/relay.ts), the stateless passive-E2EE Relay
// (packages/relay/server.ts), and remote guest browsers (web/src/net.ts).
import type { EncryptedEnvelope } from './crypto.js';
import type { Role, SecurityMode } from './protocol.js';

export const GUEST_SESSION_COOKIE = 'sb_guest_sid';
export const RELAY_GRACE_MS = 60_000;

export interface RelayInviteRecord {
  id: string;
  /** SHA-256 hex digest of the invite secret (plaintext invite token is never sent to the Relay). */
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

/** Messages sent from the Host daemon over its single outbound WSS bridge to the Relay. */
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

/** Messages sent from the Relay back to the Host daemon over the outbound bridge. */
export type RelayToHostMsg =
  | { t: 'registered'; roomId: string; protocolVersion: number; reconnected?: boolean; peers?: RelayPeerInfo[] }
  | { t: 'peer_join'; peerId: string; role: Role; inviteId: string; name: string; epoch: number }
  | { t: 'peer_msg'; peerId: string; env: EncryptedEnvelope }
  | { t: 'peer_presence'; peerId: string; env: EncryptedEnvelope }
  | { t: 'peer_leave'; peerId: string }
  | { t: 'error'; message: string };

/** Frames sent between a remote guest browser and the Relay over /r/<roomId>/ws. */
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

export interface InviteSummary {
  id: string;
  role: Role;
  shareUrl: string;
  expiresAt: number;
  singleUse?: boolean;
}
