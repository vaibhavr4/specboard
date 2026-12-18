// Shared contract between the daemon, MCP server, CLI, relay and browser page.
// Keep this file dependency-light: it is imported by the web bundle too.
import type { BoardPatch } from './patch.js';
import { z } from 'zod';

export const PROTOCOL_VERSION = 2;

export const LIMITS = {
  maxNodes: 300,
  maxEdges: 600,
  maxSections: 50,
  maxOps: 200,
  maxLabel: 160,
  maxText: 4000,
  maxSteps: 100,
  maxCues: 20,
  maxLog: 500,
  maxHistory: 20,
  maxAudioBytes: 10 * 1024 * 1024,
  maxTtsChars: 2000,
  maxEvents: 200,
  maxTeamChat: 200,
  maxInbox: 50,
  maxParticipants: 25,
} as const;

/**
 * Board / node / section ids. Restricted so they are safe in file names and URLs, and so they can never collide with
 * `Object.prototype` members (ids key plain objects inside the layout library) or with the `all` reference.
 */
export const Id = z.string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/, 'id must match [A-Za-z0-9][A-Za-z0-9_.-]{0,63}')
  .refine((v) => v !== 'all' && !(v in Object.prototype), 'that id is reserved, pick another');
/** Scene coordinate: bounded so a stray value cannot overflow layout or the page. */
export const Coord = z.number().finite().min(-1e6).max(1e6);
/** Anything that can be targeted by a cue: node, section, edge (`from:to`) or `all`. */
export const Ref = z.string().min(1).max(130);

export const NodeKind = z.enum(['default', 'service', 'store', 'queue', 'actor', 'external', 'note']);
export type NodeKind = z.infer<typeof NodeKind>;

// ------------------------------------------------------------------ identity & provenance
export const RoleSchema = z.enum(['host', 'editor', 'commenter', 'viewer']);
export type Role = z.infer<typeof RoleSchema>;

export const TrustTierSchema = z.enum(['trusted_host', 'teammate', 'untrusted_guest']);
export type TrustTier = z.infer<typeof TrustTierSchema>;

export const OriginSchema = z.enum(['host', 'agent', 'remote']);
export type Origin = z.infer<typeof OriginSchema>;

export const SecurityModeSchema = z.enum(['team', 'moderated']);
export type SecurityMode = z.infer<typeof SecurityModeSchema>;

export const AudioModeSchema = z.enum(['captions', 'host_audio']);
export type AudioMode = z.infer<typeof AudioModeSchema>;

export interface ActorRef {
  id: string;
  name: string;
  role: Role;
  trustTier: TrustTier;
  color?: string;
}

export type ParticipantActivity = 'idle' | 'typing' | 'dictating' | 'editing';

export interface Participant {
  id: string;
  name: string;
  role: Role;
  trustTier: TrustTier;
  color: string;
  connected: boolean;
  activity?: ParticipantActivity;
}

export interface AgentStatus {
  state: 'idle' | 'listening' | 'batching' | 'thinking' | 'working' | 'speaking' | 'standby';
  addressing?: string[];
  queuedCount?: number;
  since: number;
}

export interface RoomInfo {
  shared: boolean;
  roomId?: string;
  shareUrl?: string;
  relayUrl?: string;
  mode: SecurityMode;
  audioMode: AudioMode;
  presenterId?: string;
  standby: boolean;
  relayState?: 'disconnected' | 'connecting' | 'connected' | 'reconnecting';
  pendingInboxCount?: number;
  waitingCount?: number;
}

export interface TeamMessage {
  id: number;
  actor: ActorRef;
  text: string;
  ts: number;
  stepId?: string;
  escalated?: boolean;
}

export interface PendingInboxItem {
  id: string;
  ts: number;
  actor: ActorRef;
  kind: 'question' | 'board_edits';
  text?: string;
  via?: 'voice' | 'text';
  stepId?: string;
  selection?: string[];
  edits?: BoardEdits;
  note?: string;
  summary?: string;
  baseRev?: number;
  editBaseRevs?: Record<string, number>;
  clientRequestId?: string;
  /** Number of invisible Unicode characters stripped at ingest (surfaced to Host in Inbox). */
  strippedHidden?: number;
  /** Set if approval failed with a conflict or op error so the Host sees why. */
  lastError?: string;
}

export interface WaitingKnock {
  knockId: string;
  name: string;
  requestedRole: Role;
  ts: number;
}

export interface PresenceUpdate {
  userId: string;
  name: string;
  color: string;
  pointer?: { x: number; y: number; tool?: 'pointer' | 'laser' } | null;
  selected?: string[];
  activity?: ParticipantActivity;
}

