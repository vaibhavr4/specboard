// "Send to agent": turns the user's hand edits (shared/edits.ts) into board ops, so they become real board items the
// agent can then refine, and describes what happened for the agent's event.
import { MAIN_SECTION, edgeId, sectionFrame } from '../shared/graph.js';
import { clip } from '../shared/edits.js';
import { Id, LIMITS, type ActorRef, type AddedNode, type Board, type BoardEdits, type NodeKind, type Op, type Renamed } from '../shared/protocol.js';
import { OpError } from './model.js';
import { sanitizeTextWithCount } from './sanitize.js';

export interface EditPlan {
  ops: Op[];
  /** Sketched refs that become board items: the page removes their canvas copies once the ops are applied. */
  refs: string[];
  added: AddedNode[];
  connected: string[];
  renamed: Renamed[];
  removed: string[];
  /** Edits that no longer fit the board (it changed since the page looked), in generic safe words (never raw untrusted IDs). */
  skipped: string[];
  /** Non-empty when targeted items were concurrently updated or removed after the caller's base revision. */
  conflict?: string;
  /** Specific node/edge IDs that conflicted with concurrent updates. */
  conflictIds?: string[];
  /** Count of invisible Unicode/control characters stripped from edit labels at ingest. */
  strippedHidden: number;
  summary: string;
}

