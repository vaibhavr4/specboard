// @vitest-environment happy-dom
// "Send to agent": reading the user's hand edits off a real Excalidraw scene, and turning them into board ops.
import { beforeAll, describe, expect, it } from 'vitest';
import { planEdits, idFor } from '../src/daemon/edits.js';
import { applyOps, newBoard } from '../src/daemon/model.js';
import { collectEdits, type SceneEl } from '../src/shared/edits.js';
import { visibleIds } from '../src/shared/graph.js';
import type { Board, Op } from '../src/shared/protocol.js';

let SceneCache: typeof import('../web/src/render.js').SceneCache;

beforeAll(async () => {
  const ctx = { font: '', measureText: (t: string) => ({ width: t.length * 8, actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 3 }) };
  (HTMLCanvasElement.prototype as any).getContext = () => ctx;
  (globalThis as any).FontFace ??= class { family = ''; load = async () => this; };
  ({ SceneCache } = await import('../web/src/render.js'));
}, 60_000);

const draw = (ops: Op[]): Board => applyOps(newBoard('t'), ops).board;
/** What the page shows for a board: the model's elements, as plain objects the test can edit. */
const sceneOf = (b: Board, step: number | null = null): SceneEl[] =>
  structuredClone(new SceneCache().build(b, visibleIds(b, step)) ?? []) as unknown as SceneEl[];
const collect = (b: Board, els: SceneEl[], step: number | null = null) => collectEdits(b, els, visibleIds(b, step));

const BASE: Op[] = [
  { op: 'section', id: 'api', title: 'API' },
  { op: 'node', id: 'gw', label: 'Gateway', kind: 'service', section: 'api' },
  { op: 'node', id: 'db', label: 'Orders database with a deliberately long label that wraps', kind: 'store', section: 'api' },
  { op: 'node', id: 'user', label: 'Customer', kind: 'actor', section: 'api' },
  { op: 'edge', from: 'user', to: 'gw', label: 'HTTPS requests' },
  { op: 'edge', from: 'gw', to: 'db', label: 'reads' },
];

// Sketched elements, shaped like what Excalidraw puts on the canvas.
const rect = (id: string, x: number, y: number, w = 160, h = 70, type = 'rectangle'): SceneEl => ({ id, type, x, y, width: w, height: h });
const label = (id: string, containerId: string, text: string): SceneEl => ({ id, type: 'text', x: 0, y: 0, width: 10, height: 10, containerId, text, originalText: text });
const text = (id: string, x: number, y: number, t: string): SceneEl => ({ id, type: 'text', x, y, width: 80, height: 20, text: t, originalText: t });
const arrow = (id: string, x: number, y: number, dx: number, dy: number, start?: string, end?: string): SceneEl =>
  ({ id, type: 'arrow', x, y, width: dx, height: dy, points: [[0, 0], [dx, dy]], startBinding: start ? { elementId: start } : null, endBinding: end ? { elementId: end } : null });

describe('collectEdits', () => {
  it('finds nothing on a canvas the agent just drew, wrapped labels included', () => {
    const b = draw(BASE);
    const r = collect(b, sceneOf(b));
    expect(r.count).toBe(0);
    expect(r.ignored).toBe(0);
  });

  it('reads a sketched box, its label and an arrow to an existing node', () => {
    const b = draw(BASE);
    const gw = b.nodes.find((n) => n.id === 'gw')!;
    const els = [...sceneOf(b), rect('k1', gw.x! + 400, gw.y!), label('k1t', 'k1', 'Rate   limiter'), arrow('a1', gw.x! + gw.w, gw.y! + 20, 380, 0, 'sb-gw', 'k1'), label('a1t', 'a1', 'checks')];
    const r = collect(b, els);
    expect(r.edits.added).toEqual([{ ref: 'k1', label: 'Rate limiter', shape: 'box', x: gw.x! + 400, y: gw.y! }]);
    expect(r.edits.connected).toEqual([{ ref: 'a1', from: 'gw', to: 'new:k1', label: 'checks' }]);
    expect(r.summary).toBe('1 new box, 1 new arrow');
  });

  it('reads canvas text over an unlabelled box as its label, and other text as a note', () => {
    const b = draw(BASE);
    const els = [...sceneOf(b), rect('k1', 2000, 0, 200, 80, 'ellipse'), text('t1', 2040, 30, 'Admin'), text('t2', 2600, 0, 'Remember GDPR')];
    const r = collect(b, els);
    expect(r.edits.added).toEqual([
      { ref: 'k1', label: 'Admin', shape: 'ellipse', x: 2000, y: 0 },
      { ref: 't2', label: 'Remember GDPR', shape: 'text', x: 2600, y: 0 },
    ]);
    expect(r.extra).toEqual({ k1: ['t1'] });
  });

  it('joins an unbound arrow to the boxes its ends stop near', () => {
    const b = draw(BASE);
    const db = b.nodes.find((n) => n.id === 'db')!;
    const els = [...sceneOf(b), rect('k1', 3000, 500), arrow('a1', 3080, 500 + 75, db.x! + 10 - 3080, db.y! + 10 - 575)];
    expect(collect(b, els).edits.connected).toEqual([{ ref: 'a1', from: 'new:k1', to: 'db' }]);
  });

  it('reports renamed, deleted and rewired board items', () => {
    const b = draw([...BASE, { op: 'node', id: 'cache', label: 'Cache', section: 'api' }]);
    let els = sceneOf(b);
    const gwLabel = els.find((e) => e.containerId === 'sb-gw')!;
    gwLabel.text = 'API gateway'; gwLabel.originalText = 'API gateway';
    const edgeLabel = els.find((e) => e.containerId === 'sb-e-user:gw')!;
    edgeLabel.text = 'HTTPS'; edgeLabel.originalText = 'HTTPS';
    const rewired = els.find((e) => e.id === 'sb-e-gw:db')!;
    rewired.endBinding = { elementId: 'sb-cache' };
    els = els.filter((e) => e.id !== 'sb-user' && e.containerId !== 'sb-user');
    const r = collect(b, els);
    expect(r.edits.renamed).toEqual([{ id: 'gw', label: 'API gateway' }]); // the user:gw label goes with the deleted node
    expect(r.edits.removed).toEqual(['user', 'gw:db']);
    expect(r.edits.connected).toEqual([{ ref: 'sb-e-gw:db', from: 'gw', to: 'cache', label: 'reads' }]);
  });

  it('reports a relabelled arrow, and counts freehand marks as not sent', () => {
    const b = draw(BASE);
    const els = sceneOf(b);
    const edgeLabel = els.find((e) => e.containerId === 'sb-e-user:gw')!;
    edgeLabel.text = 'HTTPS'; edgeLabel.originalText = 'HTTPS';
    els.push({ id: 'f1', type: 'freedraw', x: 0, y: 0, width: 5, height: 5 }, arrow('loose', 5000, 5000, 50, 0));
    const r = collect(b, els);
    expect(r.edits.renamed).toEqual([{ id: 'user:gw', label: 'HTTPS' }]);
    expect(r.ignored).toBe(2);
  });

  it('does not report nodes that are hidden until a later step as deleted', () => {
    const b = applyOps(draw(BASE), []).board;
    b.script = [{ id: 's1', say: 'Hi', show: ['user'] }, { id: 's2', say: 'Then', show: ['gw', 'db'] }];
    expect(collect(b, sceneOf(b, 0), 0).count).toBe(0);
  });
});

