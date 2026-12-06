import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bearer, hostAllowed, loadToken, originAllowed, tokenOk } from '../src/daemon/security.js';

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
});
