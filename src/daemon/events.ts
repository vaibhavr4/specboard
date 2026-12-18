// Per-board queue of user events (questions, stop/resume, edits) heard by the agent.
import { LIMITS, type ActorRef, type StoredEvent, type UserEvent } from '../shared/protocol.js';

export interface WaitOptions {
  consumer?: string;
  batchWindowMs?: number;
}

export type WaitState = 'listening' | 'batching' | 'idle';

export interface PushResult {
  accepted: boolean;
  seq?: number;
  event?: StoredEvent;
  reason?: 'quota';
}

export interface TakeResult {
  events: StoredEvent[];
  morePending: number;
  dropped: number;
}

interface StoredItem {
  event: StoredEvent;
  wake: boolean;
}

interface Q {
  seq: number;
  items: StoredItem[];
  cursors: Map<string, number>;
  dropped: Map<string, number>;
  lastReadSeq: number;
  waiters: Set<(ev: StoredEvent) => void>;
  waitingCount: number;
  standbyWaiters: Set<() => void>;
  standbyWaitingCount: number;
}

const MAX_BATCH_TOTAL_MS = 4000;
const MAX_UNREAD_PER_NON_HOST = 20;
const MAX_DELIVERY_EVENTS = 30;
const MAX_DELIVERY_BYTES = 48 * 1024;
const MAX_CONSUMERS = 16;

const isCoalescable = (type: UserEvent['type']): boolean => type === 'stop' || type === 'resume' || type === 'done';

const isHostActor = (actor?: ActorRef): boolean => !actor || actor.trustTier === 'trusted_host';

const isHostItem = (item: StoredItem): boolean => isHostActor(item.event.actor);

const isUrgentStop = (ev: StoredEvent): boolean =>
  ev.type === 'stop' && isHostActor(ev.actor);

const isActionable = (item: StoredItem): boolean =>
  item.wake && (item.event.type === 'question' || item.event.type === 'stop' || item.event.type === 'board_edits');

export class EventQueue {
  private boards = new Map<string, Q>();
  private onWaitChange?: (board: string, state: WaitState) => void;

  constructor(onWaitChange?: (board: string, state: WaitState) => void) {
    this.onWaitChange = onWaitChange;
  }

  setWaitChangeListener(fn: (board: string, state: WaitState) => void): void {
    this.onWaitChange = fn;
  }

  private q(board: string): Q {
    let q = this.boards.get(board);
    if (!q) {
      q = {
        seq: 0,
        items: [],
        cursors: new Map([['primary', 0]]),
        dropped: new Map([['primary', 0]]),
        lastReadSeq: 0,
        waiters: new Set(),
        waitingCount: 0,
        standbyWaiters: new Set(),
        standbyWaitingCount: 0,
      };
      this.boards.set(board, q);
    }
    return q;
  }

  private touchConsumer(q: Q, consumer: string): number {
    const cur = q.cursors.get(consumer) ?? 0;
    // Refresh LRU order while preserving 'primary'.
    q.cursors.delete(consumer);
    q.cursors.set(consumer, cur);
    if (!q.dropped.has(consumer)) q.dropped.set(consumer, 0);
    while (q.cursors.size > MAX_CONSUMERS) {
      let evictKey: string | undefined;
      for (const k of q.cursors.keys()) {
        if (k !== 'primary' && k !== consumer) { evictKey = k; break; }
      }
      if (!evictKey) break;
      q.cursors.delete(evictKey);
      q.dropped.delete(evictKey);
    }
    return cur;
  }

  private cursor(q: Q, consumer: string): number {
    return q.cursors.get(consumer) ?? 0;
  }

  private maxCursor(q: Q): number {
    let m = 0;
    for (const v of q.cursors.values()) if (v > m) m = v;
    return m;
  }

  private minCursor(q: Q): number {
    if (q.cursors.size === 0) return 0;
    let m = Infinity;
    for (const v of q.cursors.values()) if (v < m) m = v;
    return Number.isFinite(m) ? m : 0;
  }

