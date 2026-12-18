// Shared speech utilities used by both the daemon (stage timing, TTS caching) and the browser (captions, playback).

export interface SentenceSpan {
  text: string;
  start: number;
  end: number;
}

export function splitSentences(text: string): SentenceSpan[] {
  const out: SentenceSpan[] = [];
  const re = /[^.!?\n]+(?:[.!?]+["')\]]*|\n|$)\s*/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[0].trim()) out.push({ text: m[0].trim(), start: m.index, end: m.index + m[0].length });
    if (m[0].length === 0) re.lastIndex++;
  }
  return out;
}

/** Estimated read time at 1x; also a watchdog so a silent/no-voice browser can never stall the presentation. */
export const readMs = (s: string): number => Math.max(1200, s.split(/\s+/).length * 330);

/** Narration speeds offered in the page. 1 is the default. */
export const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;
export const speedLabel = (n: number): string => `${n}x`;
