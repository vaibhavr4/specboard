import { chmodSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NONCE, bearer, cleanSecret, healthProof, hostAllowed, loadToken, originAllowed, tokenOk } from '../src/daemon/security.js';

describe('security helpers', () => {
  it('creates a 0600 token once and reuses it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-'));
    const t = loadToken(dir);
    expect(t.length).toBeGreaterThanOrEqual(32);
    expect(loadToken(dir)).toBe(t);
    expect(statSync(join(dir, 'auth.json')).mode & 0o777).toBe(0o600);
  });
  it('compares tokens safely', () => {
    expect(tokenOk('abc', 'abc')).toBe(true);
    expect(tokenOk('abd', 'abc')).toBe(false);
    expect(tokenOk('abcd', 'abc')).toBe(false);
    expect(tokenOk(undefined, 'abc')).toBe(false);
  });
  it('parses bearer headers strictly', () => {
    expect(bearer('Bearer xyz')).toBe('xyz');
    expect(bearer('bearer xyz')).toBeUndefined();
    expect(bearer(undefined)).toBeUndefined();
  });
  it('allows only loopback hosts on our port (DNS-rebinding defence)', () => {
    expect(hostAllowed('127.0.0.1:4777', 4777)).toBe(true);
    expect(hostAllowed('localhost:4777', 4777)).toBe(true);
    expect(hostAllowed('evil.example:4777', 4777)).toBe(false);
    expect(hostAllowed('127.0.0.1:9999', 4777)).toBe(false);
    expect(hostAllowed(undefined, 4777)).toBe(false);
  });
  it('allows no-Origin clients and our own origin only', () => {
    expect(originAllowed(undefined, 4777)).toBe(true);
    expect(originAllowed('http://127.0.0.1:4777', 4777)).toBe(true);
    expect(originAllowed('https://evil.example', 4777)).toBe(false);
    expect(originAllowed('http://localhost:5173', 4777)).toBe(false);
    expect(originAllowed('http://localhost:5173', 4777, 'http://localhost:5173')).toBe(true);
  });
  it('tightens permissions on a pre-existing data dir and token file, keeping the token', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-perm-'));
    const sub = join(dir, 'data');
    mkdirSync(sub, { mode: 0o755 });
    const token = 'a'.repeat(43);
    writeFileSync(join(sub, 'auth.json'), JSON.stringify({ token }), { mode: 0o644 });
    chmodSync(join(sub, 'auth.json'), 0o644);
    expect(loadToken(sub)).toBe(token);
    expect(statSync(sub).mode & 0o777).toBe(0o700);
    expect(statSync(join(sub, 'auth.json')).mode & 0o777).toBe(0o600);
  });
  it('regenerates a truncated token file rather than trusting it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-trunc-'));
    writeFileSync(join(dir, 'auth.json'), '{"tok');
    const t = loadToken(dir);
    expect(t.length).toBeGreaterThanOrEqual(32);
    expect(loadToken(dir)).toBe(t);
  });
  it('proves token possession without revealing it, bound to the nonce', () => {
    const a = healthProof('secret-token-secret-token-secret-token', 'ab'.repeat(8));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toContain('secret');
    expect(healthProof('secret-token-secret-token-secret-token', 'cd'.repeat(8))).not.toBe(a);
    expect(healthProof('other-token-other-token-other-token-xx', 'ab'.repeat(8))).not.toBe(a);
    expect(NONCE.test('ab'.repeat(8))).toBe(true);
    expect(NONCE.test('not hex!')).toBe(false);
  });
  it('rejects environment secrets that could break headers, without echoing them', () => {
    expect(cleanSecret('K', undefined)).toBeUndefined();
    expect(cleanSecret('K', 'sk-abc_123.DEF')).toBe('sk-abc_123.DEF');
    for (const bad of ['has space', 'new\nline', 'tab\t', 'x'.repeat(513), 'ünicode']) {
      expect(() => cleanSecret('K', bad)).toThrow(/^K must be printable ASCII/);
      try { cleanSecret('K', bad); } catch (e) { expect((e as Error).message).not.toContain(bad); }
    }
  });
});
