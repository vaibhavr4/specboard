// Local-only access control: token auth + Host/Origin allow-listing (blocks DNS rebinding and drive-by web pages).
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function readToken(f: string): string | undefined {
  try {
    const t = (JSON.parse(readFileSync(f, 'utf8')) as { token?: string }).token;
    if (typeof t === 'string' && t.length >= 32) return t;
  } catch { /* missing or partial */ }
  return undefined;
}

/**
 * Persistent random token at <dataDir>/auth.json. Never returned to agents or logged.
 * Permissions are enforced on every start, not just on creation, and creation is exclusive so two
 * first-run processes cannot overwrite each other's token.
 */
export function loadToken(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);
  const f = join(dataDir, 'auth.json');
  if (existsSync(f)) {
    chmodSync(f, 0o600);
    const t = readToken(f);
    if (t) return t;
  }
  const token = randomBytes(32).toString('base64url');
  try {
    writeFileSync(f, JSON.stringify({ token }), { mode: 0o600, flag: existsSync(f) ? 'w' : 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    const t = readToken(f); // lost the race: use the winner's token
    if (t) return t;
    throw e;
  }
  chmodSync(f, 0o600);
  return token;
}

export function tokenOk(provided: string | undefined | null, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function bearer(header: string | undefined): string | undefined {
  const m = /^Bearer (\S+)$/.exec(header ?? '');
  return m?.[1];
}

/**
 * Proof that a process on our port really holds the token. Clients send a random nonce to /api/health and
 * verify this before ever sending the token, so a squatter on the port cannot harvest it.
 */
export const NONCE = /^[0-9a-f]{16,64}$/;
export function healthProof(token: string, nonce: string): string {
  return createHmac('sha256', token).update(`specboard-health:${nonce}`).digest('hex');
}

/** Validate a secret taken from the environment (API key, webhook token) without ever echoing it. */
export function cleanSecret(name: string, value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (value.length > 512 || /[^\x21-\x7e]/.test(value)) throw new Error(`${name} must be printable ASCII without spaces (max 512 chars)`);
  return value;
}

export function allowedHosts(port: number): Set<string> {
  return new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
}

export function hostAllowed(host: string | undefined, port: number): boolean {
  return !!host && allowedHosts(port).has(host.toLowerCase());
}

/** Requests without an Origin (curl, MCP, CLI) pass; browser requests must come from our own page. */
export function originAllowed(origin: string | undefined, port: number, extra?: string): boolean {
  if (origin === undefined) return true;
  if (extra && origin === extra) return true;
  return [...allowedHosts(port)].some((h) => origin === `http://${h}`);
}
