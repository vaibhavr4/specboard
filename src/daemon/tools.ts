// Tool handlers. Transport-agnostic: MCP, CLI and HTTP all land here via POST /api/tools/:name.
import { z } from 'zod';
import { edgeId, resolveRefs } from '../shared/graph.js';
import type { Cue, StoredEvent } from '../shared/protocol.js';
import { TOOLS, type ToolName } from '../shared/tools.js';
import type { OutboundDlp } from './dlp.js';
import type { EventQueue } from './events.js';
import type { Hub } from './hub.js';
import { OpError } from './model.js';
import type { RoomManager } from './room.js';
import {
  frameBoardReadback,
  frameEvents,
  frameOutline,
  freshBoundary,
  roomSecurityEnvelope,
  type RoomSecurityEnvelope,
} from './sanitize.js';
import type { BoardStore } from './store.js';
import { VOICE_HINTS, type VoiceState } from './voice.js';

export interface Ctx {
  store: BoardStore;
  events: EventQueue;
  hub: Hub;
  rooms?: RoomManager;
  dlp?: OutboundDlp;
  /** Opens the page in the user's browser with a single-use launch code. Neither the token nor the code goes through the agent. */
  openBrowser(board: string): boolean;
  /** Page URL WITHOUT the token. */
  url(board: string): string;
  /** Whether a natural server voice is set up, or can be offered. Optional so callers without voice need not supply it. */
  voice?(): VoiceState;
}

export class ToolError extends Error {}

type Result = Record<string, unknown> & {
  user_events?: StoredEvent[];
  more_pending?: number;
  dropped?: number;
  room_security?: RoomSecurityEnvelope;
};

/** `attachEvents: false` is for callers that only want data (export, snapshot, open) and must not consume the user's pending events. */
export async function callTool(
  ctx: Ctx,
  name: string,
  rawArgs: unknown,
  signal?: AbortSignal,
  opts: { attachEvents?: boolean } = {},
): Promise<Result> {
  const def = TOOLS.find((t) => t.name === name);
  if (!def) throw new ToolError(`unknown tool '${name}'`);
  const parsed = def.schema.safeParse(rawArgs ?? {});
  if (!parsed.success) throw new ToolError(z.prettifyError(parsed.error));
  const args = parsed.data as Record<string, any>;
  const board: string = args.board ?? 'main';
  const shared = ctx.rooms?.isShared(board) ?? false;
  const roomMode = ctx.rooms?.get(board)?.mode ?? 'team';
  // Always mint a fresh boundary per response so origin-based framing works even after unshare or restart.
  const boundary = freshBoundary();

  try {
    const result = await run(ctx, name as ToolName, board, args, signal, { shared, roomMode, boundary });
    // Never attach piggyback user_events while the room is in standby.
    if (name !== 'board_events' && opts.attachEvents !== false && !ctx.rooms?.isStandby(board)) {
      const taken = ctx.events.takeDetailed(board);
      if (taken.events.length) {
        const framed = frameEvents(taken.events, boundary);
        result.user_events = framed.events;
        if (taken.morePending > 0) result.more_pending = taken.morePending;
        if (taken.dropped > 0) result.dropped = taken.dropped;
        if ((framed.hasRemote || shared) && !result.room_security) {
          result.room_security = roomSecurityEnvelope(roomMode, boundary, shared);
        }
      }
    }
    return result;
  } catch (e) {
    if (e instanceof OpError) throw new ToolError(e.message);
    throw e;
  }
}

function checkOutboundDlp(ctx: Ctx, shared: boolean, payload: unknown): void {
  if (!shared || !ctx.dlp) return;
  const match = ctx.dlp.scanPayload(payload);
  if (match) {
    throw new ToolError(`Blocked by outbound secret DLP (${match.ruleClass}): remove sensitive credentials before publishing to a shared room`);
  }
}

