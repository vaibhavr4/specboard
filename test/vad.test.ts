import { describe, expect, it } from 'vitest';
import { SpeechQueue } from '../web/src/voice.js';
import { Vad, rms } from '../web/src/vad.js';

/** Feed a level sequence at 50 ms ticks, return which ticks counted as speech. */
function run(levels: number[], vad = new Vad(), start = 1000) {
  return levels.map((l, i) => vad.push(l, start + i * 50));
}
const times = (n: number, v: number) => Array<number>(n).fill(v);

describe('rms', () => {
  it('measures signal energy', () => {
    expect(rms([])).toBe(0);
    expect(rms(new Float32Array([0, 0, 0]))).toBe(0);
    expect(rms(new Float32Array([0.5, -0.5, 0.5, -0.5]))).toBeCloseTo(0.5);
  });
});

describe('Vad', () => {
  it('counts nothing as speech while it learns the room', () => {
    const out = run(times(5, 0.2)); // 250 ms of calibration
    expect(out.every((x) => !x)).toBe(true);
  });
  it('hears speech over a quiet room and returns to silence afterwards', () => {
    const out = run([...times(6, 0.004), ...times(10, 0.1), ...times(10, 0.004)]);
    expect(out.slice(0, 6).some(Boolean)).toBe(false);
    expect(out.slice(6, 16).every(Boolean)).toBe(true);
    expect(out.slice(16).some(Boolean)).toBe(false);
  });
  it('ignores a steady hum that is louder than a quiet room but has no speech on top', () => {
    const out = run([...times(6, 0.03), ...times(40, 0.03)]);
    expect(out.some(Boolean)).toBe(false);
  });
  it('still hears speech over that hum', () => {
    const out = run([...times(6, 0.03), ...times(10, 0.3)]);
    expect(out.slice(6).every(Boolean)).toBe(true);
  });
  it('does not mistake very quiet noise for speech however silent the room is', () => {
    expect(run([...times(6, 0.0001), ...times(10, 0.008)]).some(Boolean)).toBe(false);
  });
  it('keeps hearing a long unbroken stretch of speech (the background estimate cannot creep up to it)', () => {
    const out = run([...times(6, 0.004), ...times(400, 0.1)]); // 20 s of continuous speech
    expect(out.slice(6).every(Boolean)).toBe(true);
  });
  it('learns a room that is a bit noisier than it first measured, so it can still hear a pause', () => {
    const out = run([...times(6, 0.004), ...times(120, 0.009)]); // 6 s of a fan that is not speech
    expect(out.slice(6, 30).some(Boolean)).toBe(false); // below the absolute minimum: never speech
    expect(out.slice(-20).some(Boolean)).toBe(false);
  });
  it('copes with the user starting to speak immediately: speech is heard once the first dip teaches the floor', () => {
    const out = run([...times(6, 0.15), 0.004, ...times(10, 0.15)]);
    expect(out.slice(7).every(Boolean)).toBe(true);
  });
});

describe('SpeechQueue gate', () => {
  const tick = () => new Promise((r) => setTimeout(r, 5));
  it('holds new speech while the microphone is open and plays it, in order, afterwards', async () => {
    const q = new SpeechQueue();
    const log: string[] = [];
    q.hold();
    q.say(async () => { log.push('a'); });
    q.say(async () => { log.push('b'); });
    await tick();
    expect(log).toEqual([]);
    q.release();
    await q.idle();
    expect(log).toEqual(['a', 'b']);
  });
  it('idle() waits for the microphone, so an agent "play" cannot start over the user', async () => {
    const q = new SpeechQueue();
    let released = false;
    q.hold();
    const idle = q.idle().then(() => released);
    await tick();
    q.release(); released = true;
    expect(await idle).toBe(true);
  });
  it('drops held speech when the user takes the floor, and release is harmless twice', async () => {
    const q = new SpeechQueue();
    const log: string[] = [];
    q.hold();
    q.say(async () => { log.push('stale'); });
    q.abort();
    q.release(); q.release();
    q.say(async () => { log.push('fresh'); });
    await q.idle();
    expect(log).toEqual(['fresh']);
  });
});
