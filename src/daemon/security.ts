// Local-only access control: token auth, scoped HttpOnly Host-UI cookies with per-session CSRF tokens,
// Host/Origin allow-listing, PNG magic validation, and per-key token-bucket rate limiting.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const HOST_SESSION_COOKIE = 'sb_host_sid';
export const HOST_CSRF_HEADER = 'x-specboard-csrf';
const HOST_SESSION_TTL_MS = 4 * 60 * 60 * 1000;
const MAX_HOST_SESSIONS = 32;

function readToken(f: string): string | undefined {
  try {
    const t = (JSON.parse(readFileSync(f, 'utf8')) as { token?: string }).token;
    if (typeof t === 'string' && t.length >= 32) return t;
  } catch { /* missing or partial */ }
  return undefined;
}

/**
 * Persistent random token at <dataDir>/auth.json. Never returned to agents, browsers, or logged.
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

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

export interface HostSessionRecord {
  sid: string;
  csrfToken: string;
}

/**
 * Scoped Host-UI session store. Browser tabs trade their single-use launch code for a session ID stored
 * strictly in an HttpOnly SameSite=Strict session cookie plus an opaque per-session CSRF token —
 * NEVER receiving the master auth.json token, and NEVER permitted to invoke /api/tools/* or /api/launch.
 */
export class HostSessionStore {
  private sessions = new Map<string, { exp: number; csrfToken: string }>();

  mint(): HostSessionRecord {
    const now = Date.now();
    for (const [k, s] of this.sessions) if (s.exp < now) this.sessions.delete(k);
    if (this.sessions.size >= MAX_HOST_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
    const sid = randomBytes(24).toString('base64url');
    const csrfToken = randomBytes(24).toString('base64url');
    this.sessions.set(sid, { exp: now + HOST_SESSION_TTL_MS, csrfToken });
    return { sid, csrfToken };
  }

  verify(cookieHeader: string | undefined): HostSessionRecord | null {
    const sid = parseCookies(cookieHeader)[HOST_SESSION_COOKIE];
    if (!sid) return null;
    const rec = this.sessions.get(sid);
    if (!rec) return null;
    const now = Date.now();
    if (rec.exp < now) {
      this.sessions.delete(sid);
      return null;
    }
    // Sliding TTL refresh
    rec.exp = now + HOST_SESSION_TTL_MS;
    return { sid, csrfToken: rec.csrfToken };
  }

  valid(cookieHeader: string | undefined): boolean {
    return this.verify(cookieHeader) !== null;
  }

  csrfValid(cookieHeader: string | undefined, csrfHeader: string | undefined): boolean {
    const rec = this.verify(cookieHeader);
    return !!rec && tokenOk(csrfHeader, rec.csrfToken);
  }

  revoke(cookieHeader: string | undefined): boolean {
    const sid = parseCookies(cookieHeader)[HOST_SESSION_COOKIE];
    if (!sid) return false;
    return this.sessions.delete(sid);
  }

  /** Session cookie (no Max-Age): expires when browser closes, sliding 4 h server-side TTL. */
  cookieHeader(sid: string): string {
    return `${HOST_SESSION_COOKIE}=${sid}; HttpOnly; SameSite=Strict; Path=/`;
  }

  clearCookieHeader(): string {
    return `${HOST_SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
  }
}

/** Simple in-memory per-key token bucket rate limiter. */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();

  constructor(private capacity: number, private refillPerSec: number, private maxKeys = 512) {}

  private touch(key: string): { tokens: number; at: number } {
    const now = Date.now();
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxKeys) this.buckets.delete(this.buckets.keys().next().value!);
      b = { tokens: this.capacity, at: now };
      this.buckets.set(key, b);
    }
    b.tokens = Math.min(this.capacity, b.tokens + ((now - b.at) / 1000) * this.refillPerSec);
    b.at = now;
    return b;
  }

  /** Check and immediately charge one token (standard rate limiting). */
  allow(key: string): boolean {
    const b = this.touch(key);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  /** Check whether this key is currently exhausted without charging a token (for failed-attempt-only limiting). */
  isLimited(key: string): boolean {
    return this.touch(key).tokens < 1;
  }

  /** Charge one token (e.g., on an invalid launch code or invite token). */
  charge(key: string): void {
    const b = this.touch(key);
    b.tokens = Math.max(0, b.tokens - 1);
  }
}

/** Verify 8-byte PNG file signature (`89 50 4E 47 0D 0A 1A 0A`). */
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export function isPngBuffer(buf: Buffer): boolean {
  return buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC);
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

/** Strict same-origin check requiring an explicit browser Origin header matching our server. */
export function hasSameOrigin(origin: string | undefined, port: number, extra?: string): boolean {
  if (!origin) return false;
  if (extra && origin === extra) return true;
  return [...allowedHosts(port)].some((h) => origin === `http://${h}`);
}
