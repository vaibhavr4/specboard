// The daemon: ONE long-lived process per user. Holds boards, serves the page, speaks WS to it,
// and exposes the tool API that the MCP server / CLI / curl all use. Binds to 127.0.0.1 only.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { LIMITS, type UserEvent } from '../shared/protocol.js';
import { TOOL_NAMES } from '../shared/tools.js';
import { VERSION } from './config.js';
import { EventQueue } from './events.js';
import { Hub } from './hub.js';
import { NONCE, bearer, healthProof, hostAllowed, originAllowed, tokenOk } from './security.js';
import { BoardStore } from './store.js';
import { ToolError, callTool, type Ctx } from './tools.js';
import { VoiceError, synthesize, transcribe, voiceState, type VoiceConfig } from './voice.js';

export interface DaemonOptions {
  dataDir: string;
  port: number;
  token: string;
  voice: VoiceConfig;
  webRoot: string;
  webhook?: { url: string; token?: string };
  /** Extra allowed browser Origin, for the Vite dev server only. */
  devOrigin?: string;
  /** Override for tests; default opens the system browser. */
  openBrowser?: (url: string) => void;
  /** Override for tests; default is this machine's. Decides whether Kokoro setup is offered. */
  platform?: NodeJS.Platform;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.woff': 'font/woff',
  '.ttf': 'font/ttf', '.map': 'application/json', '.wasm': 'application/wasm', '.ico': 'image/x-icon',
};

export interface Daemon { server: Server; port: number; store: BoardStore; events: EventQueue; hub: Hub; close(): Promise<void> }

