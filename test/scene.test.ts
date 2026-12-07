// @vitest-environment happy-dom
// The page's incremental scene builder, run against Excalidraw's real converter.
import { beforeAll, describe, expect, it } from 'vitest';
import { applyOps, newBoard } from '../src/daemon/model.js';
import { visibleIds } from '../src/shared/graph.js';
import type { Board, Op } from '../src/shared/protocol.js';

let SceneCache: typeof import('../web/src/render.js').SceneCache;

beforeAll(async () => {
  // happy-dom has no canvas: give the converter a text measurer (8 px per character is enough to compare two builds).
  const ctx = { font: '', measureText: (t: string) => ({ width: t.length * 8, actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 3 }) };
  (HTMLCanvasElement.prototype as any).getContext = () => ctx;
  (globalThis as any).FontFace ??= class { family = ''; load = async () => this; }; // nor FontFace: the converter only registers fonts
  ({ SceneCache } = await import('../web/src/render.js'));
}, 60_000);

/** What the canvas shows, without the per-call random parts (versions, nonces, label ids). */
function shape(els: any[]) {
  const labelOf = new Map(els.filter((e) => e.containerId).map((e) => [e.containerId, e.text]));
  return els.filter((e) => !e.containerId).map((e) => ({
    id: e.id, type: e.type, x: Math.round(e.x), y: Math.round(e.y), w: Math.round(e.width), h: Math.round(e.height),
    label: labelOf.get(e.id), start: e.startBinding?.elementId, end: e.endBinding?.elementId,
    bound: (e.boundElements ?? []).map((b: any) => (b.type === 'text' ? 'label' : b.id)).sort(),
  }));
}

describe('incremental scene', () => {
  it('matches a full rebuild after every edit, and converts only what changed', () => {
    const cache = new SceneCache();
    let b: Board = newBoard('t');
    const steps: Op[][] = [
      [{ op: 'node', id: 'a', label: 'Alpha' }, { op: 'node', id: 'b', label: 'Beta' }, { op: 'node', id: 'c', label: 'Gamma' }, { op: 'edge', from: 'a', to: 'b' }, { op: 'edge', from: 'c', to: 'b' }],
      [{ op: 'edge', from: 'a', to: 'c', label: 'new' }], // a new arrow between two cached shapes
      [{ op: 'update', id: 'b', label: 'Beta, renamed' }],
      [{ op: 'section', id: 's', title: 'Storage' }, { op: 'node', id: 'd', label: 'Disk', kind: 'store', section: 's' }, { op: 'edge', from: 'b', to: 'd' }],
      [{ op: 'update', id: 'c', x: 900, y: 40 }],
      [{ op: 'remove', id: 'a' }],
      [{ op: 'undo' }],
    ];
    const history: Board[] = [];
    for (const ops of steps) {
      if (ops[0]!.op === 'undo') b = history.pop()!; // the store's undo: back to the board before the last edit
      else { history.push(b); b = applyOps(b, ops).board; }
      const visible = visibleIds(b, null);
      const inc = cache.build(b, visible)!;
      expect(shape(inc)).toEqual(shape(new SceneCache().build(b, visible)!));
    }
    // a transcript-only change converts nothing and asks for no redraw
    const withLog = { ...b, log: [{ id: 1, role: 'agent' as const, text: 'hi', ts: 1 }] };
    expect(cache.build(withLog, visibleIds(withLog, null))).toBeNull();
  });

  it('rebuilds a renamed node with its arrows, and nothing else', () => {
    const cache = new SceneCache();
    let b = newBoard('t');
    const ops: Op[] = [];
    for (let i = 0; i < 20; i++) ops.push({ op: 'node', id: `n${i}`, label: `Node ${i}` });
    for (let i = 1; i < 20; i++) ops.push({ op: 'edge', from: `n${i - 1}`, to: `n${i}` });
    b = applyOps(b, ops).board;
    cache.build(b, visibleIds(b, null));
    const renamed = structuredClone(b);
    renamed.nodes.find((n) => n.id === 'n10')!.label = 'Node X'; // same size, so layout moves nothing
    const els = cache.build(renamed, visibleIds(renamed, null))!;
    expect(cache.converted).toBe(3); // the node and its two arrows
    expect(shape(els)).toEqual(shape(new SceneCache().build(renamed, visibleIds(renamed, null))!));
  });

  it('knows when the canvas lost one of its elements', () => {
    const cache = new SceneCache();
    const b = applyOps(newBoard('t'), [{ op: 'node', id: 'a', label: 'A' }]).board;
    const els = cache.build(b, visibleIds(b, null))!;
    const ids = new Set(els.map((e) => e.id));
    expect(cache.allIn(ids)).toBe(true);
    ids.delete('sb-a');
    expect(cache.allIn(ids)).toBe(false);
  });
});
