// Pure board model: apply operations atomically, with stable incremental layout.
import * as dagre from '@dagrejs/dagre';
import {
  LIMITS, type ActorRef, type Board, type EdgeModel, type NodeKind, type NodeModel, type Op, type Origin, type SectionModel,
} from '../shared/protocol.js';
import { EDGE_FONT_SIZE, LINE_HEIGHT, MAIN_SECTION, NODE_FONT_SIZE, PAD, TEXT_PADDING, TITLE_H, edgeId, longestWord, sectionFrame, textWidth, wrappedLines } from '../shared/graph.js';

export class OpError extends Error {}

/** Sticky provenance origin for an actor: undefined = agent, trusted_host = host, everyone else = remote. */
export function originFor(actor?: ActorRef): Origin {
  if (!actor) return 'agent';
  return actor.trustTier === 'trusted_host' ? 'host' : 'remote';
}

const GAP_X = 100;
const GAP_Y = 40;
const SECTION_GAP = 140;
const ROW_WRAP_X = 3400;

export function newBoard(id: string, title = id): Board {
  return { id, title, rev: 0, sections: [], nodes: [], edges: [], script: [], log: [], nextLogId: 1 };
}

/**
 * Node box size that holds its label, so the page never has to grow a box past its laid-out size (which made labels
 * spill over neighbouring boxes and arrows). Measured with the page's font and wrapped the way Excalidraw wraps it.
 * A box widens (up to a limit) rather than split a long word, and an ellipse gets the room its curved sides take away.
 */
export function sizeFor(label: string, kind: NodeKind): { w: number; h: number } {
  const ellipse = kind === 'actor';
  // Excalidraw fits text in an ellipse's inscribed square: usable width is w / sqrt 2, minus padding.
  const usable = (w: number) => (ellipse ? Math.round((w / 2) * Math.SQRT2) : w) - TEXT_PADDING * 2;
  const base = kind === 'note' ? 240 : 200;
  const max = ellipse ? 440 : 360;
  let w = base;
  const word = longestWord(label, NODE_FONT_SIZE);
  while (w < max && usable(w) < word + 2) w += 20;
  const lines = wrappedLines(label, NODE_FONT_SIZE, usable(w));
  const textH = Math.ceil(lines * NODE_FONT_SIZE * LINE_HEIGHT) + TEXT_PADDING * 2;
  const h = ellipse ? Math.round((textH / Math.SQRT2) * 2) + 8 : textH + 26;
  return { w, h: Math.max(64, h) };
}

/** Space between columns of a section: long enough that each edge label fits on its arrow without covering the boxes. */
function rankGap(labels: string[]): number {
  // Excalidraw wraps an arrow label at 70% of the arrow's length (never under 11 em), centred on the arrow.
  const widest = Math.max(0, ...labels.map((l) => Math.min(textWidth(l, EDGE_FONT_SIZE), 240)));
  return Math.min(340, Math.max(GAP_X, Math.ceil(widest / 0.7) + 24));
}

export interface ApplyResult { board: Board; changed: string[]; removed: string[]; warnings: string[] }

