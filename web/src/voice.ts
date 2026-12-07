// Speech output (TTS) and input (STT) adapters. Browser-native by default; server proxies when configured.
import type { EngineHandlers, Listener } from './dictation';
import { Vad, rms } from './vad';

export interface Speaker {
  speak(text: string, onSentence: (start: number, end: number) => void, signal: AbortSignal): Promise<void>;
}

/** Speech for ad-hoc agent replies: runs in order, so an answer is never cut off by the next thing. */
export class SpeechQueue {
  private chain: Promise<void> = Promise.resolve();
  private ac = new AbortController();
  private gate: Promise<void> = Promise.resolve();
  private open: (() => void) | undefined;
  say(run: (signal: AbortSignal) => Promise<void>): void {
    const { signal } = this.ac;
    this.chain = this.chain.then(() => this.gate).then(() => (signal.aborted ? undefined : run(signal))).catch(() => {});
  }
  /** The user took the floor: stop what is playing and drop what is queued. */
  abort(): void { this.ac.abort(); this.ac = new AbortController(); }
  /** While the microphone is open nothing new is spoken (it would be heard and transcribed). `release` lets it through. */
  hold(): void { if (!this.open) this.gate = new Promise<void>((r) => (this.open = r)); }
  release(): void { this.open?.(); this.open = undefined; }
  /** Resolves when everything queued has been spoken and the microphone is not held. */
  idle(): Promise<void> { return this.chain.then(() => this.gate); }
}
export type AuthFetch = (path: string, init?: RequestInit) => Promise<Response>;

export function splitSentences(text: string): { text: string; start: number; end: number }[] {
  const out: { text: string; start: number; end: number }[] = [];
  const re = /[^.!?\n]+(?:[.!?]+["')\]]*|\n|$)\s*/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[0].trim()) out.push({ text: m[0].trim(), start: m.index, end: m.index + m[0].length });
    if (m[0].length === 0) re.lastIndex++;
  }
  return out;
}

const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal.removeEventListener('abort', done); resolve(); }
  signal.addEventListener('abort', done, { once: true });
});

/** Estimated read time at 1x; also a watchdog so a silent/no-voice browser can never stall the presentation. */
export const readMs = (s: string) => Math.max(1200, s.split(/\s+/).length * 330);

/** Narration speeds offered in the page. 1 is the default. */
export const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;
export const speedLabel = (n: number) => `${n}x`;
/** The current narration speed. A getter, so a change in the menu applies from the next sentence on. */
export type Rate = () => number;
const one: Rate = () => 1;

async function bySentence(text: string, onSentence: (s: number, e: number) => void, signal: AbortSignal, one: (s: string, i: number, all: string[]) => Promise<void>): Promise<void> {
  const parts = splitSentences(text);
  const all = parts.map((p) => p.text);
  for (let i = 0; i < parts.length; i++) {
    if (signal.aborted) return;
    onSentence(parts[i]!.start, parts[i]!.end);
    await one(parts[i]!.text, i, all);
  }
}

/** Captions only: advances at reading pace (faster at a higher speed). Used when voice is off. */
export function silentSpeaker(rate: Rate = one): Speaker {
  return { speak: (text, onSentence, signal) => bySentence(text, onSentence, signal, (s) => wait(readMs(s) / 1.6 / rate(), signal)) };
}

/** The browser's own voice. Web Speech takes the speed as the utterance's rate (1 = normal). */
export function browserSpeaker(rate: Rate = one): Speaker {
  return {
    speak: (text, onSentence, signal) => bySentence(text, onSentence, signal, (s) => new Promise<void>((resolve) => {
      const synth = window.speechSynthesis;
      const r = rate();
      if (!synth) return void wait(readMs(s) / 1.6 / r, signal).then(resolve);
      const u = new SpeechSynthesisUtterance(s);
      u.rate = r;
      let finished = false;
      const finish = () => { if (finished) return; finished = true; clearTimeout(watchdog); signal.removeEventListener('abort', onAbort); resolve(); };
      const onAbort = () => { synth.cancel(); finish(); };
      const watchdog = setTimeout(() => { synth.cancel(); finish(); }, (readMs(s) * 2) / Math.min(r, 1) + 2000); // never shorter than at 1x
      u.onend = finish;
      u.onerror = finish;
      signal.addEventListener('abort', onAbort, { once: true });
      synth.speak(u);
    })),
  };
}

/**
 * TTS through the daemon's /api/tts proxy (e.g. Kokoro-FastAPI, OpenAI). Fetches one sentence ahead. The speed goes to the
 * server, which speaks faster itself (Kokoro changes the pace in the model, so the pitch stays natural), rather than the
 * page speeding up the audio. A sentence already fetched keeps the speed it was fetched at.
 */
