import { describe, expect, it } from 'vitest';
import { applyOps, newBoard, OpError, sizeFor } from '../src/daemon/model.js';
import { EDGE_FONT_SIZE, LINE_HEIGHT, NODE_FONT_SIZE, TEXT_PADDING, longestWord, sectionFrame, textWidth, visibleIds, resolveRef, edgeId, wrappedLines } from '../src/shared/graph.js';
import { Id, Op as OpSchema, type Board, type Op } from '../src/shared/protocol.js';

const apply = (b: Board, ops: Op[]) => applyOps(b, ops).board;
const overlaps = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) =>
  a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

describe('applyOps', () => {
  it('builds sections, nodes and edges and lays nodes out without overlap', () => {
    const b = apply(newBoard('t'), [
      { op: 'section', id: 'hld', title: 'High level' },
      { op: 'node', id: 'web', label: 'Web app', section: 'hld', kind: 'actor' },
      { op: 'node', id: 'api', label: 'API gateway', section: 'hld', kind: 'service' },
      { op: 'node', id: 'db', label: 'Postgres', section: 'hld', kind: 'store' },
      { op: 'edge', from: 'web', to: 'api', label: 'HTTPS' },
      { op: 'edge', from: 'api', to: 'db' },
    ]);
    expect(b.nodes).toHaveLength(3);
    for (const n of b.nodes) { expect(n.x).toBeTypeOf('number'); expect(n.y).toBeTypeOf('number'); }
    for (let i = 0; i < b.nodes.length; i++) for (let j = i + 1; j < b.nodes.length; j++) {
      expect(overlaps({ x: b.nodes[i]!.x!, y: b.nodes[i]!.y!, w: b.nodes[i]!.w, h: b.nodes[i]!.h }, { x: b.nodes[j]!.x!, y: b.nodes[j]!.y!, w: b.nodes[j]!.w, h: b.nodes[j]!.h })).toBe(false);
    }
    // left-to-right flow: web is left of api is left of db
    const x = (id: string) => b.nodes.find((n) => n.id === id)!.x!;
    expect(x('web')).toBeLessThan(x('api'));
    expect(x('api')).toBeLessThan(x('db'));
    expect(b.edges.map(edgeId)).toEqual(['web:api', 'api:db']);
  });

  it('keeps existing nodes pinned when refining (no jumping)', () => {
    let b = apply(newBoard('t'), [
      { op: 'node', id: 'a', label: 'A' }, { op: 'node', id: 'b', label: 'B' }, { op: 'edge', from: 'a', to: 'b' },
    ]);
    const before = Object.fromEntries(b.nodes.map((n) => [n.id, [n.x, n.y]]));
    b = apply(b, [{ op: 'node', id: 'c', label: 'C' }, { op: 'edge', from: 'b', to: 'c' }, { op: 'update', id: 'a', label: 'A renamed' }]);
    for (const id of ['a', 'b']) {
      const n = b.nodes.find((x) => x.id === id)!;
      expect([n.x, n.y]).toEqual(before[id]);
    }
    const c = b.nodes.find((n) => n.id === 'c')!;
    expect(c.x).toBeGreaterThan(b.nodes.find((n) => n.id === 'b')!.x!);
  });

  it('respects a user-moved (pinned) node when adding neighbours', () => {
    let b = apply(newBoard('t'), [{ op: 'node', id: 'a', label: 'A' }, { op: 'node', id: 'b', label: 'B' }, { op: 'edge', from: 'a', to: 'b' }]);
    b = apply(b, [{ op: 'update', id: 'a', x: 500, y: 500 }]);
    b = apply(b, [{ op: 'node', id: 'c', label: 'C' }, { op: 'edge', from: 'a', to: 'c' }]);
    expect(b.nodes.find((n) => n.id === 'a')).toMatchObject({ x: 500, y: 500 });
  });

  it('is atomic: a bad op leaves the original board untouched and names the failing op', () => {
    const b = apply(newBoard('t'), [{ op: 'node', id: 'a', label: 'A' }]);
    const snapshot = structuredClone(b);
    expect(() => applyOps(b, [{ op: 'node', id: 'x', label: 'X' }, { op: 'edge', from: 'x', to: 'nope' }])).toThrow(/op #2 \(edge\).*unknown node 'nope'/);
    expect(b).toEqual(snapshot);
  });

  it('gives actionable errors', () => {
    expect(() => applyOps(newBoard('t'), [{ op: 'node', id: 'a', label: 'A', section: 'ghost' }])).toThrow(/create it first with/);
    expect(() => applyOps(newBoard('t'), [{ op: 'node', id: 'a', label: 'A', x: 5 }])).toThrow(/both x and y/);
    expect(() => applyOps(newBoard('t'), [{ op: 'undo' }])).toThrow(OpError);
  });

  it('rejects id collisions across kinds and self edges', () => {
    const b = apply(newBoard('t'), [{ op: 'section', id: 's', title: 'S' }, { op: 'node', id: 'n', label: 'N' }]);
    expect(() => applyOps(b, [{ op: 'node', id: 's', label: 'clash' }])).toThrow(/already used/);
    expect(() => applyOps(b, [{ op: 'edge', from: 'n', to: 'n' }])).toThrow(/self-edges/);
  });

  it('remove cascades to edges; removing a section removes its nodes and reparents children', () => {
    let b = apply(newBoard('t'), [
      { op: 'section', id: 'p', title: 'P' }, { op: 'section', id: 'c', title: 'C', parent: 'p' },
      { op: 'node', id: 'a', label: 'A', section: 'p' }, { op: 'node', id: 'b', label: 'B', section: 'c' }, { op: 'edge', from: 'a', to: 'b' },
    ]);
    b = apply(b, [{ op: 'remove', id: 'a' }]);
    expect(b.edges).toHaveLength(0);
    b = apply(b, [{ op: 'remove', id: 'p' }]);
    expect(b.sections.find((s) => s.id === 'c')!.parent).toBeUndefined();
    expect(b.nodes.map((n) => n.id)).toEqual(['b']);
  });

  it('prevents section parent cycles', () => {
    const b = apply(newBoard('t'), [{ op: 'section', id: 'a', title: 'A' }, { op: 'section', id: 'b', title: 'B', parent: 'a' }]);
    expect(() => applyOps(b, [{ op: 'section', id: 'a', title: 'A', parent: 'b' }])).toThrow(/cycle/);
  });

  it('keeps section frames from overlapping when an earlier section grows', () => {
    let b = apply(newBoard('t'), [
      { op: 'section', id: 'one', title: 'One' }, { op: 'node', id: 'a', label: 'A', section: 'one' },
      { op: 'section', id: 'two', title: 'Two' }, { op: 'node', id: 'z', label: 'Z', section: 'two' },
    ]);
    b = apply(b, [
      { op: 'node', id: 'b', label: 'B', section: 'one' }, { op: 'node', id: 'c', label: 'C', section: 'one' }, { op: 'node', id: 'd', label: 'D', section: 'one' },
      { op: 'edge', from: 'a', to: 'b' }, { op: 'edge', from: 'b', to: 'c' }, { op: 'edge', from: 'c', to: 'd' },
    ]);
    const f1 = sectionFrame(b, b.sections.find((s) => s.id === 'one')!);
    const f2 = sectionFrame(b, b.sections.find((s) => s.id === 'two')!);
    expect(overlaps(f1, f2)).toBe(false);
  });

  it('enforces limits', () => {
    const ops: Op[] = Array.from({ length: 201 }, (_, i) => ({ op: 'node', id: `n${i}`, label: 'x' }));
    expect(() => applyOps(newBoard('t'), ops)).toThrow(/too many ops/);
  });
});

describe('refinement keeps what exists', () => {
  it('re-sending a node without `section` keeps its section and position', () => {
    let b = apply(newBoard('t'), [{ op: 'section', id: 'api', title: 'API' }, { op: 'node', id: 'a', label: 'A', section: 'api' }, { op: 'node', id: 'b', label: 'B', section: 'api' }]);
    const before = b.nodes.find((n) => n.id === 'a')!;
    const at = [before.x, before.y];
    b = apply(b, [{ op: 'node', id: 'a', label: 'A (renamed)' }]);
    const after = b.nodes.find((n) => n.id === 'a')!;
    expect(after).toMatchObject({ section: 'api', label: 'A (renamed)' });
    expect([after.x, after.y]).toEqual(at);
    expect(b.sections.map((s) => s.id)).not.toContain('_main');
  });

  it('places a new node near its neighbours even if the user dragged one node far away', () => {
    let b = apply(newBoard('t'), [{ op: 'node', id: 'a', label: 'A' }, { op: 'node', id: 'b', label: 'B' }, { op: 'node', id: 'c', label: 'C' }, { op: 'edge', from: 'a', to: 'b' }, { op: 'edge', from: 'b', to: 'c' }]);
    b = apply(b, [{ op: 'update', id: 'a', x: 90000, y: 90000 }]);
    b = apply(b, [{ op: 'node', id: 'd', label: 'D' }, { op: 'edge', from: 'c', to: 'd' }]);
    const c = b.nodes.find((n) => n.id === 'c')!, d = b.nodes.find((n) => n.id === 'd')!;
    expect(Math.abs(d.x! - c.x!)).toBeLessThan(1000);
  });
});

describe('input bounds', () => {
  it('rejects ids that collide with Object.prototype or the `all` reference', () => {
    for (const id of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', 'all']) expect(Id.safeParse(id).success).toBe(false);
    for (const id of ['api', 'web-1', 'a.b_c']) expect(Id.safeParse(id).success).toBe(true);
  });
  it('rejects absurd coordinates', () => {
    expect(OpSchema.safeParse({ op: 'node', id: 'a', label: 'A', x: 1e308, y: 0 }).success).toBe(false);
    expect(OpSchema.safeParse({ op: 'node', id: 'a', label: 'A', x: -2e6, y: 0 }).success).toBe(false);
    expect(OpSchema.safeParse({ op: 'node', id: 'a', label: 'A', x: 100, y: 200 }).success).toBe(true);
  });
});

describe('graph helpers', () => {
  const b = apply(newBoard('t'), [
    { op: 'section', id: 'hld', title: 'H' }, { op: 'section', id: 'lld', title: 'L', parent: 'hld' },
    { op: 'node', id: 'a', label: 'A', section: 'hld' }, { op: 'node', id: 'b', label: 'B', section: 'lld' }, { op: 'edge', from: 'a', to: 'b' },
  ]);
  it('resolves a parent section to its descendants', () => {
    const ids = resolveRef(b, 'hld');
    for (const id of ['hld', 'lld', 'a', 'b', 'a:b']) expect(ids.has(id)).toBe(true);
  });
  it('show on a parent section reveals its own nodes but not its drill-down child section', () => {
    const sb: Board = { ...b, script: [{ id: 's1', say: 'x', show: ['hld'] }, { id: 's2', say: 'y', show: ['lld'] }] };
    const at0 = visibleIds(sb, 0);
    expect(at0.has('a')).toBe(true);
    expect(at0.has('b')).toBe(false);
    expect(at0.has('lld')).toBe(false);
    expect(visibleIds(sb, 1).has('b')).toBe(true);
    expect(resolveRef(b, 'hld', false).has('b')).toBe(false); // shallow
    expect(resolveRef(b, 'hld').has('b')).toBe(true); // cues stay deep
  });
  it('gates elements listed in show and reveals them step by step', () => {
    const withScript: Board = { ...b, script: [{ id: 's1', say: 'x', show: ['a'] }, { id: 's2', say: 'y', show: ['b'] }] };
    expect(visibleIds(withScript, null).has('b')).toBe(true);
    expect([...visibleIds(withScript, 0)].sort()).toEqual(['a', 'hld', 'lld'].sort());
    expect(visibleIds(withScript, 1).has('a:b')).toBe(true);
  });
});

describe('several sections in one call', () => {
  const chain = (i: number): Op[] => [
    { op: 'section', id: `s${i}`, title: `Section ${i}` },
    ...[0, 1, 2].map((j): Op => ({ op: 'node', id: `s${i}n${j}`, section: `s${i}`, label: `Step ${j} of section ${i}, with a longer label` })),
    { op: 'edge', from: `s${i}n0`, to: `s${i}n1` },
    { op: 'edge', from: `s${i}n1`, to: `s${i}n2` },
  ];
  const six = [0, 1, 2, 3, 4, 5].flatMap(chain);
  const nodePos = (b: Board) => b.nodes.map((n) => [n.id, n.x, n.y]);
  const secPos = (b: Board) => b.sections.map((s) => [s.id, s.x, s.y]);
  const oneAtATime = () => { let b = newBoard('t'); for (let i = 0; i < 6; i++) b = apply(b, chain(i)); return b; };

  it('lays out exactly like the same sections sent one call at a time', () => {
    const once = apply(newBoard('t'), six);
    const step = oneAtATime();
    expect(nodePos(once)).toEqual(nodePos(step));
    expect(secPos(once)).toEqual(secPos(step));
  });

  it('keeps every chain level and every section frame clear of the others', () => {
    const b = apply(newBoard('t'), six);
    for (let i = 0; i < 6; i++) {
      const ys = new Set(b.nodes.filter((n) => n.section === `s${i}`).map((n) => n.y));
      expect(ys.size).toBe(1); // a straight chain, not a staircase
    }
    const frames = b.sections.map((s) => sectionFrame(b, s));
    for (let i = 0; i < frames.length; i++) for (let j = i + 1; j < frames.length; j++) expect(overlaps(frames[i]!, frames[j]!)).toBe(false);
  });

  it('anchors new sections after an existing one that is edited in the same call', () => {
    const base = apply(newBoard('t'), chain(0));
    const edited = apply(base, [
      { op: 'node', id: 's0n3', section: 's0', label: 'A fourth step that widens the first section' },
      { op: 'edge', from: 's0n2', to: 's0n3' },
      ...chain(1), ...chain(2),
    ]);
    const frames = edited.sections.map((s) => sectionFrame(edited, s));
    for (let i = 0; i < frames.length; i++) for (let j = i + 1; j < frames.length; j++) expect(overlaps(frames[i]!, frames[j]!)).toBe(false);
    expect(new Set(edited.nodes.filter((n) => n.section === 's2').map((n) => n.y)).size).toBe(1);
  });

  it('leaves nodes pinned with explicit coordinates where they were put', () => {
    const b = apply(newBoard('t'), [
      ...chain(0),
      { op: 'section', id: 'pinned', title: 'Pinned' },
      { op: 'node', id: 'p1', section: 'pinned', label: 'Pinned here', x: 5000, y: 4000 },
      ...chain(1),
    ]);
    const p = b.nodes.find((n) => n.id === 'p1')!;
    expect([p.x, p.y]).toEqual([5000, 4000]);
    const frames = b.sections.map((s) => sectionFrame(b, s));
    for (let i = 0; i < frames.length; i++) for (let j = i + 1; j < frames.length; j++) expect(overlaps(frames[i]!, frames[j]!)).toBe(false);
  });

  it('re-creating a section under the same id in one call leaves it beside its own nodes', () => {
    const b = apply(newBoard('t'), [...chain(0), { op: 'section', id: 'a', title: 'First' }, { op: 'remove', id: 'a' }, { op: 'section', id: 'a', title: 'Second' }, { op: 'node', id: 'an', section: 'a', label: 'Only node' }, ...chain(1)]);
    const a = b.sections.find((x) => x.id === 'a')!;
    const n = b.nodes.find((x) => x.id === 'an')!;
    expect(a.x).toBeLessThanOrEqual(n.x!); // the stored anchor stays at its own nodes: it is not re-anchored beside itself
    expect(a.y).toBeLessThanOrEqual(n.y!);
    const same = apply(apply(newBoard('t'), chain(0)), [{ op: 'section', id: 'a', title: 'Second' }, { op: 'node', id: 'an', section: 'a', label: 'Only node' }]);
    expect([a.x, a.y]).toEqual([same.sections.find((x) => x.id === 'a')!.x, same.sections.find((x) => x.id === 'a')!.y]); // as if it had simply been created once
    const frames = b.sections.map((s) => sectionFrame(b, s));
    for (let i = 0; i < frames.length; i++) for (let j = i + 1; j < frames.length; j++) expect(overlaps(frames[i]!, frames[j]!)).toBe(false);
  });

  it('fills each row before starting the next, instead of one section per row after the first wrap', () => {
    const many = Array.from({ length: 18 }, (_, i) => i).flatMap(chain);
    const b = apply(newBoard('t'), many);
    const frames = b.sections.map((s) => sectionFrame(b, s));
    const rowTops = [...new Set(frames.map((f) => f.y))].sort((a, b) => a - b); // sections in one row share a top
    const perRow = rowTops.map((t) => frames.filter((f) => f.y === t).length);
    expect(perRow.length).toBeGreaterThan(1); // it did wrap
    expect(perRow.slice(0, -1).every((n) => n === perRow[0] && n > 1)).toBe(true); // every row but the last is full: not one section per row
    expect(perRow.at(-1)).toBeLessThanOrEqual(perRow[0]!);
    expect(perRow.reduce((a, b) => a + b, 0)).toBe(18);
    for (let i = 0; i < frames.length; i++) for (let j = i + 1; j < frames.length; j++) expect(overlaps(frames[i]!, frames[j]!)).toBe(false);
    let step = newBoard('t'); for (let i = 0; i < 18; i++) step = apply(step, chain(i));
    expect(nodePos(b)).toEqual(nodePos(step)); // and one call still equals one call at a time
  });

  it('keeps filling the current row after an earlier-row section grows down past it', () => {
    const base = apply(newBoard('t'), [0, 1, 2, 3, 4, 5, 6, 7, 8].flatMap(chain)); // rows of 4, 4 and 1
    const grown = apply(base, [0, 1, 2, 3, 4, 5, 6, 7].map((k): Op => ({ op: 'node', id: `extra${k}`, section: 's3', label: `Extra ${k}` }))); // the last section of row 1 grows tall
    expect(sectionFrame(grown, grown.sections.find((x) => x.id === 's3')!).y + sectionFrame(grown, grown.sections.find((x) => x.id === 's3')!).h)
      .toBeGreaterThan(grown.sections.find((x) => x.id === 's8')!.y); // it now reaches down into the row where s8 sits
    const b = apply(grown, chain(9));
    const s8 = b.sections.find((x) => x.id === 's8')!, s9 = b.sections.find((x) => x.id === 's9')!;
    const f8 = sectionFrame(b, s8), f9 = sectionFrame(b, s9);
    expect(s9.y).toBe(s8.y); // beside s8, not on a fresh row
    expect(f9.x).toBe(f8.x + f8.w + 140);
  });

  it('wraps rows of mixed heights without losing track of the row', () => {
    const fan = (i: number): Op[] => [
      { op: 'section', id: `f${i}`, title: `Fan ${i}` },
      { op: 'node', id: `f${i}r`, section: `f${i}`, label: 'Root' },
      ...[0, 1, 2, 3].flatMap((j): Op[] => [{ op: 'node', id: `f${i}c${j}`, section: `f${i}`, label: `Child ${j}` }, { op: 'edge', from: `f${i}r`, to: `f${i}c${j}` }]),
    ];
    const ops = Array.from({ length: 16 }, (_, i) => (i % 2 ? fan(i) : chain(i))).flat();
    const b = apply(newBoard('t'), ops);
    const rows = [...new Set(b.sections.map((x) => x.y))].sort((p, q) => p - q);
    const perRow = rows.map((y) => b.sections.filter((x) => x.y === y).length);
    expect(perRow.length).toBeGreaterThan(1);
    expect(perRow.slice(0, -1).every((n) => n > 1)).toBe(true);
    expect(perRow.reduce((p, q) => p + q, 0)).toBe(16);
    const frames = b.sections.map((x) => sectionFrame(b, x));
    for (let i = 0; i < frames.length; i++) for (let j = i + 1; j < frames.length; j++) expect(overlaps(frames[i]!, frames[j]!)).toBe(false);
  });

  it('copes with a section that is created and removed again in the same call', () => {
    const b = apply(newBoard('t'), [...chain(0), { op: 'section', id: 'gone', title: 'Gone' }, { op: 'remove', id: 'gone' }, ...chain(1)]);
    expect(b.sections.map((s) => s.id)).toEqual(['s0', 's1']);
    const frames = b.sections.map((s) => sectionFrame(b, s));
    expect(overlaps(frames[0]!, frames[1]!)).toBe(false);
  });
});

describe('text fits the layout', () => {
  // Excalidraw's own rules: label width inside a shape, and the box size a label needs.
  const usable = (w: number, ellipse: boolean) => (ellipse ? Math.round((w / 2) * Math.SQRT2) : w) - TEXT_PADDING * 2;
  const needH = (lines: number, ellipse: boolean) => {
    const t = Math.ceil(lines * NODE_FONT_SIZE * LINE_HEIGHT) + TEXT_PADDING * 2;
    return ellipse ? Math.round((t / Math.SQRT2) * 2) : t;
  };
  const labels = ['Web app', 'Order service writes to the payments queue and retries on timeout', 'AuthenticationServiceGatewayController', 'Line one\nLine two\nLine three', 'WWWWWWWWWWWWWWWWWWWWWWWWWW MMMMMMMMMMMMMMMM'];

  it('gives every box room for its label, so the page never grows a box over its neighbours', () => {
    for (const kind of ['default', 'service', 'actor', 'note'] as const) {
      for (const label of labels) {
        const { w, h } = sizeFor(label, kind);
        const ellipse = kind === 'actor';
        const lines = wrappedLines(label, NODE_FONT_SIZE, usable(w, ellipse));
        expect(h, `${kind}: ${label}`).toBeGreaterThanOrEqual(needH(lines, ellipse));
        if (w < (ellipse ? 440 : 360)) expect(longestWord(label, NODE_FONT_SIZE), `${kind}: ${label}`).toBeLessThanOrEqual(usable(w, ellipse)); // no word split while it can widen
      }
    }
    expect(sizeFor('API', 'service')).toEqual({ w: 200, h: 64 }); // short labels keep the usual box
  });

  it('wraps like Excalidraw: by word, honouring line breaks', () => {
    expect(wrappedLines('a b c', 16, 1000)).toBe(1);
    expect(wrappedLines('one\ntwo', 16, 1000)).toBe(2);
    expect(wrappedLines('alpha beta', 16, textWidth('alpha', 16) + 1)).toBe(2);
    expect(wrappedLines('W'.repeat(10), 16, textWidth('W'.repeat(5), 16))).toBe(2);
  });

  it('spaces columns so an edge label fits on its arrow instead of covering the boxes', () => {
    const label = 'publishes order-created events';
    const b = apply(newBoard('t'), [
      { op: 'section', id: 's', title: 'S' },
      { op: 'node', id: 'a', label: 'Orders', section: 's' },
      { op: 'node', id: 'b', label: 'Bus', section: 's' },
      { op: 'edge', from: 'a', to: 'b', label },
    ]);
    const [a, z] = [b.nodes.find((n) => n.id === 'a')!, b.nodes.find((n) => n.id === 'b')!];
    const gap = z.x! - (a.x! + a.w);
    expect(gap).toBeGreaterThanOrEqual(textWidth(label, EDGE_FONT_SIZE) + 10);
  });

  it('makes a section frame wide enough for its title', () => {
    const title = 'Payments, refunds and chargebacks: the full lifecycle';
    const b = apply(newBoard('t'), [{ op: 'section', id: 's', title }, { op: 'node', id: 'a', label: 'A', section: 's' }]);
    expect(sectionFrame(b, b.sections.find((s) => s.id === 's')!).w).toBeGreaterThanOrEqual(textWidth(title, 22) + 20);
  });
});
