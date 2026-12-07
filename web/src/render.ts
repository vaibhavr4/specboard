// Board model -> Excalidraw scene. The page is a pure renderer: the server owns the model.
import { convertToExcalidrawElements } from '@excalidraw/excalidraw';
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import { EDGE_FONT_SIZE, MAIN_SECTION, NODE_FONT_SIZE, SECTION_TITLE_SIZE, edgeId, sectionFrame, type Rect } from '@shared/graph';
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

/** One board item (a section, node or edge) as Excalidraw skeletons, before the costly conversion. */
interface Item { id: string; kind: 'section' | 'node' | 'edge'; sk: Record<string, unknown>[]; ends?: [string, string] }

function items(board: Board, visible: Set<string>): Item[] {
  const out: Item[] = [];
  for (const s of board.sections) {
    if (s.id === MAIN_SECTION || !visible.has(s.id)) continue;
    const f = sectionFrame(board, s);
    out.push({ id: `${PREFIX}sec-${s.id}`, kind: 'section', sk: [{
      type: 'rectangle', id: `${PREFIX}sec-${s.id}`, seed: seedOf(s.id), x: f.x, y: f.y, width: f.w, height: f.h,
      strokeColor: '#adb5bd', backgroundColor: 'transparent', strokeStyle: 'dashed', strokeWidth: 1, roughness: 0,
      roundness: { type: 3 }, locked: true, customData: { sb: s.id },
    }, { type: 'text', id: `${PREFIX}sec-${s.id}-t`, x: f.x + 20, y: f.y + 12, text: s.title, fontSize: SECTION_TITLE_SIZE, strokeColor: '#868e96', locked: true }] });
  }

  const nodes = new Map(board.nodes.map((n) => [n.id, n]));
  for (const n of board.nodes) {
    if (!visible.has(n.id) || n.x === undefined || n.y === undefined) continue;
    const st = STYLE[n.kind];
    out.push({ id: `${PREFIX}${n.id}`, kind: 'node', sk: [{
      type: st.shape, id: `${PREFIX}${n.id}`, seed: seedOf(n.id), x: n.x, y: n.y, width: n.w, height: n.h,
      strokeColor: st.stroke, backgroundColor: st.bg, fillStyle: 'solid', strokeWidth: 2, strokeStyle: st.dashed ? 'dashed' : 'solid',
      roundness: st.shape === 'rectangle' ? { type: 3 } : null,
      label: { text: n.label, fontSize: NODE_FONT_SIZE }, customData: { sb: n.id },
    }] });
  }

  for (const e of board.edges) {
    const id = edgeId(e);
    const a = nodes.get(e.from), b = nodes.get(e.to);
    if (!visible.has(id) || !a || !b || a.x === undefined || b.x === undefined) continue; // visibleIds hides an edge whose end is hidden
    const ra = { x: a.x, y: a.y!, w: a.w, h: a.h }, rb = { x: b.x, y: b.y!, w: b.w, h: b.h };
    const p1 = exit(ra, rb), p2 = exit(rb, ra);
    out.push({ id: `${PREFIX}e-${id}`, kind: 'edge', ends: [`${PREFIX}${e.from}`, `${PREFIX}${e.to}`], sk: [{
      type: 'arrow', id: `${PREFIX}e-${id}`, seed: seedOf(id), x: p1.x, y: p1.y, points: [[0, 0], [p2.x - p1.x, p2.y - p1.y]],
      strokeColor: '#495057', strokeWidth: 2, strokeStyle: e.dashed ? 'dashed' : 'solid', endArrowhead: 'arrow', roughness: 0,
      start: { id: `${PREFIX}${e.from}` }, end: { id: `${PREFIX}${e.to}` },
      ...(e.label ? { label: { text: e.label, fontSize: EDGE_FONT_SIZE } } : {}),
      customData: { sb: id },
    }] });
  }
  return out;
}

type El = ExcalidrawElement & { containerId?: string | null; startBinding?: { elementId: string } | null; endBinding?: { elementId: string } | null };