export async function startDaemon(opts: DaemonOptions): Promise<Daemon> {
  const store = new BoardStore(opts.dataDir);
  const events = new EventQueue();
  const pushEvent = (board: string, ev: UserEvent) => {
    events.push(board, ev);
    if (opts.webhook) void notify(opts.webhook, board, ev);
  };
  const hub = new Hub(store, pushEvent);

  let actualPort = opts.port;
  const pageUrl = (board: string) => `http://127.0.0.1:${actualPort}/b/${board}`;
  // Single-use, short-lived codes let the page trade for the access token itself, so the token never appears in a
  // URL, process arguments, browser history or an agent's context.
  const launchCodes = new Map<string, number>();
  const mintLaunchCode = (): string => {
    const now = Date.now();
    for (const [c, exp] of launchCodes) if (exp < now) launchCodes.delete(c);
    if (launchCodes.size >= 20) launchCodes.delete(launchCodes.keys().next().value!);
    const code = randomBytes(24).toString('base64url');
    launchCodes.set(code, now + 60_000);
    return code;
  };
  const redeemLaunchCode = (code: unknown): boolean => {
    if (typeof code !== 'string') return false;
    const exp = launchCodes.get(code);
    launchCodes.delete(code);
    return exp !== undefined && exp >= Date.now();
  };

  const ctx: Ctx = {
    store, events, hub,
    url: pageUrl,
    voice: () => voiceState(opts.voice, opts.dataDir, opts.platform),
    openBrowser: (board) => {
      const url = `${pageUrl(board)}#c=${mintLaunchCode()}`;
      if (opts.openBrowser) { opts.openBrowser(url); return true; }
      return launchBrowser(url);
    },
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (e instanceof BodyError && !res.headersSent) return json(res, e.status, { ok: false, error: e.message });
      console.error('[specboard] unhandled request error:', (e as Error).name);
      if (!res.headersSent) json(res, 500, { ok: false, error: 'internal error' });
      else res.end();
    });
  });

  const authed = (req: IncomingMessage, url: URL) => tokenOk(bearer(req.headers.authorization) ?? url.searchParams.get('token'), opts.token);

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!hostAllowed(req.headers.host, actualPort)) return json(res, 403, { ok: false, error: 'forbidden host' });
    if (!originAllowed(req.headers.origin, actualPort, opts.devOrigin)) return json(res, 403, { ok: false, error: 'forbidden origin' });
    const url = parseUrl(req.url);
    if (!url) return json(res, 400, { ok: false, error: 'bad request' });
    const path = url.pathname;

    if (path === '/api/health') {
      // With a nonce, also prove we hold the token, so clients never hand it to a look-alike on this port.
      const nonce = url.searchParams.get('nonce') ?? '';
      return json(res, 200, { ok: true, name: 'specboard', version: VERSION, pid: process.pid, ...(NONCE.test(nonce) ? { proof: healthProof(opts.token, nonce) } : {}) });
    }
    if (path === '/api/session' && req.method === 'POST') {
      // The page trades its single-use launch code (from the URL fragment) for the token.
      const body = (await readJson(req, 1024)) as { code?: unknown };
      return redeemLaunchCode(body?.code) ? json(res, 200, { ok: true, token: opts.token }) : json(res, 401, { ok: false, error: 'invalid or expired launch code' });
    }
    if (path.startsWith('/api/')) {
      // Tokens are accepted in the Authorization header only on HTTP (query tokens are for WebSocket upgrades).
      if (!tokenOk(bearer(req.headers.authorization), opts.token)) return json(res, 401, { ok: false, error: 'unauthorized' });
      return api(req, res, url);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { ok: false, error: 'method not allowed' });
    return serveStatic(res, path);
  }

  async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (method === 'POST' && path.startsWith('/api/tools/')) {
      const name = path.slice('/api/tools/'.length);
      if (!TOOL_NAMES.includes(name)) return json(res, 404, { ok: false, error: `unknown tool '${name}'` });
      const args = await readJson(req, 1024 * 1024);
      const ac = new AbortController();
      res.on('close', () => ac.abort());
      try {
        return json(res, 200, { ok: true, ...(await callTool(ctx, name, args, ac.signal, { attachEvents: req.headers['x-specboard-events'] !== 'none' })) });
      } catch (e) {
        if (e instanceof ToolError) return json(res, 400, { ok: false, error: e.message });
        throw e;
      }
    }
    if (method === 'POST' && path === '/api/launch') {
      return json(res, 200, { ok: true, code: mintLaunchCode(), expires_in: 60 });
    }
    if (method === 'GET' && path === '/api/config') {
      return json(res, 200, { ok: true, version: VERSION, voice: { stt: !!opts.voice.stt, tts: !!opts.voice.tts } });
    }
    if (method === 'POST' && path === '/api/stt') {
      try {
        const audio = await readBody(req, LIMITS.maxAudioBytes);
        const text = await transcribe(opts.voice.stt, audio, req.headers['content-type'] ?? '');
        return json(res, 200, { ok: true, text });
      } catch (e) { return voiceError(res, e); }
    }
    if (method === 'POST' && path === '/api/tts') {
      try {
        const body = (await readJson(req, 16 * 1024)) as { text?: unknown; speed?: unknown };
        if (typeof body.text !== 'string') throw new VoiceError(400, 'text is required');
        if (body.speed !== undefined && typeof body.speed !== 'number') throw new VoiceError(400, 'speed must be a number');
        const { audio, contentType } = await synthesize(opts.voice.tts, body.text, body.speed ?? 1);
        res.writeHead(200, { 'content-type': contentType, 'content-length': audio.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        return void res.end(audio);
      } catch (e) { return voiceError(res, e); }
    }
    const s = /^\/api\/snapshots\/([0-9a-f-]{36})$/.exec(path);
    if (method === 'POST' && s) {
      const png = await readBody(req, 8 * 1024 * 1024);
      return json(res, hub.resolveSnapshot(s[1]!, png) ? 200 : 404, { ok: true });
    }
    return json(res, 404, { ok: false, error: 'not found' });
  }

  function serveStatic(res: ServerResponse, path: string): void {
    const root = resolve(opts.webRoot);
    if (!existsSync(join(root, 'index.html'))) {
      return void text(res, 503, 'The web UI is not built. Run: npm run build:web');
    }
    const spa = path === '/' || path.startsWith('/b/');
    let rel = 'index.html';
    if (!spa) {
      try { rel = normalize(decodeURIComponent(path)).replace(/^([/\\])+/, ''); } catch { return void text(res, 400, 'bad request'); }
    }
    const file = resolve(root, rel);
    if (!file.startsWith(`${root}/`) || !existsSync(file) || !statSync(file).isFile()) return void text(res, 404, 'not found');
    const type = MIME[extname(file).toLowerCase()] ?? 'application/octet-stream';
    const isHtml = type.startsWith('text/html');
    const headers: Record<string, string> = {
      'content-type': type,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'cache-control': isHtml ? 'no-store' : 'public, max-age=3600',
    };
    if (isHtml) { // every HTML response, however it was reached (/, /b/x, /index.html, case variants)
      headers['content-security-policy'] = [
        "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:", "font-src 'self' data:", "media-src 'self' blob:",
        `connect-src 'self' ws://127.0.0.1:${actualPort} ws://localhost:${actualPort}`,
        "worker-src 'self' blob:", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'",
      ].join('; ');
    }
    res.writeHead(200, headers);
    res.end(readFileSync(file));
  }

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => { /* client vanished mid-handshake */ });
    const url = parseUrl(req.url);
    const ok = !!url && url.pathname === '/ws' && hostAllowed(req.headers.host, actualPort)
      && originAllowed(req.headers.origin, actualPort, opts.devOrigin) && authed(req, url);
    if (!ok || !url) { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
    hub.upgrade(req, socket, head, url.searchParams.get('board') ?? 'main');
  });

  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(opts.port, '127.0.0.1', () => { server.off('error', fail); ok(); });
  });
  const addr = server.address();
  actualPort = typeof addr === 'object' && addr ? addr.port : opts.port;

  return {
    server, port: actualPort, store, events, hub,
    close: async () => {
      store.flush();
      hub.close();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

/** Parse a request target without ever throwing. Always origin-form ("/..."); never lets the target pick the host. */
function parseUrl(raw: string | undefined): URL | null {
  if (!raw || raw[0] !== '/') return null;
  try { return new URL(`http://127.0.0.1${raw}`); } catch { return null; }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(data);
}
function text(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(body);
}
function voiceError(res: ServerResponse, e: unknown): void {
  if (e instanceof VoiceError) return json(res, e.status, { ok: false, error: e.message });
  if (e instanceof BodyError) return json(res, e.status, { ok: false, error: e.message });
  console.error('[specboard] voice error:', (e as Error).name);
  json(res, 502, { ok: false, error: 'voice request failed' });
}

class BodyError extends Error { constructor(public status: number, m: string) { super(m); } }

async function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > max) throw new BodyError(413, 'request body too large');
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    total += (c as Buffer).length;
    if (total > max) throw new BodyError(413, 'request body too large');
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}
async function readJson(req: IncomingMessage, max: number): Promise<unknown> {
  const buf = await readBody(req, max);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { throw new BodyError(400, 'invalid JSON'); }
}

function launchBrowser(url: string): boolean {
  const [cmd, args]: [string, string[]] | [null, never[]] =
    process.platform === 'darwin' ? ['open', [url]]
      : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
        : process.platform === 'linux' ? ['xdg-open', [url]] : [null, []];
  if (!cmd) return false;
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => { /* no browser available */ });
    child.unref();
    return true;
  } catch { return false; }
}

async function notify(w: { url: string; token?: string }, board: string, event: UserEvent): Promise<void> {
  try {
    await fetch(w.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(w.token ? { authorization: `Bearer ${w.token}` } : {}) },
      body: JSON.stringify({ source: 'specboard', board, event, ts: Date.now() }),
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
  } catch (e) {
    console.error(`[specboard] webhook failed: ${(e as Error).name}`);
  }
}
