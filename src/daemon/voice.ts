// Speech-to-text and text-to-speech proxies to OpenAI-compatible endpoints.
// Upstream URLs and keys are never supplied by the browser. Keys come only from the daemon's environment; the URL, model
// and voice of the text-to-speech server may also come from voice.json in the data directory (written by `specboard voice kokoro setup`).
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { LIMITS } from '../shared/protocol.js';
import { cleanSecret } from './security.js';

export interface VoiceConfig {
  stt?: { url: string; key?: string; model: string; language?: string };
  tts?: { url: string; key?: string; model: string; voice: string };
}

export class VoiceError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function checkedUrl(name: string, raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error(`${name} is not a valid URL`); } // never echo the value: it may hold credentials
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`${name} must be http(s)`);
  if (u.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) {
    console.error(`[specboard] warning: ${name} is plain http to a non-local host; any API key will be sent unencrypted`);
  }
  return u.toString();
}

export function voiceFromEnv(env: NodeJS.ProcessEnv): VoiceConfig {
  const stt = checkedUrl('SPECBOARD_STT_URL', env.SPECBOARD_STT_URL);
  const tts = checkedUrl('SPECBOARD_TTS_URL', env.SPECBOARD_TTS_URL);
  return {
    stt: stt ? { url: stt, key: cleanSecret('SPECBOARD_STT_KEY', env.SPECBOARD_STT_KEY), model: env.SPECBOARD_STT_MODEL ?? 'whisper-1', language: env.SPECBOARD_STT_LANGUAGE } : undefined,
    tts: tts ? { url: tts, key: cleanSecret('SPECBOARD_TTS_KEY', env.SPECBOARD_TTS_KEY), model: env.SPECBOARD_TTS_MODEL ?? 'tts-1', voice: env.SPECBOARD_TTS_VOICE ?? 'alloy' } : undefined,
  };
}

const VoiceFile = z.object({ tts: z.object({ url: z.string().max(2048), model: z.string().min(1).max(100), voice: z.string().min(1).max(100) }).optional() });

/**
 * Environment first, then voice.json. A broken voice.json is reported and ignored: speech is optional and must never
 * stop the daemon from starting. The file holds no key, so it is safe to leave readable only by you (mode 0600) and never to commit.
 */
export function loadVoice(env: NodeJS.ProcessEnv, dir: string): VoiceConfig {
  const fromEnv = voiceFromEnv(env);
  if (fromEnv.tts) return fromEnv;
  let raw: string;
  try { raw = readFileSync(join(dir, 'voice.json'), 'utf8'); } catch { return fromEnv; } // no file: nothing configured
  try {
    const f = VoiceFile.parse(JSON.parse(raw));
    if (!f.tts) return fromEnv;
    const url = checkedUrl('voice.json tts.url', f.tts.url);
    // No key: a key from the environment is only ever sent to a URL from the environment, never to one a file names.
    return { ...fromEnv, tts: url ? { url, model: f.tts.model, voice: f.tts.voice } : undefined };
  } catch (e) {
    console.error(`[specboard] ignoring voice.json: ${e instanceof z.ZodError ? 'unexpected contents' : (e as Error).message}`);
    return fromEnv;
  }
}

/**
 * What board_open tells the agent about the voice, so it can offer Kokoro instead of the user having to know it exists.
 * - ready: a server voice is configured.
 * - offer: no server voice, Kokoro can be set up here, and the user has not said no (`specboard voice kokoro decline`).
 * - unfinished: setup started Kokoro but never got as far as writing voice.json (e.g. the shell running it timed out).
 * - declined / unsupported: say nothing.
 */