describe('planEdits', () => {
  it('turns sketches into pinned nodes in the section they were drawn in, and wires them up', () => {
    const b = draw(BASE);
    const gw = b.nodes.find((n) => n.id === 'gw')!;
    const plan = planEdits(b, {
      added: [{ ref: 'k1', label: 'Rate limiter', shape: 'box', x: gw.x!, y: gw.y! + 10 }, { ref: 'k2', label: 'Ops team', shape: 'ellipse', x: 9000, y: 9000 }],
      connected: [{ ref: 'a1', from: 'gw', to: 'new:k1', label: 'checks' }, { ref: 'a2', from: 'new:k2', to: 'db' }],
      renamed: [], removed: [],
    });
    expect(plan.added).toEqual([
      { id: 'rate-limiter', label: 'Rate limiter', kind: 'default', section: 'api' },
      { id: 'ops-team', label: 'Ops team', kind: 'actor', section: 'api' }, // outside every frame: joins the section it connects to
    ]);
    expect(plan.connected).toEqual(['gw:rate-limiter', 'ops-team:db']);
    expect(plan.refs).toEqual(['k1', 'k2', 'a1', 'a2']);
    const after = applyOps(b, plan.ops).board;
    expect(after.nodes.find((n) => n.id === 'rate-limiter')).toMatchObject({ x: gw.x, y: gw.y! + 10, section: 'api' });
    expect(after.edges.find((e) => e.id === 'gw:rate-limiter')?.label).toBe('checks');
  });

  it('applies renames and removals, and skips what is no longer on the board', () => {
    const b = draw(BASE);
    const plan = planEdits(b, {
      added: [], connected: [{ ref: 'a1', from: 'gw', to: 'user' }, { ref: 'a2', from: 'ghost', to: 'db' }],
      renamed: [{ id: 'gw', label: 'API gateway' }, { id: 'user:gw', label: 'HTTPS' }, { id: 'gw:db', label: '' }, { id: 'gone', label: 'x' }],
      removed: ['user', 'user:gw', 'nothing'],
    });
    const after = applyOps(b, plan.ops).board;
    expect(after.nodes.map((n) => n.id).sort()).toEqual(['db', 'gw']);
    expect(after.nodes.find((n) => n.id === 'gw')?.label).toBe('API gateway');
    expect(after.edges.map((e) => `${e.id}=${e.label ?? ''}`)).toEqual(['gw:db=']);
    expect(plan.renamed).toEqual([{ id: 'gw', from: 'Gateway', to: 'API gateway' }, { id: 'gw:db', from: 'reads', to: '' }]);
    expect(plan.removed).toEqual(['user']);
    expect(plan.skipped).toHaveLength(4); // 'nothing', 'gone', the arrow to the removed node, the arrow from 'ghost'
    expect(plan.summary).toBe("renamed 'Gateway' to 'API gateway'; cleared the label 'reads'; removed user");
  });

  it('keeps a long text as the detail of a short note label', () => {
    const long = `${'word '.repeat(60)}end`;
    const plan = planEdits(newBoard('t'), { added: [{ ref: 't', label: long, shape: 'text', x: 0, y: 0 }], connected: [], renamed: [], removed: [] });
    const op = plan.ops[0] as Extract<Op, { op: 'node' }>;
    expect(op.kind).toBe('note');
    expect(op.label.length).toBeLessThanOrEqual(160);
    expect(op.detail).toBe(long);
    expect(() => applyOps(newBoard('t'), plan.ops)).not.toThrow();
  });

  it('makes readable ids that are never reused or reserved', () => {
    expect(idFor('Rate limiter!', () => false)).toBe('rate-limiter');
    expect(idFor('Rate limiter', (x) => x === 'rate-limiter')).toBe('rate-limiter-2');
    expect(idFor('数据库', () => false)).toBe('node');
    expect(idFor('constructor', () => false)).toBe('constructor-2'); // reserved by the board's id rules
  });
});
