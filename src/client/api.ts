// Thin client used by the MCP server and the CLI: find (or start) the daemon and forward tool calls.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, existsSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION, dataDir, port as defaultPort } from '../daemon/config.js';
import { healthProof, loadToken, tokenOk } from '../daemon/security.js';

export interface Remote { base: string; port: number; token: string }
export interface Health { pid: number; version: string }

/**
 * Is the process on `base` really OUR daemon? It must answer a fresh nonce with a proof only the token holder can
 * compute. The token is never sent anywhere before this passes, so a look-alike on the port cannot harvest it.
 */
export async function verifiedHealth(base: string, token: string): Promise<Health | null> {
  const nonce = randomBytes(16).toString('hex');
  try {
    const r = await fetch(`${base}/api/health?nonce=${nonce}`, { signal: AbortSignal.timeout(1000) });
    const j = (await r.json()) as { name?: string; version?: string; pid?: number; proof?: string };
    if (!r.ok || j.name !== 'specboard' || typeof j.proof !== 'string' || !tokenOk(j.proof, healthProof(token, nonce))) return null;
    return { pid: Number(j.pid), version: String(j.version) };
  } catch { return null; }
}

export function knownPort(dir: string): number {
  try {
    const info = JSON.parse(readFileSync(join(dir, 'daemon.json'), 'utf8')) as { port?: number };
    if (Number.isInteger(info.port)) return info.port!;
  } catch { /* fall through */ }
  return defaultPort();
}

let cached: Remote | undefined;

/** Return a handle to the running daemon, starting it in the background if needed. */
export async function ensureDaemon(): Promise<Remote> {
  const dir = dataDir();
  const token = loadToken(dir);
  let port = knownPort(dir);
  let base = `http://127.0.0.1:${port}`;
  const running = await verifiedHealth(base, token);
  if (running && running.version === VERSION) return (cached = { base, port, token });
  if (running) { // an older (or newer) specboard's daemon, e.g. left running across a plugin upgrade: replace it on the same port
    try { process.kill(running.pid, 'SIGTERM'); } catch { /* already gone */ }
    for (let i = 0; i < 50 && (await verifiedHealth(base, token)); i++) await new Promise((r) => setTimeout(r, 100));
    if (await verifiedHealth(base, token)) throw new Error(`a specboard ${running.version} daemon is running and did not stop; stop it with: specboard daemon stop`);
    process.env.SPECBOARD_PORT ??= String(port);
  }

  const here = dirname(fileURLToPath(import.meta.url));
  const main = join(here, '..', 'daemon', `main${extname(fileURLToPath(import.meta.url))}`);
  if (!existsSync(main)) throw new Error(`daemon entry not found at ${main}; run: npm run build`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const logFile = join(dir, 'daemon.log');
  const log = openSync(logFile, 'a', 0o600);
  try { chmodSync(logFile, 0o600); } catch { /* not ours to change */ }
  const child = spawn(process.execPath, [...process.execArgv, main], { detached: true, stdio: ['ignore', log, log], env: process.env });
  child.unref();
  closeSync(log);

  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 100));
    port = knownPort(dir);
    base = `http://127.0.0.1:${port}`;
    if (await verifiedHealth(base, token)) return (cached = { base, port, token });
  }
  throw new Error('could not start the specboard daemon (see daemon.log in the specboard data directory)');
}

export class ToolCallError extends Error {}

const refused = (e: unknown) => (e as { cause?: { code?: string } })?.cause?.code === 'ECONNREFUSED';

export interface CallOptions { signal?: AbortSignal; /** false: do not consume the user's pending events (for helpers that discard them) */ events?: boolean }

async function request(
  r: Remote,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body: unknown,
  opts: CallOptions,
): Promise<Response> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${r.token}`,
    ...(opts.events === false ? { 'x-specboard-events': 'none' } : {}),
  };
  const init: RequestInit = { method, headers, signal: opts.signal };
  if (method === 'POST' || body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body ?? {});
  }
  return fetch(`${r.base}${path}`, init);
}

/** Send an authenticated JSON request to the daemon, reusing the verified connection and reconnecting once if the daemon went away. */
async function sendMethod(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body: unknown,
  opts: CallOptions,
): Promise<Record<string, any>> {
  let res: Response;
  try {
    res = await request(cached ?? (await ensureDaemon()), method, path, body, opts);
  } catch (e) {
    if (!refused(e)) throw e; // only a refused connection is safe to retry: the request never reached a daemon
    cached = undefined;
    res = await request(await ensureDaemon(), method, path, body, opts);
  }
  const json = (await res.json()) as Record<string, any>;
  if (!res.ok || json.ok === false) throw new ToolCallError(json.error ?? `HTTP ${res.status}`);
  return json;
}

/** POST to the daemon, reusing the verified connection and reconnecting once if the daemon went away. */
async function send(path: string, body: unknown, opts: CallOptions): Promise<Record<string, any>> {
  return sendMethod('POST', path, body, opts);
}

/** Call a room management endpoint on the local daemon (Bearer token authenticated, never exposed as an LLM tool). */
export async function roomRequest(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<Record<string, any>> {
  return sendMethod(method, path, body, {});
}

export const callRemote = (name: string, args: unknown, opts: CallOptions = {}) => send(`/api/tools/${name}`, args, opts);

/** A board URL carrying a single-use launch code (60 s). Printing it is safe in a way that printing the token is not. */
export async function launchUrl(boardUrl: string): Promise<string> {
  const { code } = await send('/api/launch', {}, {});
  return `${boardUrl}#c=${code}`;
}