export function serverSpeaker(authFetch: AuthFetch, rate: Rate = one): Speaker {
  const fetchAudio = async (s: string, signal: AbortSignal): Promise<string | null> => {
    try {
      const speed = rate();
      const r = await authFetch('/api/tts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(speed === 1 ? { text: s } : { text: s, speed }), signal });
      return r.ok ? URL.createObjectURL(await r.blob()) : null;
    } catch { return null; }
  };
  return {
    speak: async (text, onSentence, signal) => {
      const urls = new Map<number, Promise<string | null>>();
      const release = () => { for (const p of urls.values()) void p.then((u) => u && URL.revokeObjectURL(u)); };
      await bySentence(text, onSentence, signal, async (s, i, all) => {
        urls.set(i, urls.get(i) ?? fetchAudio(s, signal));
        if (all[i + 1] !== undefined && !urls.has(i + 1)) urls.set(i + 1, fetchAudio(all[i + 1]!, signal));
        const url = await urls.get(i)!;
        if (!url || signal.aborted) return void (await wait(url ? 0 : readMs(s) / 1.6 / rate(), signal));
        await new Promise<void>((resolve) => {
          const a = new Audio(url);
          const finish = () => { signal.removeEventListener('abort', onAbort); a.pause(); URL.revokeObjectURL(url); resolve(); };
          const onAbort = () => finish();
          a.onended = finish; a.onerror = finish;
          signal.addEventListener('abort', onAbort, { once: true });
          a.play().catch(finish);
        });
      }).finally(release);
    },
  };
}

// ----------------------------------------------------------------- listening
type SR = { lang: string; interimResults: boolean; continuous: boolean; start(): void; stop(): void; abort(): void; onresult: ((e: any) => void) | null; onend: (() => void) | null; onerror: ((e: any) => void) | null };
const speechCtor = (): (new () => SR) | undefined => (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
const audioCtor = (): (new () => AudioContext) | undefined => window.AudioContext ?? (window as any).webkitAudioContext;
export const webSpeechAvailable = () => !!speechCtor();
/** Recording for server speech-to-text needs the microphone, MediaRecorder, and Web Audio (to hear when you pause). */
export const recorderAvailable = () => typeof navigator.mediaDevices?.getUserMedia === 'function' && typeof MediaRecorder !== 'undefined' && !!audioCtor();

/** Browser speech recognition. It streams text as you talk, so the caller sees the words and the pauses live. */
export function startWebSpeech(h: EngineHandlers): Listener {
  const rec = new (speechCtor()!)();
  rec.lang = navigator.language || 'en-US';
  rec.interimResults = true;
  rec.continuous = true;
  let finalText = '', interim = '', error: string | undefined, over = false;
  let ended: () => void;
  const done = new Promise<void>((r) => (ended = r));
  const text = () => `${finalText}${interim}`.trim();
  rec.onresult = (e: any) => {
    interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) finalText += `${r[0].transcript} `; else interim += r[0].transcript;
    }
    h.onText(text());
  };
  const stopped = () => { if (over) return; over = true; ended(); h.onEnd(error); };
  rec.onerror = (e: any) => { error = e?.error ?? 'unknown'; };
  rec.onend = stopped;
  rec.start();
  return {
    live: true,
    finish: async () => { rec.stop(); await Promise.race([done, new Promise((r) => setTimeout(r, 1500))]); return text(); }, // the signal only matters for uploads
    cancel: () => { over = true; rec.onend = null; rec.onerror = null; rec.onresult = null; try { rec.abort(); } catch { /* already stopped */ } },
  };
}

/** Records the microphone for the server's speech-to-text, watching the level so a pause can be detected. */
export async function startRecorder(authFetch: AuthFetch, h: EngineHandlers): Promise<Listener> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((m) => MediaRecorder.isTypeSupported(m)) ?? '';
  let meter: ReturnType<typeof setInterval> | undefined;
  let ctx: AudioContext | undefined;
  const release = () => { clearInterval(meter); void ctx?.close().catch(() => {}); stream.getTracks().forEach((t) => t.stop()); };
  let rec: MediaRecorder;
  try {
    rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    ctx = new (audioCtor()!)();
    void ctx.resume();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    const vad = new Vad();
    meter = setInterval(() => {
      analyser.getFloatTimeDomainData(buf);
      const level = rms(buf);
      h.onLevel?.(Math.min(1, level * 6));
      if (vad.push(level, performance.now())) h.onActivity();
    }, 50);
    rec.start();
  } catch (e) { release(); throw e; }
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  const stopped = new Promise<void>((r) => (rec.onstop = () => r()));
  rec.onerror = () => { release(); h.onEnd('audio-capture'); };
  return {
    finish: async (signal) => {
      clearInterval(meter); // no more level readings, but keep recording until the recorder has flushed
      if (rec.state !== 'inactive') rec.stop();
      await stopped; release();
      const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
      if (blob.size < 1000) return '';
      const r = await authFetch('/api/stt', { method: 'POST', headers: { 'content-type': blob.type }, body: blob, signal });
      if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `speech-to-text failed (HTTP ${r.status})`);
      return ((await r.json()) as { text: string }).text.trim();
    },
    cancel: () => { rec.onstop = null; rec.onerror = null; try { rec.stop(); } catch { /* already stopped */ } release(); },
  };
}
