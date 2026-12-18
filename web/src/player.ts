// Presentation state machine. No DOM: speech, camera and reporting are injected so it is unit-testable.
import type { Cue, Playback, Step } from '@shared/protocol';

export interface PlayerDeps {
  steps(): Step[];
  /** Speak text; call onSentence(start,end) as each sentence begins. Must resolve (not reject) when aborted. */
  speak(text: string, onSentence: (start: number, end: number) => void, signal: AbortSignal): Promise<void>;
  /** A step began: reveal its elements and apply default camera. */
  enter(index: number, step: Step): void;
  cue(cue: Cue): void;
  report(pb: Playback, entry?: { stepId: string; text: string }): void;
  /** Optional hook emitted when each sentence starts, so a live presenter can broadcast lightweight stage beats. */
  onSentence?: (stepId: string, stepIndex: number, start: number, end: number) => void;
  /** Pause between steps in ms. */
  gap?: number;
}

export class Player {
  status: Playback['status'] = 'idle';
  index = -1;
  /** True when paused part-way through a step, so Play replays that step instead of moving on. */
  private midStep = false;
  private run = 0;
  private ac: AbortController | null = null;

  constructor(private deps: PlayerDeps) {}

  playback(): Playback {
    return { stepId: this.deps.steps()[this.index]?.id ?? null, status: this.status };
  }

  /** Adopt server-side state (page load, or the agent rewrote the script). A page reload never resumes mid-sentence. */
  adopt(pb: Playback): void {
    this.cancel();
    const i = pb.stepId ? this.deps.steps().findIndex((s) => s.id === pb.stepId) : -1;
    this.index = i;
    this.midStep = false;
    this.status = pb.status === 'playing' ? 'paused' : i < 0 && pb.status !== 'idle' ? 'idle' : pb.status;
  }

  play(): void {
    if (this.status === 'playing') return;
    const n = this.deps.steps().length;
    if (!n) return;
    let start: number;
    if (this.status === 'paused' && this.midStep && this.index >= 0) start = this.index;
    else if (this.index + 1 < n) start = this.index + 1;
    else start = 0;
    void this.loop(start);
  }

  /** Pause playback; the caller decides whether the agent is told (a user Stop is, an agent pause cue is not). */
  pause(): void {
    if (this.status !== 'playing') return;
    this.cancel();
    this.midStep = true;
    this.status = 'paused';
    this.deps.report(this.playback());
  }

  /** Go quiet without telling anyone: another page took over presenting. Play picks this step up again. */
  yield(): void {
    if (this.status !== 'playing') return;
    this.cancel();
    this.midStep = true;
    this.status = 'paused';
  }

  goto(index: number, autoplay = true): void {
    const n = this.deps.steps().length;
    if (index < 0 || index >= n) return;
    this.cancel();
    if (autoplay) void this.loop(index);
    else { this.index = index; this.midStep = false; this.status = 'paused'; this.deps.enter(index, this.deps.steps()[index]!); this.deps.report(this.playback()); }
  }
  gotoId(stepId: string, autoplay = true): void { this.goto(this.deps.steps().findIndex((s) => s.id === stepId), autoplay); }

  private cancel(): void {
    this.run++;
    this.ac?.abort();
    this.ac = null;
  }

  private loop(from: number): Promise<void> {
    this.cancel();
    const run = this.run;
    return this.runSteps(from, run).catch((e) => {
      // A failing dependency must never leave the UI believing it is still playing.
      if (run === this.run) { this.status = 'paused'; this.midStep = true; this.deps.report(this.playback()); }
      console.error('[specboard] player error:', e instanceof Error ? e.name : 'unknown');
    });
  }

  private async runSteps(from: number, run: number): Promise<void> {
    for (let i = from; i < this.deps.steps().length; i++) {
      if (run !== this.run) return;
      const step = this.deps.steps()[i]!;
      this.index = i;
      this.status = 'playing';
      this.midStep = true;
      this.deps.report(this.playback(), { stepId: step.id, text: step.say });
      this.deps.enter(i, step);

      const timed = (step.cues ?? []).filter((c): c is Extract<Cue, { at?: string }> & { at: string } => 'at' in c && !!c.at);
      const startCues = (step.cues ?? []).filter((c) => !timed.includes(c as never));
      for (const c of startCues) if (!this.control(c, run)) this.deps.cue(c);
      if (run !== this.run) return;

      const fired = new Set<Cue>();
      const ac = (this.ac = new AbortController());
      await this.deps.speak(step.say, (s, e) => {
        if (run !== this.run) return;
        this.deps.onSentence?.(step.id, i, s, e);
        for (const c of timed) {
          if (fired.has(c)) continue;
          const at = step.say.toLowerCase().indexOf(c.at.toLowerCase());
          if (at < 0 || (at >= s && at < e)) { fired.add(c); this.deps.cue(c); }
        }
      }, ac.signal);
      if (run !== this.run) return;
      this.midStep = false;
      await new Promise((r) => setTimeout(r, this.deps.gap ?? 350));
    }
    if (run === this.run) {
      this.status = 'done';
      this.midStep = false;
      this.deps.report(this.playback());
    }
  }

  /** Cues the player handles itself. Returns true if consumed. */
  private control(c: Cue, run: number): boolean {
    if (c.cue === 'goto') { setTimeout(() => run === this.run && this.gotoId(c.step), 0); return true; } // a task, not a microtask: a jump chain can never starve the event loop
    if (c.cue === 'pause') { queueMicrotask(() => run === this.run && this.pause()); return true; }
    if (c.cue === 'play') return true;
    return false;
  }
}
