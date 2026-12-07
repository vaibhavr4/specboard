// Tool handlers. Transport-agnostic: MCP, CLI and HTTP all land here via POST /api/tools/:name.
import { z } from 'zod';
import { TOOLS, type ToolName } from '../shared/tools.js';
import { edgeId, resolveRefs } from '../shared/graph.js';
import type { Cue, StoredEvent } from '../shared/protocol.js';
import { OpError, outline } from './model.js';
import type { BoardStore } from './store.js';
import type { EventQueue } from './events.js';
import type { Hub } from './hub.js';
import { VOICE_HINTS, type VoiceState } from './voice.js';

export interface Ctx {
  store: BoardStore;
  events: EventQueue;
  hub: Hub;
  /** Opens the page in the user's browser with a single-use launch code. Neither the token nor the code goes through the agent. */
  openBrowser(board: string): boolean;
  /** Page URL WITHOUT the token. */
  url(board: string): string;
  /** Whether a natural server voice is set up, or can be offered. Optional so callers without voice need not supply it. */
  voice?(): VoiceState;
}

export class ToolError extends Error {}

type Result = Record<string, unknown> & { user_events?: StoredEvent[] };

/** `attachEvents: false` is for callers that only want data (export, snapshot, open) and must not consume the user's pending events. */
export async function callTool(ctx: Ctx, name: string, rawArgs: unknown, signal?: AbortSignal, opts: { attachEvents?: boolean } = {}): Promise<Result> {
  const def = TOOLS.find((t) => t.name === name);
  if (!def) throw new ToolError(`unknown tool '${name}'`);
  const parsed = def.schema.safeParse(rawArgs ?? {});
  if (!parsed.success) throw new ToolError(z.prettifyError(parsed.error));
  const args = parsed.data as Record<string, any>;
  const board: string = args.board ?? 'main';
  try {
    const result = await run(ctx, name as ToolName, board, args, signal);
    if (name !== 'board_events' && opts.attachEvents !== false) {
      const ev = ctx.events.take(board);
      if (ev.length) result.user_events = ev;
    }
    return result;
  } catch (e) {
    if (e instanceof OpError) throw new ToolError(e.message);
    throw e;
  }
}

async function run(ctx: Ctx, name: ToolName, board: string, a: Record<string, any>, signal?: AbortSignal): Promise<Result> {
  const { store, events, hub } = ctx;
  switch (name) {
    case 'board_open': {
      const b = store.open(board, a.title);
      const viewers = hub.viewers(board);
      const opened = viewers === 0 && a.open_browser !== false ? ctx.openBrowser(board) : false;
      const voice = ctx.voice?.();
      const voiceHint = voice ? VOICE_HINTS[voice] : undefined;
      return {
        board, url: ctx.url(board), viewers, opened_browser: opened,
        ...(viewers === 0 && !opened ? { hint: `No browser is viewing the board. Ask the user to run: specboard open ${board}` } : {}),
        ...(voice ? { natural_voice: voice === 'ready' } : {}),
        ...(voiceHint ? { voice_setup: voiceHint } : {}),
        outline: outline(b),
      };
    }
    case 'board_draw': {
      const r = store.apply(board, a.ops);
      const nodes = r.board.nodes.filter((n) => r.changed.includes(n.id)).slice(0, 50).map((n) => ({ id: n.id, x: n.x, y: n.y, w: n.w, h: n.h }));
      return { rev: r.board.rev, changed: r.changed, removed: r.removed, warnings: r.warnings, nodes, viewers: hub.viewers(board) };
    }
    case 'board_present': {
      const mode = a.mode ?? 'replace';
      if (mode === 'replace_from' && !a.from) throw new ToolError("mode 'replace_from' needs 'from' (a step id)");
      const r = store.setScript(board, a.steps, mode, a.from);
      const viewers = hub.viewers(board);
      if (a.autoplay) hub.sendCues(board, [{ cue: 'play' }]);
      return {
        steps: r.steps, warnings: r.warnings, viewers,
        ...(viewers === 0 ? { hint: 'No browser is viewing the board; the script will play when the page opens.' } : {}),
      };
    }
    case 'board_say': {
      const entry = store.addLog(board, 'agent', a.text);
      const spoken = hub.narrate(board, { t: 'say', text: a.text, id: entry.id });
      return { spoken: spoken > 0, viewers: hub.viewers(board) };
    }
    case 'board_cue': {
      const b = store.open(board);
      const warnings: string[] = [];
      for (const c of a.cues as Cue[]) {
        if ('target' in c) for (const t of [c.target].flat()) if (t !== 'all' && !resolveRefs(b, t).size) warnings.push(`'${t}' matches nothing on the board`);
      }
      const sent = hub.sendCues(board, a.cues as Cue[]);
      return { sent: sent > 0, viewers: hub.viewers(board), warnings };
    }
    case 'board_get': {
      const b = store.open(board);
      return a.full
        ? { board: b, playback: store.playback(board), viewers: hub.viewers(board) }
        : { ...outline(b), playback: store.playback(board), viewers: hub.viewers(board), edge_ids: b.edges.map(edgeId) };
    }
    case 'board_events': {
      store.open(board);
      const evs = await events.wait(board, Math.min(25, Math.max(0, a.wait_seconds ?? 0)) * 1000, signal);
      return { events: evs, playback: store.playback(board), viewers: hub.viewers(board) };
    }
    case 'board_snapshot': {
      try {
        const png = await hub.requestSnapshot(board);
        return { image: { mimeType: 'image/png', base64: png.toString('base64') }, bytes: png.length };
      } catch (e) {
        throw new ToolError((e as Error).message);
      }
    }
  }
}
