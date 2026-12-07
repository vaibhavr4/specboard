import { describe, expect, it } from 'vitest';
import { applyOps, newBoard } from '../src/daemon/model.js';
import { applyPatch, diffBoard } from '../src/shared/patch.js';
import { LIMITS, type Board, type Op } from '../src/shared/protocol.js';

/** Deterministic pseudo-random numbers, so a failure can be replayed. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

function randomOps(r: () => number, b: Board): Op[] {
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  const ops: Op[] = [];
  const nodes = b.nodes.map((n) => n.id), sections = b.sections.filter((s) => s.id !== 'main').map((s) => s.id);
  const n = 1 + Math.floor(r() * 4);
  for (let i = 0; i < n; i++) {
    const roll = r();
    const id = `n${Math.floor(r() * 30)}`;
    if (roll < 0.1) ops.push({ op: 'section', id: `s${Math.floor(r() * 8)}`, title: `Section ${Math.floor(r() * 99)}` });
    else if (roll < 0.45) ops.push({ op: 'node', id, label: `Node ${id} ${'x'.repeat(Math.floor(r() * 30))}`, ...(sections.length && r() < 0.6 ? { section: pick(sections) } : {}) });
    else if (roll < 0.65 && nodes.length > 1) ops.push({ op: 'edge', from: pick(nodes), to: pick(nodes), ...(r() < 0.5 ? { label: 'calls' } : {}) });
    else if (roll < 0.8 && nodes.length) ops.push({ op: 'update', id: pick(nodes), label: `Renamed ${Math.floor(r() * 99)}` });
    else if (roll < 0.9 && nodes.length) ops.push({ op: 'remove', id: pick(nodes) });
    else if (roll < 0.93) ops.push({ op: 'clear' });
    else if (nodes.length) ops.push({ op: 'update', id: pick(nodes), x: Math.floor(r() * 2000), y: Math.floor(r() * 2000) });
  }
  return ops;
}

const roundTrip = (prev: Board, next: Board) => {
  const p = diffBoard(prev, next);
  expect(applyPatch(structuredClone(prev), JSON.parse(JSON.stringify(p)))).toEqual(next); // as sent over the wire
  return p;
};

describe('board patches', () => {
  it('turn the previous board into the next one, over hundreds of random edits', () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const r = rng(seed);
      let b = newBoard('t');
      for (let step = 0; step < 120; step++) {
        let next: Board;
        try { next = applyOps(b, randomOps(r, b)).board; } catch { continue; } // an invalid random op is rejected as a whole
        roundTrip(b, next);
        b = next;
      }
    }
  });

  it('send only what changed: a new node is one node, not the board', () => {
    let b = newBoard('t');
    for (let i = 0; i < 40; i++) b = applyOps(b, [{ op: 'node', id: `n${i}`, label: `Node ${i}` }]).board;
    const next = applyOps(b, [{ op: 'node', id: 'extra', label: 'Extra' }]).board;
    const p = roundTrip(b, next);
    expect(p.nodes!.put.map((n) => n.id)).toContain('extra');
    expect(p.nodes!.put.length).toBeLessThan(next.nodes.length);
    expect(p.script).toBeUndefined();
    expect(p.log).toBeUndefined();
  });

  it('send a transcript line as that line, and handle the cap dropping old ones', () => {
    const b = newBoard('t');
    const say = (from: Board, n: number) => {
      const next = structuredClone(from);
      for (let i = 0; i < n; i++) {
        next.log.push({ id: next.nextLogId++, role: 'agent', text: `line ${next.nextLogId}`, ts: 1 });
        if (next.log.length > LIMITS.maxLog) next.log.splice(0, next.log.length - LIMITS.maxLog); // as the store caps it
      }
      return next;
    };
    const one = say(b, 1);
    const p = roundTrip(b, one);
    expect(p).toEqual({ rev: b.rev, nextLogId: 2, log: { from: 1, add: [one.log[0]] } });
    const full = say(one, LIMITS.maxLog - 1);
    const over = say(full, 3); // three old lines fall off the front
    const q = roundTrip(full, over);
    expect(q.log).toEqual({ from: over.log[0]!.id, add: over.log.slice(-3) });
  });

  it('keep unchanged items and lists as the same objects, so the page can tell what to redraw', () => {
    let b = newBoard('t');
    b = applyOps(b, [{ op: 'node', id: 'a', label: 'A' }, { op: 'node', id: 'b', label: 'B' }, { op: 'edge', from: 'a', to: 'b' }]).board;
    const next = structuredClone(b);
    next.log.push({ id: next.nextLogId++, role: 'user', text: 'why?', ts: 1 });
    const applied = applyPatch(b, diffBoard(b, next));
    expect(applied.nodes).toBe(b.nodes);
    expect(applied.edges).toBe(b.edges);
    expect(applied.script).toBe(b.script);
  });

  it('carry a reorder that put and delete alone would get wrong', () => {
    let b = newBoard('t');
    b = applyOps(b, [{ op: 'node', id: 'a', label: 'A' }, { op: 'node', id: 'b', label: 'B' }, { op: 'node', id: 'c', label: 'C' }]).board;
    const next = structuredClone(b);
    next.nodes.reverse();
    expect(roundTrip(b, next).nodes!.order).toEqual(next.nodes.map((n) => n.id));
  });
});
