// Board persistence + in-memory runtime state (history, playback). One JSON file per board.
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Id, LIMITS, type Board, type LogEntry, type Op, type Playback, type Step } from '../shared/protocol.js';
import { resolveRefs } from '../shared/graph.js';
import { OpError, applyOps, newBoard, type ApplyResult } from './model.js';

export type ScriptMode = 'replace' | 'append' | 'replace_from';

interface Entry { board: Board; history: Board[]; playback: Playback; timer?: NodeJS.Timeout }

export class BoardStore extends EventEmitter {
  private entries = new Map<string, Entry>();
  private boardsDir: string;

  constructor(dataDir: string) {
    super();
    this.boardsDir = resolve(dataDir, 'boards');
    mkdirSync(this.boardsDir, { recursive: true, mode: 0o700 });
  }

  static validId(id: string): string {
    const r = Id.safeParse(id);
    if (!r.success) throw new OpError(`invalid board id '${id}' (use letters, digits, '_', '.', '-'; max 64)`);
    return r.data;
  }

  private file(id: string): string {
    const p = resolve(this.boardsDir, `${id}.json`);
    if (!p.startsWith(`${this.boardsDir}/`)) throw new OpError('invalid board id');
    return p;
  }

  list(): string[] {
    const ids = new Set(this.entries.keys());
    for (const f of readdirSync(this.boardsDir)) if (f.endsWith('.json')) ids.add(f.slice(0, -5));
    return [...ids].sort();
  }

  /** Get a board, creating it (with `title`) if it does not exist yet. */
  open(id: string, title?: string): Board {
    return this.entry(BoardStore.validId(id), title).board;
  }

  playback(id: string): Playback { return this.entry(BoardStore.validId(id)).playback; }

  private entry(id: string, title?: string): Entry {
    let e = this.entries.get(id);
    if (e) return e;
    const f = this.file(id);
    let board: Board;
    if (existsSync(f)) {
      const raw = JSON.parse(readFileSync(f, 'utf8')) as Board;
      if (!Array.isArray(raw.nodes) || !Array.isArray(raw.edges) || !Array.isArray(raw.sections)) throw new OpError(`board file for '${id}' is corrupt`);
      board = { ...newBoard(id), ...raw, id };
    } else {
      board = newBoard(id, title ?? id);
    }
    e = { board, history: [], playback: { stepId: null, status: 'idle' } };
    this.entries.set(id, e);
    return e;
  }

  apply(id: string, ops: Op[]): ApplyResult {
    const e = this.entry(BoardStore.validId(id));
    if (ops.length === 1 && ops[0]!.op === 'undo') {
      const prev = e.history.pop();
      if (!prev) throw new OpError('nothing to undo');
      e.board = { ...prev, rev: e.board.rev + 1, log: e.board.log, nextLogId: e.board.nextLogId };
      this.changed(id);
      return { board: e.board, changed: [], removed: [], warnings: ['undone'] };
    }
    const result = applyOps(e.board, ops);
    e.history.push(structuredClone(e.board));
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
    const seen = new Set<string>();
    for (const s of next) {
      if (seen.has(s.id)) throw new OpError(`duplicate step id '${s.id}'`);
      seen.add(s.id);
    }
    for (const s of steps) {
      if (s.section && !b.sections.some((x) => x.id === s.section)) warnings.push(`step '${s.id}': unknown section '${s.section}'`);
      const refs = [...(s.show ?? []), ...(s.cues ?? []).flatMap((c) => ('target' in c ? [c.target].flat() : []))];
      for (const r of refs) if (!resolveRefs(b, r).size) warnings.push(`step '${s.id}': '${r}' matches nothing on the board yet`);
      for (const c of s.cues ?? []) if (c.cue === 'goto' && !next.some((x) => x.id === c.step)) warnings.push(`step '${s.id}': goto unknown step '${c.step}'`);
    }
    b.script = next;
    b.rev += 1;
    if (mode === 'replace') e.playback = { stepId: null, status: 'idle' };
    if (mode === 'replace_from') {
      e.playback = { stepId: kept.length ? kept[kept.length - 1]!.id : null, status: 'paused' };
    }
    this.changed(id, mode !== 'append');
    this.schedule(id);
    return { warnings, steps: next.length };
  }

  addLog(id: string, role: LogEntry['role'], text: string, extra: Partial<Pick<LogEntry, 'stepId' | 'via'>> = {}): LogEntry {
    const e = this.entry(BoardStore.validId(id));
    const entry: LogEntry = { id: e.board.nextLogId++, role, text, ts: Date.now(), ...extra };
    e.board.log.push(entry);
    if (e.board.log.length > LIMITS.maxLog) e.board.log.splice(0, e.board.log.length - LIMITS.maxLog);
    this.changed(id, false, false);
    this.schedule(id);
    return entry;
  }

  /** Positions changed by the user dragging nodes in the page. They become pinned. */
  moveNodes(id: string, moves: { id: string; x: number; y: number }[]): string[] {
    const e = this.entry(BoardStore.validId(id));
    const moved: string[] = [];
    for (const m of moves) {
      const n = e.board.nodes.find((x) => x.id === m.id);
      if (n && Number.isFinite(m.x) && Number.isFinite(m.y)) { n.x = Math.round(m.x); n.y = Math.round(m.y); moved.push(n.id); }
    }
    if (moved.length) { e.board.rev += 1; this.changed(id, false); this.schedule(id); }
    return moved;
  }

  setPlayback(id: string, pb: Playback): void {
    this.entry(BoardStore.validId(id)).playback = pb;
  }

  /** Board snapshot for clients. `resetPlayback` tells the page to adopt the server playback state. */
  private changed(id: string, resetPlayback = false, persist = true): void {
    const e = this.entries.get(id)!;
    this.emit('change', id, e.board, e.playback, resetPlayback);
    if (persist) this.schedule(id);
  }

  private schedule(id: string): void {
    const e = this.entries.get(id);
    if (!e || e.timer) return;
    e.timer = setTimeout(() => { e.timer = undefined; this.save(id); }, 250);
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
    for (const [id, e] of this.entries) { if (e.timer) { clearTimeout(e.timer); e.timer = undefined; } this.save(id); }
  }
}