export function applyOps(input: Board, ops: Op[], actor?: ActorRef): ApplyResult {
  if (ops.length > LIMITS.maxOps) throw new OpError(`too many ops (${ops.length} > ${LIMITS.maxOps})`);
  const board = structuredClone(input);
  const nextRev = input.rev + 1;
  const actorOrigin = originFor(actor);
  const changed = new Set<string>();
  const removed = new Set<string>();
  const warnings: string[] = [];
  const touchedSections = new Set<string>();

  const sectionOf = (id: string) => board.sections.find((s) => s.id === id);
  const nodeOf = (id: string) => board.nodes.find((n) => n.id === id);
  const edgeOf = (id: string) => board.edges.find((e) => edgeId(e) === id);
  const taken = (id: string) => !!(sectionOf(id) || nodeOf(id) || edgeOf(id));

  const ensureSection = (id: string): SectionModel => {
    const s = sectionOf(id);
    if (s) return s;
    if (id !== MAIN_SECTION) throw new OpError(`unknown section '${id}' — create it first with {"op":"section","id":"${id}","title":"..."}`);
    return createSection(MAIN_SECTION, '');
  };

  // Sections created by this call, in order. Their anchors are chosen after the ones before them have been laid out
  // (below): a frame only has its real size once its nodes are placed, so anchoring at creation time would stack every
  // new section on the one before it and the collision check would push their nodes down in a staircase.
  const createdOrder: string[] = [];
  const createSection = (id: string, title: string): SectionModel => {
    if (board.sections.length >= LIMITS.maxSections) throw new OpError(`too many sections (max ${LIMITS.maxSections})`);
    const s: SectionModel = { id, title, x: 0, y: 0 };
    board.sections.push(s);
    createdOrder.push(id);
    return s;
  };

  ops.forEach((op, i) => {
    const where = `op #${i + 1} (${op.op}${'id' in op && op.id ? ` '${op.id}'` : ''})`;
    try {
      applyOne(op);
    } catch (e) {
      if (e instanceof OpError) throw new OpError(`${where}: ${e.message}`);
      throw e;
    }
  });

  function applyOne(op: Op): void {
    switch (op.op) {
      case 'section': {
        let s = sectionOf(op.id);
        if (!s) {
          if (taken(op.id)) throw new OpError(`id '${op.id}' is already used by a node or edge`);
          s = createSection(op.id, op.title);
        }
        s.title = op.title;
        if (op.parent !== undefined) {
          if (op.parent === op.id || isDescendant(board, op.parent, op.id)) throw new OpError('section parent would create a cycle');
          if (!sectionOf(op.parent)) throw new OpError(`unknown parent section '${op.parent}'`);
          s.parent = op.parent;
        }
        if (op.spec !== undefined) s.spec = op.spec;
        changed.add(op.id);
        break;
      }
      case 'node': {
        if ((op.x === undefined) !== (op.y === undefined)) throw new OpError('give both x and y, or neither');
        let n = nodeOf(op.id);
        const isNew = !n;
        const sec = ensureSection(op.section ?? n?.section ?? MAIN_SECTION); // re-sending an id without `section` keeps it where it is
        if (!n) {
          if (taken(op.id)) throw new OpError(`id '${op.id}' is already used by a section or edge`);
          if (board.nodes.length >= LIMITS.maxNodes) throw new OpError(`too many nodes (max ${LIMITS.maxNodes})`);
          n = { id: op.id, label: op.label, kind: op.kind ?? 'default', section: sec.id, ...sizeFor(op.label, op.kind ?? 'default'), labelOrigin: actorOrigin };
          board.nodes.push(n);
        } else {
          if (n.section !== sec.id) { n.section = sec.id; n.x = undefined; n.y = undefined; }
          if (n.label !== op.label || n.labelOrigin === undefined) n.labelOrigin = actorOrigin;
          n.label = op.label;
          if (op.kind) n.kind = op.kind;
          Object.assign(n, sizeFor(n.label, n.kind));
        }
        if (op.detail !== undefined) {
          if (isNew || n.detail !== op.detail || n.detailOrigin === undefined) n.detailOrigin = actorOrigin;
          n.detail = op.detail;
        }
        if (op.x !== undefined && op.y !== undefined) { n.x = op.x; n.y = op.y; }
        n.updatedAtRev = nextRev;
        if (actor) n.updatedBy = actor;
        touchedSections.add(sec.id);
        changed.add(op.id);
        break;
      }
      case 'edge': {
        if (!nodeOf(op.from)) throw new OpError(`unknown node '${op.from}' in 'from'`);
        if (!nodeOf(op.to)) throw new OpError(`unknown node '${op.to}' in 'to'`);
        if (op.from === op.to) throw new OpError('self-edges are not supported');
        const id = edgeId(op);
        let e = edgeOf(id);
        const isNew = !e;
        if (!e) {
          if (board.edges.length >= LIMITS.maxEdges) throw new OpError(`too many edges (max ${LIMITS.maxEdges})`);
          if (taken(id)) throw new OpError(`id '${id}' is already used`);
          e = { id, from: op.from, to: op.to } satisfies EdgeModel;
          board.edges.push(e);
        }
        if (op.label !== undefined) {
          if (isNew || e.label !== op.label || e.labelOrigin === undefined) e.labelOrigin = actorOrigin;
          e.label = op.label;
        }
        if (op.dashed !== undefined) e.dashed = op.dashed;
        e.updatedAtRev = nextRev;
        if (actor) e.updatedBy = actor;
        touchedSections.add(nodeOf(op.from)!.section!);
        changed.add(id);
        break;
      }
      case 'update': {
        const n = nodeOf(op.id), s = sectionOf(op.id), e = edgeOf(op.id);
        if (n) {
          let propChanged = false;
          if (op.label !== undefined) {
            if (n.label !== op.label || n.labelOrigin === undefined) n.labelOrigin = actorOrigin;
            n.label = op.label;
            propChanged = true;
          }
          if (op.kind !== undefined) { n.kind = op.kind; propChanged = true; }
          if (op.detail !== undefined) {
            if (n.detail !== op.detail || n.detailOrigin === undefined) n.detailOrigin = actorOrigin;
            n.detail = op.detail;
            propChanged = true;
          }
          if (op.section && op.section !== n.section) {
            n.section = ensureSection(op.section).id;
            n.x = undefined; n.y = undefined;
            touchedSections.add(n.section);
            propChanged = true;
          }
          if ((op.x === undefined) !== (op.y === undefined)) throw new OpError('give both x and y, or neither');
          if (op.x !== undefined && op.y !== undefined) { n.x = op.x; n.y = op.y; }
          if (op.label || op.kind) Object.assign(n, sizeFor(n.label, n.kind));
          if (op.title || op.dashed !== undefined) warnings.push(`'${op.id}' is a node: title/dashed ignored`);
          if (propChanged) {
            n.updatedAtRev = nextRev;
            if (actor) n.updatedBy = actor;
          }
          touchedSections.add(n.section!);
        } else if (s) {
          if (op.title) s.title = op.title;
          if (op.label || op.kind || op.detail !== undefined || op.dashed !== undefined) warnings.push(`'${op.id}' is a section: only title applies`);
        } else if (e) {
          let propChanged = false;
          if (op.label !== undefined) {
            if (e.label !== op.label || e.labelOrigin === undefined) e.labelOrigin = actorOrigin;
            e.label = op.label;
            propChanged = true;
          }
          if (op.dashed !== undefined) { e.dashed = op.dashed; propChanged = true; }
          if (propChanged) {
            e.updatedAtRev = nextRev;
            if (actor) e.updatedBy = actor;
          }
        } else {
          throw new OpError(`unknown id '${op.id}'`);
        }
        changed.add(op.id);
        break;
      }
      case 'remove': {
        const n = nodeOf(op.id), s = sectionOf(op.id), e = edgeOf(op.id);
        if (n) {
          board.nodes = board.nodes.filter((x) => x.id !== n.id);
          for (const ed of board.edges.filter((x) => x.from === n.id || x.to === n.id)) removed.add(edgeId(ed));
          board.edges = board.edges.filter((x) => x.from !== n.id && x.to !== n.id);
          removed.add(n.id);
        } else if (s) {
          if (s.id === MAIN_SECTION) throw new OpError('cannot remove the implicit main section; remove its nodes instead');
          const gone = new Set(board.nodes.filter((x) => x.section === s.id).map((x) => x.id));
          if (gone.size) warnings.push(`removed section '${s.id}' and its ${gone.size} node(s)`);
          board.nodes = board.nodes.filter((x) => !gone.has(x.id));
          for (const ed of board.edges.filter((x) => gone.has(x.from) || gone.has(x.to))) removed.add(edgeId(ed));
          board.edges = board.edges.filter((x) => !gone.has(x.from) && !gone.has(x.to));
          for (const child of board.sections.filter((x) => x.parent === s.id)) child.parent = s.parent;
          board.sections = board.sections.filter((x) => x.id !== s.id);
          gone.forEach((g) => removed.add(g));
          removed.add(s.id);
        } else if (e) {
          board.edges = board.edges.filter((x) => edgeId(x) !== op.id);
          removed.add(op.id);
        } else {
          throw new OpError(`unknown id '${op.id}'`);
        }
        break;
      }
      case 'clear': {
        for (const id of [...board.sections.map((s) => s.id), ...board.nodes.map((n) => n.id), ...board.edges.map(edgeId)]) removed.add(id);
        board.sections = []; board.nodes = []; board.edges = []; board.script = [];
        break;
      }
      case 'undo':
        throw new OpError('undo must be the only op in its call');
    }
  }

  // Sections that already existed keep their anchors. New ones are anchored one at a time, right of everything already
  // placed, so one call that creates many sections lays out exactly like the same sections sent one call at a time.
  const created = new Set(createdOrder);
  for (const id of touchedSections) if (!created.has(id) && sectionOf(id)) layoutSection(board, id);
  const unplaced = new Set(createdOrder);
  const done = new Set<string>();
  for (const id of createdOrder) {
    const sec = sectionOf(id);
    if (!sec || done.has(id)) continue; // removed again later in the same call, or created twice under one id (the last one stands)
    done.add(id);
    const { x, y } = nextSectionAnchor(board, unplaced);
    sec.x = x; sec.y = y;
    unplaced.delete(id);
    layoutSection(board, id);
  }
  resolveSectionOverlaps(board);
  // Drop script references to elements that no longer exist.
  for (const r of removed) {
    for (const st of board.script) if (st.show?.includes(r)) warnings.push(`step '${st.id}' still lists removed '${r}' in show`);
  }
  board.rev = nextRev;
  return { board, changed: [...changed], removed: [...removed], warnings };
}

