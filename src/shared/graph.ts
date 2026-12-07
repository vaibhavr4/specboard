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
/**
 * Text measurement for layout, matching what the page draws: Excalidraw's default hand-drawn font (Excalifont) at a
 * line height of 1.25, wrapped the way Excalidraw wraps a label inside its shape. Widths are the font's own advance
 * widths for printable ASCII, in hundredths of an em (read from Excalifont-Regular); anything else counts as a wide glyph.
 */
const ASCII_EM = '40,31,37,78,72,93,72,22,44,40,52,55,26,41,27,56,66,43,70,61,58,62,64,56,64,63,26,30,55,55,55,47,83,68,76,63,78,71,66,78,57,54,57,61,54,77,63,77,70,77,74,62,86,73,59,79,63,56,83,47,59,50,51,67,60,58,56,50,60,54,50,56,57,24,33,53,22,66,53,60,54,54,41,54,55,55,52,69,59,53,57,50,30,54,67'.split(',').map(Number);
export const LINE_HEIGHT = 1.25;
/** Excalidraw's padding between a shape's edge and its label. */
export const TEXT_PADDING = 5;

export function textWidth(text: string, fontSize: number): number {
  let em = 0;
  for (const ch of text) { const c = ch.codePointAt(0)!; em += c >= 32 && c < 127 ? ASCII_EM[c - 32]! : 100; }
  return (em / 100) * fontSize;
}

/** Widest unbreakable word, which sets how narrow a box can be before Excalidraw splits a word across lines. */
export function longestWord(text: string, fontSize: number): number {
  return Math.max(0, ...text.split(/\s+/).map((w) => textWidth(w, fontSize)));
}

/** Lines the text takes when wrapped at maxWidth: by word, a word too long for a line split by character, as Excalidraw does. */
export function wrappedLines(text: string, fontSize: number, maxWidth: number): number {
  const space = textWidth(' ', fontSize);
  let lines = 0;
  for (const para of text.split('\n')) {
    let line = 0;
    lines++;
    for (const word of para.split(/ +/).filter(Boolean)) {
      let w = textWidth(word, fontSize);
      if (line > 0 && line + space + w <= maxWidth) { line += space + w; continue; }
      if (line > 0) { lines++; line = 0; }
      while (w > maxWidth) { lines++; w -= maxWidth; } // a word wider than the line breaks mid-word
      line = w;
    }
  }
  return lines;
}

export const PAD = 40;
export const TITLE_H = 44;
export const SECTION_TITLE_SIZE = 22;
export const NODE_FONT_SIZE = 16;
export const EDGE_FONT_SIZE = 14;

/** Frame rectangle of a section: bounding box of its nodes plus padding (or a default box if empty). */
export function sectionFrame(board: Board, sec: SectionModel): Rect {
  const nodes = board.nodes.filter((n) => n.section === sec.id && n.x !== undefined && n.y !== undefined);
  if (!nodes.length) return { x: sec.x, y: sec.y, w: 320, h: 160 };
  const minX = Math.min(...nodes.map((n) => n.x!));
  const minY = Math.min(...nodes.map((n) => n.y!));
  const maxX = Math.max(...nodes.map((n) => n.x! + n.w));
  const maxY = Math.max(...nodes.map((n) => n.y! + n.h));
  // Wide enough for its title (drawn at 22px from x + 20), so a long title never runs over into the next section.
  const w = Math.max(maxX - minX + PAD * 2, Math.ceil(textWidth(sec.title, SECTION_TITLE_SIZE)) + 40);
  return { x: minX - PAD, y: minY - PAD - TITLE_H, w, h: maxY - minY + PAD * 2 + TITLE_H };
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
