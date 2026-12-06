// Local-only access control: token auth + Host/Origin allow-listing (blocks DNS rebinding and drive-by web pages).
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Persistent random token at <dataDir>/auth.json (mode 0600). Never returned to agents or logged. */
export function loadToken(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const f = join(dataDir, 'auth.json');
  if (existsSync(f)) {
    try {
      const t = (JSON.parse(readFileSync(f, 'utf8')) as { token?: string }).token;
      if (typeof t === 'string' && t.length >= 32) return t;
    } catch { /* regenerate below */ }
  }
  const token = randomBytes(32).toString('base64url');
  writeFileSync(f, JSON.stringify({ token }), { mode: 0o600 });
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
