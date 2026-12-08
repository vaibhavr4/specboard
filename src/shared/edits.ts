// What the user changed by hand on the canvas since the agent last drew: the payload of "Send to agent".
// Pure (no Excalidraw import), so the page and the tests share it. The daemon turns the result into board ops
// (daemon/edits.ts).
import { edgeId } from './graph.js';
import { LIMITS, type Board, type BoardEdits } from './protocol.js';

/** The parts of an Excalidraw element this needs. */
export interface SceneEl {
  id: string; type: string; x: number; y: number; width: number; height: number;
  isDeleted?: boolean;
  containerId?: string | null;
  text?: string; originalText?: string;
  points?: readonly (readonly [number, number])[];
  startBinding?: { elementId: string } | null;
  endBinding?: { elementId: string } | null;
}

export interface Collected {
  edits: BoardEdits;
  /** Changes found: new shapes, new arrows, renames and removals. */
  count: number;
  /** Marks that are not sent: freehand strokes, lines, images, and arrows with an end on nothing. */
  ignored: number;
  /** For each sketched ref, other canvas elements that go with it (loose text read as its label). */
  extra: Record<string, string[]>;
  /** "2 new boxes, 1 new arrow, 1 renamed", for the page. */
  summary: string;
}

const PREFIX = 'sb-';
const SHAPES: Record<string, 'box' | 'ellipse' | 'diamond'> = { rectangle: 'box', ellipse: 'ellipse', diamond: 'diamond' };
/** How far outside a shape an arrow end may stop and still count as touching it. */
const REACH = 16;

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
/** Cut to `max` characters, at a word boundary where there is one. */
export function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > max / 2 ? cut.slice(0, sp) : cut).trimEnd()}…`;
}
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function collectEdits(board: Board, elements: readonly SceneEl[], visible: ReadonlySet<string>): Collected {
  const live = elements.filter((e) => !e.isDeleted);
  const byId = new Map(live.map((e) => [e.id, e]));
  const isModel = (e: SceneEl) => e.id.startsWith(PREFIX) || !!e.containerId?.startsWith(PREFIX);
  // Excalidraw keeps the typed text in originalText and the wrapped copy in text.
  const textOf = (e: SceneEl) => norm(e.originalText ?? e.text ?? '');
  const labelOf = new Map<string, string>();
  for (const e of live) if (e.type === 'text' && e.containerId) labelOf.set(e.containerId, textOf(e));

  const nodeIds = new Set(board.nodes.map((n) => n.id));
  const userShapes = live.filter((e) => !isModel(e) && e.type in SHAPES);
  const userIds = new Set(userShapes.map((e) => e.id));
  const centre = (e: SceneEl) => ({ x: e.x + e.width / 2, y: e.y + e.height / 2 });
  const inside = (e: SceneEl, p: { x: number; y: number }, m = 0) => {
    const x0 = Math.min(e.x, e.x + e.width), y0 = Math.min(e.y, e.y + e.height);
    return p.x >= x0 - m && p.x <= x0 + Math.abs(e.width) + m && p.y >= y0 - m && p.y <= y0 + Math.abs(e.height) + m;
  };
  const area = (e: SceneEl) => Math.abs(e.width * e.height);
  const smallest = (list: SceneEl[]) => list.sort((a, b) => area(a) - area(b))[0];

  /** The board node, or `new:<ref>` sketched shape, that a canvas element stands for. */
  const nodeFor = (elId: string | undefined | null): string | undefined => {
    if (!elId) return undefined;
    if (userIds.has(elId)) return `new:${elId}`;
    if (elId.startsWith(PREFIX) && nodeIds.has(elId.slice(PREFIX.length))) return elId.slice(PREFIX.length);
    return undefined;
  };
  const modelShapes = board.nodes.flatMap((n) => { const el = byId.get(`${PREFIX}${n.id}`); return el ? [el] : []; });
  const hit = (p: { x: number; y: number }) => smallest([...userShapes, ...modelShapes].filter((e) => inside(e, p, REACH)));

  const edits: BoardEdits = { added: [], connected: [], renamed: [], removed: [] };
  const extra: Record<string, string[]> = {};
  let ignored = 0;

  // Text typed on the canvas (not inside a shape) over an unlabelled sketched shape is that shape's label.
  const looseText = live.filter((e) => !isModel(e) && e.type === 'text' && !e.containerId && textOf(e));
  const hostLabel = new Map<string, string>();
  const claimed = new Set<string>();
  for (const t of looseText) {
    const host = smallest(userShapes.filter((s) => !labelOf.get(s.id) && !hostLabel.has(s.id) && inside(s, centre(t))));
    if (!host) continue;
    hostLabel.set(host.id, textOf(t));
    claimed.add(t.id);
    extra[host.id] = [t.id];
  }

  const round = (n: number) => Math.round(Math.max(-1e6, Math.min(1e6, n)));
  for (const s of userShapes) {
    const label = labelOf.get(s.id) || hostLabel.get(s.id) || 'New box';
    edits.added.push({ ref: s.id, label: clip(label, 500), shape: SHAPES[s.type]!, x: round(Math.min(s.x, s.x + s.width)), y: round(Math.min(s.y, s.y + s.height)) });
  }
  for (const t of looseText) {
    if (claimed.has(t.id)) continue;
    edits.added.push({ ref: t.id, label: clip(textOf(t), 500), shape: 'text', x: round(t.x), y: round(t.y) });
  }

  for (const e of live) {
    if (isModel(e) || e.type in SHAPES || e.type === 'text') continue;
    if (e.type !== 'arrow' || !e.points?.length) { ignored++; continue; }
    const p0 = e.points[0]!, p1 = e.points[e.points.length - 1]!;
    const from = nodeFor(e.startBinding?.elementId) ?? nodeFor(hit({ x: e.x + p0[0], y: e.y + p0[1] })?.id);
    const to = nodeFor(e.endBinding?.elementId) ?? nodeFor(hit({ x: e.x + p1[0], y: e.y + p1[1] })?.id);
    if (!from || !to || from === to) { ignored++; continue; }
    const label = labelOf.get(e.id);
    edits.connected.push({ ref: e.id, from, to, ...(label ? { label: clip(label, LIMITS.maxLabel) } : {}) });
  }

  // Board items: renamed, deleted, or (arrows) dragged onto other boxes. Only what is drawn now can have changed.
  const gone = new Set<string>();
  for (const n of board.nodes) {
    if (!visible.has(n.id) || n.x === undefined || n.y === undefined) continue;
    const el = byId.get(`${PREFIX}${n.id}`);
    if (!el) { edits.removed.push(n.id); gone.add(n.id); continue; }
    const label = labelOf.get(el.id);
    if (label && label !== norm(n.label)) edits.renamed.push({ id: n.id, label: clip(label, LIMITS.maxLabel) });
  }
  for (const ed of board.edges) {
    const id = edgeId(ed);
    if (!visible.has(id) || gone.has(ed.from) || gone.has(ed.to)) continue;
    const el = byId.get(`${PREFIX}e-${id}`);
    if (!el) { edits.removed.push(id); continue; }
    const label = labelOf.get(el.id) ?? '';
    const s = nodeFor(el.startBinding?.elementId), t = nodeFor(el.endBinding?.elementId);
    if (s && t && s !== t && (s !== ed.from || t !== ed.to)) {
      edits.removed.push(id);
      edits.connected.push({ ref: el.id, from: s, to: t, ...(label ? { label: clip(label, LIMITS.maxLabel) } : {}) });
      continue;
    }
    if (label !== norm(ed.label ?? '')) edits.renamed.push({ id, label: clip(label, LIMITS.maxLabel) });
  }

  const parts: string[] = [];
  const boxes = edits.added.filter((a) => a.shape !== 'text').length, notes = edits.added.length - boxes;
  if (boxes) parts.push(plural(boxes, 'new box', 'new boxes'));
  if (notes) parts.push(plural(notes, 'new note'));
  if (edits.connected.length) parts.push(plural(edits.connected.length, 'new arrow'));
  if (edits.renamed.length) parts.push(`${edits.renamed.length} renamed`);
  if (edits.removed.length) parts.push(`${edits.removed.length} removed`);
  const count = edits.added.length + edits.connected.length + edits.renamed.length + edits.removed.length;
  return { edits, count, ignored, extra, summary: parts.join(', ') };
}
