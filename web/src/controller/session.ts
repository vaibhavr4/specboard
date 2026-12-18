// Single-source-of-truth session controller for useSyncExternalStore.
// Keeps reactive UI state separate from 15 Hz presence updates (zero React re-renders on cursor movement)
// and guards unsent local edits, moderated pending reviews, active text edits & pointer drags against clobbering.
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import { collectEdits, type Collected, type SceneEl } from '@shared/edits';
import { applyPatch, type BoardPatch } from '@shared/patch';
import {
  LIMITS,
  type ActorRef,
  type AgentStatus,
  type Board,
  type BoardEdits,
  type Participant,
  type PendingInboxItem,
  type Playback,
  type PresenceUpdate,
  type Role,
  type RoomInfo,
  type ServerMsg,
  type StageBeat,
  type TeamMessage,
  type WaitingKnock,
} from '@shared/protocol';
import type { LinkStatus } from '../net';

const EMPTY_PLAYBACK: Playback = { stepId: null, status: 'idle' };

const DEFAULT_ROOM: RoomInfo = {
  shared: false,
  mode: 'team',
  audioMode: 'captions',
  standby: false,
};

const PENDING_MOVE_TTL_MS = 4000;

export interface PendingReviewBatch {
  clientRequestId: string;
  refs: string[];
  extra: Record<string, string[]>;
  renamed: Record<string, string>;
  removed: string[];
  summary: string;
}

export interface EditConflict {
  error: string;
  conflictIds: string[];
}

export interface SessionSnapshot {
  board: Board | null;
  pb: Playback;
  stepIndex: number | null;
  sentence: { start: number; end: number } | null;
  link: LinkStatus;
  me: ActorRef | null;
  seededRole: Role | null;
  room: RoomInfo;
  participants: Participant[];
  agentStatus: AgentStatus;
  /** Local browser timestamp when agentStatus entered its current state (avoids daemon/guest clock skew). */
  agentStatusLocalSince: number;
  teamChat: TeamMessage[];
  inbox: PendingInboxItem[];
  knocks: WaitingKnock[];
  follow: boolean;
  reviewSolo: boolean;
  waitingRoom: string | null;
  hostReconnecting: boolean;
  hostReconnectingGraceMs: number;
  kickedReason: string | null;
  waitingSince: number | null;
  edits: Collected | null;
  pendingReviews: PendingReviewBatch[];
  editConflict: EditConflict | null;
  liveStageBeat: StageBeat | null;
}

export type PresenceListener = (presence: ReadonlyMap<string, PresenceUpdate>) => void;

type SceneElWithContainer = ExcalidrawElement & { containerId?: string | null };

function mintRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function summarizeEdits(edits: BoardEdits): string {
  const parts: string[] = [];
  const boxes = edits.added.filter((a) => a.shape !== 'text').length;
  const notes = edits.added.length - boxes;
  if (boxes) parts.push(plural(boxes, 'new box', 'new boxes'));
  if (notes) parts.push(plural(notes, 'new note'));
  if (edits.connected.length) parts.push(plural(edits.connected.length, 'new arrow'));
  if (edits.renamed.length) parts.push(`${edits.renamed.length} renamed`);
  if (edits.removed.length) parts.push(`${edits.removed.length} removed`);
  return parts.join(', ');
}

/**
 * Collects local canvas edits while excluding sketches & overrides already queued in Moderated mode
 * (`pendingReviews`), so queued submissions are never re-collected or double-submitted.
 */
