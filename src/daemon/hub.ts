// WebSocket hub: pushes board state to open pages and routes their messages back to the daemon.
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { diffBoard } from '../shared/patch.js';
import { ClientMsgSchema, Id, type Board, type ClientMsg, type Cue, type Playback, type ServerMsg, type UserEvent } from '../shared/protocol.js';
import { planEdits } from './edits.js';
import { OpError } from './model.js';
import type { BoardStore } from './store.js';

const MAX_CLIENTS = 64;
const MAX_CLIENTS_PER_BOARD = 16;

/** `rank` grows when the user acts in a page (see `claim`); `order` is when it connected. */
interface Client { ws: WebSocket; board: string; tokens: number; refilled: number; order: number; rank: number; hushed: number; visible: boolean }

/** Who presents: the page the user acted in last; failing that one that is on screen (a background tab may not be allowed to speak); failing that the newest. */
const outranks = (a: Client, b: Client): boolean =>
  a.rank !== b.rank ? a.rank > b.rank : a.visible !== b.visible ? a.visible : a.order > b.order;

/** Cues that make a page produce sound or move the script: only the page that is presenting may run them. */
const audible = (c: Cue): boolean => c.cue === 'play' || c.cue === 'goto';

export class Hub {
  private wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  private clients = new Set<Client>();
  private snapshots = new Map<string, (png: Buffer) => void>();
  private seq = 0;
  private closing = false;
  /** Per board: the board as pages last received it (a copy: the store mutates its own), and that message's number. */
  private sent = new Map<string, { board: Board; seq: number }>();

  constructor(private store: BoardStore, private onUserEvent: (board: string, ev: UserEvent) => void) {
    store.on('change', (id: string, board: Board, playback: Playback, reset: boolean) => this.changed(id, board, playback, reset));
  }

