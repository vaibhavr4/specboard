// Speech output (TTS) and input (STT) adapters. Browser-native by default; server proxies when configured.
export interface Speaker {
  speak(text: string, onSentence: (start: number, end: number) => void, signal: AbortSignal): Promise<void>;
}
export interface Listener { stop(): Promise<string>; cancel(): void }

/** Speech for ad-hoc agent replies: runs in order, so an answer is never cut off by the next thing. */
export class SpeechQueue {
  private chain: Promise<void> = Promise.resolve();
  private ac = new AbortController();
  say(run: (signal: AbortSignal) => Promise<void>): void {
    const { signal } = this.ac;
    this.chain = this.chain.then(() => (signal.aborted ? undefined : run(signal))).catch(() => {});
  }
  /** The user took the floor: stop what is playing and drop what is queued. */
  abort(): void { this.ac.abort(); this.ac = new AbortController(); }
  idle(): Promise<void> { return this.chain; }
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

/** Estimated read time; also a watchdog so a silent/no-voice browser can never stall the presentation. */
export const readMs = (s: string) => Math.max(1200, s.split(/\s+/).length * 330);

async function bySentence(text: string, onSentence: (s: number, e: number) => void, signal: AbortSignal, one: (s: string, i: number, all: string[]) => Promise<void>): Promise<void> {
  const parts = splitSentences(text);
  const all = parts.map((p) => p.text);
  for (let i = 0; i < parts.length; i++) {
    if (signal.aborted) return;
    onSentence(parts[i]!.start, parts[i]!.end);
    await one(parts[i]!.text, i, all);
  }
}

/** Captions only: advances at reading pace. Used when voice is off. */
export const silentSpeaker: Speaker = {
  speak: (text, onSentence, signal) => bySentence(text, onSentence, signal, (s) => wait(readMs(s) / 1.6, signal)),
};

export function browserSpeaker(rate = 1): Speaker {
  return {
    speak: (text, onSentence, signal) => bySentence(text, onSentence, signal, (s) => new Promise<void>((resolve) => {
      const synth = window.speechSynthesis;
      if (!synth) return void wait(readMs(s) / 1.6, signal).then(resolve);
      const u = new SpeechSynthesisUtterance(s);
      u.rate = rate;
      let finished = false;
      const finish = () => { if (finished) return; finished = true; clearTimeout(watchdog); signal.removeEventListener('abort', onAbort); resolve(); };
      const onAbort = () => { synth.cancel(); finish(); };
      const watchdog = setTimeout(() => { synth.cancel(); finish(); }, readMs(s) * 2 + 2000);
      u.onend = finish;
      u.onerror = finish;
      signal.addEventListener('abort', onAbort, { once: true });
      synth.speak(u);
    })),
  };
}

/** TTS through the daemon's /api/tts proxy (e.g. Kokoro-FastAPI, OpenAI). Fetches one sentence ahead. */
export function serverSpeaker(authFetch: AuthFetch): Speaker {
  const fetchAudio = async (s: string, signal: AbortSignal): Promise<string | null> => {
    try {
      const r = await authFetch('/api/tts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: s }), signal });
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
        if (!url || signal.aborted) return void (await wait(url ? 0 : readMs(s) / 1.6, signal));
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
export const webSpeechAvailable = () => !!speechCtor();
export const recorderAvailable = () => typeof navigator.mediaDevices?.getUserMedia === 'function' && typeof MediaRecorder !== 'undefined';

export function startWebSpeech(onInterim: (text: string) => void): Listener {
  const rec = new (speechCtor()!)();
  rec.lang = navigator.language || 'en-US';
  rec.interimResults = true;
  rec.continuous = true;
  let finalText = '', interim = '';
  let ended: () => void;
  const done = new Promise<void>((r) => (ended = r));
  rec.onresult = (e: any) => {
    interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) finalText += `${r[0].transcript} `; else interim += r[0].transcript;
    }
    onInterim(`${finalText}${interim}`.trim());
  };
  rec.onend = () => ended();
  rec.onerror = () => ended();
  rec.start();
  return {
    stop: async () => { rec.stop(); await Promise.race([done, new Promise((r) => setTimeout(r, 1500))]); return `${finalText}${interim}`.trim(); },
    cancel: () => { rec.onend = null; rec.abort(); },
  };
}

export async function startRecorder(authFetch: AuthFetch): Promise<Listener> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((m) => MediaRecorder.isTypeSupported(m)) ?? '';
  const release = () => stream.getTracks().forEach((t) => t.stop());
  let rec: MediaRecorder;
  try { rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined); } catch (e) { release(); throw e; }
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  const stopped = new Promise<void>((r) => (rec.onstop = () => r()));
  try { rec.start(); } catch (e) { release(); throw e; }
  return {
    stop: async () => {
      rec.stop(); await stopped; release();
      const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
      if (blob.size < 1000) return '';
      const r = await authFetch('/api/stt', { method: 'POST', headers: { 'content-type': blob.type }, body: blob });
      if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `speech-to-text failed (HTTP ${r.status})`);
      return ((await r.json()) as { text: string }).text.trim();
    },
    cancel: () => { rec.onstop = null; try { rec.stop(); } catch { /* already stopped */ } release(); },
  };
}