function isDescendant(board: Board, candidate: string, ancestor: string): boolean {
  let cur = board.sections.find((s) => s.id === candidate);
  const seen = new Set<string>();
  while (cur?.parent && !seen.has(cur.id)) {
    if (cur.parent === ancestor) return true;
    seen.add(cur.id);
    cur = board.sections.find((s) => s.id === cur!.parent);
  }
  return false;
}

/**
 * Anchor for a new section: right of the current row, top-aligned with it; wraps to a new row below everything when
 * the row is full. The current row is the sections anchored at the same y as the most recently placed one. A row is
 * identified by that anchor, which is set once and never follows a section's content: judging rows by the frames
 * (which grow when nodes are added or dragged) let a grown first-row section count as part of a later row, and
 * measuring every section instead made each one after the first wrap see the first row's full width and wrap again.
 * `skip` holds sections that are not placed yet (created by the same call), which must not count as "so far".
 */
function nextSectionAnchor(board: Board, skip: ReadonlySet<string> = new Set()): { x: number; y: number } {
  const placed = board.sections.filter((s) => !skip.has(s.id));
  if (!placed.length) return { x: 0, y: 0 };
  const last = placed[placed.length - 1]!;
  const row = placed.filter((s) => Math.abs(s.y - last.y) < SECTION_GAP / 2);
  const right = Math.max(...row.map((s) => { const f = sectionFrame(board, s); return f.x + f.w; }));
  const bottom = Math.max(...placed.map((s) => { const f = sectionFrame(board, s); return f.y + f.h; }));
  if (right + SECTION_GAP > ROW_WRAP_X) return { x: 0, y: bottom + SECTION_GAP };
  return { x: right + SECTION_GAP, y: last.y };
}