async function run(
  ctx: Ctx,
  name: ToolName,
  board: string,
  a: Record<string, any>,
  signal: AbortSignal | undefined,
  sec: { shared: boolean; roomMode: 'team' | 'moderated'; boundary: string },
): Promise<Result> {
  const { store, events, hub } = ctx;
  const { shared, roomMode, boundary } = sec;

  switch (name) {
    case 'board_open': {
      if (a.title) checkOutboundDlp(ctx, shared, { title: a.title });
      const b = store.open(board, a.title);
      const viewers = hub.viewers(board);
      const opened = viewers === 0 && a.open_browser !== false ? ctx.openBrowser(board) : false;
      const voice = ctx.voice?.();
      // Never offer Kokoro setup to guests or in multi-user/shared rooms.
      const voiceHint = voice && viewers <= 1 && !shared ? VOICE_HINTS[voice] : undefined;
      const participants = hub.participants(board);
      const multi = shared || participants.length > 1;
      const roomInfo = shared && ctx.rooms ? ctx.rooms.info(board, { redactShareUrl: true }) : undefined;
      const framed = frameOutline(b, boundary);
      return {
        board,
        url: ctx.url(board),
        viewers,
        opened_browser: opened,
        ...(viewers === 0 && !opened ? { hint: `No browser is viewing the board. Ask the user to run: specboard open ${board}` } : {}),
        ...(voice ? { natural_voice: voice === 'ready' } : {}),
        ...(voiceHint ? { voice_setup: voiceHint } : {}),
        ...(multi ? { participants } : {}),
        ...(roomInfo ? { room: roomInfo } : {}),
        ...(framed.hasRemote || shared ? { room_security: roomSecurityEnvelope(roomMode, boundary, shared) } : {}),
        outline: framed.outline,
      };
    }
    case 'board_draw': {
      checkOutboundDlp(ctx, shared, a.ops);
      const r = store.apply(board, a.ops);
      const nodes = r.board.nodes.filter((n) => r.changed.includes(n.id)).slice(0, 50).map((n) => ({ id: n.id, x: n.x, y: n.y, w: n.w, h: n.h }));
      return { rev: r.board.rev, changed: r.changed, removed: r.removed, warnings: r.warnings, nodes, viewers: hub.viewers(board) };
    }
    case 'board_present': {
      checkOutboundDlp(ctx, shared, a.steps);
      const mode = a.mode ?? 'replace';
      if (mode === 'replace_from' && !a.from) throw new ToolError("mode 'replace_from' needs 'from' (a step id)");
      const r = store.setScript(board, a.steps, mode, a.from);
      const viewers = hub.viewers(board);
      if (a.autoplay) {
        // Queue Hold Guard: never autoplay over unread actionable user events.
        if (events.unreadActionable(board) > 0) {
          return {
            steps: r.steps,
            warnings: r.warnings,
            viewers,
            held_for_events: true,
          };
        }
        if (viewers > 0) hub.sendCues(board, [{ cue: 'play' }]);
        else hub.markPendingAutoplay(board);
      }
      return {
        steps: r.steps,
        warnings: r.warnings,
        viewers,
        ...(viewers === 0 ? { hint: 'No browser is viewing the board; the script will play when the page opens.' } : {}),
      };
    }
    case 'board_say': {
      checkOutboundDlp(ctx, shared, { text: a.text, to: a.to });
      const to: string[] | undefined = a.to;
      const replyToSeq: number[] | undefined = a.reply_to_seq;
      hub.setAgentStatus(board, { state: 'speaking', ...(to?.length ? { addressing: to } : {}) });
      try {
        const entry = store.addLog(board, 'agent', a.text, {
          ...(to?.length ? { to } : {}),
          ...(replyToSeq?.length ? { replyToSeq } : {}),
        });
        const spoken = hub.narrate(board, {
          t: 'say',
          text: a.text,
          id: entry.id,
          ...(to?.length ? { to } : {}),
          ...(replyToSeq?.length ? { replyToSeq } : {}),
        });
        return { spoken: spoken > 0, viewers: hub.viewers(board) };
      } finally {
        hub.setAgentStatus(board, { state: ctx.rooms?.isStandby(board) ? 'standby' : 'idle' });
      }
    }
    case 'board_cue': {
      checkOutboundDlp(ctx, shared, a.cues);
      const b = store.open(board);
      const cues = a.cues as Cue[];
      const warnings: string[] = [];
      for (const c of cues) {
        if ('target' in c) for (const t of [c.target].flat()) if (t !== 'all' && !resolveRefs(b, t).size) warnings.push(`'${t}' matches nothing on the board`);
      }
      const wantsPlayOrGoto = cues.some((c) => c.cue === 'play' || c.cue === 'goto');
      if (wantsPlayOrGoto && events.unreadActionable(board) > 0) {
        return { sent: false, held_for_events: true, viewers: hub.viewers(board), warnings };
      }
      const sent = hub.sendCues(board, cues);
      return { sent: sent > 0, viewers: hub.viewers(board), warnings };
    }
    case 'board_get': {
      const rawBoard = store.open(board);
      if (a.full) {
        const framed = frameBoardReadback(rawBoard, boundary);
        const security = framed.hasRemote || shared ? roomSecurityEnvelope(roomMode, boundary, shared) : undefined;
        return {
          board: framed.board,
          playback: store.playback(board),
          viewers: hub.viewers(board),
          ...(security ? { room_security: security } : {}),
        };
      }
      const framed = frameOutline(rawBoard, boundary);
      const security = framed.hasRemote || shared ? roomSecurityEnvelope(roomMode, boundary, shared) : undefined;
      return {
        ...framed.outline,
        playback: store.playback(board),
        viewers: hub.viewers(board),
        edge_ids: rawBoard.edges.map(edgeId),
        ...(security ? { room_security: security } : {}),
      };
    }
    case 'board_events': {
      const b = store.open(board);
      const consumer: string = a.consumer ?? 'primary';
      const waitMs = Math.min(25, Math.max(0, a.wait_seconds ?? 0)) * 1000;

      if (ctx.rooms?.isStandby(board)) {
        hub.setAgentStatus(board, { state: 'standby' });
        if (waitMs > 0) {
          await events.waitStandby(board, waitMs, signal);
        }
        if (ctx.rooms.isStandby(board)) {
          return {
            events: [],
            standby: true,
            retry_after_seconds: 25,
            board_rev: store.open(board).rev,
            playback: store.playback(board),
            viewers: hub.viewers(board),
            ...(shared ? { room_security: roomSecurityEnvelope(roomMode, boundary, shared) } : {}),
          };
        }
        // Host disabled standby mid-wait: immediately take any pending events and return them.
        const taken = events.takeDetailed(board, consumer);
        const framed = frameEvents(taken.events, boundary);
        const nowShared = ctx.rooms.isShared(board);
        const nowMode = ctx.rooms.get(board)?.mode ?? roomMode;
        hub.setAgentStatus(board, { state: taken.events.length > 0 ? 'thinking' : 'idle' });
        return {
          events: framed.events,
          ...(taken.morePending > 0 ? { more_pending: taken.morePending } : {}),
          ...(taken.dropped > 0 ? { dropped: taken.dropped } : {}),
          ...(framed.hasRemote || nowShared ? { room_security: roomSecurityEnvelope(nowMode, boundary, nowShared) } : {}),
          board_rev: b.rev,
          playback: store.playback(board),
          viewers: hub.viewers(board),
        };
      }

      const batchWindowMs: number = a.batch_window_ms !== undefined
        ? a.batch_window_ms
        : (shared && roomMode === 'team' ? 1500 : 0);
      const res = await events.waitDetailed(board, waitMs, signal, { consumer, batchWindowMs });
      hub.setAgentStatus(board, {
        state: ctx.rooms?.isStandby(board) ? 'standby' : res.events.length > 0 ? 'thinking' : 'idle',
      });
      const framed = frameEvents(res.events, boundary);
      return {
        events: framed.events,
        ...(res.morePending > 0 ? { more_pending: res.morePending } : {}),
        ...(res.dropped > 0 ? { dropped: res.dropped } : {}),
        ...(framed.hasRemote || shared ? { room_security: roomSecurityEnvelope(roomMode, boundary, shared) } : {}),
        playback: store.playback(board),
        viewers: hub.viewers(board),
      };
    }
    case 'board_snapshot': {
      try {
        const png = await hub.requestSnapshot(board, 10_000, signal);
        return { image: { mimeType: 'image/png', base64: png.toString('base64') }, bytes: png.length };
      } catch (e) {
        throw new ToolError((e as Error).message);
      }
    }
  }
}
