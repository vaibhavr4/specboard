import type { Rect } from '@shared/graph';
import type { View } from './camera';

export interface Mark { id: number; kind: 'pointer' | 'pulse'; rect: Rect }

/** Presenter pointer + highlight rings, positioned from scene coordinates so they track pan/zoom. */
export function Overlay({ marks, view }: { marks: Mark[]; view: View }) {
  return (
    <div className="overlay" aria-hidden>
      {marks.map((m) => {
        const left = (m.rect.x + view.scrollX) * view.zoom;
        const top = (m.rect.y + view.scrollY) * view.zoom;
        const w = m.rect.w * view.zoom, h = m.rect.h * view.zoom;
        return m.kind === 'pulse' ? (
          <div key={m.id} className="pulse" style={{ left: left - 6, top: top - 6, width: w + 12, height: h + 12 }} />
        ) : (
          <div key={m.id} className="pointer" style={{ left: left + w * 0.62, top: top + h * 0.62 }}>
            <svg width="26" height="26" viewBox="0 0 24 24"><path d="M3 2l7 19 2.8-7.6L21 10.6z" fill="#e8590c" stroke="#fff" strokeWidth="1.6" strokeLinejoin="round" /></svg>
            <span>presenter</span>
          </div>
        );
      })}
    </div>
  );
}
