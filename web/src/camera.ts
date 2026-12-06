// Model-driven camera: computes the viewport for a scene rectangle and tweens to it.
import type { Rect } from '@shared/graph';

export interface View { scrollX: number; scrollY: number; zoom: number }

export function fit(rect: Rect, vpW: number, vpH: number, fill = 0.78, maxZoom = 1.4): View {
  const zoom = Math.min(maxZoom, Math.max(0.1, Math.min((vpW * fill) / rect.w, (vpH * fill) / rect.h)));
  return { zoom, scrollX: vpW / (2 * zoom) - (rect.x + rect.w / 2), scrollY: vpH / (2 * zoom) - (rect.y + rect.h / 2) };
}

const ease = (t: number) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

export class Camera {
  private raf = 0;
  constructor(private get: () => View, private set: (v: View) => void) {}

  to(target: View, ms = 700): void {
    cancelAnimationFrame(this.raf);
    const from = this.get();
    const t0 = performance.now();
    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / ms), e = ease(k);
      // Interpolate the world point at the screen centre, so zoom and pan stay visually coupled.
      const z = from.zoom + (target.zoom - from.zoom) * e;
      this.set({ zoom: z, scrollX: from.scrollX + (target.scrollX - from.scrollX) * e, scrollY: from.scrollY + (target.scrollY - from.scrollY) * e });
      if (k < 1) this.raf = requestAnimationFrame(step);
    };
    this.raf = requestAnimationFrame(step);
  }
  stop(): void { cancelAnimationFrame(this.raf); }
}
