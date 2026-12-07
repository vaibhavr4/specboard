import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs shipped with the plugin
import { ensureApp } from '../plugin/app.mjs';
import { VERSION } from '../src/daemon/config.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'sb-launch-'));
let server: Server, base: string, tgz: Buffer, sha: string, hits = 0;

beforeAll(async () => {
  const src = tmp();
  mkdirSync(join(src, 'dist', 'cli'), { recursive: true });
  writeFileSync(join(src, 'dist', 'cli', 'index.js'), 'export {}');
  const file = join(tmp(), 'app.tgz');
  execFileSync('tar', ['-czf', file, '-C', src, '.']);
  tgz = readFileSync(file);
  sha = createHash('sha256').update(tgz).digest('hex');
  server = createServer((_req, res) => { hits++; res.end(tgz); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as any).port}/app.tgz`;
});
afterAll(() => server.close());

describe('plugin launcher', () => {
  const quiet = () => {};
  it('installs a download whose sha256 matches, once', async () => {
    const home = tmp();
    hits = 0;
    const dir = await ensureApp({ version: '1.2.3', url: base, sha256: sha }, home, quiet);
    expect(existsSync(join(dir, 'dist', 'cli', 'index.js'))).toBe(true);
    expect(existsSync(join(dir, 'app.tgz'))).toBe(false);
    await ensureApp({ version: '1.2.3', url: base, sha256: sha }, home, quiet);
    expect(hits).toBe(1); // the second run starts from disk
  });
  it('refuses a download that does not match the pinned sha256, and installs nothing', async () => {
    const home = tmp();
    await expect(ensureApp({ version: '1.2.3', url: base, sha256: 'a'.repeat(64) }, home, quiet)).rejects.toThrow(/refusing the download/);
    expect(existsSync(join(home, 'app', '1.2.3'))).toBe(false);
  });
  it('refuses a malformed release.json before downloading anything', async () => {
    hits = 0;
    await expect(ensureApp({ version: '../../etc', url: base, sha256: sha }, tmp(), quiet)).rejects.toThrow(/malformed/);
    await expect(ensureApp({ version: '..', url: base, sha256: sha }, tmp(), quiet)).rejects.toThrow(/malformed/);
    await expect(ensureApp({ version: '1.0.0', url: base, sha256: 'nope' }, tmp(), quiet)).rejects.toThrow(/malformed/);
    expect(hits).toBe(0);
  });
  it('recovers from a half-finished install, reuses a verified download, and removes older versions', async () => {
    const home = tmp();
    mkdirSync(join(home, 'app', '1.2.3', 'dist'), { recursive: true }); // unpacked partway, never verified
    mkdirSync(join(home, 'app', '1.0.0'), { recursive: true });
    writeFileSync(join(home, 'app', '.1.2.3.tgz'), tgz); // a download that finished before the run was cut short
    hits = 0;
    const dir = await ensureApp({ version: '1.2.3', url: base, sha256: sha }, home, quiet);
    expect(existsSync(join(dir, 'dist', 'cli', 'index.js'))).toBe(true);
    expect(hits).toBe(0);
    expect(existsSync(join(home, 'app', '1.0.0'))).toBe(false);
  });
  it('the committed release.json is well formed and matches the plugin version', () => {
    const rel = JSON.parse(readFileSync('plugin/release.json', 'utf8'));
    const plugin = JSON.parse(readFileSync('plugin/.claude-plugin/plugin.json', 'utf8'));
    expect(rel.version).toBe(plugin.version);
    expect(VERSION).toBe(plugin.version); // what the daemon reports
    expect(JSON.parse(readFileSync('package.json', 'utf8')).version).toBe(plugin.version);
    expect(rel.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(rel.url).toBe(`https://github.com/vaibhavr4/specboard/releases/download/v${rel.version}/specboard-app-${rel.version}.tgz`);
  });
});