  private unreadCountForActor(q: Q, actorId: string): number {
    const minCur = this.minCursor(q);
    let count = 0;
    for (const item of q.items) {
      if (item.event.seq > minCur && item.event.actor?.id === actorId) count++;
    }
    return count;
  }

  /** Pre-check whether a non-host actor is under the per-board unread event quota. */
  canAccept(board: string, actor?: ActorRef): boolean {
    if (isHostActor(actor)) return true;
    const q = this.boards.get(board);
    if (!q) return true;
    return this.unreadCountForActor(q, actor!.id) < MAX_UNREAD_PER_NON_HOST;
  }

  private evictOne(q: Q): StoredItem | undefined {
    if (q.items.length === 0) return undefined;
    const minCur = this.minCursor(q);

    // 1. Prefer already-read items (0 unread drops for any active consumer).
    let idx = q.items.findIndex((x) => x.event.seq <= minCur);
    // 2. Evict passive non-host events first.
    if (idx < 0) idx = q.items.findIndex((x) => !isHostItem(x) && !x.wake);
    // 3. Evict oldest non-host events next (NEVER evict trusted_host when non-host exist).
    if (idx < 0) idx = q.items.findIndex((x) => !isHostItem(x));
    // 4. Evict passive trusted_host events before waking trusted_host events.
    if (idx < 0) idx = q.items.findIndex((x) => !x.wake);
    // 5. Fallback: oldest event.
    if (idx < 0) idx = 0;

    const [evicted] = q.items.splice(idx, 1);
    if (evicted) {
      for (const [consumer, cur] of q.cursors) {
        if (evicted.event.seq > cur) {
          q.dropped.set(consumer, (q.dropped.get(consumer) ?? 0) + 1);
        }
      }
    }
    return evicted;
  }

  pushChecked(board: string, ev: UserEvent, opts?: { wake?: boolean }): PushResult {
    const q = this.q(board);
    const wake = opts?.wake !== false;
    const maxCur = this.maxCursor(q);

    // Passive `edited` coalescing: merge into existing unread passive `edited` event by same actor.
    if (!wake && ev.type === 'edited') {
      const actorId = ev.actor?.id ?? '';
      for (let i = q.items.length - 1; i >= 0; i--) {
        const item = q.items[i]!;
        if (item.event.seq <= maxCur) break;
        if (!item.wake && item.event.type === 'edited' && (item.event.actor?.id ?? '') === actorId) {
          const mergedIds = [...new Set([...item.event.ids, ...ev.ids])];
          item.event.ids = mergedIds;
          item.event.ts = Date.now();
          const who = ev.actor?.name ?? 'user';
          item.event.summary = /\bmoved\b/i.test(ev.summary)
            ? `${who} moved ${mergedIds.length} node(s): ${mergedIds.slice(0, 5).join(', ')}`
            : ev.summary;
          return { accepted: true, seq: item.event.seq, event: item.event };
        }
      }
    }

    // Per-actor coalescing for unread stop/resume/done (never collapse different actors' signals).
    const last = q.items[q.items.length - 1];
    if (
      last &&
      last.event.seq > maxCur &&
      last.event.type === ev.type &&
      isCoalescable(ev.type) &&
      (last.event.actor?.id ?? '') === (ev.actor?.id ?? '')
    ) {
      if (wake && !last.wake) {
        last.wake = true;
        for (const w of [...q.waiters]) w(last.event);
      }
      return { accepted: true, seq: last.event.seq, event: last.event };
    }

    // Per-non-host-actor unread quota (max 20 unread queued events per board).
    if (!isHostActor(ev.actor) && this.unreadCountForActor(q, ev.actor!.id) >= MAX_UNREAD_PER_NON_HOST) {
      return { accepted: false, reason: 'quota' };
    }
    // If queue is already full of unread trusted_host events, reject non-host event cleanly without bumping seq/dropped.
    if (!isHostActor(ev.actor) && q.items.length >= LIMITS.maxEvents) {
      const minCur = this.minCursor(q);
      if (q.items.every((x) => x.event.seq > minCur && isHostItem(x))) {
        return { accepted: false, reason: 'quota' };
      }
    }

    const stored = { ...ev, seq: ++q.seq, ts: Date.now() } as StoredEvent;
    const item: StoredItem = { event: stored, wake };
    q.items.push(item);

    while (q.items.length > LIMITS.maxEvents) {
      this.evictOne(q);
    }

    if (wake) {
      for (const w of [...q.waiters]) w(stored);
    }
    return { accepted: true, seq: stored.seq, event: stored };
  }

