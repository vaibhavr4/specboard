// WebSocket hub: pushes board state to open pages and routes their messages back to the daemon.
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import { Id, type Board, type ClientMsg, type Playback, type ServerMsg, type UserEvent } from '../shared/protocol.js';
import type { BoardStore } from './store.js';
import type { EventQueue } from './events.js';

const PlaybackSchema = z.object({
  stepId: z.string().max(64).nullable(),
  status: z.enum(['idle', 'playing', 'paused', 'done']),
});
const ClientMsgSchema = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('event'),
    event: z.discriminatedUnion('type', [
      z.object({ type: z.literal('question'), text: z.string().min(1).max(2000), via: z.enum(['voice', 'text']), stepId: z.string().max(64).optional(), selection: z.array(z.string().max(130)).max(50).optional() }),
      z.object({ type: z.literal('stop'), stepId: z.string().max(64).optional() }),
      z.object({ type: z.literal('resume'), stepId: z.string().max(64).optional() }),
    ]),
  }),
  z.object({ t: z.literal('playback'), playback: PlaybackSchema, entry: z.object({ stepId: z.string().max(64), text: z.string().max(4000) }).optional() }),
  z.object({ t: z.literal('moved'), moves: z.array(z.object({ id: z.string().max(130), x: z.number().finite(), y: z.number().finite() })).max(300) }),
]);

interface Client { ws: WebSocket; board: string; tokens: number; refilled: number }

export class Hub {
  private wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  private clients = new Set<Client>();
  private snapshots = new Map<string, (png: Buffer) => void>();

  constructor(private store: BoardStore, private events: EventQueue, private onUserEvent: (board: string, ev: UserEvent) => void) {
    store.on('change', (id: string, board: Board, playback: Playback, reset: boolean) => this.broadcast(id, { t: 'state', board, playback, reset }));
  }

  /** Called by the HTTP server after Host/Origin/token checks. */
  upgrade(req: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer, boardId: string): void {
    const parsed = Id.safeParse(boardId);
    if (!parsed.success) { socket.destroy(); return; }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.attach(ws, parsed.data));
  }

  private attach(ws: WebSocket, board: string): void {
    const client: Client = { ws, board, tokens: 60, refilled: Date.now() };
    this.clients.add(client);
    ws.on('close', () => this.clients.delete(client));
    ws.on('error', () => this.clients.delete(client));
    ws.on('message', (data, isBinary) => {
      if (isBinary || !this.allow(client)) return;
      let msg: ClientMsg;
      try { msg = ClientMsgSchema.parse(JSON.parse(data.toString())) as ClientMsg; } catch { return; }
      this.handle(client, msg);
    });
    this.send(client, { t: 'state', board: this.store.open(board), playback: this.store.playback(board), reset: true });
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
    if (msg.t === 'event') {
      const ev = msg.event;
      if (ev.type === 'question') this.store.addLog(id, 'user', ev.text, { via: ev.via, stepId: ev.stepId });
      this.onUserEvent(id, ev);
    } else if (msg.t === 'playback') {
      const prev = this.store.playback(id);
      this.store.setPlayback(id, msg.playback);
      const e = msg.entry;
      if (e) {
        const last = [...this.store.open(id).log].reverse().find((l) => l.role === 'agent');
        if (!(last && last.stepId === e.stepId && last.text === e.text)) this.store.addLog(id, 'agent', e.text, { stepId: e.stepId });
      }
      if (msg.playback.status === 'done' && prev.status !== 'done') this.onUserEvent(id, { type: 'done' });
    } else if (msg.t === 'moved') {
      const moved = this.store.moveNodes(id, msg.moves);
      if (moved.length) this.onUserEvent(id, { type: 'edited', ids: moved, summary: `user moved ${moved.length} node(s): ${moved.slice(0, 5).join(', ')}` });
    }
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
    for (const c of this.clients) c.ws.close();
    this.wss.close();
  }
}