export interface StageBeat {
  epoch: number;
  stepId: string | null;
  stepIndex: number | null;
  sentenceStart: number;
  sentenceEnd: number;
  status: Playback['status'];
  speed: number;
}

// ---------------------------------------------------------------- operations
const SectionOp = z.object({
  op: z.literal('section'),
  id: Id,
  title: z.string().min(1).max(120),
  parent: Id.optional().describe('Parent section id, for high-level → low-level drill-down navigation'),
  spec: z.string().max(200).optional().describe('Link to a spec heading, e.g. "docs/spec.md#auth-flow"'),
});
const NodeOp = z.object({
  op: z.literal('node'),
  id: Id,
  label: z.string().min(1).max(LIMITS.maxLabel),
  kind: NodeKind.optional(),
  section: Id.optional(),
  detail: z.string().max(500).optional().describe('Longer note shown on hover / used in transcript context'),
  x: Coord.optional().describe('Pin an explicit position; omit to auto-layout'),
  y: Coord.optional(),
});
const EdgeOp = z.object({
  op: z.literal('edge'),
  from: Id,
  to: Id,
  label: z.string().max(LIMITS.maxLabel).optional(),
  dashed: z.boolean().optional(),
  id: Id.optional(),
});
const UpdateOp = z.object({
  op: z.literal('update'),
  id: Ref,
  label: z.string().min(1).max(LIMITS.maxLabel).optional(),
  title: z.string().min(1).max(120).optional(),
  kind: NodeKind.optional(),
  section: Id.optional(),
  detail: z.string().max(500).optional(),
  dashed: z.boolean().optional(),
  x: Coord.optional(),
  y: Coord.optional(),
});
const RemoveOp = z.object({ op: z.literal('remove'), id: Ref });
const ClearOp = z.object({ op: z.literal('clear') });
const UndoOp = z.object({ op: z.literal('undo') });

export const Op = z.discriminatedUnion('op', [SectionOp, NodeOp, EdgeOp, UpdateOp, RemoveOp, ClearOp, UndoOp]);
export type Op = z.infer<typeof Op>;

// --------------------------------------------------------------------- cues
const Target = z.union([Ref, z.array(Ref).min(1).max(50)]);
export const Cue = z.discriminatedUnion('cue', [
  z.object({ cue: z.literal('focus'), target: Target, at: z.string().max(80).optional() }),
  z.object({ cue: z.literal('point'), target: Target, at: z.string().max(80).optional() }),
  z.object({ cue: z.literal('pulse'), target: Target, at: z.string().max(80).optional() }),
  z.object({ cue: z.literal('play') }),
  z.object({ cue: z.literal('pause') }),
  z.object({ cue: z.literal('goto'), step: Id }),
]);
export type Cue = z.infer<typeof Cue>;

export const Step = z.object({
  id: Id,
  say: z.string().min(1).max(LIMITS.maxText).describe('Narration. Spoken aloud and shown in the transcript.'),
  section: Id.optional().describe('Section to zoom to when this step starts (default camera). Frames that section and its own nodes, not its child sections.'),
  show: z.array(Ref).max(100).optional().describe('Element/section ids revealed when this step starts. A section id reveals its frame and its own nodes, NOT its child sections: list a child section in a later step to drill down. Ids never listed in any step are always visible.'),
  cues: z.array(Cue).max(LIMITS.maxCues).optional(),
});
export type Step = z.infer<typeof Step>;

// -------------------------------------------------------------------- model
export interface NodeModel {
  id: string; label: string; kind: NodeKind; section?: string; detail?: string;
  x?: number; y?: number; w: number; h: number;
  updatedBy?: ActorRef;
  /** Sticky per-field provenance (never overwritten by position-only drags). */
  labelOrigin?: Origin;
  detailOrigin?: Origin;
  /** Board revision at which this node's text/properties last changed (for true conflict checks). */
  updatedAtRev?: number;
}
export interface EdgeModel {
  id: string; from: string; to: string; label?: string; dashed?: boolean;
  updatedBy?: ActorRef;
  labelOrigin?: Origin;
  updatedAtRev?: number;
}
export interface SectionModel { id: string; title: string; parent?: string; spec?: string; x: number; y: number }
export interface LogEntry {
  id: number; role: 'agent' | 'user'; text: string; ts: number; stepId?: string; via?: 'voice' | 'text';
  actor?: ActorRef; origin?: Origin; to?: string[]; replyToSeq?: number[];
}
export interface Board {
  id: string; title: string; rev: number;
  sections: SectionModel[]; nodes: NodeModel[]; edges: EdgeModel[];
  script: Step[]; log: LogEntry[]; nextLogId: number;
}
export interface Playback { stepId: string | null; status: 'idle' | 'playing' | 'paused' | 'done' }

