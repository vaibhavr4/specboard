// Hands-free dictation for the composer: one click starts, a pause (or a second click) sends, and text the user
// typed is never lost. DOM-free on purpose so the whole flow can be tested in node with a fake engine and fake timers.

/** The server drops questions longer than this (see ClientMsgSchema), so the composer never builds one. */
export const MAX_QUESTION = 2000;

export const DEFAULTS = {
  /** Quiet this long after speech ends the message. About what dictation UIs use; 1.5 s cuts slow speakers off. */
  silenceMs: 2000,
  /** Nothing heard at all in this long: give up instead of listening forever. */
  noSpeechMs: 8000,
  /** Hard stop, so an open mic can never run away. */
  maxMs: 60_000,
  /** How long it must be quiet before the UI starts showing the "sending soon" countdown. */
  quietAfterMs: 500,
  /** Server speech-to-text only: the transcript appears in the box this long before it is sent, so a mishearing can be stopped. */
  fuseMs: 800,
};
export type Timing = typeof DEFAULTS;

/** The words only, so "Hello." and "hello" compare equal. */
const words = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** Typed text first, then what was said: one space between them, nothing lost, never over the server's limit. */
export function composeDraft(typed: string, spoken: string): string {
  const a = typed.replace(/\s+$/, '');
  const b = spoken.trim();
  const joined = a && b ? `${a} ${b}` : a || b;
  return joined.slice(0, MAX_QUESTION);
}

/** Plain-language text for a Web Speech error code. `null` means "not worth telling the user". */
export function speechErrorMessage(code: string | undefined): string | null {
  switch (code) {
    case undefined: case '': case 'aborted': return null;
    case 'not-allowed': case 'service-not-allowed': return 'Microphone permission was denied. Allow it in the address bar, then click the mic again.';
    case 'audio-capture': return 'No microphone was found.';
    case 'network': return "Speech recognition couldn't reach its service (Chrome sends the audio to Google for this). Check your connection, or set SPECBOARD_STT_URL.";
    case 'no-speech': return "Didn't hear anything. Click the mic and try again.";
    default: return 'Speech recognition stopped unexpectedly. Click the mic to try again.';
  }
}

export class NoSpeechInputError extends Error {
  constructor() { super('No speech input available: configure SPECBOARD_STT_URL or use a browser with Web Speech (Chrome, Edge, Safari).'); this.name = 'NoSpeechInputError'; }
}

export function startErrorMessage(e: unknown): string {
  if (e instanceof NoSpeechInputError) return e.message;
  const name = e instanceof Error ? e.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'Microphone permission was denied. Allow it in the address bar, then click the mic again.';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No microphone was found.';
  if (name === 'NotReadableError') return 'The microphone is in use by another app.';
  return 'Could not start the microphone.';
}

// ---------------------------------------------------------------------------------------------------------- engine
export interface EngineHandlers {
  /** The transcript so far (interim plus final). Engines with no live text (server speech-to-text) never call this. */
  onText(text: string): void;
  /** The user is audibly speaking right now: a transcript update, or the level detector above its threshold. */
  onActivity(): void;
  /** 0..1 microphone level, for the meter. Optional: Web Speech has no audio level. */
  onLevel?(level: number): void;
  /** The engine stopped by itself. `error` is a Web Speech error code when there is one. */
  onEnd(error?: string): void;
}
/** One capture session. `finish` stops capturing and resolves the final text (the signal aborts an upload); `cancel` throws everything away. */
export interface Listener {
  finish(signal?: AbortSignal): Promise<string>;
  cancel(): void;
  /** The engine shows text while you talk (Web Speech). Its `finish` can still flush words whose first update had not arrived. */
  live?: boolean;
}
export type StartEngine = (h: EngineHandlers) => Promise<Listener>;

// ------------------------------------------------------------------------------------------------------ endpointer
export type Phase = 'waiting' | 'speaking' | 'pausing';
export type EndpointReason = 'silence' | 'no-speech' | 'max';

/** Decides when the user is done: quiet after speech, nothing at all, or too long. Fed by `heard()`. */
export class Endpointer {
  private heardAny = false;
  private running = false;
  private phase: Phase = 'waiting';
  private silence?: ReturnType<typeof setTimeout>;
  private quiet?: ReturnType<typeof setTimeout>;
  private noSpeech?: ReturnType<typeof setTimeout>;
  private max?: ReturnType<typeof setTimeout>;

  constructor(private cfg: Timing, private on: { phase(p: Phase): void; end(r: EndpointReason): void }) {}

  start(): void {
    this.stop();
    this.running = true;
    this.heardAny = false;
    this.setPhase('waiting');
    this.noSpeech = setTimeout(() => this.fire('no-speech'), this.cfg.noSpeechMs);
    this.max = setTimeout(() => this.fire('max'), this.cfg.maxMs);
  }