  push(board: string, ev: UserEvent, opts?: { wake?: boolean }): StoredEvent | undefined {
    return this.pushChecked(board, ev, opts).event;
  }

  /** Purge queued events belonging to a kicked/revoked actor so buffered spam cannot reach the agent. */
  dropActor(board: string, actorId: string): number {
    const q = this.boards.get(board);
    if (!q || !actorId) return 0;
    const before = q.items.length;
    q.items = q.items.filter((x) => x.event.actor?.id !== actorId);
    return before - q.items.length;
  }

  /** Byte- and count-bounded delivery of undelivered events for `consumer`; advances cursor only to last delivered seq. */
  takeDetailed(board: string, consumer = 'primary'): TakeResult {
    const q = this.q(board);
    const cur = this.touchConsumer(q, consumer);
    const unread = q.items.filter((x) => x.event.seq > cur);
    const dropped = q.dropped.get(consumer) ?? 0;
    q.dropped.set(consumer, 0);

    const out: StoredEvent[] = [];
    let bytes = 2; // JSON array overhead "[]"
    for (const item of unread) {
      const evBytes = Buffer.byteLength(JSON.stringify(item.event), 'utf8') + (out.length > 0 ? 1 : 0);
      // Always deliver at least 1 event so a single large event can never wedge the queue.
      if (out.length > 0 && (out.length >= MAX_DELIVERY_EVENTS || bytes + evBytes > MAX_DELIVERY_BYTES)) {
        break;
      }
      out.push(item.event);
      bytes += evBytes;
    }

    const nextCur = out.length > 0 ? out[out.length - 1]!.seq : q.seq;
    q.cursors.set(consumer, nextCur);
    if (consumer === 'primary') q.lastReadSeq = nextCur;

    return {
      events: out,
      morePending: unread.length - out.length,
      dropped,
    };
  }

  /** Undelivered events for `consumer`; advances its cursor. */
  take(board: string, consumer = 'primary'): StoredEvent[] {
    return this.takeDetailed(board, consumer).events;
  }

  pending(board: string, consumer = 'primary'): number {
    const q = this.q(board);
    const cur = this.cursor(q, consumer);
    return q.items.filter((x) => x.event.seq > cur).length;
  }

  /** Unread waking actionable events (questions, stops, board edits) — used by Queue Hold Guard on play. */
  unreadActionable(board: string, consumer = 'primary'): number {
    const q = this.q(board);
    const cur = this.cursor(q, consumer);
    return q.items.filter((x) => x.event.seq > cur && isActionable(x)).length;
  }

  lastReadSeq(board: string, consumer = 'primary'): number {
    const q = this.q(board);
    return consumer === 'primary' ? q.lastReadSeq : this.cursor(q, consumer);
  }

  isWaiting(board: string): boolean {
    const q = this.boards.get(board);
    return !!q && (q.waitingCount > 0 || q.standbyWaitingCount > 0);
  }