export type VoiceState = 'ready' | 'offer' | 'unfinished' | 'declined' | 'unsupported';
export function voiceState(cfg: VoiceConfig, dir: string, platform: NodeJS.Platform = process.platform): VoiceState {
  if (cfg.tts) return 'ready';
  let declined = false;
  try { declined = (JSON.parse(readFileSync(join(dir, 'voice.json'), 'utf8')) as { kokoro?: unknown }).kokoro === 'declined'; } catch { /* no file */ }
  if (declined) return 'declined';
  if (platform !== 'darwin' && platform !== 'linux') return 'unsupported';
  if (existsSync(join(dir, 'kokoro.pid')) || existsSync(join(dir, 'kokoro.json'))) return 'unfinished';
  return 'offer';
}

export const VOICE_HINTS: Partial<Record<VoiceState, string>> = {
  offer: 'The board is using the browser\'s built-in voice. specboard can set up Kokoro, a natural voice that runs on this machine: a one-time download of several hundred MB (Python packages and the model) that takes a few minutes. Ask the user once whether to install it. If they say yes, run `specboard voice kokoro setup --yes` with a shell timeout of at least 10 minutes (or in the background); if it stops early, run it again and it carries on. If they say no, run `specboard voice kokoro decline` so they are not asked again.',
  unfinished: 'Kokoro setup was started earlier but did not finish, so the board is still using the browser voice. Run `specboard voice kokoro setup --yes` again with a shell timeout of at least 10 minutes: it picks up where it stopped.',
};

/** Narration speed a page may ask for. Kokoro-FastAPI and OpenAI both accept 0.25 to 4. */
export const SPEED = { min: 0.25, max: 4 } as const;

const EXT: Record<string, string> = { 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'mp4', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav' };

export async function transcribe(cfg: VoiceConfig['stt'], audio: Buffer, contentType: string): Promise<string> {
  if (!cfg) throw new VoiceError(501, 'server speech-to-text is not configured (set SPECBOARD_STT_URL)');
  const mime = contentType.split(';')[0]!.trim().toLowerCase();
  const ext = EXT[mime];
  if (!ext) throw new VoiceError(415, `unsupported audio type '${mime}'`);
  const form = new FormData();
  form.set('file', new Blob([new Uint8Array(audio)], { type: mime }), `speech.${ext}`);
  form.set('model', cfg.model);
  form.set('response_format', 'json');
  if (cfg.language) form.set('language', cfg.language);
  const res = await upstream(cfg.url, { method: 'POST', body: form }, cfg.key);
  let data: { text?: unknown };
  try { data = JSON.parse(await readCapped(res, 1024 * 1024)) as { text?: unknown }; } catch (e) {
    if (e instanceof VoiceError) throw e;
    throw new VoiceError(502, 'speech-to-text upstream returned invalid JSON');
  }
  if (typeof data?.text !== 'string') throw new VoiceError(502, 'speech-to-text upstream returned no text');
  return data.text.trim();
}

/**
 * `speed` is passed to the server as the OpenAI audio API's `speed`, which Kokoro-FastAPI implements in the model itself
 * (natural pacing, same pitch). At 1 it is left out, so a server that does not know the field sees the same request as before.
 */
export async function synthesize(cfg: VoiceConfig['tts'], text: string, speed = 1): Promise<{ audio: Buffer; contentType: string }> {
  if (!cfg) throw new VoiceError(501, 'server text-to-speech is not configured (set SPECBOARD_TTS_URL)');
  if (!text || text.length > LIMITS.maxTtsChars) throw new VoiceError(400, `text must be 1-${LIMITS.maxTtsChars} characters`);
  if (!Number.isFinite(speed) || speed < SPEED.min || speed > SPEED.max) throw new VoiceError(400, `speed must be ${SPEED.min}-${SPEED.max}`);
  const res = await upstream(cfg.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: cfg.model, input: text, voice: cfg.voice, response_format: 'mp3', ...(speed !== 1 ? { speed } : {}) }),
  }, cfg.key);
  const contentType = res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? 'audio/mpeg';
  if (!contentType.startsWith('audio/')) throw new VoiceError(502, 'voice upstream returned a non-audio response');
  return { audio: await readCappedBuffer(res, LIMITS.maxAudioBytes), contentType };
}