  /** Speech was just detected. Cheap enough to call on every audio tick. */
  heard(): void {
    if (!this.running) return;
    this.heardAny = true;
    clearTimeout(this.noSpeech);
    clearTimeout(this.silence);
    clearTimeout(this.quiet);
    this.setPhase('speaking');
    this.quiet = setTimeout(() => this.setPhase('pausing'), Math.min(this.cfg.quietAfterMs, this.cfg.silenceMs));
    this.silence = setTimeout(() => this.fire('silence'), this.cfg.silenceMs);
  }

  get heardSpeech(): boolean { return this.heardAny; }

  stop(): void {
    this.running = false;
    for (const t of [this.silence, this.quiet, this.noSpeech, this.max]) clearTimeout(t);
    this.silence = this.quiet = this.noSpeech = this.max = undefined;
  }

  private fire(r: EndpointReason): void {
    if (!this.running) return;
    this.stop();
    this.on.end(r);
  }

  private setPhase(p: Phase): void {
    if (p === this.phase) return;
    this.phase = p;
    if (this.running) this.on.phase(p);
  }
}

// -------------------------------------------------------------------------------------------------------- dictation
/** `transcribing`: capture stopped, waiting for the final text. `sending`: the text is in the box and about to go out. */
export type DictState = 'idle' | 'starting' | 'listening' | 'transcribing' | 'sending';
type EndReason = EndpointReason | 'manual' | 'engine-ended' | 'cancel' | 'typed';

const NO_SPEECH = "Didn't hear anything. Click the mic and try again.";
const DIDNT_CATCH = "Didn't catch that. Click the mic and try again.";

export interface DictationHost {
  /** Show this text in the composer. */
  draft(text: string): void;
  /** What the composer holds right now. If it is not what we last wrote, the user has been typing and it is theirs. */
  current(): string;
  state(s: DictState): void;
  phase(p: Phase): void;
  level(v: number): void;
  /** Deliver the message. `false` means it did NOT go out, so its text must stay in the composer. */
  send(text: string): boolean;
  notify(message: string): void;
  /** Dictation finished but its text was left in the composer for the user to send (review mode, error, edit). */
  review(): void;
  autoSend(): boolean;
}

interface Run {
  base: string;
  spoken: string;
  /** The last text we put in the composer. */
  shown: string;
  ep: Endpointer;
  listener: Listener | null;
  /** The user ended it before the engine had finished starting. */
  abandoned: boolean;
  done: boolean;
  /** The user typed while we were still working: nothing is sent and their text is never overwritten. */
  userEdited: boolean;
  cancelled: boolean;
  abort: AbortController;
  /** Ends the pre-send pause early. */
  wake?: () => void;
}

export class Dictation {
  private s: DictState = 'idle';
  private run: Run | null = null;
  private timing: () => Timing;

  constructor(private start: StartEngine, private host: DictationHost, cfg: Timing | (() => Timing) = DEFAULTS) {
    this.timing = typeof cfg === 'function' ? cfg : () => cfg;
  }

  get state(): DictState { return this.s; }

  /** The mic button. `typed` is whatever is in the composer right now: it stays at the front of the message. */
  toggle(typed: string): void {
    if (this.s === 'idle') void this.begin(typed);
    else if (this.s === 'starting') { if (this.run) this.run.abandoned = true; }
    else if (this.s === 'listening') void this.finalize(this.run!, 'manual');
  }

  /**
   * Esc or the Cancel button. While listening or transcribing: drop what was dictated and leave exactly what was typed.
   * In the short pause before a send (the text is visible in the box): stop the send and keep the text for editing.
   */
  cancel(): void {
    const run = this.run;
    if (!run) return;
    if (this.s === 'starting') run.abandoned = true;
    else if (this.s === 'listening') void this.finalize(run, 'cancel');
    else { run.cancelled = true; run.abort.abort(); run.wake?.(); }
  }

  /** The user started typing: stop listening and never overwrite what they type. Nothing is sent. */
  interrupt(): void {
    const run = this.run;
    if (!run) return;
    if (this.s === 'starting') run.abandoned = true;
    else if (this.s === 'listening') void this.finalize(run, 'typed');
    else { run.userEdited = true; run.wake?.(); }
  }

  private setState(s: DictState): void { this.s = s; this.host.state(s); }

