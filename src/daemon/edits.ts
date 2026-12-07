// "Send to agent": turns the user's hand edits (shared/edits.ts) into board ops, so they become real board items the
// agent can then refine, and describes what happened for the agent's event.
import { MAIN_SECTION, edgeId, sectionFrame } from '../shared/graph.js';
import { clip } from '../shared/edits.js';
import { Id, LIMITS, type AddedNode, type Board, type BoardEdits, type NodeKind, type Op, type Renamed } from '../shared/protocol.js';

export interface EditPlan {
  ops: Op[];
  /** Sketched refs that become board items: the page removes their canvas copies once the ops are applied. */
  refs: string[];
  added: AddedNode[];
  connected: string[];
  renamed: Renamed[];
  removed: string[];
  /** Edits that no longer fit the board (it changed since the page looked), in words. */
  skipped: string[];
  summary: string;
}

const KIND: Record<BoardEdits['added'][number]['shape'], NodeKind> = { box: 'default', diamond: 'default', ellipse: 'actor', text: 'note' };

/** A readable, unused id from a label: "Rate limiter" -> "rate-limiter", then "rate-limiter-2". */
export function idFor(label: string, taken: (id: string) => boolean): string {
  const base = label.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'node';
  for (let i = 1; ; i++) {
    const id = i === 1 ? base : `${base}-${i}`;
    if (Id.safeParse(id).success && !taken(id)) return id;
  }
}

export function planEdits(board: Board, edits: BoardEdits): EditPlan {
  const nodeOf = (id: string) => board.nodes.find((n) => n.id === id);
  const edgeOf = (id: string) => board.edges.find((e) => edgeId(e) === id);
  const used = new Set<string>([...board.sections.map((s) => s.id), ...board.nodes.map((n) => n.id), ...board.edges.map(edgeId)]);
  const plan: EditPlan = { ops: [], refs: [], added: [], connected: [], renamed: [], removed: [], skipped: [], summary: '' };

  // Removals first, so a box that was deleted and redrawn under the same name can take its old id.
  const removedNodes = new Set(edits.removed.filter((id) => nodeOf(id)));
  for (const id of edits.removed) {
    const e = edgeOf(id);
    if (nodeOf(id)) continue;
    if (!e) { plan.skipped.push(`'${id}' to remove is no longer on the board`); continue; }
    if (removedNodes.has(e.from) || removedNodes.has(e.to)) continue; // goes with its node
    plan.ops.push({ op: 'remove', id });
    plan.removed.push(id);
  }
  for (const id of removedNodes) {
    plan.ops.push({ op: 'remove', id });
    plan.removed.push(id);
    used.delete(id);
    for (const e of board.edges) if (e.from === id || e.to === id) used.delete(edgeId(e));
  }

  // New boxes and notes, pinned where the user drew them, in the section they were drawn in.
  const ends = new Map<string, string>(); // `new:<ref>` -> node id
  const frames = board.sections.filter((s) => s.id !== MAIN_SECTION).map((s) => ({ id: s.id, f: sectionFrame(board, s) }));
  for (const a of edits.added) {
    const id = idFor(a.label, (x) => used.has(x));
    used.add(id);
    ends.set(`new:${a.ref}`, id);
    const kind = KIND[a.shape];
    const label = clip(a.label.replace(/\s+/g, ' ').trim(), LIMITS.maxLabel);
    const inFrame = frames.filter(({ f }) => a.x >= f.x && a.x <= f.x + f.w && a.y >= f.y && a.y <= f.y + f.h).sort((p, q) => p.f.w * p.f.h - q.f.w * q.f.h)[0];
    // Drawn outside every section: join the section of a box it is connected to, if any.
    const linked = inFrame ? undefined : edits.connected.flatMap((c) => (c.from === `new:${a.ref}` ? [c.to] : c.to === `new:${a.ref}` ? [c.from] : []))
      .map((other) => nodeOf(other)?.section).find((s) => s && s !== MAIN_SECTION);
    const section = inFrame?.id ?? linked;
    plan.ops.push({ op: 'node', id, label, kind, x: a.x, y: a.y, ...(section ? { section } : {}), ...(label !== a.label ? { detail: clip(a.label, 500) } : {}) });
    plan.added.push({ id, label, kind, ...(section ? { section } : {}) });
    plan.refs.push(a.ref);
  }

  const gone = new Set(plan.removed);
  for (const r of edits.renamed) {
    if (gone.has(r.id)) continue;
    const n = nodeOf(r.id), e = edgeOf(r.id);
    if (n) {
      const label = r.label.trim();
      if (!label || label === n.label) continue;
      plan.ops.push({ op: 'update', id: n.id, label });
      plan.renamed.push({ id: n.id, from: n.label, to: label });
    } else if (e) {
      if (r.label === (e.label ?? '') || removedNodes.has(e.from) || removedNodes.has(e.to)) continue;
      plan.ops.push({ op: 'edge', from: e.from, to: e.to, ...(e.id ? { id: e.id } : {}), label: r.label });
      plan.renamed.push({ id: r.id, from: e.label ?? '', to: r.label });
    } else {
      plan.skipped.push(`'${r.id}' to rename is no longer on the board`);
    }
  }

  const resolve = (end: string) => (end.startsWith('new:') ? ends.get(end) : nodeOf(end) && !removedNodes.has(end) ? end : undefined);
  for (const c of edits.connected) {
    const from = resolve(c.from), to = resolve(c.to);
    if (!from || !to || from === to) { plan.skipped.push('an arrow whose ends are no longer on the board'); continue; }
    const id = `${from}:${to}`;
    if (!gone.has(id) && board.edges.some((e) => edgeId(e) === id) && !c.label) { plan.refs.push(c.ref); continue; } // already there
    plan.ops.push({ op: 'edge', from, to, ...(c.label ? { label: c.label } : {}) });
    plan.connected.push(id);
    plan.refs.push(c.ref);
  }

  const parts: string[] = [];
  if (plan.added.length) parts.push(`added ${plan.added.map((a) => `'${a.label}'`).join(', ')}`);
  if (plan.connected.length) parts.push(`connected ${plan.connected.join(', ')}`);
  const relabelled = plan.renamed.filter((r) => r.to), cleared = plan.renamed.filter((r) => !r.to);
  if (relabelled.length) parts.push(`renamed ${relabelled.map((r) => `'${r.from}' to '${r.to}'`).join(', ')}`);
  if (cleared.length) parts.push(`cleared the label ${cleared.map((r) => `'${r.from}'`).join(', ')}`);
  if (plan.removed.length) parts.push(`removed ${plan.removed.join(', ')}`);
  plan.summary = parts.join('; ');
  return plan;
}