// ------------------------------------------------------------------- events
// What the agent hears from the user(s). Delivered attached to tool results,
// by long-poll (board_events), or via optional webhook.
export type UserEvent =
  | {
      type: 'question'; text: string; via: 'voice' | 'text'; stepId?: string; selection?: string[];
      actor?: ActorRef;
      /** Set when a Team Chat message was escalated: preserves original guest provenance even when Host clicked Escalate. */
      quotedActor?: ActorRef;
      quotedText?: string;
      escalatedBy?: ActorRef;
    }
  | { type: 'stop'; stepId?: string; actor?: ActorRef }
  | { type: 'resume'; stepId?: string; actor?: ActorRef }
  | { type: 'edited'; ids: string[]; summary: string; actor?: ActorRef }
  /** The user changed the board by hand and pressed "Send to agent". The changes are already on the board. */
  | {
      type: 'board_edits'; summary: string; note?: string; stepId?: string; actor?: ActorRef;
      added: AddedNode[]; connected: string[]; renamed: Renamed[]; removed: string[]; skipped?: string[];
    }
  | { type: 'done'; actor?: ActorRef };
export interface AddedNode { id: string; label: string; kind: NodeKind; section?: string }
export interface Renamed { id: string; from: string; to: string }
export type StoredEvent = UserEvent & { seq: number; ts: number };

// --------------------------------------------------------- browser <-> daemon
export type ServerMsg =
  | { t: 'state'; board: Board; playback: Playback; reset?: boolean; seq: number }
  /** What changed since message `seq - 1` (see shared/patch.ts). A page that missed one asks for `resync`. */
  | { t: 'patch'; patch: BoardPatch; playback: Playback; seq: number }
  | { t: 'cues'; cues: Cue[] }
  | { t: 'say'; text: string; id: number; to?: string[]; replyToSeq?: number[] }
  | { t: 'snapshot'; reqId: string; canonicalOnly?: boolean }
  /** Another tab (or newly granted presenter) took over presenting: stop talking now, without telling the agent. */
  | { t: 'hush'; epoch: number }
  /** Answer to this page's own `send`: `refs` are the sketched elements that are now board items (the page removes them). */
  | { t: 'sent'; ok: boolean; refs?: string[]; summary?: string; error?: string; conflict?: boolean; conflictIds?: string[]; queued?: boolean; clientRequestId?: string }
  /** Follow-up to a moderated queued `send` / `question` once the Host approves or drops it. */
  | { t: 'inbox_resolved'; itemId: string; action: 'approved' | 'dropped' | 'conflict'; clientRequestId?: string; refs?: string[]; summary?: string; error?: string }
  | { t: 'welcome'; me: ActorRef; room: RoomInfo; participants: Participant[]; agentStatus: AgentStatus; teamChat: TeamMessage[]; inbox?: PendingInboxItem[]; knocks?: WaitingKnock[]; stageBeat?: StageBeat | null }
  | { t: 'room'; room: RoomInfo; participants: Participant[] }
  | { t: 'stage_beat'; beat: StageBeat }
  | { t: 'agent_status'; status: AgentStatus }
  | { t: 'presence'; update: PresenceUpdate }
  | { t: 'presence_leave'; userId: string }
  | { t: 'team_chat'; message: TeamMessage }
  | { t: 'inbox'; items: PendingInboxItem[]; knocks: WaitingKnock[] }
  | { t: 'host_reconnecting'; graceMs: number }
  | { t: 'host_reconnected'; resyncRequired?: boolean }
  | { t: 'kicked'; reason?: string }
  | { t: 'error'; message: string; code?: string };

/**
 * What the user changed by hand since the agent last drew, as the page found it (see shared/edits.ts).
 * Caps are tightened so a single submission stays well within LIMITS.maxOps (200).
 */
export const BoardEditsSchema = z.object({
  added: z.array(z.object({
    ref: z.string().min(1).max(140),
    label: z.string().min(1).max(500),
    shape: z.enum(['box', 'ellipse', 'diamond', 'text']),
    x: Coord, y: Coord,
  })).max(50),
  connected: z.array(z.object({
    ref: z.string().min(1).max(140),
    from: z.string().min(1).max(150),
    to: z.string().min(1).max(150),
    label: z.string().max(LIMITS.maxLabel).optional(),
  })).max(80),
  renamed: z.array(z.object({ id: z.string().min(1).max(130), label: z.string().max(LIMITS.maxLabel) })).max(100),
  removed: z.array(z.string().min(1).max(130)).max(100),
});
export type BoardEdits = z.infer<typeof BoardEditsSchema>;

