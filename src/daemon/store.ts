// Board persistence + in-memory runtime state (history, playback). One JSON file per board.
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Id, LIMITS, type ActorRef, type Board, type LogEntry, type Op, type Playback, type Step } from '../shared/protocol.js';
import { resolveRefs } from '../shared/graph.js';
import { OpError, applyOps, newBoard, originFor, type ApplyResult } from './model.js';

export type ScriptMode = 'replace' | 'append' | 'replace_from';
export const MAX_OPEN_BOARDS = 32;

/** What `undo` restores: the drawing, plus `script` when the undone op included `clear`. */
type Drawing = Pick<Board, 'sections' | 'nodes' | 'edges'> & { script?: Step[] };
interface Entry { board: Board; history: Drawing[]; playback: Playback; timer?: NodeJS.Timeout }

export class BoardStore extends EventEmitter {
  private entries = new Map<string, Entry>();
  private boardsDir: string;

  constructor(dataDir: string, private isActive?: (boardId: string) => boolean) {
    super();
    this.boardsDir = resolve(dataDir, 'boards');
    mkdirSync(this.boardsDir, { recursive: true, mode: 0o700 });
  }

  /** Register a predicate for boards with active viewers or shared rooms so LRU eviction skips them. */
  setActivityCheck(fn: (boardId: string) => boolean): void {
    this.isActive = fn;
  }

  static validId(id: string): string {
    const r = Id.safeParse(id);
    if (!r.success) throw new OpError(`invalid board id '${id}' (use letters, digits, '_', '.', '-'; max 64; not 'all')`);
    return r.data;
  }

  private file(id: string): string {
    const p = resolve(this.boardsDir, `${id}.json`);
    if (!p.startsWith(`${this.boardsDir}/`)) throw new OpError('invalid board id');
    return p;
  }

  /** Get a board, creating it (with `title`) if it does not exist yet. */
  open(id: string, title?: string): Board {
    return this.entry(BoardStore.validId(id), title).board;
  }

  playback(id: string): Playback { return this.entry(BoardStore.validId(id)).playback; }

  private load(id: string): Board | undefined {
    const f = this.file(id);
    if (!existsSync(f)) return undefined;
    try {
      const raw = JSON.parse(readFileSync(f, 'utf8')) as Board;
      if (!Array.isArray(raw.nodes) || !Array.isArray(raw.edges) || !Array.isArray(raw.sections)) throw new Error('bad shape');
      return { ...newBoard(id), ...raw, id };
    } catch {
      // Never crash the daemon (or lose the user's data) over one bad file: keep it aside and start clean.
      const aside = `${f}.corrupt-${Date.now()}`;
      try { renameSync(f, aside); } catch { /* best effort */ }
      console.error(`[specboard] board '${id}' was unreadable; moved it to ${aside} and started a fresh board`);
      return undefined;
    }
  }

  private entry(id: string, title?: string): Entry {
    let e = this.entries.get(id);
    if (e) {
      // Refresh LRU order.
      this.entries.delete(id);
      this.entries.set(id, e);
      return e;
    }
    this.evictIfNeeded();
    e = { board: this.load(id) ?? newBoard(id, title ?? id), history: [], playback: { stepId: null, status: 'idle' } };
    this.entries.set(id, e);
    return e;
  }

  private evictIfNeeded(): void {
    if (this.entries.size < MAX_OPEN_BOARDS) return;
    for (const [candId, cand] of this.entries) {
      if (this.entries.size < MAX_OPEN_BOARDS) break;
      if (this.isActive?.(candId)) continue;
      try {
        this.save(candId);
      } catch (err) {
        console.error(`[specboard] could not save board '${candId}' before evicting: ${(err as NodeJS.ErrnoException).code ?? (err as Error).name}`);
        continue;
      }
      if (cand.timer) { clearTimeout(cand.timer); cand.timer = undefined; }
      this.entries.delete(candId);
    }
  }

  apply(id: string, ops: Op[], actor?: ActorRef): ApplyResult {
    const e = this.entry(BoardStore.validId(id));
    if (ops.length === 1 && ops[0]!.op === 'undo') {
      const prev = e.history.pop();
      if (!prev) throw new OpError('nothing to undo');
      e.board = {
        ...e.board,
        sections: prev.sections,
        nodes: prev.nodes,
        edges: prev.edges,
        ...(prev.script !== undefined && e.board.script.length === 0 ? { script: prev.script } : {}),
        rev: e.board.rev + 1,
      };
      this.changed(id);
      return { board: e.board, changed: [], removed: [], warnings: ['undone'] };
    }
    const result = applyOps(e.board, ops, actor); // works on a copy, so the current arrays are never mutated afterwards
    const includesClear = ops.some((o) => o.op === 'clear');
    e.history.push({
      sections: e.board.sections,
      nodes: e.board.nodes,
      edges: e.board.edges,
      ...(includesClear ? { script: e.board.script } : {}),
    });
    if (e.history.length > LIMITS.maxHistory) e.history.shift();
    e.board = result.board;
    this.changed(id);
    return result;
  }