export function collectEditsExcludingPending(
  board: Board,
  elements: readonly SceneEl[],
  visible: ReadonlySet<string>,
  pendingReviews: readonly PendingReviewBatch[],
): Collected {
  if (!pendingReviews.length) {
    return collectEdits(board, elements, visible);
  }

  const excludedSketchIds = new Set<string>();
  const queuedRenamed = new Map<string, string>();
  const queuedRemoved = new Set<string>();
  for (const batch of pendingReviews) {
    for (const ref of batch.refs) {
      excludedSketchIds.add(ref);
      for (const extraId of batch.extra[ref] ?? []) excludedSketchIds.add(extraId);
    }
    for (const [id, label] of Object.entries(batch.renamed)) queuedRenamed.set(id, label);
    for (const id of batch.removed) queuedRemoved.add(id);
  }

  const filteredEls = excludedSketchIds.size
    ? elements.filter((el) => !excludedSketchIds.has(el.id) && !(el.containerId && excludedSketchIds.has(el.containerId)))
    : elements;

  const raw = collectEdits(board, filteredEls, visible);
  const renamed = raw.edits.renamed.filter((r) => queuedRenamed.get(r.id) !== r.label);
  const removed = raw.edits.removed.filter((id) => !queuedRemoved.has(id));
  if (renamed.length === raw.edits.renamed.length && removed.length === raw.edits.removed.length) {
    return raw;
  }

  const edits: BoardEdits = {
    added: raw.edits.added,
    connected: raw.edits.connected,
    renamed,
    removed,
  };
  const count = edits.added.length + edits.connected.length + edits.renamed.length + edits.removed.length;
  return {
    edits,
    count,
    ignored: raw.ignored,
    extra: raw.extra,
    summary: summarizeEdits(edits),
  };
}

/**
 * Protects unsent local canvas edits (renames, deletions), in-flight `Send` batches, moderated pending reviews,
 * active WYSIWYG text edits, and active/recent pointer drags against clobbering by concurrent remote updates.
 */
export class LocalEditsGuard {
  isDragging = false;
  pendingSceneSync = false;
  readonly renamed = new Map<string, string>();
  readonly removed = new Set<string>();
  private readonly inFlightRenamed = new Map<string, string>();
  private readonly inFlightRemoved = new Set<string>();
  private readonly queuedRenamed = new Map<string, string>();
  private readonly queuedRemoved = new Set<string>();
  /** Board revision at which each local rename/removal was FIRST observed (for true conflict checks). */
  private readonly editBaseRevs = new Map<string, number>();
  /** Recently dragged node coordinates awaiting server echo (prevents 1-RTT snap-back on pointerup). */
  private readonly pendingMoves = new Map<string, { x: number; y: number; at: number }>();
  private sending = false;

  setDragging(dragging: boolean): void {
    this.isDragging = dragging;
  }

  markPendingSync(): void {
    this.pendingSceneSync = true;
  }

  consumePendingSync(): boolean {
    const had = this.pendingSceneSync;
    this.pendingSceneSync = false;
    return had;
  }

  recordPendingMoves(moves: readonly { id: string; x: number; y: number }[]): void {
    const now = Date.now();
    for (const m of moves) {
      this.pendingMoves.set(m.id, { x: m.x, y: m.y, at: now });
    }
  }

  /**
   * Synchronizes the guard from freshly collected local edits at `boardRev`.
   * Continues tracking NEW edits even while `sending` is in flight so edits typed during the RTT window
   * are never wiped by the echo patch (H1). Records the first observed `boardRev` per item (H3).
   */
  syncFromCollected(edits: Collected | null, boardRev?: number): void {
    this.renamed.clear();
    this.removed.clear();
    if (edits) {
      for (const r of edits.edits.renamed) {
        this.renamed.set(r.id, r.label);
        if (boardRev !== undefined && !this.editBaseRevs.has(r.id)) {
          this.editBaseRevs.set(r.id, boardRev);
        }
      }
      for (const id of edits.edits.removed) {
        this.removed.add(id);
        if (boardRev !== undefined && !this.editBaseRevs.has(id)) {
          this.editBaseRevs.set(id, boardRev);
        }
      }
    }
    this.pruneEditBaseRevs();
  }

  /** Authoritative synchronous capture run inside `syncBoardToCanvas` right before replacing model elements. */
  captureBeforeSync(edits: Collected, boardRev: number): void {
    this.syncFromCollected(edits.count ? edits : null, boardRev);
  }

