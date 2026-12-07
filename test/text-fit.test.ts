// @vitest-environment happy-dom
// Labels against Excalidraw's real converter, measured with the page font's widths: a box the layout sized must not be
// overflowed by its text (or grown by Excalidraw to fit it), because the text then spills over its neighbours and arrows.
import { beforeAll, describe, expect, it } from 'vitest';
import { applyOps, newBoard } from '../src/daemon/model.js';
import { textWidth, visibleIds } from '../src/shared/graph.js';

let buildElements: typeof import('../web/src/render.js').buildElements;

beforeAll(async () => {
  const ctx = {
    font: '16px Excalifont',
    measureText(t: string) { const size = Number(/(\d+(?:\.\d+)?)px/.exec(this.font)?.[1] ?? 16); return { width: textWidth(t, size), actualBoundingBoxAscent: size * 0.8, actualBoundingBoxDescent: size * 0.2 }; },
  };
  (HTMLCanvasElement.prototype as any).getContext = () => ctx;
  (globalThis as any).FontFace ??= class { family = ''; load = async () => this; };
  ({ buildElements } = await import('../web/src/render.js'));
}, 60_000);

describe('labels fit their boxes', () => {
  it('keeps every box at its laid-out size, with no two boxes overlapping', () => {
    const b = applyOps(newBoard('t'), [
      { op: 'section', id: 's', title: 'Checkout flow and everything it talks to' },
      { op: 'node', id: 'u', label: 'Shopper checking out on the mobile app during a flash sale', kind: 'actor', section: 's' },
      { op: 'node', id: 'api', label: 'Order service writes to the payments queue and retries on timeout', kind: 'service', section: 's' },
      { op: 'node', id: 'gw', label: 'AuthenticationServiceGatewayController', kind: 'service', section: 's' },
      { op: 'node', id: 'q', label: 'Payments queue\n(at-least-once)', kind: 'queue', section: 's' },
      { op: 'node', id: 'n', label: 'Idempotency keys stop a retried charge from billing the shopper twice', kind: 'note', section: 's' },
      { op: 'edge', from: 'u', to: 'gw', label: 'signs in with OAuth' },
      { op: 'edge', from: 'gw', to: 'api', label: 'forwards the order' },
      { op: 'edge', from: 'api', to: 'q', label: 'publishes order-created events' },
    ]).board;
    const els = buildElements(b, visibleIds(b)) as any[];
    for (const n of b.nodes) {
      const box = els.find((e) => e.id === `sb-${n.id}`)!;
      const label = els.find((e) => e.containerId === box.id)!;
      expect(Math.round(box.height), n.label).toBe(n.h);
      expect(Math.round(box.width), n.label).toBe(n.w);
      // Excalidraw's own rule for the box a label needs (computeContainerDimensionForBoundText), and its usable width.
      const ellipse = box.type === 'ellipse';
      const need = ellipse ? Math.round(((Math.ceil(label.height) + 10) / Math.SQRT2) * 2) : Math.ceil(label.height) + 10;
      const room = (ellipse ? Math.round((box.width / 2) * Math.SQRT2) : box.width) - 10;
      expect(need, `height of ${n.label}`).toBeLessThanOrEqual(box.height);
      expect(label.width, `width of ${n.label}`).toBeLessThanOrEqual(room + 0.5);
      expect(label.text.replace(/\s+/g, ' '), `a word of ${n.label} was split across lines`).toBe(n.label.replace(/\s+/g, ' '));
    }
    for (const e of els.filter((x) => x.type === 'arrow')) {
      const t = els.find((x) => x.containerId === e.id)!;
      for (const n of b.nodes) {
        const clear = t.x + t.width <= n.x! || n.x! + n.w <= t.x || t.y + t.height <= n.y! || n.y! + n.h <= t.y;
        expect(clear, `label "${t.text}" covers ${n.id}`).toBe(true);
      }
    }
    for (const a of b.nodes) for (const z of b.nodes) {
      if (a === z) continue;
      const apart = a.x! + a.w <= z.x! || z.x! + z.w <= a.x! || a.y! + a.h <= z.y! || z.y! + z.h <= a.y!;
      expect(apart, `${a.id} / ${z.id}`).toBe(true);
    }
  });
});
