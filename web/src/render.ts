// Board model -> Excalidraw scene. The page is a pure renderer: the server owns the model.
import { convertToExcalidrawElements } from '@excalidraw/excalidraw';
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import { MAIN_SECTION, edgeId, sectionFrame, type Rect } from '@shared/graph';
import type { Board, NodeKind } from '@shared/protocol';

export const PREFIX = 'sb-';

/** Deterministic roughness seed per element, so outlines do not re-draw differently on every update. */
function seedOf(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return (h >>> 0) % 2 ** 31;
}

const STYLE: Record<NodeKind, { shape: 'rectangle' | 'ellipse'; stroke: string; bg: string; dashed?: boolean }> = {
  default: { shape: 'rectangle', stroke: '#495057', bg: '#f1f3f5' },
  service: { shape: 'rectangle', stroke: '#1971c2', bg: '#d0ebff' },
  store: { shape: 'rectangle', stroke: '#2f9e44', bg: '#d3f9d8' },
  queue: { shape: 'rectangle', stroke: '#e8590c', bg: '#ffe8cc' },
  actor: { shape: 'ellipse', stroke: '#6741d9', bg: '#e5dbff' },
  external: { shape: 'rectangle', stroke: '#868e96', bg: '#ffffff', dashed: true },
  note: { shape: 'rectangle', stroke: '#e67700', bg: '#fff3bf' },
};

/** Point where the line from the centre of `a` towards `b` leaves rectangle `a`. */
function exit(a: Rect, b: Rect, gap = 3): { x: number; y: number } {
  const cx = a.x + a.w / 2, cy = a.y + a.h / 2;
  const dx = b.x + b.w / 2 - cx, dy = b.y + b.h / 2 - cy;
  if (!dx && !dy) return { x: cx, y: cy };
  const t = Math.min(a.w / 2 / Math.abs(dx || 1e-9), a.h / 2 / Math.abs(dy || 1e-9));
  const len = Math.hypot(dx, dy);
  return { x: cx + dx * t + (dx / len) * gap, y: cy + dy * t + (dy / len) * gap };
}

export function buildElements(board: Board, visible: Set<string>): ExcalidrawElement[] {
  const sk: Record<string, unknown>[] = [];

  for (const s of board.sections) {
    if (s.id === MAIN_SECTION || !visible.has(s.id)) continue;
    const f = sectionFrame(board, s);
    sk.push({
      type: 'rectangle', id: `${PREFIX}sec-${s.id}`, seed: seedOf(s.id), x: f.x, y: f.y, width: f.w, height: f.h,
      strokeColor: '#adb5bd', backgroundColor: 'transparent', strokeStyle: 'dashed', strokeWidth: 1, roughness: 0,
      roundness: { type: 3 }, locked: true, customData: { sb: s.id },
    });
    sk.push({ type: 'text', id: `${PREFIX}sec-${s.id}-t`, x: f.x + 20, y: f.y + 12, text: s.title, fontSize: 22, strokeColor: '#868e96', locked: true });
  }

  const nodes = new Map(board.nodes.map((n) => [n.id, n]));
  for (const n of board.nodes) {
    if (!visible.has(n.id) || n.x === undefined || n.y === undefined) continue;
    const st = STYLE[n.kind];
    sk.push({
      type: st.shape, id: `${PREFIX}${n.id}`, seed: seedOf(n.id), x: n.x, y: n.y, width: n.w, height: n.h,
      strokeColor: st.stroke, backgroundColor: st.bg, fillStyle: 'solid', strokeWidth: 2, strokeStyle: st.dashed ? 'dashed' : 'solid',
      roundness: st.shape === 'rectangle' ? { type: 3 } : null,
      label: { text: n.label, fontSize: 16 }, customData: { sb: n.id },
    });
  }


  for (const e of board.edges) {
    const id = edgeId(e);
    const a = nodes.get(e.from), b = nodes.get(e.to);
    if (!visible.has(id) || !a || !b || a.x === undefined || b.x === undefined) continue;
    const ra = { x: a.x, y: a.y!, w: a.w, h: a.h }, rb = { x: b.x, y: b.y!, w: b.w, h: b.h };
    const p1 = exit(ra, rb), p2 = exit(rb, ra);
    sk.push({
      type: 'arrow', id: `${PREFIX}e-${id}`, seed: seedOf(id), x: p1.x, y: p1.y, points: [[0, 0], [p2.x - p1.x, p2.y - p1.y]],
      strokeColor: '#495057', strokeWidth: 2, strokeStyle: e.dashed ? 'dashed' : 'solid', endArrowhead: 'arrow', roughness: 0,
      start: { id: `${PREFIX}${e.from}` }, end: { id: `${PREFIX}${e.to}` },
      ...(e.label ? { label: { text: e.label, fontSize: 14 } } : {}),
      customData: { sb: id },
    });
  }

  return convertToExcalidrawElements(sk as never, { regenerateIds: false });
}

/** True for elements generated from the model (so they can be regenerated), false for the user's own drawings. */
export function isModelElement(el: { id: string; containerId?: string | null }): boolean {
  return el.id.startsWith(PREFIX) || !!el.containerId?.startsWith(PREFIX);
}
