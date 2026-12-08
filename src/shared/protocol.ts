// Shared contract between the daemon, MCP server, CLI and browser page.
// Keep this file dependency-light: it is imported by the web bundle too.
import type { BoardPatch } from './patch.js';
import { z } from 'zod';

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
}
export interface EdgeModel { id: string; from: string; to: string; label?: string; dashed?: boolean }
export interface SectionModel { id: string; title: string; parent?: string; spec?: string; x: number; y: number }
export interface LogEntry { id: number; role: 'agent' | 'user'; text: string; ts: number; stepId?: string; via?: 'voice' | 'text' }
export interface Board {
  id: string; title: string; rev: number;
  sections: SectionModel[]; nodes: NodeModel[]; edges: EdgeModel[];
  script: Step[]; log: LogEntry[]; nextLogId: number;
}
export interface Playback { stepId: string | null; status: 'idle' | 'playing' | 'paused' | 'done' }

// ------------------------------------------------------------------- events
// What the agent hears from the user. Delivered attached to tool results,
// by long-poll (board_events), or via GET /api/boards/:id/events.
export type UserEvent =
  | { type: 'question'; text: string; via: 'voice' | 'text'; stepId?: string; selection?: string[] }
  | { type: 'stop'; stepId?: string }
  | { type: 'resume'; stepId?: string }
  | { type: 'edited'; ids: string[]; summary: string }
  /** The user changed the board by hand and pressed "Send to agent". The changes are already on the board. */
  | { type: 'board_edits'; summary: string; note?: string; stepId?: string; added: AddedNode[]; connected: string[]; renamed: Renamed[]; removed: string[]; skipped?: string[] }
  | { type: 'done' };
export interface AddedNode { id: string; label: string; kind: NodeKind; section?: string }
export interface Renamed { id: string; from: string; to: string }
export type StoredEvent = UserEvent & { seq: number; ts: number };

// --------------------------------------------------------- browser <-> daemon
export type ServerMsg =
  | { t: 'state'; board: Board; playback: Playback; reset?: boolean; seq: number }
  /** What changed since message `seq - 1` (see shared/patch.ts). A page that missed one asks for `resync`. */
  | { t: 'patch'; patch: BoardPatch; playback: Playback; seq: number }
  | { t: 'cues'; cues: Cue[] }
  | { t: 'say'; text: string; id: number }
  | { t: 'snapshot'; reqId: string }
  /** Another page took over presenting this board: stop talking now, without telling the agent. Pages echo `epoch` back as `seen`. */
  | { t: 'hush'; epoch: number }
  /** Answer to this page's own `send`: `refs` are the sketched elements that are now board items (the page removes them). */
  | { t: 'sent'; ok: boolean; refs?: string[]; summary?: string; error?: string }
  | { t: 'error'; message: string };

/**
 * What the user changed by hand since the agent last drew, as the page found it (see shared/edits.ts). A sketched
 * shape or arrow is named by its canvas element id (`ref`); an arrow end is a board node id or `new:<ref>` of a sketched shape.
 */
export const BoardEditsSchema = z.object({
  added: z.array(z.object({
    ref: z.string().min(1).max(140),
    label: z.string().min(1).max(500),
    shape: z.enum(['box', 'ellipse', 'diamond', 'text']),
    x: Coord, y: Coord,
  })).max(100),
  connected: z.array(z.object({
    ref: z.string().min(1).max(140),
    from: z.string().min(1).max(150),
    to: z.string().min(1).max(150),
    label: z.string().max(LIMITS.maxLabel).optional(),
  })).max(200),
  renamed: z.array(z.object({ id: z.string().min(1).max(130), label: z.string().max(LIMITS.maxLabel) })).max(LIMITS.maxNodes + LIMITS.maxEdges),
  removed: z.array(z.string().min(1).max(130)).max(LIMITS.maxNodes + LIMITS.maxEdges),
});
export type BoardEdits = z.infer<typeof BoardEditsSchema>;
export const ClientMsgSchema = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('event'),
    event: z.discriminatedUnion('type', [
      z.object({ type: z.literal('question'), text: z.string().min(1).max(2000), via: z.enum(['voice', 'text']), stepId: z.string().max(64).optional(), selection: z.array(z.string().max(130)).max(50).optional() }),
      z.object({ type: z.literal('stop'), stepId: z.string().max(64).optional() }),
      z.object({ type: z.literal('resume'), stepId: z.string().max(64).optional() }),
    ]),
  }),
  z.object({
    t: z.literal('playback'),
    playback: z.object({ stepId: z.string().max(64).nullable(), status: z.enum(['idle', 'playing', 'paused', 'done']) }),
    /** The newest `hush` epoch this page has received. A report that predates the page's own hush is stale and ignored. */
    seen: z.number().int().min(0).optional(),
    entry: z.object({ stepId: z.string().max(64), text: z.string().max(LIMITS.maxText) }).optional(),
  }),
  /** Whether the page is on screen. Among pages the user has not acted in, a visible one presents rather than a background tab. */
  z.object({ t: z.literal('visible'), visible: z.boolean() }),
  z.object({ t: z.literal('resync') }),
  /** "Send to agent": the user's hand edits plus an optional note. */
  z.object({ t: z.literal('send'), edits: BoardEditsSchema, note: z.string().max(2000).optional(), stepId: z.string().max(64).optional() }),
  z.object({ t: z.literal('moved'), moves: z.array(z.object({ id: z.string().max(130), x: Coord, y: Coord })).max(LIMITS.maxNodes) }),
]);
export type ClientMsg = z.infer<typeof ClientMsgSchema>;
