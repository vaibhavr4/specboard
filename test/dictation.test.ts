import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULTS, Dictation, Endpointer, MAX_QUESTION, NoSpeechInputError, composeDraft, speechErrorMessage, startErrorMessage,
  type DictState, type DictationHost, type EngineHandlers, type Listener, type Phase,
} from '../web/src/dictation.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('composeDraft', () => {
  it('keeps what was typed in front of what was said, with one space', () => {
    expect(composeDraft('Why Redis', 'and the cache')).toBe('Why Redis and the cache');
    expect(composeDraft('Why Redis   ', '  and the cache ')).toBe('Why Redis and the cache');
    expect(composeDraft('', 'just speech')).toBe('just speech');
    expect(composeDraft('just typing', '')).toBe('just typing');
    expect(composeDraft('', '')).toBe('');
  });
  it('never builds a message the server would silently drop', () => {
    expect(composeDraft('x'.repeat(1990), 'y'.repeat(100)).length).toBe(MAX_QUESTION);
  });
});

describe('error messages', () => {
  it('explains each failure in its own words and ignores our own abort', () => {
    expect(speechErrorMessage('aborted')).toBeNull();
    expect(speechErrorMessage(undefined)).toBeNull();
    expect(speechErrorMessage('not-allowed')).toMatch(/permission/i);
    expect(speechErrorMessage('audio-capture')).toMatch(/no microphone/i);
    expect(speechErrorMessage('network')).toMatch(/service/i);
    expect(speechErrorMessage('no-speech')).toMatch(/didn't hear/i);
    expect(startErrorMessage(Object.assign(new Error('x'), { name: 'NotAllowedError' }))).toMatch(/permission/i);
    expect(startErrorMessage(Object.assign(new Error('x'), { name: 'NotFoundError' }))).toMatch(/no microphone/i);
    expect(startErrorMessage(new NoSpeechInputError())).toMatch(/SPECBOARD_STT_URL/);
    expect(startErrorMessage(new Error('boom: secret detail'))).toBe('Could not start the microphone.');
  });
});

describe('Endpointer', () => {
  function rig(over: Partial<typeof DEFAULTS> = {}) {
    const ended: string[] = [];
    const phases: Phase[] = [];
    const ep = new Endpointer({ ...DEFAULTS, ...over }, { phase: (p) => phases.push(p), end: (r) => ended.push(r) });
    return { ep, ended, phases };
  }

  it('never ends on silence before anything was said', () => {
    const { ep, ended } = rig();
    ep.start();
    vi.advanceTimersByTime(DEFAULTS.noSpeechMs - 1);
    expect(ended).toEqual([]);
  });
  it('gives up when nothing is heard at all', () => {
    const { ep, ended } = rig();
    ep.start();
    vi.advanceTimersByTime(DEFAULTS.noSpeechMs);
    expect(ended).toEqual(['no-speech']);
  });
  it('ends after the pause once speech was heard, and not a moment sooner', () => {
    const { ep, ended } = rig();
    ep.start();
    vi.advanceTimersByTime(1000);
    ep.heard();
    vi.advanceTimersByTime(DEFAULTS.silenceMs - 1);
    expect(ended).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(ended).toEqual(['silence']);
  });
  it('restarts the pause every time more speech arrives (interim results count)', () => {
    const { ep, ended } = rig();
    ep.start();
    for (let i = 0; i < 5; i++) { ep.heard(); vi.advanceTimersByTime(DEFAULTS.silenceMs - 100); }
    expect(ended).toEqual([]);
    vi.advanceTimersByTime(100);
    expect(ended).toEqual(['silence']);
  });
  it('does not time out for lack of speech once speech has started', () => {
    const { ep, ended } = rig();
    ep.start();
    ep.heard();
    vi.advanceTimersByTime(DEFAULTS.noSpeechMs + 500);
    expect(ended).toEqual(['silence']); // ended by the pause, not by "no speech"
  });
  it('stops a runaway recording at the cap even while speech continues', () => {
    const { ep, ended } = rig();
    ep.start();
    for (let t = 0; t < DEFAULTS.maxMs; t += 1000) { ep.heard(); vi.advanceTimersByTime(1000); }
    expect(ended).toEqual(['max']);
  });
  it('reports waiting → speaking → pausing so the UI can show the countdown', () => {
    const { ep, phases } = rig();
    ep.start();
    ep.heard();
    vi.advanceTimersByTime(DEFAULTS.quietAfterMs);
    expect(phases).toEqual(['speaking', 'pausing']);
  });
  it('fires once and is inert after stop()', () => {
    const { ep, ended } = rig();
    ep.start(); ep.heard(); ep.stop();
    vi.advanceTimersByTime(DEFAULTS.maxMs * 2);
    ep.heard();
    vi.advanceTimersByTime(DEFAULTS.maxMs * 2);
    expect(ended).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------------ the whole flow
function rig(opts: { autoSend?: boolean; sendOk?: boolean; startError?: Error; finishText?: string | Error; delayStart?: boolean; slowFinish?: boolean; live?: boolean } = {}) {
  const composer = { value: '' };
  const reviews = { n: 0 };
  const states: DictState[] = [];
  const phases: Phase[] = [];
  const sent: string[] = [];
  const notes: string[] = [];
  const engine: { h?: EngineHandlers; finished: number; cancelled: number; release?: () => void } = { finished: 0, cancelled: 0 };
  const host: DictationHost = {
    draft: (t) => { composer.value = t; },
    current: () => composer.value,
    review: () => { reviews.n++; },
    state: (s) => states.push(s),
    phase: (p) => phases.push(p),
    level: () => {},
    send: (t) => { if (opts.sendOk === false) return false; sent.push(t); composer.value = ''; return true; }, // like the page: clear only on success
    notify: (m) => notes.push(m),
    autoSend: () => opts.autoSend ?? true,
  };
  const listener = (): Listener => ({
    finish: async (signal) => {
      engine.finished++;
      if (opts.slowFinish) await new Promise<void>((resolve, reject) => { engine.release = resolve; signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); });
      if (opts.finishText instanceof Error) throw opts.finishText;
      return typeof opts.finishText === 'string' ? opts.finishText : '';
    },
    cancel: () => { engine.cancelled++; },
    live: opts.live,
  });
  const d = new Dictation(async (h) => {
    engine.h = h;
    if (opts.startError) throw opts.startError;
    if (opts.delayStart) await new Promise<void>((r) => (engine.release = r));
    return listener();
  }, host);
  const flush = () => vi.advanceTimersByTimeAsync(0);
  return { d, composer, states, phases, sent, notes, engine, flush, reviews };
}

describe('Dictation', () => {
  it('one click starts listening; a 2 s pause sends what was said', async () => {
    const t = rig({ finishText: 'show me the database' });
    t.d.toggle('');
    await t.flush();
    expect(t.d.state).toBe('listening');
    t.engine.h!.onText('show me the');
    t.engine.h!.onText('show me the database');
    await vi.advanceTimersByTimeAsync(DEFAULTS.silenceMs);
    expect(t.sent).toEqual(['show me the database']);
    expect(t.d.state).toBe('idle');
    expect(t.states).toEqual(['starting', 'listening', 'transcribing', 'idle']);
  });

  it('does not send while the user is still talking', async () => {
    const t = rig({ finishText: 'a b c' });
    t.d.toggle('');
    await t.flush();
    for (const w of ['a', 'a b', 'a b c']) { t.engine.h!.onText(w); await vi.advanceTimersByTimeAsync(DEFAULTS.silenceMs - 200); }
    expect(t.sent).toEqual([]);
    expect(t.d.state).toBe('listening');
  });

  it('REGRESSION: text typed before the mic is kept, shown with the dictation, and sent with it', async () => {
    const t = rig({ finishText: 'and the cache' });
    t.composer.value = 'Why do we need Redis';
    t.d.toggle(t.composer.value);
    await t.flush();
    t.engine.h!.onText('and the');
    expect(t.composer.value).toBe('Why do we need Redis and the'); // was: overwritten by "and the"
    t.engine.h!.onText('and the cache');
    await vi.advanceTimersByTimeAsync(DEFAULTS.silenceMs);
    expect(t.sent).toEqual(['Why do we need Redis and the cache']); // was: only "and the cache"
  });

  it('a second click sends right away, once, and the pause timer cannot send it again', async () => {
    const t = rig({ finishText: 'hello there' });
    t.d.toggle('');
    await t.flush();
    t.engine.h!.onText('hello there');
    t.d.toggle('hello there');
    await t.flush();
    await vi.advanceTimersByTimeAsync(DEFAULTS.silenceMs * 3);
    expect(t.sent).toEqual(['hello there']);
    expect(t.engine.finished).toBe(1);
  });

  it('survives the pause timer, a click and the engine ending all at once: one message', async () => {
    const t = rig({ finishText: 'one message' });
    t.d.toggle('');
    await t.flush();
    t.engine.h!.onText('one message');
    await vi.advanceTimersByTimeAsync(DEFAULTS.silenceMs); // pause fires
    t.d.toggle('one message');
    t.engine.h!.onEnd();
    await t.flush();
    expect(t.sent).toEqual(['one message']);
  });

  it('Esc drops the dictation and restores exactly what was typed; nothing is sent', async () => {
    const t = rig({ finishText: 'ignore me' });
    t.d.toggle('keep this');
    await t.flush();
    t.engine.h!.onText('ignore me');
    expect(t.composer.value).toBe('keep this ignore me');
    t.d.cancel();
    await t.flush();
    expect(t.composer.value).toBe('keep this');
    expect(t.sent).toEqual([]);
    expect(t.engine.cancelled).toBe(1);
    await vi.advanceTimersByTimeAsync(DEFAULTS.maxMs);
    expect(t.sent).toEqual([]);
  });

  it('typing while listening stops the mic, keeps the composer as the user has it, and sends nothing', async () => {
    const t = rig({ finishText: 'dictated' });
    t.d.toggle('');
    await t.flush();
    t.engine.h!.onText('dictated');
    t.composer.value = 'dictated plus my own edit'; // the user typed
    t.d.interrupt();
    await t.flush();
    expect(t.composer.value).toBe('dictated plus my own edit');
    expect(t.sent).toEqual([]);
    expect(t.d.state).toBe('idle');
    await vi.advanceTimersByTimeAsync(DEFAULTS.maxMs);
    expect(t.sent).toEqual([]);
  });

  it('REGRESSION: a message that could not be delivered stays in the composer', async () => {
    const t = rig({ sendOk: false, finishText: 'are we durable' });
    t.d.toggle('');
    await t.flush();
    t.engine.h!.onText('are we durable');
    await vi.advanceTimersByTimeAsync(DEFAULTS.silenceMs);
    expect(t.composer.value).toBe('are we durable');
    expect(t.notes.join(' ')).toMatch(/not sent/i);
    expect(t.d.state).toBe('idle');
  });

  it('with auto-send off it leaves the message in the composer for review', async () => {
    const t = rig({ autoSend: false, finishText: 'review me' });
    t.composer.value = 'first';
    t.d.toggle('first');
    await t.flush();
    t.engine.h!.onText('review me');
    await vi.advanceTimersByTimeAsync(DEFAULTS.silenceMs);
    expect(t.sent).toEqual([]);
    expect(t.composer.value).toBe('first review me');
  });

  it('hearing nothing for 8 s stops, says so, and puts back what was typed', async () => {
    const t = rig();
    t.composer.value = 'typed';
    t.d.toggle('typed');
    await t.flush();
    await vi.advanceTimersByTimeAsync(DEFAULTS.noSpeechMs);
    expect(t.d.state).toBe('idle');
    expect(t.composer.value).toBe('typed');
    expect(t.notes.join(' ')).toMatch(/didn't hear/i);
    expect(t.sent).toEqual([]);
  });

  it('caps a long monologue and sends what exists', async () => {
    const t = rig({ finishText: 'long' });
    t.d.toggle('');
    await t.flush();
    for (let ms = 0; ms < DEFAULTS.maxMs; ms += 1000) { t.engine.h!.onText('long'); await vi.advanceTimersByTimeAsync(1000); }
    expect(t.sent).toEqual(['long']);
  });

  it('a denied microphone explains itself, keeps the typed text, and returns to idle', async () => {
    const t = rig({ startError: Object.assign(new Error('x'), { name: 'NotAllowedError' }) });
    t.composer.value = 'typed';
    t.d.toggle('typed');
    await t.flush();
    expect(t.d.state).toBe('idle');
    expect(t.composer.value).toBe('typed');
    expect(t.notes.join(' ')).toMatch(/permission/i);
  });

  it('clicking again while the permission prompt is open cancels cleanly, and the mic is released when it opens', async () => {
    const t = rig({ delayStart: true, finishText: 'x' });
    t.d.toggle('');
    await t.flush();
    expect(t.d.state).toBe('starting');
    t.d.toggle('');
    t.engine.release!();
    await t.flush();
    expect(t.d.state).toBe('idle');
    expect(t.engine.cancelled).toBe(1);
    expect(t.sent).toEqual([]);
  });

  it('server speech-to-text: nothing to show while recording, the text arrives after the upload', async () => {
    const t = rig({ finishText: 'transcribed by whisper' });
    t.composer.value = 'typed';
    t.d.toggle('typed');
    await t.flush();
    t.engine.h!.onActivity(); // the level detector heard speech; no text yet
    expect(t.composer.value).toBe('typed');
    await vi.advanceTimersByTimeAsync(DEFAULTS.silenceMs);
    expect(t.composer.value).toBe('typed transcribed by whisper'); // shown first...
    expect(t.d.state).toBe('sending');
    expect(t.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(DEFAULTS.fuseMs); // ...then sent
    expect(t.sent).toEqual(['typed transcribed by whisper']);
  });

  it('Edit / Esc during that short pause stops the send and keeps the text to edit', async () => {
    const t = rig({ finishText: 'misheard words' });
    t.d.toggle('');
    await t.flush();
    t.engine.h!.onActivity();
    await vi.advanceTimersByTimeAsync(DEFAULTS.silenceMs);
    expect(t.d.state).toBe('sending');
    t.d.cancel();
    await t.flush();
    await vi.advanceTimersByTimeAsync(DEFAULTS.maxMs);
    expect(t.sent).toEqual([]);
    expect(t.composer.value).toBe('misheard words');
    expect(t.reviews.n).toBe(1);
    expect(t.d.state).toBe('idle');
  });

  it('typing during that pause also stops the send and never overwrites the typing', async () => {
    const t = rig({ finishText: 'dictated' });
    t.d.toggle('');
    await t.flush();
    t.engine.h!.onActivity();
    await vi.advanceTimersByTimeAsync(DEFAULTS.silenceMs);
    t.composer.value = 'dictated and I added this';
    t.d.interrupt();
    await vi.advanceTimersByTimeAsync(DEFAULTS.maxMs);
    expect(t.sent).toEqual([]);
    expect(t.composer.value).toBe('dictated and I added this');
  });

  it('REVIEW FINDING: silence is never uploaded or sent (speech models invent words like "Thank you." from silence)', async () => {
    const t = rig({ finishText: 'Thank you.' });
    t.composer.value = 'typed';
    t.d.toggle('typed');
    await t.flush();
    await vi.advanceTimersByTimeAsync(DEFAULTS.noSpeechMs); // 8 s of nothing
    expect(t.engine.finished).toBe(0); // nothing was uploaded
    expect(t.engine.cancelled).toBe(1);
    expect(t.sent).toEqual([]);
    expect(t.composer.value).toBe('typed');
    // same when the user clicks stop without having said anything
    t.d.toggle('typed');
    await t.flush();
    t.d.toggle('typed');
    await t.flush();
    expect(t.engine.finished).toBe(0);
    expect(t.sent).toEqual([]);
    expect(t.notes.join(' ')).toMatch(/didn't catch/i);
  });

  it('REVIEW FINDING: a live engine (Web Speech) still flushes a quick "yes" whose first update had not arrived', async () => {
    const t = rig({ live: true, finishText: 'yes' });
    t.d.toggle('');
    await t.flush();
    t.d.toggle(''); // click again straight away: no onText yet
    await t.flush();
    expect(t.engine.finished).toBe(1);
    expect(t.composer.value).toBe('yes'); // the words only arrived now, so they are shown for the veto window first
    await vi.advanceTimersByTimeAsync(DEFAULTS.fuseMs);
    expect(t.sent).toEqual(['yes']);
  });

  it('a live engine that really heard nothing says so instead of sending', async () => {
    const t = rig({ live: true, finishText: '' });
    t.composer.value = 'typed';
    t.d.toggle('typed');
    await t.flush();
    await vi.advanceTimersByTimeAsync(DEFAULTS.noSpeechMs);
    expect(t.sent).toEqual([]);
    expect(t.composer.value).toBe('typed');
    expect(t.notes.join(' ')).toMatch(/didn't hear/i);
  });

  it('REVIEW FINDING: Chrome re-sending the same words as "final" does not stretch the pause', async () => {
    const t = rig({ live: true, finishText: 'hello there' });
    t.d.toggle('');
    await t.flush();
    t.engine.h!.onText('hello there');                 // t = 0
    await vi.advanceTimersByTimeAsync(1500);
    t.engine.h!.onText('Hello there.');                // same words, now marked final: not more speech
    await vi.advanceTimersByTimeAsync(500);            // t = 2000 from the real last words
    expect(t.sent).toEqual(['hello there']);
  });

  it('but genuinely new words still restart the pause', async () => {
    const t = rig({ live: true, finishText: 'hello there again' });
    t.d.toggle('');
    await t.flush();
    t.engine.h!.onText('hello there');
    await vi.advanceTimersByTimeAsync(1500);
    t.engine.h!.onText('hello there again');
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(500);
    expect(t.sent).toEqual(['hello there again']);
  });

  it('REVIEW FINDING: typing while the final text is still being fetched is never overwritten', async () => {
    const t = rig({ slowFinish: true, finishText: 'and the cache' });
    t.composer.value = 'Why Redis';
    t.d.toggle('Why Redis');
    await t.flush();
    t.engine.h!.onText('and the cache');
    t.d.toggle(t.composer.value); // click to send now
    await t.flush();
    expect(t.d.state).toBe('transcribing');
    t.composer.value = 'Why Redis and the cache, plus my own words'; // typed meanwhile
    t.d.interrupt();
    t.engine.release!();
    await t.flush();
    await vi.advanceTimersByTimeAsync(DEFAULTS.maxMs);
    expect(t.composer.value).toBe('Why Redis and the cache, plus my own words');
    expect(t.sent).toEqual([]);
    expect(t.d.state).toBe('idle');
  });

  it('REVIEW FINDING: typing during server recording keeps the audio: it is transcribed and appended, never sent', async () => {
    const t = rig({ finishText: 'what the user said aloud' });
    t.d.toggle('');
    await t.flush();
    t.engine.h!.onActivity(); // speech heard, no live text
    t.composer.value = 'typed ';
    t.d.interrupt();
    await t.flush();
    await vi.advanceTimersByTimeAsync(DEFAULTS.maxMs);
    expect(t.composer.value).toBe('typed what the user said aloud');
    expect(t.sent).toEqual([]);
    expect(t.reviews.n).toBe(1);
  });

  it('Cancel while the upload is in flight aborts it, restores what was typed, and sends nothing', async () => {
    const t = rig({ slowFinish: true, finishText: 'never used' });
    t.composer.value = 'typed';
    t.d.toggle('typed');
    await t.flush();
    t.engine.h!.onActivity();
    t.d.toggle('typed');
    await t.flush();
    expect(t.d.state).toBe('transcribing');
    t.d.cancel();
    await t.flush();
    expect(t.d.state).toBe('idle');
    expect(t.composer.value).toBe('typed');
    expect(t.sent).toEqual([]);
  });

  it('review mode: a pause ends dictation but the text waits in the composer for the user', async () => {
    const t = rig({ autoSend: false, finishText: 'check this first' });
    t.d.toggle('');
    await t.flush();
    t.engine.h!.onText('check this first');
    await vi.advanceTimersByTimeAsync(DEFAULTS.silenceMs);
    expect(t.sent).toEqual([]);
    expect(t.composer.value).toBe('check this first');
    expect(t.reviews.n).toBe(1);
    expect(t.d.state).toBe('idle');
  });

  it('the pause length can change between uses', async () => {
    let silenceMs = 1200;
    let box = '';
    const base = rig({ finishText: 'quick' });
    const d = new Dictation(async (h) => { base.engine.h = h; return { finish: async () => 'quick', cancel: () => {} }; }, {
      draft: (t) => { box = t; }, current: () => box, review: () => {}, state: () => {}, phase: () => {}, level: () => {}, send: (m) => { base.sent.push(m); return true; }, notify: () => {}, autoSend: () => true,
    }, () => ({ ...DEFAULTS, silenceMs }));
    d.toggle('');
    await base.flush();
    base.engine.h!.onText('quick');
    await vi.advanceTimersByTimeAsync(1199);
    expect(base.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(base.sent).toEqual(['quick']);
    silenceMs = 3000;
    box = '';
    d.toggle('');
    await base.flush();
    base.engine.h!.onText('patient');
    await vi.advanceTimersByTimeAsync(2999);
    expect(base.sent).toEqual(['quick']);
    await vi.advanceTimersByTimeAsync(1);
    expect(base.sent).toEqual(['quick', 'quick']);
  });

  it('a failed upload keeps the typed text and reports the reason', async () => {
    const t = rig({ finishText: new Error('speech-to-text failed (HTTP 502)') });
    t.composer.value = 'typed';
    t.d.toggle('typed');
    await t.flush();
    t.engine.h!.onActivity();
    await vi.advanceTimersByTimeAsync(DEFAULTS.silenceMs);
    expect(t.composer.value).toBe('typed');
    expect(t.sent).toEqual([]);
    expect(t.notes.join(' ')).toMatch(/502/);
  });

  it('an engine error after some speech keeps the partial text for the user instead of sending it', async () => {
    const t = rig({ finishText: 'half a sent' });
    t.d.toggle('');
    await t.flush();
    t.engine.h!.onText('half a sent');
    t.engine.h!.onEnd('network');
    await t.flush();
    expect(t.sent).toEqual([]);
    expect(t.composer.value).toBe('half a sent');
    expect(t.notes.join(' ')).toMatch(/service/i);
  });

  it('the browser ending the session by itself after speech counts as a pause and sends', async () => {
    const t = rig({ finishText: 'all done' });
    t.d.toggle('');
    await t.flush();
    t.engine.h!.onText('all done');
    t.engine.h!.onEnd(); // no error: Chrome closed the session
    await t.flush();
    expect(t.sent).toEqual(['all done']);
  });

  it('can be used again right after a message went out', async () => {
    const t = rig({ finishText: 'again' });
    for (let i = 0; i < 2; i++) {
      t.d.toggle('');
      await t.flush();
      t.engine.h!.onText('again');
      await vi.advanceTimersByTimeAsync(DEFAULTS.silenceMs);
    }
    expect(t.sent).toEqual(['again', 'again']);
  });
});