  markSending(edits: Collected, boardRev?: number): void {
    this.sending = true;
    this.inFlightRenamed.clear();
    this.inFlightRemoved.clear();
    for (const r of edits.edits.renamed) {
      this.inFlightRenamed.set(r.id, r.label);
      if (boardRev !== undefined && !this.editBaseRevs.has(r.id)) {
        this.editBaseRevs.set(r.id, boardRev);
      }
    }
    for (const id of edits.edits.removed) {
      this.inFlightRemoved.add(id);
      if (boardRev !== undefined && !this.editBaseRevs.has(id)) {
        this.editBaseRevs.set(id, boardRev);
      }
    }
  }

  finishSending(clearInFlight: boolean): void {
    this.sending = false;
    if (clearInFlight) {
      for (const [id, label] of this.inFlightRenamed) {
        if (this.renamed.get(id) === label) this.renamed.delete(id);
      }
      for (const id of this.inFlightRemoved) {
        this.removed.delete(id);
      }
    }
    this.inFlightRenamed.clear();
    this.inFlightRemoved.clear();
    this.pruneEditBaseRevs();
  }

  syncQueuedBatches(batches: readonly PendingReviewBatch[]): void {
    this.queuedRenamed.clear();
    this.queuedRemoved.clear();
    for (const batch of batches) {
      for (const [id, label] of Object.entries(batch.renamed)) {
        this.queuedRenamed.set(id, label);
      }
      for (const id of batch.removed) {
        this.queuedRemoved.add(id);
      }
    }
    this.pruneEditBaseRevs();
  }

  /** Drops conflicting (or all) local model overrides so the canvas immediately syncs to the server version. */
  discardOverrides(ids: readonly string[]): void {
    if (ids.length === 0) {
      this.renamed.clear();
      this.removed.clear();
      this.inFlightRenamed.clear();
      this.inFlightRemoved.clear();
      this.editBaseRevs.clear();
      return;
    }
    for (const id of ids) {
      this.renamed.delete(id);
      this.removed.delete(id);
      this.inFlightRenamed.delete(id);
      this.inFlightRemoved.delete(id);
      this.editBaseRevs.delete(id);
    }
  }