export const ClientMsgSchema = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('event'),
    event: z.discriminatedUnion('type', [
      z.object({ type: z.literal('question'), text: z.string().min(1).max(2000), via: z.enum(['voice', 'text']), stepId: Id.optional(), selection: z.array(Ref).max(50).optional() }),
      z.object({ type: z.literal('stop'), stepId: Id.optional() }),
      z.object({ type: z.literal('resume'), stepId: Id.optional() }),
    ]),
  }),
  z.object({
    t: z.literal('playback'),
    playback: z.object({ stepId: Id.nullable(), status: z.enum(['idle', 'playing', 'paused', 'done']) }),
    /** The newest `hush` epoch this page has received. A report that predates the page's own hush is stale and ignored. */
    seen: z.number().int().min(0).optional(),
    entry: z.object({ stepId: Id, text: z.string().max(LIMITS.maxText) }).optional(),
  }),
  z.object({
    t: z.literal('stage_beat'),
    beat: z.object({
      epoch: z.number().int().min(0),
      stepId: Id.nullable(),
      stepIndex: z.number().int().min(0).max(LIMITS.maxSteps).nullable(),
      sentenceStart: z.number().int().min(0).max(LIMITS.maxText),
      sentenceEnd: z.number().int().min(0).max(LIMITS.maxText),
      status: z.enum(['idle', 'playing', 'paused', 'done']),
      speed: z.number().finite().min(0.25).max(4),
    }),
  }),
  /** Whether the page is on screen. Among pages the user has not acted in, a visible one presents rather than a background tab. */
  z.object({ t: z.literal('visible'), visible: z.boolean() }),
  z.object({ t: z.literal('resync') }),
  /** "Send to agent": the user's hand edits plus an optional note and base revision(s) for conflict detection. */
  z.object({
    t: z.literal('send'),
    edits: BoardEditsSchema,
    note: z.string().max(2000).optional(),
    stepId: Id.optional(),
    baseRev: z.number().int().min(0).optional(),
    editBaseRevs: z.record(z.string().max(130), z.number().int().min(0)).optional(),
    clientRequestId: z.string().min(1).max(64).optional(),
  }),
  z.object({ t: z.literal('moved'), moves: z.array(z.object({ id: Ref, x: Coord, y: Coord })).max(LIMITS.maxNodes) }),
  /** Ephemeral presence (cursors, selection, activity). Never persisted or written to BoardStore. */
  z.object({
    t: z.literal('presence'),
    pointer: z.object({ x: Coord, y: Coord, tool: z.enum(['pointer', 'laser']).optional() }).nullable().optional(),
    selected: z.array(Ref).max(30).optional(),
    activity: z.enum(['idle', 'typing', 'dictating', 'editing']).optional(),
  }),
  /** Human-only Team Chat (0 LLM tokens, never reaches EventQueue unless explicitly escalated). */
  z.object({ t: z.literal('team_chat'), text: z.string().min(1).max(1500), stepId: Id.optional() }),
  /** Promote a Team Chat message into an Ask AI question. */
  z.object({ t: z.literal('escalate_chat'), messageId: z.number().int().min(1), note: z.string().max(500).optional() }),
  /** Host-only room controls (strictly rejected for non-host clients by the daemon). */
  z.object({ t: z.literal('set_standby'), standby: z.boolean() }),
  z.object({ t: z.literal('set_audio_mode'), audioMode: AudioModeSchema }),
  z.object({ t: z.literal('set_security_mode'), mode: SecurityModeSchema }),
  z.object({ t: z.literal('grant_presenter'), userId: z.string().min(1).max(64) }),
  z.object({ t: z.literal('inbox_action'), itemId: z.string().min(1).max(64).optional(), action: z.enum(['approve', 'approve_all', 'drop']), editedText: z.string().max(2000).optional() }),
  z.object({ t: z.literal('knock_action'), knockId: z.string().min(1).max(64), action: z.enum(['admit', 'deny']), role: RoleSchema.optional() }),
  z.object({ t: z.literal('kick'), userId: z.string().min(1).max(64), revokeInvite: z.boolean().optional() }),
]);
export type ClientMsg = z.infer<typeof ClientMsgSchema>;
