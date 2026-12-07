import { describe, expect, it } from 'vitest';
import { Player, type PlayerDeps } from '../web/src/player.js';
import type { Cue, Playback, Step } from '../src/shared/protocol.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function rig(steps: Step[], opts: { speakMs?: number } = {}) {
  const log: string[] = [];
  const reports: Playback[] = [];
  const entries: string[] = [];
  const cues: Cue[] = [];
  const deps: PlayerDeps = {
    steps: () => steps,
    gap: 1,
    speak: async (text, onSentence, signal) => {
      for (const m of text.matchAll(/[^.]+\./g)) {
        if (signal.aborted) return;
        onSentence(m.index!, m.index! + m[0].length);
        log.push(`say:${m[0].trim()}`);
        await new Promise<void>((r) => { const t = setTimeout(r, opts.speakMs ?? 5); signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });
      }
    },
    enter: (i) => log.push(`enter:${i}`),
    cue: (c) => { cues.push(c); log.push(`cue:${c.cue}`); },
    report: (p, e) => { reports.push(p); if (e) entries.push(e.stepId); },
  };
  return { p: new Player(deps), log, reports, entries, cues };
}
const steps: Step[] = [
  { id: 'a', say: 'One. Two.' },
  { id: 'b', say: 'Three. Four idempotency key here.', cues: [{ cue: 'point', target: 'x', at: 'idempotency key' }, { cue: 'focus', target: 'y' }] },
  { id: 'c', say: 'Five.' },
];

describe('Player', () => {
  it('plays every step in order, logs each once and finishes done', async () => {
    const r = rig(steps);
    r.p.play();
    await sleep(120);
    expect(r.p.status).toBe('done');
    expect(r.entries).toEqual(['a', 'b', 'c']);
    expect(r.log.filter((l) => l.startsWith('enter'))).toEqual(['enter:0', 'enter:1', 'enter:2']);
    expect(r.reports.at(-1)).toEqual({ stepId: 'c', status: 'done' });
  });

  it('fires start cues at step start and phrase-timed cues only on their sentence', async () => {
    const r = rig(steps);
    r.p.play();
    await sleep(120);
    const idx = (s: string) => r.log.indexOf(s);
    expect(idx('cue:focus')).toBeLessThan(idx('say:Three.')); // untimed: at step start
    expect(idx('cue:point')).toBeGreaterThan(idx('say:Three.')); // timed: when the phrase's sentence begins
    expect(idx('cue:point')).toBeLessThan(idx('say:Four idempotency key here.') + 1);
    expect(r.cues.filter((c) => c.cue === 'point')).toHaveLength(1);
  });

  it('pausing mid-step then playing replays that step instead of skipping ahead', async () => {
    const r = rig(steps, { speakMs: 40 });
    r.p.play();
    await sleep(60); // inside step a
    r.p.pause();
    expect(r.p.status).toBe('paused');
    const before = r.log.length;
    await sleep(100);
    expect(r.log.length).toBe(before); // nothing speaks while paused
    r.p.play();
    await sleep(60);
    expect(r.log.filter((l) => l === 'enter:0')).toHaveLength(2);
    r.p.pause();
  });

  it('goto jumps and keeps playing from there; goto without autoplay only positions', async () => {
    const r = rig(steps);
    r.p.goto(2, true);
    await sleep(60);
    expect(r.entries).toEqual(['c']);
    expect(r.p.status).toBe('done');
    r.p.goto(1, false);
    expect(r.p.status).toBe('paused');
    expect(r.p.playback().stepId).toBe('b');
  });

  it('a pause cue stops playback so the agent can hand control to the user', async () => {
    const r = rig([{ id: 'a', say: 'One.', cues: [{ cue: 'pause' }] }, { id: 'b', say: 'Two.' }]);
    r.p.play();
    await sleep(60);
    expect(r.p.status).toBe('paused');
    expect(r.entries).toEqual(['a']);
  });

  it('adopt never resumes mid-sentence after a reload', () => {
    const r = rig(steps);
    r.p.adopt({ stepId: 'b', status: 'playing' });
    expect(r.p.status).toBe('paused');
    expect(r.p.playback().stepId).toBe('b');
    r.p.adopt({ stepId: 'gone', status: 'paused' });
    expect(r.p.playback().stepId).toBeNull();
  });

  it('a script that changes under a running player is read fresh each step', async () => {
    const live = [...steps];
    const r = rig(live, { speakMs: 15 });
    r.p.play();
    await sleep(10);
    live.splice(1, 2, { id: 'z', say: 'Replaced.' });
    await sleep(150);
    expect(r.entries).toEqual(['a', 'z']);
  });

  it('a forward goto skips steps and a chain of jumps cannot starve timers', async () => {
    const r = rig([{ id: 'a', say: 'One.', cues: [{ cue: 'goto', step: 'c' }] }, { id: 'b', say: 'Never.' }, { id: 'c', say: 'Three.' }]);
    let ticked = false;
    setTimeout(() => (ticked = true), 5);
    r.p.play();
    await sleep(80);
    expect(r.entries).toEqual(['a', 'c']);
    expect(ticked).toBe(true);
  });

  it('yield goes quiet at once without reporting, and Play picks the same step up again', async () => {
    const r = rig(steps, { speakMs: 30 });
    r.p.play();
    await sleep(15); // part-way through step a
    const reported = r.reports.length;
    r.p.yield();
    expect(r.p.status).toBe('paused');
    await sleep(80);
    expect(r.reports.length).toBe(reported); // another page took over: the shared state is theirs, not ours
    expect(r.log.filter((l) => l.startsWith('enter'))).toEqual(['enter:0']); // nothing advanced after the yield
    r.p.play();
    await sleep(200);
    expect(r.log.filter((l) => l.startsWith('enter'))).toEqual(['enter:0', 'enter:0', 'enter:1', 'enter:2']); // restarted step a, then went on
    expect(r.p.status).toBe('done');
  });

  it('yield does nothing when not playing', () => {
    const r = rig(steps);
    r.p.yield();
    expect(r.p.status).toBe('idle');
    expect(r.reports).toHaveLength(0);
  });

  it('a failing speaker leaves the player paused and reports it, never stuck on "playing"', async () => {
    const reports: Playback[] = [];
    const p = new Player({ steps: () => steps, gap: 1, speak: async () => { throw new Error('boom'); }, enter: () => {}, cue: () => {}, report: (pb) => reports.push(pb) });
    p.play();
    await sleep(30);
    expect(p.status).toBe('paused');
    expect(reports.at(-1)).toMatchObject({ status: 'paused' });
  });
});
