// Pure helpers over the board model, shared by the daemon and the browser.
import type { Board, SectionModel } from './protocol.js';

export const MAIN_SECTION = '_main';

export const edgeId = (e: { from: string; to: string; id?: string }): string => e.id ?? `${e.from}:${e.to}`;

/** All section ids below (and including) `id`. */
function sectionTree(board: Board, id: string): Set<string> {
  const out = new Set<string>([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const s of board.sections) {
      if (s.parent && out.has(s.parent) && !out.has(s.id)) { out.add(s.id); grew = true; }
    }
  }
  return out;
}

/**
 * Resolve a reference to the set of element ids it covers. Unknown refs resolve to an empty set.
 * A section covers its child sections too when `deep` (cues like focus/pulse); with `deep: false` it covers only
 * itself and its own nodes (used by `show` and a step's default camera, so a parent section never reveals its drill-downs).
 */
export function resolveRef(board: Board, ref: string, deep = true): Set<string> {
  if (ref === 'all') {
    return new Set([...board.sections.map((s) => s.id), ...board.nodes.map((n) => n.id), ...board.edges.map(edgeId)]);
  }
  if (board.sections.some((s) => s.id === ref)) {
    const secs = deep ? sectionTree(board, ref) : new Set([ref]);
    const nodes = board.nodes.filter((n) => n.section && secs.has(n.section)).map((n) => n.id);
    const nodeSet = new Set(nodes);
    const edges = board.edges.filter((e) => nodeSet.has(e.from) && nodeSet.has(e.to)).map(edgeId);
    return new Set([...secs, ...nodes, ...edges]);
  }
  if (board.nodes.some((n) => n.id === ref)) return new Set([ref]);
  if (board.edges.some((e) => edgeId(e) === ref)) return new Set([ref]);
  return new Set();
}

export function resolveRefs(board: Board, refs: string | string[], deep = true): Set<string> {
  const out = new Set<string>();
  for (const r of Array.isArray(refs) ? refs : [refs]) for (const id of resolveRef(board, r, deep)) out.add(id);
  return out;
}

/** `ids` plus every node directly connected to one of them by an edge, to frame a reveal in context. */
export function withNeighbours(board: Board, ids: Set<string>): Set<string> {
  const out = new Set(ids);
  for (const e of board.edges) {
    if (ids.has(e.from)) out.add(e.to);
    if (ids.has(e.to)) out.add(e.from);
  }
  return out;
}

/**
 * Ids visible once the presentation has reached `stepIndex`.
 * `null` = not presenting: everything is visible.
 * An element is gated (hidden until revealed) only if some step lists it in `show`.
 */
export function visibleIds(board: Board, stepIndex: number | null): Set<string> {
  const all = resolveRef(board, 'all');
  if (stepIndex === null) return all;
  const gated = new Set<string>();
  const revealed = new Set<string>();
  board.script.forEach((step, i) => {
    if (!step.show?.length) return;
    for (const id of resolveRefs(board, step.show, false)) {
      gated.add(id);
      if (i <= stepIndex) revealed.add(id);
    }
  });
  const visible = new Set<string>();
  for (const id of all) if (!gated.has(id) || revealed.has(id)) visible.add(id);
  // An edge is visible only when both endpoints are.
  for (const e of board.edges) {
    if (!visible.has(e.from) || !visible.has(e.to)) visible.delete(edgeId(e));
  }
  return visible;
}

export interface Rect { x: number; y: number; w: number; h: number }
export const PAD = 40;
export const TITLE_H = 44;

/** Frame rectangle of a section: bounding box of its nodes plus padding (or a default box if empty). */
export function sectionFrame(board: Board, sec: SectionModel): Rect {
  const nodes = board.nodes.filter((n) => n.section === sec.id && n.x !== undefined && n.y !== undefined);
  if (!nodes.length) return { x: sec.x, y: sec.y, w: 320, h: 160 };
  const minX = Math.min(...nodes.map((n) => n.x!));
  const minY = Math.min(...nodes.map((n) => n.y!));
  const maxX = Math.max(...nodes.map((n) => n.x! + n.w));
  const maxY = Math.max(...nodes.map((n) => n.y! + n.h));
  return { x: minX - PAD, y: minY - PAD - TITLE_H, w: maxX - minX + PAD * 2, h: maxY - minY + PAD * 2 + TITLE_H };
}

/** Scene-space rectangle for any element id (node, section frame). Edges return undefined. */
export function rectOf(board: Board, id: string): Rect | undefined {
  const n = board.nodes.find((x) => x.id === id);
  if (n && n.x !== undefined && n.y !== undefined) return { x: n.x, y: n.y, w: n.w, h: n.h };
  const s = board.sections.find((x) => x.id === id);
  if (s) return sectionFrame(board, s);
  return undefined;
}

export function unionRect(rects: Rect[]): Rect | undefined {
  if (!rects.length) return undefined;
  const minX = Math.min(...rects.map((r) => r.x));
  const minY = Math.min(...rects.map((r) => r.y));
  const maxX = Math.max(...rects.map((r) => r.x + r.w));
  const maxY = Math.max(...rects.map((r) => r.y + r.h));
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}
