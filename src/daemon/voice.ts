// Speech-to-text and text-to-speech proxies to OpenAI-compatible endpoints.
// Upstream URLs and keys come ONLY from the daemon's environment: the browser never supplies or sees them.
import { LIMITS } from '../shared/protocol.js';

export interface VoiceConfig {
  stt?: { url: string; key?: string; model: string; language?: string };
  tts?: { url: string; key?: string; model: string; voice: string };
}

export class VoiceError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function checkedUrl(name: string, raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const u = new URL(raw); // throws on garbage: fail at startup, not at first request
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
    stt: stt ? { url: stt, key: env.SPECBOARD_STT_KEY, model: env.SPECBOARD_STT_MODEL ?? 'whisper-1', language: env.SPECBOARD_STT_LANGUAGE } : undefined,
    tts: tts ? { url: tts, key: env.SPECBOARD_TTS_KEY, model: env.SPECBOARD_TTS_MODEL ?? 'tts-1', voice: env.SPECBOARD_TTS_VOICE ?? 'alloy' } : undefined,
  };
}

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
  const data = JSON.parse(await readCapped(res, 1024 * 1024)) as { text?: unknown };
  if (typeof data.text !== 'string') throw new VoiceError(502, 'speech-to-text upstream returned no text');
  return data.text.trim();
}

export async function synthesize(cfg: VoiceConfig['tts'], text: string): Promise<{ audio: Buffer; contentType: string }> {
  if (!cfg) throw new VoiceError(501, 'server text-to-speech is not configured (set SPECBOARD_TTS_URL)');
  if (!text || text.length > LIMITS.maxTtsChars) throw new VoiceError(400, `text must be 1-${LIMITS.maxTtsChars} characters`);
  const res = await upstream(cfg.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: cfg.model, input: text, voice: cfg.voice, response_format: 'mp3' }),
  }, cfg.key);
  const audio = await readCappedBuffer(res, LIMITS.maxAudioBytes);
  return { audio, contentType: res.headers.get('content-type')?.split(';')[0] ?? 'audio/mpeg' };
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