/**
 * Converts board items to Excalidraw elements, reusing the elements of every item whose skeleton is unchanged (same
 * objects, same versions), so a one-node edit converts one node and its arrows, not the whole board.
 *
 * Arrow bindings are the subtle part. Excalidraw binds an arrow only to a shape converted in the same call, and lists
 * the arrow in that shape's boundElements. So a changed arrow is converted together with its two end shapes (whose
 * fresh copies are thrown away when the shape itself did not change), a changed shape takes its arrows with it, and
 * afterwards every shape's boundElements is recomputed from the arrows actually bound to it.
 */
export class SceneCache {
  private cache = new Map<string, { key: string; els: El[] }>();
  /** Items converted by the last build that changed something (for tests and measurements). */
  converted = 0;

  /** True when every element this cache produced is still on the canvas. */
  allIn(ids: Set<string>): boolean {
    for (const { els } of this.cache.values()) for (const el of els) if (!ids.has(el.id)) return false;
    return true;
  }

  build(board: Board, visible: Set<string>): ExcalidrawElement[] | null {
    const list = items(board, visible);
    const keys = new Map(list.map((it) => [it.id, JSON.stringify(it.sk)]));
    const changed = new Set(list.filter((it) => this.cache.get(it.id)?.key !== keys.get(it.id)).map((it) => it.id));
    const removed = [...this.cache.keys()].filter((id) => !keys.has(id));
    if (!changed.size && !removed.length) { this.converted = 0; return null; }

    for (const it of list) if (it.kind === 'edge' && it.ends!.some((n) => changed.has(n))) changed.add(it.id); // a shape takes its arrows
    const helpers = new Set<string>();
    for (const it of list) if (it.kind === 'edge' && changed.has(it.id)) for (const n of it.ends!) if (!changed.has(n)) helpers.add(n);

    const batch = list.filter((it) => changed.has(it.id) || helpers.has(it.id));
    const fresh = convertToExcalidrawElements(batch.flatMap((it) => it.sk) as never, { regenerateIds: false }) as El[];
    const skOwner = new Map(batch.flatMap((it) => it.sk.map((sk) => [sk.id as string, it.id] as const)));
    const byOwner = new Map<string, El[]>();
    for (const el of fresh) { // labels belong to their container; everything else to the item whose skeleton named it
      const o = skOwner.get(el.containerId ?? el.id);
      if (o) byOwner.set(o, [...(byOwner.get(o) ?? []), el]);
    }
    for (const id of removed) this.cache.delete(id);
    for (const id of changed) this.cache.set(id, { key: keys.get(id)!, els: byOwner.get(id) ?? [] });
    this.converted = changed.size;

    // Every shape lists exactly its own label and the arrows bound to it.
    const arrowsOf = new Map<string, string[]>();
    for (const it of list) {
      if (it.kind !== 'edge') continue;
      const arrow = this.cache.get(it.id)!.els.find((el) => el.id === it.id);
      for (const end of [arrow?.startBinding?.elementId, arrow?.endBinding?.elementId]) if (end) arrowsOf.set(end, [...(arrowsOf.get(end) ?? []), it.id]);
    }
    for (const it of list) {
      if (it.kind !== 'node') continue;
      const entry = this.cache.get(it.id)!;
      const i = entry.els.findIndex((el) => el.id === it.id);
      if (i < 0) continue;
      const shape = entry.els[i]!;
      const want = [
        ...entry.els.filter((el) => el.containerId === it.id).map((el) => ({ id: el.id, type: 'text' as const })),
        ...[...new Set(arrowsOf.get(it.id) ?? [])].map((id) => ({ id, type: 'arrow' as const })),
      ];
      const have = (shape.boundElements ?? []).map((b) => `${b.type}:${b.id}`).sort().join();
      if (have !== want.map((b) => `${b.type}:${b.id}`).sort().join()) {
        entry.els = entry.els.slice();
        entry.els[i] = { ...shape, boundElements: want, version: shape.version + 1, versionNonce: Math.floor(Math.random() * 2 ** 31) } as El;
      }
    }
    return list.flatMap((it) => this.cache.get(it.id)!.els);
  }
}

/** The whole scene, converted from scratch. */
export function buildElements(board: Board, visible: Set<string>): ExcalidrawElement[] {
  return new SceneCache().build(board, visible) ?? [];
}

/** True for elements generated from the model (so they can be regenerated), false for the user's own drawings. */
export function isModelElement(el: { id: string; containerId?: string | null }): boolean {
  return el.id.startsWith(PREFIX) || !!el.containerId?.startsWith(PREFIX);
}