/**
 * Place nodes that have no position yet. Pinned nodes (placed earlier, or moved by the user) keep their position
 * within the section: dagre lays out the whole section, then new nodes are translated to match the pinned ones.
 */
function layoutSection(board: Board, secId: string): void {
  const sec = board.sections.find((s) => s.id === secId);
  if (!sec) return;
  const nodes = board.nodes.filter((n) => n.section === secId);
  const todo = nodes.filter((n) => n.x === undefined || n.y === undefined);
  if (!todo.length) return;

  const g = new dagre.graphlib.Graph();
  const inSec = new Set(nodes.map((n) => n.id));
  const labels = board.edges.filter((e) => e.label && inSec.has(e.from) && inSec.has(e.to)).map((e) => e.label!);
  g.setGraph({ rankdir: 'LR', nodesep: GAP_Y, ranksep: rankGap(labels), marginx: 0, marginy: 0 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of nodes) g.setNode(n.id, { width: n.w, height: n.h });
  for (const e of board.edges) if (inSec.has(e.from) && inSec.has(e.to)) g.setEdge(e.from, e.to);
  dagre.layout(g);

  const topLeft = (n: NodeModel) => { const p = g.node(n.id); return { x: p.x - n.w / 2, y: p.y - n.h / 2 }; };
  const placed = nodes.filter((n) => n.x !== undefined && n.y !== undefined);
  let dx: number, dy: number;
  if (placed.length) {
    // Median, not mean: one node the user dragged far away must not drag every new node with it.
    dx = median(placed.map((n) => n.x! - topLeft(n).x));
    dy = median(placed.map((n) => n.y! - topLeft(n).y));
  } else {
    dx = sec.x + PAD - Math.min(...nodes.map((n) => topLeft(n).x));
    dy = sec.y + TITLE_H + PAD - Math.min(...nodes.map((n) => topLeft(n).y));
  }
  for (const n of todo) {
    const p = topLeft(n);
    n.x = Math.round(p.x + dx);
    n.y = Math.round(p.y + dy);
    let guard = 0;
    while (collides(board, n) && guard++ < 100) n.y! += n.h + GAP_Y / 2;
  }
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function collides(board: Board, n: NodeModel): boolean {
  const m = 12;
  return board.nodes.some((o) =>
    o.id !== n.id && o.x !== undefined && o.y !== undefined &&
    n.x! < o.x + o.w + m && n.x! + n.w + m > o.x && n.y! < o.y + o.h + m && n.y! + n.h + m > o.y);
}

/** If a section grew into its right-hand neighbour, shift that whole section right as a unit (relative layout inside it is kept). */
function resolveSectionOverlaps(board: Board): void {
  const order = [...board.sections].sort((a, b) => a.y - b.y || a.x - b.x);
  for (let i = 0; i < order.length; i++) {
    for (let j = i + 1; j < order.length; j++) {
      const a = sectionFrame(board, order[i]!), b = sectionFrame(board, order[j]!);
      const vOverlap = a.y < b.y + b.h && a.y + a.h > b.y;
      const delta = a.x + a.w + SECTION_GAP / 2 - b.x;
      if (vOverlap && b.x >= a.x && delta > 0) {
        order[j]!.x += delta;
        for (const n of board.nodes) if (n.section === order[j]!.id && n.x !== undefined) n.x += delta;
      }
    }
  }
}

/** Compact, agent-friendly outline of the board (cheaper than the full model). */
export function outline(board: Board): Record<string, unknown> {
  return {
    id: board.id, title: board.title, rev: board.rev,
    sections: board.sections.map((s) => ({
      id: s.id, title: s.title, parent: s.parent, spec: s.spec,
      nodes: board.nodes.filter((n) => n.section === s.id).map((n) => `${n.id}: ${n.label} [${n.kind}]`),
    })),
    edges: board.edges.map((e) => `${edgeId(e)}${e.label ? ` (${e.label})` : ''}`),
    script: board.script.map((s) => ({ id: s.id, section: s.section, say: s.say.length > 100 ? `${s.say.slice(0, 97)}...` : s.say })),
  };
}
