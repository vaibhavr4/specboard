// Thin client used by the MCP server and the CLI: find (or start) the daemon and forward tool calls.
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, existsSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDir, port as defaultPort } from '../daemon/config.js';
import { loadToken } from '../daemon/security.js';

export interface Remote { base: string; port: number; token: string }

async function healthy(base: string): Promise<boolean> {
  try {
    const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) });
    const j = (await r.json()) as { name?: string };
    return r.ok && j.name === 'specboard';
  } catch { return false; }
}

function knownPort(dir: string): number {
  try {
    const info = JSON.parse(readFileSync(join(dir, 'daemon.json'), 'utf8')) as { port?: number };
    if (Number.isInteger(info.port)) return info.port!;
  } catch { /* fall through */ }
  return defaultPort();
}

/** Return a handle to the running daemon, starting it in the background if needed. */
export async function ensureDaemon(): Promise<Remote> {
  const dir = dataDir();
  const token = loadToken(dir);
  let port = knownPort(dir);
  let base = `http://127.0.0.1:${port}`;
  if (await healthy(base)) return { base, port, token };

  const here = dirname(fileURLToPath(import.meta.url));
  const main = join(here, '..', 'daemon', `main${extname(fileURLToPath(import.meta.url))}`);
  if (!existsSync(main)) throw new Error(`daemon entry not found at ${main}; run: npm run build`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const log = openSync(join(dir, 'daemon.log'), 'a', 0o600);
  const child = spawn(process.execPath, [...process.execArgv, main], { detached: true, stdio: ['ignore', log, log], env: process.env });
  child.unref();
  closeSync(log);

  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 100));
    port = knownPort(dir);
    base = `http://127.0.0.1:${port}`;
    if (await healthy(base)) return { base, port, token };
  }
  throw new Error(`could not start the specboard daemon (see ${join(dir, 'daemon.log')})`);
}

export class ToolCallError extends Error {}

export async function callRemote(name: string, args: unknown, signal?: AbortSignal): Promise<Record<string, any>> {
  const r = await ensureDaemon();
  const res = await fetch(`${r.base}/api/tools/${name}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${r.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(args ?? {}),
    signal,
  });
  const body = (await res.json()) as Record<string, any>;
  if (!res.ok || body.ok === false) throw new ToolCallError(body.error ?? `HTTP ${res.status}`);
  return body;
}