export interface PlanEditsOptions {
  baseRev?: number;
  editBaseRevs?: Record<string, number>;
  actor?: ActorRef;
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

export function planEdits(board: Board, edits: BoardEdits, opts?: PlanEditsOptions): EditPlan {
  const nodeOf = (id: string) => board.nodes.find((n) => n.id === id);
  const edgeOf = (id: string) => board.edges.find((e) => edgeId(e) === id);
  const used = new Set<string>([...board.sections.map((s) => s.id), ...board.nodes.map((n) => n.id), ...board.edges.map(edgeId)]);
  const plan: EditPlan = {
    ops: [], refs: [], added: [], connected: [], renamed: [], removed: [], skipped: [], strippedHidden: 0, summary: '',
  };

  // True per-item conflict detection using updatedAtRev (works for both human & agent edits,
  // and never false-positives on unrelated node drags since moveNodes does not bump updatedAtRev).
  const baseFor = (id: string): number | undefined => opts?.editBaseRevs?.[id] ?? opts?.baseRev;
  const conflictIdSet = new Set<string>();
  const recordConflict = (id: string) => {
    if (conflictIdSet.size < 50) conflictIdSet.add(id);
  };

  for (const id of edits.removed) {
    const base = baseFor(id);
    if (base === undefined) continue;
    const n = nodeOf(id), e = edgeOf(id);
    if (!n && !e) {
      if (board.rev > base) recordConflict(id);
    } else {
      const itemRev = n?.updatedAtRev ?? e?.updatedAtRev;
      if (itemRev !== undefined && itemRev > base) recordConflict(id);
    }
  }
  for (const r of edits.renamed) {
    const base = baseFor(r.id);
    if (base === undefined) continue;
    const n = nodeOf(r.id), e = edgeOf(r.id);
    if (!n && !e) {
      if (board.rev > base) recordConflict(r.id);
    } else {
      const itemRev = n?.updatedAtRev ?? e?.updatedAtRev;
      if (itemRev !== undefined && itemRev > base) recordConflict(r.id);
    }
  }
  for (const c of edits.connected) {
    for (const end of [c.from, c.to]) {
      if (end.startsWith('new:')) continue;
      if (!nodeOf(end)) {
        const base = baseFor(end);
        if (base !== undefined && board.rev > base) recordConflict(end);
      }
    }
  }
  if (conflictIdSet.size > 0) {
    plan.conflictIds = [...conflictIdSet];
    plan.conflict = `Some items you edited (${plan.conflictIds.length}) were updated by someone else. Refresh and re-apply your changes.`;
    return plan;
  }

  const MAX_SKIPPED = 20;
  const pushSkipped = (msg: string) => {
    if (plan.skipped.length < MAX_SKIPPED) plan.skipped.push(msg);
  };

  // Removals first, so a box that was deleted and redrawn under the same name can take its old id.
  // Deduplicate removed IDs so duplicate edge removals never emit redundant ops.
  const uniqueRemoved = [...new Set(edits.removed)];
  const removedNodes = new Set(uniqueRemoved.filter((id) => nodeOf(id)));
  for (const id of uniqueRemoved) {
    const e = edgeOf(id);
    if (nodeOf(id)) continue;
    if (!e) { pushSkipped('a removed item is no longer on the board'); continue; }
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
    const san = sanitizeTextWithCount(a.label, 500);
    plan.strippedHidden += san.stripped;
    const cleanRaw = san.text.trim();
    const label = clip(cleanRaw.replace(/\s+/g, ' ').trim(), LIMITS.maxLabel) || 'New box';
    const id = idFor(label, (x) => used.has(x));
    used.add(id);
    ends.set(`new:${a.ref}`, id);
    const kind = KIND[a.shape];
    const inFrame = frames.filter(({ f }) => a.x >= f.x && a.x <= f.x + f.w && a.y >= f.y && a.y <= f.y + f.h).sort((p, q) => p.f.w * p.f.h - q.f.w * q.f.h)[0];
    // Drawn outside every section: join the section of a box it is connected to, if any.
    const linked = inFrame ? undefined : edits.connected.flatMap((c) => (c.from === `new:${a.ref}` ? [c.to] : c.to === `new:${a.ref}` ? [c.from] : []))
      .map((other) => nodeOf(other)?.section).find((s) => s && s !== MAIN_SECTION);
    const section = inFrame?.id ?? linked;
    const detail = cleanRaw && label !== cleanRaw ? clip(cleanRaw, 500) : undefined;
    plan.ops.push({ op: 'node', id, label, kind, x: a.x, y: a.y, ...(section ? { section } : {}), ...(detail ? { detail } : {}) });
    plan.added.push({ id, label, kind, ...(section ? { section } : {}) });
    plan.refs.push(a.ref);
  }

  const gone = new Set(plan.removed);
  for (const r of edits.renamed) {
    if (gone.has(r.id)) continue;
    const n = nodeOf(r.id), e = edgeOf(r.id);
    const san = sanitizeTextWithCount(r.label, LIMITS.maxLabel);
    plan.strippedHidden += san.stripped;
    const label = san.text.trim();
    if (n) {
      if (!label || label === n.label) continue;
      plan.ops.push({ op: 'update', id: n.id, label });
      plan.renamed.push({ id: n.id, from: n.label, to: label });
    } else if (e) {
      if (label === (e.label ?? '') || removedNodes.has(e.from) || removedNodes.has(e.to)) continue;
      plan.ops.push({ op: 'edge', from: e.from, to: e.to, ...(e.id ? { id: e.id } : {}), label });
      plan.renamed.push({ id: edgeId(e), from: e.label ?? '', to: label });
    } else {
      pushSkipped('a renamed item is no longer on the board');
    }
  }

  const resolve = (end: string) => (end.startsWith('new:') ? ends.get(end) : nodeOf(end) && !removedNodes.has(end) ? end : undefined);
  for (const c of edits.connected) {
    const from = resolve(c.from), to = resolve(c.to);
    if (!from || !to || from === to) { pushSkipped('a dangling arrow was skipped'); continue; }
    let edgeLabel: string | undefined;
    if (c.label !== undefined) {
      const san = sanitizeTextWithCount(c.label, LIMITS.maxLabel);
      plan.strippedHidden += san.stripped;
      edgeLabel = san.text.trim() || undefined;
    }
    const id = `${from}:${to}`;
    if (!gone.has(id) && board.edges.some((e) => edgeId(e) === id) && !edgeLabel) { plan.refs.push(c.ref); continue; } // already there
    plan.ops.push({ op: 'edge', from, to, ...(edgeLabel ? { label: edgeLabel } : {}) });
    plan.connected.push(id);
    plan.refs.push(c.ref);
  }

  if (plan.ops.length > LIMITS.maxOps) {
    throw new OpError(`too many edit operations (${plan.ops.length} > ${LIMITS.maxOps}); send fewer edits at once`);
  }

  const parts: string[] = [];
  if (plan.added.length) parts.push(`added ${plan.added.map((a) => `'${a.label}'`).join(', ')}`);
  if (plan.connected.length) parts.push(`connected ${plan.connected.join(', ')}`);
  const relabelled = plan.renamed.filter((r) => r.to), cleared = plan.renamed.filter((r) => !r.to);
  if (relabelled.length) parts.push(`renamed ${relabelled.map((r) => `'${r.from}' to '${r.to}'`).join(', ')}`);
  if (cleared.length) parts.push(`cleared the label ${cleared.map((r) => `'${r.from}'`).join(', ')}`);
  if (plan.removed.length) parts.push(`removed ${plan.removed.join(', ')}`);
  const body = parts.join('; ');
  plan.summary = body && opts?.actor && opts.actor.trustTier !== 'trusted_host' ? `${opts.actor.name}: ${body}` : body;
  return plan;
}
