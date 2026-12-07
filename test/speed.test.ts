import { afterEach, describe, expect, it, vi } from 'vitest';
import { SPEEDS, readMs, serverSpeaker, silentSpeaker } from '../web/src/voice.js';

afterEach(() => vi.useRealTimers());

describe('narration speed', () => {
  it('offers 1x as the default among faster and slower speeds', () => {
    expect(SPEEDS).toContain(1);
    expect(SPEEDS).toEqual(expect.arrayContaining([1.25, 1.5, 2]));
  });

  it('asks the voice server to speak faster, reading the speed per sentence, and sends nothing extra at 1x', async () => {
    let speed = 1;
    const bodies: any[] = [];
    const authFetch = async (_p: string, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body))); return new Response('no', { status: 502 }); };
    vi.useFakeTimers();
    const sp = serverSpeaker(authFetch, () => speed);
    const run = sp.speak('One. Two.', () => {}, new AbortController().signal);
    await vi.runAllTimersAsync();
    await run;
    expect(bodies).toEqual([{ text: 'One.' }, { text: 'Two.' }]);
    speed = 1.5;
    bodies.length = 0;
    const again = sp.speak('Three.', () => {}, new AbortController().signal);
    await vi.runAllTimersAsync();
    await again;
    expect(bodies).toEqual([{ text: 'Three.', speed: 1.5 }]);
  });

  it('moves captions on faster at a higher speed', async () => {
    vi.useFakeTimers();
    const text = 'a b c d e f g h i j.';
    const time = async (rate: number) => {
      let done = false;
      void silentSpeaker(() => rate).speak(text, () => {}, new AbortController().signal).then(() => (done = true));
      let ms = 0;
      while (!done) { await vi.advanceTimersByTimeAsync(50); ms += 50; }
      return ms;
    };
    const normal = await time(1);
    const double = await time(2);
    expect(normal).toBeGreaterThanOrEqual(readMs(text) / 1.6);
    expect(double).toBeLessThan(normal * 0.6);
  });
});