  getEditBaseRevs(edits: BoardEdits, fallbackRev: number): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of edits.renamed) out[r.id] = this.editBaseRevs.get(r.id) ?? fallbackRev;
    for (const id of edits.removed) out[id] = this.editBaseRevs.get(id) ?? fallbackRev;
    return out;
  }

  getMinBaseRev(edits: BoardEdits, fallbackRev: number): number {
    let min = fallbackRev;
    for (const r of edits.renamed) {
      const rev = this.editBaseRevs.get(r.id);
      if (rev !== undefined && rev < min) min = rev;
    }
    for (const id of edits.removed) {
      const rev = this.editBaseRevs.get(id);
      if (rev !== undefined && rev < min) min = rev;
    }
    return min;
  }

  clear(): void {
    this.sending = false;
    this.renamed.clear();
    this.removed.clear();
    this.inFlightRenamed.clear();
    this.inFlightRemoved.clear();
    this.queuedRenamed.clear();
    this.queuedRemoved.clear();
    this.editBaseRevs.clear();
    this.pendingMoves.clear();
  }

  private pruneEditBaseRevs(): void {
    for (const id of [...this.editBaseRevs.keys()]) {
      if (
        !this.renamed.has(id) &&
        !this.removed.has(id) &&
        !this.inFlightRenamed.has(id) &&
        !this.inFlightRemoved.has(id) &&
        !this.queuedRenamed.has(id) &&
        !this.queuedRemoved.has(id)
      ) {
        this.editBaseRevs.delete(id);
      }
    }
  }

  private prunePendingMoves(): void {
    const now = Date.now();
    for (const [id, m] of this.pendingMoves) {
      if (now - m.at > PENDING_MOVE_TTL_MS) this.pendingMoves.delete(id);
    }
  }

  hasLocalOverrides(): boolean {
    this.prunePendingMoves();
    return (
      this.renamed.size > 0 ||
      this.removed.size > 0 ||
      this.inFlightRenamed.size > 0 ||
      this.inFlightRemoved.size > 0 ||
      this.queuedRenamed.size > 0 ||
      this.queuedRemoved.size > 0 ||
      this.pendingMoves.size > 0
    );
  }

  hasRemoved(): boolean {
    return this.removed.size > 0 || this.inFlightRemoved.size > 0 || this.queuedRemoved.size > 0;
  }

  /**
   * Filters/merges rebuilt model elements against local unsent deletions, renames, active WYSIWYG text edits,
   * and pending drag positions so remote patches never clobber in-progress user work.
   */
  protectSceneElements(
    nextModelEls: readonly ExcalidrawElement[],
    currentSceneEls: readonly ExcalidrawElement[],
    editingContainerId?: string | null,
  ): ExcalidrawElement[] {
    if (!this.hasLocalOverrides() && !editingContainerId) return nextModelEls as ExcalidrawElement[];

    const removedContainers = new Set<string>();
    for (const id of this.removed) { removedContainers.add(`sb-${id}`); removedContainers.add(`sb-e-${id}`); }
    for (const id of this.inFlightRemoved) { removedContainers.add(`sb-${id}`); removedContainers.add(`sb-e-${id}`); }
    for (const id of this.queuedRemoved) { removedContainers.add(`sb-${id}`); removedContainers.add(`sb-e-${id}`); }

    const renamedContainers = new Set<string>();
    for (const id of this.queuedRenamed.keys()) { renamedContainers.add(`sb-${id}`); renamedContainers.add(`sb-e-${id}`); }
    for (const id of this.inFlightRenamed.keys()) { renamedContainers.add(`sb-${id}`); renamedContainers.add(`sb-e-${id}`); }
    for (const id of this.renamed.keys()) { renamedContainers.add(`sb-${id}`); renamedContainers.add(`sb-e-${id}`); }
    if (editingContainerId) renamedContainers.add(editingContainerId);

    // Index live local bound text elements (and live container if currently being WYSIWYG-edited).
    const localRenamedText = new Map<string, SceneElWithContainer>();
    let liveEditingContainer: SceneElWithContainer | null = null;
    if (renamedContainers.size > 0) {
      for (const raw of currentSceneEls) {
        const el = raw as SceneElWithContainer;
        if (el.isDeleted) continue;
        if (editingContainerId && el.id === editingContainerId) {
          liveEditingContainer = el;
        }
        if (el.type === 'text' && el.containerId && renamedContainers.has(el.containerId)) {
          localRenamedText.set(el.containerId, el);
        }
      }
    }

    // Compute per-container drag offsets for nodes awaiting server move echo (M8).
    const moveOffsets = new Map<string, { dx: number; dy: number }>();
    if (this.pendingMoves.size > 0) {
      for (const raw of nextModelEls) {
        const el = raw as SceneElWithContainer;
        if (!el.id.startsWith('sb-') || el.id.startsWith('sb-e-') || el.id.startsWith('sb-sec-')) continue;
        const nodeId = el.id.slice(3);
        const pending = this.pendingMoves.get(nodeId);
        if (!pending) continue;
        const dx = pending.x - el.x;
        const dy = pending.y - el.y;
        if (Math.abs(dx) <= 2 && Math.abs(dy) <= 2) {
          this.pendingMoves.delete(nodeId); // Server echoed our drag!
        } else {
          moveOffsets.set(el.id, { dx, dy });
        }
      }
    }

    const replacedContainers = new Set<string>();
    const out: ExcalidrawElement[] = [];

    for (const raw of nextModelEls) {
      const el = raw as SceneElWithContainer;
      if (removedContainers.has(el.id) || (el.containerId && removedContainers.has(el.containerId))) {
        continue;
      }
      if (editingContainerId && liveEditingContainer && el.id === editingContainerId) {
        out.push(liveEditingContainer);
        continue;
      }
      if (el.type === 'text' && el.containerId && localRenamedText.has(el.containerId)) {
        out.push(localRenamedText.get(el.containerId)!);
        replacedContainers.add(el.containerId);
        continue;
      }
      const offset = moveOffsets.get(el.id) ?? (el.containerId ? moveOffsets.get(el.containerId) : undefined);
      if (offset) {
        out.push({
          ...el,
          x: el.x + offset.dx,
          y: el.y + offset.dy,
        } as ExcalidrawElement);
        continue;
      }
      out.push(el);
    }

    // If the user added a label onto a previously unlabelled edge/shape, preserve that local text too.
    for (const [containerId, textEl] of localRenamedText) {
      if (replacedContainers.has(containerId)) continue;
      const idx = out.findIndex((el) => el.id === containerId);
      if (idx < 0) continue;
      const host = out[idx]!;
      const bound = host.boundElements ?? [];
      if (!bound.some((b) => b.id === textEl.id)) {
        out[idx] = {
          ...host,
          boundElements: [...bound, { id: textEl.id, type: 'text' as const }],
        } as ExcalidrawElement;
      }
      out.push(textEl);
    }

    return out;
  }
}