  /** Block while room is in standby for up to `ms`, waking immediately if Host disables standby or signal aborts. */
  async waitStandby(board: string, ms: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted || ms <= 0) return false;
    const q = this.q(board);
    q.standbyWaitingCount += 1;
    try {
      return await new Promise<boolean>((resolve) => {
        const done = (woken: boolean) => {
          clearTimeout(t);
          q.standbyWaiters.delete(onWake);
          signal?.removeEventListener('abort', onAbort);
          resolve(woken);
        };
        const onWake = () => done(true);
        const onAbort = () => done(false);
        const t = setTimeout(() => done(false), ms);
        q.standbyWaiters.add(onWake);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    } finally {
      q.standbyWaitingCount -= 1;
    }
  }

  /** Wake all agents currently parked in `waitStandby` on `board` (e.g. Host disabled standby or unshared). */
  wakeStandby(board: string): void {
    const q = this.boards.get(board);
    if (!q) return;
    for (const w of [...q.standbyWaiters]) w();
  }

  /**
   * Long-poll returning detailed delivery metadata (`morePending`, `dropped`).
   * Resolves on the next waking event (optionally holding for a short quiet-window batch in multi-user rooms),
   * or empty on timeout / abort. Passive (`wake: false`) events ride along when a waking event triggers delivery.
   */
  async waitDetailed(board: string, ms: number, signal?: AbortSignal, opts?: WaitOptions): Promise<TakeResult> {
    const consumer = opts?.consumer ?? 'primary';
    const batchWindowMs = Math.max(0, Math.min(MAX_BATCH_TOTAL_MS, opts?.batchWindowMs ?? 0));
    const q = this.q(board);
    if (signal?.aborted) return { events: [], morePending: 0, dropped: 0 };
    const hasWaking = () => {
      const cur = this.cursor(q, consumer);
      return q.items.some((x) => x.event.seq > cur && x.wake);
    };
    const hasUrgentStop = () => {
      const cur = this.cursor(q, consumer);
      return q.items.some((x) => x.event.seq > cur && isUrgentStop(x.event));
    };

    if (ms <= 0) return this.takeDetailed(board, consumer);
    if (hasWaking() && (batchWindowMs <= 0 || hasUrgentStop())) return this.takeDetailed(board, consumer);

    const endAt = Date.now() + ms;
    q.waitingCount += 1;
    try {
      // Phase 1: wait for the first waking event.
      if (!hasWaking()) {
        this.onWaitChange?.(board, 'listening');
        const remaining = endAt - Date.now();
        if (remaining > 0) {
          await new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(t);
              q.waiters.delete(onWake);
              signal?.removeEventListener('abort', done);
              resolve();
            };
            const onWake = () => done();
            const t = setTimeout(done, remaining);
            q.waiters.add(onWake);
            signal?.addEventListener('abort', done, { once: true });
          });
        }
      }
      if (signal?.aborted || !hasWaking()) {
        return { events: [], morePending: 0, dropped: 0 };
      }

      // Phase 2: adaptive quiet-window batching when batchWindowMs > 0 (bypassed immediately by trusted_host stop).
      if (batchWindowMs > 0 && !hasUrgentStop()) {
        const maxBatchEnd = Math.min(endAt, Date.now() + MAX_BATCH_TOTAL_MS);
        const firstQuiet = Math.min(batchWindowMs, maxBatchEnd - Date.now());
        if (firstQuiet > 0) {
          this.onWaitChange?.(board, 'batching');
          await new Promise<void>((resolve) => {
            let t: NodeJS.Timeout | undefined;
            const finish = () => {
              if (t) clearTimeout(t);
              q.waiters.delete(onMore);
              signal?.removeEventListener('abort', finish);
              resolve();
            };
            const arm = () => {
              if (t) clearTimeout(t);
              const left = Math.min(batchWindowMs, maxBatchEnd - Date.now());
              if (left <= 0) return finish();
              t = setTimeout(finish, left);
            };
            const onMore = (ev: StoredEvent) => {
              if (isUrgentStop(ev)) return finish();
              arm();
            };
            q.waiters.add(onMore);
            signal?.addEventListener('abort', finish, { once: true });
            arm();
          });
        }
      }

      return signal?.aborted ? { events: [], morePending: 0, dropped: 0 } : this.takeDetailed(board, consumer);
    } finally {
      q.waitingCount -= 1;
      if (q.waitingCount === 0) this.onWaitChange?.(board, 'idle');
    }
  }

  /** Long-poll returning just the delivered StoredEvent[]. */
  async wait(board: string, ms: number, signal?: AbortSignal, opts?: WaitOptions): Promise<StoredEvent[]> {
    return (await this.waitDetailed(board, ms, signal, opts)).events;
  }
}
