// Board deltas: what the daemon sends a page after a change, instead of the whole board.
// The diff is structural (by id and content), because the store mutates its board in place and layout can move many
// nodes at once: object identity says nothing. applyPatch keeps every unchanged item, and every unchanged list, as the
// same object, so the page can tell cheaply what to redraw.
import { edgeId } from './graph.js';
import type { Board, EdgeModel, LogEntry, NodeModel, SectionModel, Step } from './protocol.js';

/** Items added or changed, ids removed, and the full id order only when applying put/del alone would get it wrong. */
export interface ListPatch<T> { put: T[]; del: string[]; order?: string[] }

export interface BoardPatch {
  rev: number;
  nextLogId: number;
  title?: string;
  sections?: ListPatch<SectionModel>;
  nodes?: ListPatch<NodeModel>;
  edges?: ListPatch<EdgeModel>;
  script?: Step[];
  /** Transcript: entries before `from` were dropped by the cap, `add` are new. `all` replaces it when that cannot express the change. */
  log?: { from: number; add: LogEntry[] } | { all: LogEntry[] };
}

const same = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);
const sectionKey = (s: SectionModel) => s.id;
const nodeKey = (n: NodeModel) => n.id;

function mergeList<T>(prev: readonly T[], p: ListPatch<T>, key: (t: T) => string): T[] {
  const del = new Set(p.del);
  const put = new Map(p.put.map((t) => [key(t), t]));
  const out: T[] = [];
  for (const t of prev) {
    const k = key(t);
    if (del.has(k)) continue;
    const next = put.get(k);
    out.push(next ?? t);
    put.delete(k);
  }
  out.push(...put.values()); // new items go to the end
  if (!p.order) return out;
  const byKey = new Map(out.map((t) => [key(t), t]));
  return p.order.map((k) => byKey.get(k)!).filter((t) => t !== undefined);
}

function diffList<T>(prev: readonly T[], next: readonly T[], key: (t: T) => string): ListPatch<T> | undefined {
  const before = new Map(prev.map((t) => [key(t), t]));
  const put = next.filter((t) => { const b = before.get(key(t)); return b === undefined || !same(b, t); });
  const keep = new Set(next.map(key));
  const del = [...before.keys()].filter((k) => !keep.has(k));
  if (!put.length && !del.length && prev.length === next.length && prev.every((t, i) => key(t) === key(next[i]!))) return undefined;
  const p: ListPatch<T> = { put, del };
  const merged = mergeList(prev, p, key);
  if (merged.length !== next.length || merged.some((t, i) => key(t) !== key(next[i]!))) p.order = next.map(key);
  return p;
}

function diffLog(prev: Board, next: Board): BoardPatch['log'] {
  if (prev.nextLogId === next.nextLogId && same(prev.log, next.log)) return undefined;
  const from = next.log[0]?.id ?? next.nextLogId;
  const add = next.log.filter((l) => l.id >= prev.nextLogId);
  const rebuilt = [...prev.log.filter((l) => l.id >= from), ...add];
  return same(rebuilt, next.log) ? { from, add } : { all: next.log };
}

/** The patch that turns `prev` into `next`; applyPatch(prev, diffBoard(prev, next)) equals `next`. */
export function diffBoard(prev: Board, next: Board): BoardPatch {
  const p: BoardPatch = { rev: next.rev, nextLogId: next.nextLogId };
  if (prev.title !== next.title) p.title = next.title;
  const sections = diffList(prev.sections, next.sections, sectionKey);
  if (sections) p.sections = sections;
  const nodes = diffList(prev.nodes, next.nodes, nodeKey);
  if (nodes) p.nodes = nodes;
  const edges = diffList(prev.edges, next.edges, edgeId);
  if (edges) p.edges = edges;
  if (!same(prev.script, next.script)) p.script = next.script;
  const log = diffLog(prev, next);
  if (log) p.log = log;
  return p;
}

export function applyPatch(b: Board, p: BoardPatch): Board {
  return {
    ...b,
    rev: p.rev,
    nextLogId: p.nextLogId,
    ...(p.title !== undefined ? { title: p.title } : {}),
    sections: p.sections ? mergeList(b.sections, p.sections, sectionKey) : b.sections,
    nodes: p.nodes ? mergeList(b.nodes, p.nodes, nodeKey) : b.nodes,
    edges: p.edges ? mergeList(b.edges, p.edges, edgeId) : b.edges,
    script: p.script ?? b.script,
    log: !p.log ? b.log : 'all' in p.log ? p.log.all : [...b.log.filter((l) => l.id >= (p.log as { from: number }).from), ...p.log.add],
  };
}