  setScript(id: string, steps: Step[], mode: ScriptMode, from?: string): { warnings: string[]; steps: number } {
    const e = this.entry(BoardStore.validId(id));
    const b = e.board;
    const warnings: string[] = [];
    let kept: Step[] = [];
    if (mode === 'append') kept = b.script;
    if (mode === 'replace_from') {
      const i = b.script.findIndex((s) => s.id === from);
      if (i < 0) throw new OpError(`replace_from: unknown step '${from}'`);
      kept = b.script.slice(0, i);
    }
    const next = [...kept, ...steps];
    if (next.length > LIMITS.maxSteps) throw new OpError(`too many steps (max ${LIMITS.maxSteps})`);
    const index = new Map<string, number>();
    next.forEach((s, i) => {
      if (index.has(s.id)) throw new OpError(`duplicate step id '${s.id}'`);
      index.set(s.id, i);
    });
    // A goto may only skip ahead: a backward or self jump inside a script would narrate forever.
    next.forEach((s, i) => {
      for (const c of s.cues ?? []) {
        if (c.cue !== 'goto') continue;
        const j = index.get(c.step);
        if (j === undefined) warnings.push(`step '${s.id}': goto unknown step '${c.step}'`);
        else if (j <= i) throw new OpError(`step '${s.id}': goto '${c.step}' must jump forward (a script cannot loop; use board_cue goto for ad-hoc jumps)`);
      }
    });
    for (const s of steps) {
      if (s.section && !b.sections.some((x) => x.id === s.section)) warnings.push(`step '${s.id}': unknown section '${s.section}'`);
      const refs = [...(s.show ?? []), ...(s.cues ?? []).flatMap((c) => ('target' in c ? [c.target].flat() : []))];
      for (const r of refs) if (!resolveRefs(b, r).size) warnings.push(`step '${s.id}': '${r}' matches nothing on the board yet`);
    }
    e.board = { ...b, script: next, rev: b.rev + 1 };
    if (mode === 'replace') e.playback = { stepId: null, status: 'idle' };
    if (mode === 'replace_from') e.playback = { stepId: kept.length ? kept[kept.length - 1]!.id : null, status: 'paused' };
    this.changed(id, mode !== 'append');
    return { warnings, steps: next.length };
  }

  addLog(
    id: string,
    role: LogEntry['role'],
    text: string,
    extra: Partial<Pick<LogEntry, 'stepId' | 'via' | 'actor' | 'origin' | 'to' | 'replyToSeq'>> = {},
  ): LogEntry {
    const e = this.entry(BoardStore.validId(id));
    const origin = role === 'agent' ? 'agent' : (extra.origin ?? (extra.actor ? originFor(extra.actor) : 'host'));
    const entry: LogEntry = { id: e.board.nextLogId, role, text, ts: Date.now(), ...extra, origin };
    const nextLog = [...e.board.log, entry];
    if (nextLog.length > LIMITS.maxLog) nextLog.splice(0, nextLog.length - LIMITS.maxLog);
    e.board = { ...e.board, log: nextLog, nextLogId: e.board.nextLogId + 1 };
    this.changed(id);
    return entry;
  }

  /** Positions changed by the user dragging nodes in the page. Preserves sticky provenance and updatedAtRev. */
  moveNodes(id: string, moves: { id: string; x: number; y: number }[], _actor?: ActorRef): string[] {
    const e = this.entry(BoardStore.validId(id));
    const nextNodes = [...e.board.nodes];
    const moved: string[] = [];
    for (const m of moves) {
      const idx = nextNodes.findIndex((x) => x.id === m.id);
      if (idx >= 0 && Number.isFinite(m.x) && Number.isFinite(m.y)) {
        const cur = nextNodes[idx]!;
        nextNodes[idx] = { ...cur, x: Math.round(m.x), y: Math.round(m.y) };
        moved.push(cur.id);
      }
    }
    if (moved.length) {
      e.board = { ...e.board, nodes: nextNodes, rev: e.board.rev + 1 };
      this.changed(id);
    }
    return moved;
  }

  setPlayback(id: string, pb: Playback): void {
    this.entry(BoardStore.validId(id)).playback = pb;
  }

  /** Notify viewers and schedule a save. `resetPlayback` tells pages to adopt the server playback state. */
  private changed(id: string, resetPlayback = false): void {
    const e = this.entries.get(id)!;
    this.emit('change', id, e.board, e.playback, resetPlayback);
    this.schedule(id);
  }

  private schedule(id: string): void {
    const e = this.entries.get(id);
    if (!e || e.timer) return;
    e.timer = setTimeout(() => {
      e.timer = undefined;
      try { this.save(id); } catch (err) { console.error(`[specboard] could not save board '${id}': ${(err as NodeJS.ErrnoException).code ?? (err as Error).name}`); }
    }, 250);
    e.timer.unref();
  }

  save(id: string): void {
    const e = this.entries.get(id);
    if (!e) return;
    const f = this.file(id);
    const tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(e.board, null, 2), { mode: 0o600 });
    renameSync(tmp, f);
  }

  flush(): void {
    for (const [id, e] of this.entries) {
      if (e.timer) { clearTimeout(e.timer); e.timer = undefined; }
      try { this.save(id); } catch (err) { console.error(`[specboard] could not save board '${id}': ${(err as NodeJS.ErrnoException).code ?? (err as Error).name}`); }
    }
  }
}