  private async begin(typed: string): Promise<void> {
    const cfg = this.timing();
    const run: Run = {
      base: typed, spoken: '', shown: typed, listener: null, abandoned: false, done: false, userEdited: false, cancelled: false, abort: new AbortController(),
      ep: new Endpointer(cfg, { phase: (p) => this.host.phase(p), end: (r) => void this.finalize(run, r) }),
    };
    this.run = run;
    this.setState('starting');
    try {
      run.listener = await this.start({
        onText: (t) => {
          if (run.done) return;
          const changed = words(t) !== words(run.spoken);
          run.spoken = t.trim();
          run.shown = composeDraft(run.base, run.spoken);
          this.host.draft(run.shown);
          if (run.spoken && changed) run.ep.heard(); // Chrome re-sends the same words as "final" after you stop: that is not more speech
        },
        onActivity: () => { if (!run.done) run.ep.heard(); },
        onLevel: (v) => { if (!run.done) this.host.level(v); },
        onEnd: (error) => { void this.finalize(run, 'engine-ended', error); },
      });
    } catch (e) {
      this.reset(run);
      this.host.notify(startErrorMessage(e));
      return;
    }
    if (run.abandoned) { run.listener.cancel(); this.reset(run); return; }
    this.setState('listening');
    run.ep.start();
  }

  /** Idempotent: the pause timer, a second click and the engine ending can all arrive together. Only one wins. */
  private async finalize(run: Run, reason: EndReason, error?: string): Promise<void> {
    if (run.done || this.run !== run) return;
    const listener = run.listener;
    if (!listener) { run.abandoned = true; return; } // the engine is still starting: begin() handles it
    run.done = true;
    run.ep.stop();
    const write = (t: string) => { run.shown = t; this.host.draft(t); };
    /** True while the composer is exactly what we put there: only then may we change it. */
    const mine = () => !run.userEdited && this.host.current() === run.shown;

    if (reason === 'cancel') { listener.cancel(); write(run.base); return this.reset(run); }
    if (reason === 'typed') {
      run.userEdited = true;
      // Live text is already in the box and nothing was heard is nothing to keep: stop. Otherwise (server speech-to-text,
      // audio the user has not seen as text yet) fall through, transcribe it, and append it to what they are typing.
      if (run.spoken || !run.ep.heardSpeech) { listener.cancel(); return this.reset(run); }
    } else if (!run.spoken && !run.ep.heardSpeech && !listener.live) {
      // Nothing was said. Never upload silence: speech models are known to "hear" words in it ("Thank you.").
      // (A live engine is asked anyway: it only transcribes what it heard, and a click right after a short "yes" must not lose it.)
      listener.cancel();
      write(run.base);
      this.reset(run);
      this.host.notify(speechErrorMessage(error) ?? (reason === 'no-speech' ? NO_SPEECH : DIDNT_CATCH));
      return;
    }

    const problem = speechErrorMessage(error);
    this.setState('transcribing');
    let text = run.spoken;
    let failed: string | null = null;
    try { text = (await listener.finish(run.abort.signal)).trim() || run.spoken; } catch (e) { failed = e instanceof Error && e.message ? e.message : 'Speech recognition failed.'; }

    if (run.cancelled) { if (mine()) write(run.base); return this.reset(run); } // cancelled while transcribing: nothing was shown, nothing is sent
    if (!text) {
      if (mine()) write(run.base);
      this.reset(run);
      this.host.notify(failed ?? problem ?? (reason === 'no-speech' ? NO_SPEECH : DIDNT_CATCH));
      return;
    }
    if (!mine()) {
      // The user typed while we were working. Their text stays exactly as they have it; audio they never saw as text is added.
      if (!run.spoken) write(composeDraft(this.host.current(), text));
      this.reset(run);
      this.host.review();
      if (failed) this.host.notify(failed);
      return;
    }

    const message = composeDraft(run.base, text);
    write(message);
    // A real error (not just "nothing more to hear") means what we have may be partial: show it, don't send it.
    const unsafe = failed !== null || (problem !== null && error !== 'no-speech');
    if (unsafe || !this.host.autoSend()) {
      this.reset(run);
      this.host.review();
      if (unsafe) this.host.notify(failed ?? problem!);
      return;
    }
    if (!run.spoken) {
      // The user has not seen this text yet (server speech-to-text): show it for a moment so a mishearing can be stopped.
      this.setState('sending');
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, this.timing().fuseMs);
        run.wake = () => { clearTimeout(t); resolve(); };
      });
      if (run.cancelled || run.userEdited || !mine()) { this.reset(run); this.host.review(); return; } // stopped: the text stays for editing
    }
    const sent = this.host.send(message);
    this.reset(run);
    if (!sent) this.host.notify('Not sent: the board connection is down. Your message is still in the box.');
  }

  private reset(run: Run): void {
    run.done = true;
    run.ep.stop();
    if (this.run === run) this.run = null;
    this.host.level(0);
    this.host.phase('waiting');
    this.setState('idle');
  }
}
