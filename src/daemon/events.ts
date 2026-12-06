// Per-board queue of user events (questions, stop/resume, edits) heard by the agent.
import { LIMITS, type StoredEvent, type UserEvent } from '../shared/protocol.js';

interface Q { seq: number; events: StoredEvent[]; delivered: number; waiters: Set<() => void> }

export class EventQueue {
  private boards = new Map<string, Q>();

  private q(board: string): Q {
    let q = this.boards.get(board);
    if (!q) { q = { seq: 0, events: [], delivered: 0, waiters: new Set() }; this.boards.set(board, q); }
    return q;
  }

  push(board: string, ev: UserEvent): StoredEvent {
    const q = this.q(board);
    const last = q.events[q.events.length - 1];
    // Collapse a repeated stop/resume/done that nobody has read yet.
    if (last && last.seq > q.delivered && last.type === ev.type && (ev.type === 'stop' || ev.type === 'resume' || ev.type === 'done')) return last;
    const stored = { ...ev, seq: ++q.seq, ts: Date.now() } as StoredEvent;
    q.events.push(stored);
    if (q.events.length > LIMITS.maxEvents) q.events.splice(0, q.events.length - LIMITS.maxEvents);
    for (const w of [...q.waiters]) w();
    return stored;
  }

  /** Undelivered events; marks them delivered. */
  take(board: string): StoredEvent[] {
    const q = this.q(board);
    const out = q.events.filter((e) => e.seq > q.delivered);
    q.delivered = q.seq;
    return out;
  }

  pending(board: string): number {
    const q = this.q(board);
    return q.seq - q.delivered;
  }

  /** Long-poll: resolves as soon as something is pending, or with [] after `ms`. */
  async wait(board: string, ms: number, signal?: AbortSignal): Promise<StoredEvent[]> {
    const q = this.q(board);
    if (q.seq > q.delivered || ms <= 0) return this.take(board);
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(t); q.waiters.delete(done); signal?.removeEventListener('abort', done); resolve(); };
      const t = setTimeout(done, ms);
      q.waiters.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
    return signal?.aborted ? [] : this.take(board); // a dead connection must not swallow events
  }
}
