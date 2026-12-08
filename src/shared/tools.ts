// Tool catalogue: defined once, exposed identically over MCP, the CLI and plain HTTP.
import { z } from 'zod';
import { Cue, Id, LIMITS, Op, Step } from './protocol.js';

export const GUIDE = `specboard: a live whiteboard you present on while the user watches, listens and can interrupt.

Workflow
1. board_open - opens the page in the user's browser (voice, transcript and chat live there).
2. board_draw - build the diagram: {op:"section"} for each level of detail, {op:"node"}, {op:"edge"}. Use stable ids and re-send an id to refine it. Layout is automatic: existing nodes keep their place within their section (a whole section may shift right if a neighbour grows) and anything the user dragged stays where they put it.
3. board_present - narrate like a presenter: ordered steps of {say, section, show, cues}. High-level first, then one section per low-level topic. Elements listed in a step's "show" appear when that step starts.
4. Listen: call board_events (wait_seconds up to 25) in a loop. The user's questions arrive there and also as "user_events" attached to ANY tool result: treat them as the user speaking to you.
5. Answer a question with board_say (1-3 sentences) and a point/pulse cue, then board_cue {cue:"play"} to continue.
6. A suggestion is a change to the design: change the board, not just the transcript. One short board_say to acknowledge, then board_draw to edit the existing nodes and edges in place (re-send their ids, update, remove; never draw a second copy beside the old one), then board_present mode "replace_from" from the current step so the rest of the script matches, starting with a step that pulses what changed, then play. If you present from a spec file, update the file too.
7. Board edits: the user can pause, change the board by hand (draw boxes and arrows, rename, delete) and press "Send to agent". You get a user_events entry of type "board_edits": the edits are already on the board (added nodes have ids made from their labels, pinned where the user drew them), "note" is what the user typed with them. Treat it like a suggestion (6): one short board_say, then fold the edits into the design in place: give new nodes the right kind, section and detail, connect or tidy them, adjust what the change affects, and do what the note asks. Keep the user's edits; never undo or redraw them away unless they asked. Then board_present mode "replace_from" and play. Reply on the board, not in your own chat output: the user is watching the board.
8. board_snapshot returns a PNG of the board: check it after drawing and fix text that spills out of boxes, labels sitting on boxes, or tangles.
Layout: node labels are names of 1-4 words (put the rest in the narration or "detail"), edge labels 1-3 words, at most 6-8 nodes per section (split bigger ones), chains and grids over dense webs.
Keep narration short (1-3 sentences per step). If the user pressed Stop, wait for their question before continuing.

Voice: if board_open's result has "voice_setup", the board is using the browser's robotic voice. Follow that note: ask the user once whether to install the natural local voice (Kokoro), and never install it without a yes. The page's speed menu (0.75x to 2x) is the user's to set; you do not need to change your narration for it.`;

const board = Id.optional().describe("Board id (default 'main')");

export const TOOLS = [
  {
    name: 'board_open',
    description: 'Create or open a board and show it to the user in their browser. Call this first.',
    schema: z.object({
      board,
      title: z.string().max(120).optional().describe('Title, used when the board is created'),
      open_browser: z.boolean().optional().describe('Open the page if nobody is viewing it (default true)'),
    }),
  },
  {
    name: 'board_draw',
    description: `Apply drawing operations atomically (all or nothing). Ops: section {id,title,parent?,spec?}; node {id,label,kind?,section?,detail?,x?,y?}; edge {from,to,label?,dashed?}; update {id,...}; remove {id}; clear; undo (alone). kind: service|store|queue|actor|external|note|default. Nodes without a section go in the main area. Re-sending an id updates it; existing nodes keep their position. Max ${LIMITS.maxOps} ops per call.`,
    schema: z.object({ board, ops: z.array(Op).min(1).max(LIMITS.maxOps) }),
  },
  {
    name: 'board_present',
    description: 'Set the narrated script. Each step is spoken aloud by the page (and shown as transcript) while its show/cues run. cues: focus|point|pulse {target, at?: phrase in "say" to sync to}, play, pause, goto {step}. mode: replace (default) | append | replace_from (keep steps before "from", replace the rest). Set autoplay to start immediately.',
    schema: z.object({
      board,
      steps: z.array(Step).min(1).max(LIMITS.maxSteps),
      mode: z.enum(['replace', 'append', 'replace_from']).optional(),
      from: Id.optional().describe('Step id to replace from, for mode replace_from'),
      autoplay: z.boolean().optional(),
    }),
  },
  {
    name: 'board_say',
    description: 'Speak a message to the user now (e.g. the answer to their question). It is spoken by the page and added to the transcript.',
    schema: z.object({ board, text: z.string().min(1).max(LIMITS.maxText) }),
  },
  {
    name: 'board_cue',
    description: 'Run presentation cues immediately: focus (zoom camera), point (show a pointer), pulse (highlight), play/pause/goto the script. target is an id, a section id, an edge "from:to", a list, or "all".',
    schema: z.object({ board, cues: z.array(Cue).min(1).max(LIMITS.maxCues) }),
  },
  {
    name: 'board_get',
    description: 'Read the board. Default is a compact outline; full:true returns the whole model including node positions, script and transcript.',
    schema: z.object({ board, full: z.boolean().optional() }),
  },
  {
    name: 'board_events',
    description: 'Hear the user: returns pending events (questions, stop/resume, dragged nodes, board edits sent with "Send to agent", script done). With wait_seconds (max 25) it waits for the next event, returning [] on timeout - call it again to keep listening.',
    schema: z.object({ board, wait_seconds: z.number().min(0).max(25).optional() }),
  },
  {
    name: 'board_snapshot',
    description: 'Capture a PNG of what the user currently sees. Requires the page to be open.',
    schema: z.object({ board }),
  },
] as const;

export type ToolName = (typeof TOOLS)[number]['name'];
export const TOOL_NAMES: readonly string[] = TOOLS.map((t) => t.name);