export function isMultiUserRoom(s: Pick<SessionSnapshot, 'room' | 'participants'>): boolean {
  return s.room.shared || s.participants.length > 1;
}

export class BoardSessionStore {
  private state: SessionSnapshot = {
    board: null,
    pb: EMPTY_PLAYBACK,
    stepIndex: null,
    sentence: null,
    link: 'connecting',
    me: null,
    seededRole: null,
    room: DEFAULT_ROOM,
    participants: [],
    agentStatus: { state: 'idle', since: Date.now() },
    agentStatusLocalSince: Date.now(),
    teamChat: [],
    inbox: [],
    knocks: [],
    follow: true,
    reviewSolo: false,
    waitingRoom: null,
    hostReconnecting: false,
    hostReconnectingGraceMs: 60_000,
    kickedReason: null,
    waitingSince: null,
    edits: null,
    pendingReviews: [],
    editConflict: null,
    liveStageBeat: null,
  };

  private listeners = new Set<() => void>();
  private presenceListeners = new Set<PresenceListener>();
  private boardSeq = -1;
  private stagedRequestId: string | null = null;

  /** Non-React presence store: 15 Hz cursor updates never trigger React re-renders. */
  readonly presence = new Map<string, PresenceUpdate>();
  /** Protects unsent local edits & active drags against concurrent remote board updates. */
  readonly localEditsGuard = new LocalEditsGuard();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): SessionSnapshot => this.state;

  subscribePresence(listener: PresenceListener): () => void {
    this.presenceListeners.add(listener);
    return () => { this.presenceListeners.delete(listener); };
  }

  isMultiUser(): boolean {
    return isMultiUserRoom(this.state);
  }

  private update(patch: Partial<SessionSnapshot>): void {
    let changed = false;
    for (const k of Object.keys(patch) as (keyof SessionSnapshot)[]) {
      if (!Object.is(this.state[k], patch[k])) { changed = true; break; }
    }
    if (!changed) return;
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  private emitPresence(): void {
    for (const l of this.presenceListeners) l(this.presence);
  }

  // ------------------------------------------------------------------ board
  applyBoardState(board: Board, seq: number): void {
    this.boardSeq = seq;
    const clearWaiting = board.log.at(-1)?.role === 'agent';
    this.update({
      board,
      ...(clearWaiting && this.state.waitingSince !== null ? { waitingSince: null } : {}),
    });
  }

  applyBoardPatch(patch: BoardPatch, seq: number): 'applied' | 'resync' | 'ignored' {
    const cur = this.state.board;
    if (!cur || this.boardSeq < 0) return 'ignored';
    if (seq !== this.boardSeq + 1) {
      this.boardSeq = -1;
      return 'resync';
    }
    this.boardSeq = seq;
    const next = applyPatch(cur, patch);
    const prevLastId = cur.log.at(-1)?.id;
    const nextLast = next.log.at(-1);
    const gotAgentReply = nextLast?.role === 'agent' && nextLast.id !== prevLastId;
    this.update({
      board: next,
      ...(gotAgentReply && this.state.waitingSince !== null ? { waitingSince: null } : {}),
    });
    return 'applied';
  }

  // ------------------------------------------------------------- room & auth
  seedRole(role: Role | undefined): void {
    if (!role) return;
    this.update({ seededRole: role });
  }

  applyWelcome(msg: Extract<ServerMsg, { t: 'welcome' }>): void {
    const prevState = this.state.agentStatus.state;
    const nextLocalSince = msg.agentStatus.state === prevState ? this.state.agentStatusLocalSince : Date.now();
    this.update({
      me: msg.me,
      seededRole: msg.me.role,
      room: msg.room,
      participants: msg.participants,
      agentStatus: msg.agentStatus,
      agentStatusLocalSince: nextLocalSince,
      teamChat: msg.teamChat.slice(-LIMITS.maxTeamChat),
      inbox: msg.inbox ?? [],
      knocks: msg.knocks ?? [],
      waitingRoom: null,
      hostReconnecting: false,
      kickedReason: null,
      ...(msg.stageBeat !== undefined ? { liveStageBeat: msg.stageBeat } : {}),
    });
    this.prunePresence(msg.participants, msg.me.id);
  }

  applyRoom(room: RoomInfo, participants: Participant[]): void {
    this.update({ room, participants });
    this.prunePresence(participants, this.state.me?.id);
  }

  applyAgentStatus(status: AgentStatus): void {
    const stateChanged = status.state !== this.state.agentStatus.state;
    this.update({
      agentStatus: status,
      ...(stateChanged ? { agentStatusLocalSince: Date.now() } : {}),
    });
  }

  applyTeamChat(message: TeamMessage): void {
    const prev = this.state.teamChat;
    const idx = prev.findIndex((m) => m.id === message.id);
    const next = idx >= 0
      ? prev.map((m, i) => (i === idx ? message : m))
      : [...prev, message].slice(-LIMITS.maxTeamChat);
    this.update({ teamChat: next });
  }

  applyInbox(items: PendingInboxItem[], knocks: WaitingKnock[]): void {
    this.update({ inbox: items, knocks });
  }

  applyStageBeat(beat: StageBeat): void {
    this.update({ liveStageBeat: beat });
  }

  // ---------------------------------------------------------------- presence
  /**
   * Roster-authenticated presence update (M14):
   * - Drops any `userId`/`peerId` not present and connected in the Host-authenticated `participants` roster.
   * - Always populates `name` and `color` strictly from the roster, ignoring sender-supplied identity strings.
   */
  applyPresence(raw: PresenceUpdate): void {
    const p = this.state.participants.find((x) => x.id === raw.userId || x.id === `p_${raw.userId}`);
    if (!p || !p.connected) return;
    if (this.state.me && p.id === this.state.me.id) return;

    const existing = this.presence.get(p.id);
    const enriched: PresenceUpdate = {
      userId: p.id,
      name: p.name,
      color: p.color,
      pointer: raw.pointer !== undefined ? raw.pointer : existing?.pointer ?? null,
      selected: raw.selected !== undefined ? raw.selected : existing?.selected,
      activity: raw.activity !== undefined ? raw.activity : existing?.activity,
    };
    this.presence.set(p.id, enriched);
    this.emitPresence();

    // Update participant activity badge only when it actually transitions (rare, never 15 Hz).
    if (raw.activity && p.activity !== raw.activity) {
      const next = this.state.participants.map((x) => (x.id === p.id ? { ...x, activity: raw.activity } : x));
      this.update({ participants: next });
    }
  }

  removePresence(userId: string): void {
    const removedDirect = this.presence.delete(userId);
    const removedPrefixed = this.presence.delete(`p_${userId}`);
    if (removedDirect || removedPrefixed) this.emitPresence();
  }

  clearPresence(): void {
    if (this.presence.size) {
      this.presence.clear();
      this.emitPresence();
    }
  }

  private prunePresence(participants: readonly Participant[], selfId?: string): void {
    const active = new Set(participants.filter((p) => p.connected && p.id !== selfId).map((p) => p.id));
    let changed = false;
    for (const uid of [...this.presence.keys()]) {
      if (!active.has(uid)) {
        this.presence.delete(uid);
        changed = true;
      }
    }
    if (changed) this.emitPresence();
  }

  // ------------------------------------------------------- staged / reviewed edits
  getOrCreateRequestId(): string {
    if (!this.stagedRequestId) this.stagedRequestId = mintRequestId();
    return this.stagedRequestId;
  }

  clearRequestId(): void {
    this.stagedRequestId = null;
  }

  addPendingReview(batch: PendingReviewBatch): void {
    const next = [...this.state.pendingReviews.filter((b) => b.clientRequestId !== batch.clientRequestId), batch];
    this.localEditsGuard.syncQueuedBatches(next);
    this.update({ pendingReviews: next });
  }

  consumePendingReview(clientRequestId?: string): PendingReviewBatch | null {
    const list = this.state.pendingReviews;
    if (!list.length) return null;
    const idx = clientRequestId ? list.findIndex((b) => b.clientRequestId === clientRequestId) : 0;
    const targetIdx = idx >= 0 ? idx : 0;
    const removed = list[targetIdx]!;
    const next = list.filter((_, i) => i !== targetIdx);
    this.localEditsGuard.syncQueuedBatches(next);
    this.update({ pendingReviews: next });
    return removed;
  }

  clearPendingReviews(): void {
    if (!this.state.pendingReviews.length) return;
    this.localEditsGuard.syncQueuedBatches([]);
    this.update({ pendingReviews: [] });
  }

  setEditConflict(editConflict: EditConflict | null): void {
    this.update({ editConflict });
  }

  // --------------------------------------------------------------- ui fields
  setPlayback(pb: Playback): void { this.update({ pb }); }
  setStepIndex(stepIndex: number | null): void { this.update({ stepIndex }); }
  setSentence(sentence: { start: number; end: number } | null): void { this.update({ sentence }); }
  setLink(link: LinkStatus): void { this.update({ link }); }
  setFollow(follow: boolean): void { this.update({ follow }); }
  setReviewSolo(reviewSolo: boolean): void { this.update({ reviewSolo }); }
  setWaitingRoom(waitingRoom: string | null): void { this.update({ waitingRoom }); }
  setHostReconnecting(hostReconnecting: boolean, graceMs?: number): void {
    this.update({
      hostReconnecting,
      ...(graceMs !== undefined ? { hostReconnectingGraceMs: graceMs } : {}),
    });
  }
  setKicked(kickedReason: string | null): void {
    this.update({ kickedReason, ...(kickedReason ? { waitingRoom: null } : {}) });
  }
  setWaitingSince(waitingSince: number | null): void { this.update({ waitingSince }); }

  setEdits(edits: Collected | null, boardRev?: number, preserveRequestId = false): void {
    const prev = this.state.edits;
    if (
      prev && edits &&
      prev.ignored === edits.ignored &&
      JSON.stringify(prev.edits) === JSON.stringify(edits.edits)
    ) {
      return;
    }
    this.localEditsGuard.syncFromCollected(edits, boardRev ?? this.state.board?.rev);
    if (edits && !this.stagedRequestId) {
      this.stagedRequestId = mintRequestId();
    } else if (!edits && !preserveRequestId) {
      this.stagedRequestId = null;
    }
    this.update({
      edits,
      ...(!edits && !preserveRequestId && this.state.editConflict ? { editConflict: null } : {}),
    });
  }
}