  /** Called by the HTTP server after Host/Origin/token checks. */
  upgrade(req: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer, boardId: string): void {
    const parsed = Id.safeParse(boardId);
    if (!parsed.success || this.clients.size >= MAX_CLIENTS || this.viewers(parsed.data) >= MAX_CLIENTS_PER_BOARD) { socket.destroy(); return; }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.attach(ws, parsed.data));
  }

  private attach(ws: WebSocket, board: string): void {
    const client: Client = { ws, board, tokens: 60, refilled: Date.now(), order: ++this.seq, rank: 0, hushed: 0, visible: true };
    this.clients.add(client);
    ws.on('close', () => this.detach(client));
    ws.on('error', () => this.detach(client));
    ws.on('message', (data, isBinary) => {
      if (isBinary || !this.allow(client)) return;
      let msg: ClientMsg;
      try { msg = ClientMsgSchema.parse(JSON.parse(data.toString())); } catch { return; }
      this.handle(client, msg);
    });
    this.sendState(client, true);
  }

  /** Send pages only what changed. A reset (a new script or undo of playback) still sends the whole board. */
  private changed(id: string, board: Board, playback: Playback, reset: boolean): void {
    const last = this.sent.get(id);
    if (!this.viewers(id)) { this.sent.delete(id); return; } // nobody to send to: the next page gets the whole board anyway
    const seq = (last?.seq ?? 0) + 1;
    const msg: ServerMsg = last && !reset ? { t: 'patch', patch: diffBoard(last.board, board), playback, seq } : { t: 'state', board, playback, reset, seq };
    this.sent.set(id, { board: structuredClone(board), seq });
    this.broadcast(id, msg);
  }

  /** The whole board, numbered so the page can check that the patches that follow continue from it. */
  private sendState(c: Client, reset: boolean): void {
    const board = this.store.open(c.board);
    let last = this.sent.get(c.board);
    if (!last) this.sent.set(c.board, (last = { board: structuredClone(board), seq: 0 }));
    this.send(c, { t: 'state', board, playback: this.store.playback(c.board), reset, seq: last.seq });
  }

  private detach(c: Client): void {
    const wasPresenting = this.speaker(c.board, true) === c; // its socket is already closing, so look at it too
    this.clients.delete(c);
    if (!this.viewers(c.board)) this.sent.delete(c.board); // no copy kept for a board nobody watches
    // "playing" means someone is talking: when the presenting page goes away nobody is, so do not leave it stuck on playing.
    if (wasPresenting && !this.closing) { const pb = this.store.playback(c.board); if (pb.status === 'playing') this.store.setPlayback(c.board, { ...pb, status: 'paused' }); }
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

  private handle(c: Client, msg: ClientMsg): void {
    const id = c.board;
    if (msg.t === 'resync') return this.sendState(c, false);
    if (msg.t === 'event') {
      const ev = msg.event;
      const took = this.claim(c); // asking, stopping or resuming means the user is working in this page
      // The page that was talking was hushed silently, so nobody reports that it stopped: record it here. (A resume
      // starts playing right after and reports that itself.)
      if (ev.type === 'stop' || took) { const pb = this.store.playback(id); if (pb.status === 'playing') this.store.setPlayback(id, { ...pb, status: 'paused' }); }
      if (ev.type === 'question') this.store.addLog(id, 'user', ev.text, { via: ev.via, stepId: ev.stepId });
      this.onUserEvent(id, ev);
    } else if (msg.t === 'playback') {
      if ((msg.seen ?? 0) < c.hushed) return; // sent before this page heard it had been hushed: stale, and must not take the floor back
      if (msg.playback.status === 'playing') this.claim(c); // starting to present takes the floor
      else if (this.speaker(id) !== c && this.store.playback(id).status === 'playing') return; // a page that is not presenting must not rewrite what the presenter is doing
      const prev = this.store.playback(id);
      this.store.setPlayback(id, msg.playback);
      const e = msg.entry;
      if (e) {
        const last = [...this.store.open(id).log].reverse().find((l) => l.role === 'agent');
        if (!(last && last.stepId === e.stepId && last.text === e.text)) this.store.addLog(id, 'agent', e.text, { stepId: e.stepId });
      }
      if (msg.playback.status === 'done' && prev.status !== 'done') this.onUserEvent(id, { type: 'done' });
    } else if (msg.t === 'visible') {
      c.visible = msg.visible;
    } else if (msg.t === 'send') {
      this.receiveEdits(c, msg);
    } else if (msg.t === 'moved') {
      const moved = this.store.moveNodes(id, msg.moves);
      if (moved.length) this.onUserEvent(id, { type: 'edited', ids: moved, summary: `user moved ${moved.length} node(s): ${moved.slice(0, 5).join(', ')}` });
    }
  }

  /**
   * "Send to agent": the user paused, edited the board by hand and sent it. Their edits become board items at once
   * (undoable like any draw), and the agent hears what changed and the note, to fold into the design.
   */
  private receiveEdits(c: Client, msg: Extract<ClientMsg, { t: 'send' }>): void {
    const id = c.board;
    this.claim(c);
    const pb = this.store.playback(id);
    if (pb.status === 'playing') this.store.setPlayback(id, { ...pb, status: 'paused' });
    const plan = planEdits(this.store.open(id), msg.edits);
    const note = msg.note?.trim() || undefined;
    if (!plan.ops.length && !note) {
      this.send(c, { t: 'sent', ok: false, refs: plan.refs, error: plan.skipped.length ? 'The board changed while you were editing, so there was nothing left to send.' : 'Nothing to send.' });
      return;
    }
    if (plan.ops.length) {
      try { this.store.apply(id, plan.ops); } catch (e) {
        if (!(e instanceof OpError)) throw e;
        this.send(c, { t: 'sent', ok: false, error: `Not sent: ${e.message}` });
        return;
      }
    }
    const summary = plan.summary || 'no board changes';
    this.store.addLog(id, 'user', note ? `${note} (board edits: ${summary})` : `Board edits: ${summary}`, { via: 'text', ...(msg.stepId ? { stepId: msg.stepId } : {}) });
    this.onUserEvent(id, {
      type: 'board_edits', summary, ...(note ? { note } : {}), ...(msg.stepId ? { stepId: msg.stepId } : {}),
      added: plan.added, connected: plan.connected, renamed: plan.renamed, removed: plan.removed,
      ...(plan.skipped.length ? { skipped: plan.skipped } : {}),
    });
    this.send(c, { t: 'sent', ok: true, refs: plan.refs, summary });
  }

  /**
   * One page presents each board: audio from several pages at once is noise, and Stop in one page could not stop another.
   * It is the page the user last acted in (pressed Play, asked, stopped); until they act, the newest one that is on screen.
   */
  speaker(board: string, includeClosing = false): Client | undefined {
    let best: Client | undefined;
    for (const c of this.clients) {
      if (c.board !== board || (!includeClosing && c.ws.readyState !== WebSocket.OPEN)) continue;
      if (!best || outranks(c, best)) best = c;
    }
    return best;
  }

  /** The user acted in this page: it presents from now on, and every other page on the board goes quiet. */
  private claim(c: Client): boolean {
    const changed = this.speaker(c.board) !== c;
    c.rank = ++this.seq; // always: a page the user has used must outrank one that merely connected later
    if (!changed) return false;
    for (const o of this.clients) {
      if (o === c || o.board !== c.board) continue;
      o.hushed = ++this.seq;
      this.send(o, { t: 'hush', epoch: o.hushed });
    }
    return true;
  }

  /** Send to the presenting page only (the agent's spoken replies must not play in every open tab). Returns pages reached. */
  narrate(board: string, msg: ServerMsg): number {
    const c = this.speaker(board);
    if (!c) return 0;
    this.send(c, msg);
    return 1;
  }

  /** Visual cues reach every page; cues that play audio or move the script reach only the presenting page. */
  sendCues(board: string, cues: Cue[]): number {
    const lead = this.speaker(board);
    const visual = cues.filter((c) => !audible(c));
    let n = 0;
    for (const c of this.clients) {
      if (c.board !== board || c.ws.readyState !== WebSocket.OPEN) continue;
      const mine = c === lead ? cues : visual;
      if (!mine.length) continue;
      this.send(c, { t: 'cues', cues: mine });
      n++;
    }
    return n;
  }

  private send(c: Client, msg: ServerMsg): void {
    if (c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify(msg));
  }

  broadcast(board: string, msg: ServerMsg): number {
    let n = 0;
    for (const c of this.clients) if (c.board === board) { this.send(c, msg); n++; }
    return n;
  }

  viewers(board: string): number {
    let n = 0;
    for (const c of this.clients) if (c.board === board && c.ws.readyState === WebSocket.OPEN) n++;
    return n;
  }

  /** Ask a connected page to render the board to PNG. The page answers via POST /api/snapshots/:reqId. */
  requestSnapshot(board: string, timeoutMs = 10_000): Promise<Buffer> {
    if (!this.viewers(board)) return Promise.reject(new Error('no browser is viewing this board: run board_open first'));
    const reqId = randomUUID();
    return new Promise<Buffer>((resolve, reject) => {
      const t = setTimeout(() => { this.snapshots.delete(reqId); reject(new Error('the page did not return a snapshot in time')); }, timeoutMs);
      this.snapshots.set(reqId, (png) => { clearTimeout(t); this.snapshots.delete(reqId); resolve(png); });
      this.broadcast(board, { t: 'snapshot', reqId });
    });
  }

  resolveSnapshot(reqId: string, png: Buffer): boolean {
    const r = this.snapshots.get(reqId);
    if (!r) return false;
    r(png);
    return true;
  }

  close(): void {
    this.closing = true; // shutting down is not "the presenter left": leave the stored state alone
    for (const c of this.clients) c.ws.close();
    this.wss.close();
  }
}