export interface TtsAudio {
  audio: Buffer;
  contentType: string;
}

const DEFAULT_TTS_CACHE_BYTES = 32 * 1024 * 1024;

/** Bounded content-addressed LRU TTS cache with in-flight singleflight promise deduplication. */
export class TtsCache {
  private entries = new Map<string, TtsAudio>();
  readonly inflight = new Map<string, Promise<TtsAudio>>();
  private bytes = 0;

  constructor(private maxBytes = DEFAULT_TTS_CACHE_BYTES) {}

  key(cfg: NonNullable<VoiceConfig['tts']>, text: string, speed: number): string {
    return createHash('sha256').update(`${cfg.url}\0${cfg.model}\0${cfg.voice}\0${speed}\0${text}`).digest('hex');
  }

  get(k: string): TtsAudio | undefined {
    const hit = this.entries.get(k);
    if (!hit) return undefined;
    this.entries.delete(k);
    this.entries.set(k, hit);
    return hit;
  }

  set(k: string, val: TtsAudio): void {
    const size = val.audio.byteLength;
    if (size > this.maxBytes) return;
    const prev = this.entries.get(k);
    if (prev) { this.bytes -= prev.audio.byteLength; this.entries.delete(k); }
    while (this.bytes + size > this.maxBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value!;
      this.bytes -= this.entries.get(oldestKey)!.audio.byteLength;
      this.entries.delete(oldestKey);
    }
    this.entries.set(k, val);
    this.bytes += size;
  }

  get size(): number { return this.entries.size; }
  get byteSize(): number { return this.bytes; }
}

/** Synthesize speech with content-addressed caching + singleflight deduplication; errors are never cached. */
export async function synthesizeCached(
  cache: TtsCache,
  cfg: VoiceConfig['tts'],
  text: string,
  speed = 1,
): Promise<TtsAudio & { cached: boolean }> {
  if (!cfg) throw new VoiceError(501, 'server text-to-speech is not configured (set SPECBOARD_TTS_URL)');
  if (!text || text.length > LIMITS.maxTtsChars) throw new VoiceError(400, `text must be 1-${LIMITS.maxTtsChars} characters`);
  if (!Number.isFinite(speed) || speed < SPEED.min || speed > SPEED.max) throw new VoiceError(400, `speed must be ${SPEED.min}-${SPEED.max}`);
  const k = cache.key(cfg, text, speed);
  const hit = cache.get(k);
  if (hit) return { ...hit, cached: true };
  const pending = cache.inflight.get(k);
  if (pending) return { ...(await pending), cached: true };
  const p = synthesize(cfg, text, speed);
  cache.inflight.set(k, p);
  try {
    const res = await p;
    cache.set(k, res);
    return { ...res, cached: false };
  } finally {
    cache.inflight.delete(k);
  }
}

async function upstream(url: string, init: RequestInit, key?: string): Promise<Response> {
  const headers = new Headers(init.headers);
  if (key) headers.set('authorization', `Bearer ${key}`);
  let res: Response;
  try {
    res = await fetch(url, { ...init, headers, redirect: 'error', signal: AbortSignal.timeout(60_000) });
  } catch (e) {
    throw new VoiceError(502, `voice upstream unreachable: ${(e as Error).name}`);
  }
  // Never forward the upstream body: it can echo request details. Status only.
  if (!res.ok) throw new VoiceError(502, `voice upstream returned HTTP ${res.status}`);
  return res;
}

async function readCappedBuffer(res: Response, max: number): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > max) throw new VoiceError(502, 'voice upstream response too large');
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel(); throw new VoiceError(502, 'voice upstream response too large'); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

async function readCapped(res: Response, max: number): Promise<string> {
  return (await readCappedBuffer(res, max)).toString('utf8');
}
