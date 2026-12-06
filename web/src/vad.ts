// A small voice-activity detector for the server speech-to-text path, where the browser gives us raw audio and no
// "the user stopped talking" signal. Pure arithmetic on RMS levels so it can be tested without a microphone.

export interface VadOptions {
  /** Learn the room's background level from the first stretch of audio. Nothing counts as speech meanwhile. */
  calibrateMs: number;
  /** Never call anything quieter than this speech, however quiet the room is. */
  minLevel: number;
  /** Speech must be this many times louder than the background. */
  ratio: number;
  /** How fast the background estimate may creep up per second while it is quiet (it always falls at once). */
  rise: number;
  /** ...and while speech is being heard: slow enough that a minute of talking cannot teach it that speech is background. */
  riseWhileSpeaking: number;
}
export const VAD_DEFAULTS: VadOptions = { calibrateMs: 250, minLevel: 0.012, ratio: 3, rise: 0.3, riseWhileSpeaking: 0.03 };

export function rms(samples: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i]! * samples[i]!;
  return samples.length ? Math.sqrt(sum / samples.length) : 0;
}

export class Vad {
  private floor = Infinity;
  private first: number | null = null;
  private last = 0;
  private speaking = false;
  constructor(private o: VadOptions = VAD_DEFAULTS) {}

  /** Feed one level reading (RMS of a short window, 0..1) with a clock in ms; returns whether speech is heard now. */
  push(level: number, now: number): boolean {
    if (this.first === null) { this.first = now; this.last = now; }
    const dt = Math.max(0, now - this.last) / 1000;
    this.last = now;
    if (now - this.first < this.o.calibrateMs) { this.floor = Math.min(this.floor, level); return false; }
    // Follow the quietest recent level down at once and creep up slowly: between words the floor drops back to the
    // room, and a long unbroken stretch of speech cannot drag it up far enough to look like silence.
    const rise = this.speaking ? this.o.riseWhileSpeaking : this.o.rise;
    this.floor = Math.min(level, this.floor * (1 + rise * dt) + 1e-4 * dt);
    this.speaking = level > Math.max(this.o.minLevel, this.floor * this.o.ratio);
    return this.speaking;
  }
}
