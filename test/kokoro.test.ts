import { spawn, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { creditAndStar, declineKokoro, ensureClone, KOKORO, kokoroPaths, probe, realDeps, setupKokoro, smokeTest, startKokoro, stopKokoro, writeVoiceFile, type Deps } from '../src/cli/kokoro.js';
import { loadVoice, voiceState } from '../src/daemon/voice.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'sb-kokoro-'));
const listen = (handler: (path: string) => { status?: number; type?: string; body: string | Buffer }) =>
  new Promise<{ server: Server; port: number }>((resolve) => {
    const server = createServer((req, res) => {
      const r = handler(req.url ?? '');
      res.writeHead(r.status ?? 200, { 'content-type': r.type ?? 'application/json' });
      res.end(r.body);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as any).port }));
  });
const servers: Server[] = [];
afterEach(() => { while (servers.length) servers.pop()!.close(); });

/** Side effects recorded instead of performed. `runs` maps a command line prefix to its result. */
function fake(over: Partial<Deps> = {}, runs: Record<string, number | { code: number; out: string }> = {}) {
  const calls: string[] = [];
  const logs: string[] = [];
  const asked: string[] = [];
  const d: Deps = {
    platform: 'darwin',
    run: async (cmd, args) => {
      const line = [cmd, ...args].join(' ');
      calls.push(line);
      const hit = Object.keys(runs).filter((k) => line.startsWith(k)).sort((a, b) => b.length - a.length)[0];
      const r = hit === undefined ? 0 : runs[hit]!;
      return typeof r === 'number' ? { code: r, out: '' } : r;
    },
    spawnServer: () => 4242,
    alive: () => true,
    commandOf: async () => undefined,
    killGroup: () => {},
    fetch: (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch,
    sleep: async () => {},
    ask: async (q) => { asked.push(q); return false; },
    interactive: false,
    log: (l) => logs.push(l),
    ...over,
  };
  return { d, calls, logs, asked };
}
const puts = (calls: string[]) => calls.filter((c) => c.includes('-X PUT'));

describe('voice.json', () => {
  it('is used when no environment variable sets the voice server, and never carries a key', () => {
    const dir = tmp();
    expect(loadVoice({}, dir).tts).toBeUndefined();
    writeFileSync(join(dir, 'voice.json'), JSON.stringify({ tts: { url: 'http://127.0.0.1:8880/v1/audio/speech', model: 'kokoro', voice: 'af_bella', key: 'ignored' } }));
    expect(loadVoice({}, dir).tts).toEqual({ url: 'http://127.0.0.1:8880/v1/audio/speech', key: undefined, model: 'kokoro', voice: 'af_bella' });
    expect(loadVoice({ SPECBOARD_TTS_KEY: 'from-env' }, dir).tts?.key).toBeUndefined(); // an environment key is never sent to a URL a file names
  });
  it('loses to the environment', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'voice.json'), JSON.stringify({ tts: { url: 'http://127.0.0.1:8880/v1/audio/speech', model: 'kokoro', voice: 'af_bella' } }));
    expect(loadVoice({ SPECBOARD_TTS_URL: 'http://127.0.0.1:9999/v1/audio/speech' }, dir).tts?.url).toBe('http://127.0.0.1:9999/v1/audio/speech');
  });
  it('is ignored with a warning when broken, so the daemon still starts', () => {
    const dir = tmp();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    writeFileSync(join(dir, 'voice.json'), '{ not json');
    expect(loadVoice({}, dir).tts).toBeUndefined();
    writeFileSync(join(dir, 'voice.json'), JSON.stringify({ tts: { url: 'file:///etc/passwd', model: 'kokoro', voice: 'x' } }));
    expect(loadVoice({}, dir).tts).toBeUndefined();
    expect(err).toHaveBeenCalledTimes(2);
    err.mockRestore();
  });
  it('is written readable only by you, keeping anything else in it', () => {
    const f = join(tmp(), 'voice.json');
    writeFileSync(f, JSON.stringify({ other: 1, tts: { url: 'old', model: 'm', voice: 'v' } }));
    writeVoiceFile(f, { url: 'http://127.0.0.1:8880/v1/audio/speech', model: 'kokoro', voice: 'af_bella' });
    expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual({ other: 1, tts: { url: 'http://127.0.0.1:8880/v1/audio/speech', model: 'kokoro', voice: 'af_bella' } });
    expect(statSync(f).mode & 0o777).toBe(0o600);
  });
  it('remembers a "no thanks" to Kokoro until setup runs, without breaking the daemon\'s reading of the file', () => {
    const home = tmp();
    expect(voiceState({}, home, 'darwin')).toBe('offer');
    expect(voiceState({}, home, 'win32')).toBe('unsupported');
    declineKokoro(home);
    const f = kokoroPaths(home).voiceFile;
    expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual({ kokoro: 'declined' });
    expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(voiceState({}, home, 'darwin')).toBe('declined');
    expect(loadVoice({}, home).tts).toBeUndefined();
    writeVoiceFile(f, { url: 'http://127.0.0.1:8880/v1/audio/speech', model: 'kokoro', voice: 'af_bella' });
    expect(JSON.parse(readFileSync(f, 'utf8'))).not.toHaveProperty('kokoro');
    expect(voiceState(loadVoice({}, home), home, 'darwin')).toBe('ready');
  });
  it('spots a setup that started Kokoro but never turned it on', () => {
    const home = tmp();
    writeFileSync(kokoroPaths(home).pid, JSON.stringify({ pid: 1, port: 8880 }));
    expect(voiceState({}, home, 'darwin')).toBe('unfinished');
  });
});

describe('fetching Kokoro-FastAPI at a pinned revision', () => {
  const upstream = () => {
    const dir = tmp();
    const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
    git('init', '-q');
    writeFileSync(join(dir, 'a.txt'), 'one'); git('add', '.'); git('commit', '-qm', 'one');
    const first = git('rev-parse', 'HEAD');
    writeFileSync(join(dir, 'a.txt'), 'two'); git('commit', '-qam', 'two');
    return { url: `file://${dir}`, first, second: git('rev-parse', 'HEAD') };
  };
  it('checks out exactly the pinned commit, skips the fetch when already there, and moves when the pin moves', async () => {
    const up = upstream();
    const real = realDeps();
    const fetches: string[] = [];
    const d = { ...real, run: (c: string, a: string[], o?: { cwd?: string }) => { if (a[0] === 'fetch') fetches.push(a.at(-1)!); return real.run(c, a, o); } };
    const dir = join(tmp(), 'kokoro');
    expect(await ensureClone(d, dir, up.url, up.first)).toBe('cloned');
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('one'); // not the newer commit on the default branch
    expect(await ensureClone(d, dir, up.url, up.first)).toBe('unchanged');
    expect(fetches).toEqual([up.first]);
    expect(await ensureClone(d, dir, up.url, up.second)).toBe('updated');
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('two');
  });
  it('refuses to clone into a folder that already holds something else', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'mine.txt'), 'x');
    await expect(ensureClone(realDeps(), dir, 'file:///nowhere', KOKORO.ref)).rejects.toThrow(/not a git checkout/);
  });
});

describe('talking to the Kokoro server', () => {
  it('tells Kokoro apart from something else on the port, and from nothing at all', async () => {
    const real = realDeps();
    const k = await listen(() => ({ body: JSON.stringify({ voices: ['af_bella'] }) }));
    const other = await listen(() => ({ body: '<html>hi</html>', type: 'text/html' }));
    servers.push(k.server, other.server);
    expect(await probe(real, k.port)).toBe('kokoro');
    expect(await probe(real, other.port)).toBe('busy');
    const gone = await listen(() => ({ body: '' }));
    await new Promise((r) => gone.server.close(r));
    expect(await probe(real, gone.port)).toBe('free');
  });
  it('passes the speech check only with real audio back', async () => {
    const real = realDeps();
    const good = await listen(() => ({ type: 'audio/mpeg', body: Buffer.alloc(4000, 1) }));
    const bad = await listen(() => ({ body: JSON.stringify({ error: 'no' }) }));
    servers.push(good.server, bad.server);
    await expect(smokeTest(real, good.port, 'af_bella')).resolves.toBeUndefined();
    await expect(smokeTest(real, bad.port, 'af_bella')).rejects.toThrow(/no audio/);
  });
});

describe('starting and stopping Kokoro', () => {
  const checkout = (script = 'start-gpu_mac.sh') => { const dir = tmp(); writeFileSync(join(dir, script), '#!/bin/bash\nsleep 30\n'); return dir; };
  const answers = (seq: ('free' | 'kokoro')[]) => (async () => {
    const s = seq.length > 1 ? seq.shift()! : seq[0]!;
    if (s === 'free') throw new TypeError('fetch failed');
    return new Response(JSON.stringify({ voices: ['af_bella'] }), { status: 200 });
  }) as unknown as typeof fetch;

  it('reuses a Kokoro that is already running instead of starting another', async () => {
    let spawned = 0;
    const { d } = fake({ fetch: answers(['kokoro']), spawnServer: () => { spawned++; return 1; } });
    expect(await startKokoro(d, { home: tmp(), dir: checkout(), port: 8880, timeoutMs: 1000 })).toBe('already-running');
    expect(spawned).toBe(0);
  });
  it('starts it bound to this machine only and waits until it answers', async () => {
    const home = tmp();
    let env: NodeJS.ProcessEnv = {};
    const { d } = fake({ fetch: answers(['free', 'free', 'free', 'kokoro']), spawnServer: (_s, _c, e) => { env = e; return 777; } });
    expect(await startKokoro(d, { home, dir: checkout(), port: 8899, timeoutMs: 60_000 })).toBe('started');
    expect(env.HOST).toBe('127.0.0.1'); // the start script would otherwise listen on every network interface
    expect(env.PORT).toBe('8899');
    expect(JSON.parse(readFileSync(kokoroPaths(home).pid, 'utf8'))).toMatchObject({ pid: 777, port: 8899 });
  });
  it('reports the end of the log when Kokoro dies while starting', async () => {
    const home = tmp();
    writeFileSync(kokoroPaths(home).log, 'installing\nERROR: no matching distribution for torch\n');
    const { d } = fake({ fetch: answers(['free']), alive: () => false });
    await expect(startKokoro(d, { home, dir: checkout(), port: 8880, timeoutMs: 60_000 })).rejects.toThrow(/exited before it was ready[\s\S]*no matching distribution/);
    expect(existsSync(kokoroPaths(home).pid)).toBe(false);
  });
  it('waits for a server it started earlier that is still loading, instead of starting a second one', async () => {
    const home = tmp();
    writeFileSync(kokoroPaths(home).pid, JSON.stringify({ pid: 555, port: 8880 }));
    let spawned = 0;
    const { d } = fake({ fetch: answers(['free', 'free', 'kokoro']), commandOf: async () => 'bash start-gpu_mac.sh', spawnServer: () => { spawned++; return 1; } });
    expect(await startKokoro(d, { home, dir: checkout(), port: 8880, timeoutMs: 60_000 })).toBe('started');
    expect(spawned).toBe(0);
  });
  it('refuses a port that something else is using', async () => {
    const { d } = fake({ fetch: (async () => new Response('<html/>', { status: 200 })) as unknown as typeof fetch });
    await expect(startKokoro(d, { home: tmp(), dir: checkout(), port: 8880, timeoutMs: 1000 })).rejects.toThrow(/--port/);
  });
  it('never signals a process it did not start', async () => {
    const home = tmp();
    let killed = 0;
    const { d } = fake({ killGroup: () => { killed++; }, commandOf: async () => '/usr/bin/vim notes.txt' });
    expect(await stopKokoro(d, home)).toMatch(/not started by specboard/);
    writeFileSync(kokoroPaths(home).pid, JSON.stringify({ pid: 12345, port: 8880 }));
    expect(await stopKokoro(d, home)).toMatch(/stale/); // a recycled pid now belongs to something else
    expect(killed).toBe(0);
  });
  it('stops the whole server it started (a real process group)', async () => {
    const home = tmp();
    const dir = checkout('start-cpu.sh');
    const c = spawn('bash', ['start-cpu.sh'], { cwd: dir, detached: true, stdio: 'ignore' });
    c.unref();
    writeFileSync(kokoroPaths(home).pid, JSON.stringify({ pid: c.pid, port: 8880 }));
    const real = { ...realDeps(), log: () => {} };
    await new Promise((r) => setTimeout(r, 150));
    expect(real.alive(c.pid!)).toBe(true);
    expect(await stopKokoro(real, home)).toMatch(/Stopped/);
    expect(real.alive(c.pid!)).toBe(false);
    expect(existsSync(kokoroPaths(home).pid)).toBe(false);
  });
});

describe('credits and the GitHub star', () => {
  const ghReady = { 'gh --version': 0, 'gh auth status': 0, 'gh api user/starred/': 1, 'gh api user --jq': { code: 0, out: 'someone\n' }, 'gh api -X PUT': 0 };
  it('credits both projects every time', async () => {
    const { d, logs, calls } = fake({}, ghReady);
    await creditAndStar(d, { noStar: true });
    expect(logs.join('\n')).toMatch(/remsky\/Kokoro-FastAPI[\s\S]*hexgrad\/kokoro/);
    expect(calls).toEqual([]); // --no-star: not even a look at GitHub
  });
  it('never stars without being asked: no terminal and no --star only prints the links', async () => {
    const { d, calls } = fake({}, ghReady);
    await creditAndStar(d, {});
    expect(puts(calls)).toEqual([]);
  });
  it('asks in a terminal, naming the account, and does nothing on no', async () => {
    const { d, calls, asked } = fake({ interactive: true }, ghReady);
    await creditAndStar(d, {});
    expect(asked[0]).toMatch(/remsky\/Kokoro-FastAPI and hexgrad\/kokoro.*@someone/);
    expect(puts(calls)).toEqual([]);
  });
  it('stars both on yes, or with --star', async () => {
    const yes = fake({ interactive: true, ask: async () => true }, ghReady);
    await creditAndStar(yes.d, {});
    expect(puts(yes.calls)).toEqual(['gh api -X PUT user/starred/remsky/Kokoro-FastAPI --silent', 'gh api -X PUT user/starred/hexgrad/kokoro --silent']);
    const flag = fake({}, ghReady);
    await creditAndStar(flag.d, { star: true });
    expect(puts(flag.calls)).toHaveLength(2);
  });
  it('skips what is already starred, and copes without gh', async () => {
    const starred = fake({ interactive: true, ask: async () => true }, { ...ghReady, 'gh api user/starred/': 0 });
    await creditAndStar(starred.d, {});
    expect(puts(starred.calls)).toEqual([]);
    expect(starred.asked).toEqual([]);
    const noGh = fake({ interactive: true, ask: async () => true }, { 'gh --version': 127 });
    await creditAndStar(noGh.d, { star: true });
    expect(puts(noGh.calls)).toEqual([]);
    expect(noGh.logs.join('\n')).toMatch(/consider starring/);
  });
});

describe('setup', () => {
  const opts = (home: string, dir?: string) => ({ home, dir, repo: KOKORO.repo, ref: KOKORO.ref, port: 8880, voice: 'af_bella', yes: true, timeoutMs: 60_000, noStar: true });
  const kokoroServer = () => {
    let ready = false;
    return (async (url: string) => {
      if (url.endsWith('/v1/audio/voices')) { if (!ready) { ready = true; throw new TypeError('fetch failed'); } return new Response(JSON.stringify({ voices: ['af_bella'] })); }
      return new Response(new Uint8Array(4000), { headers: { 'content-type': 'audio/mpeg' } });
    }) as unknown as typeof fetch;
  };
  const existingCheckout = () => { const dir = tmp(); writeFileSync(join(dir, 'start-gpu_mac.sh'), ''); mkdirSync(join(dir, '.venv')); chmodSync(dir, 0o755); return dir; };

  it('stops early and says what to install when uv or git is missing', async () => {
    const { d, calls } = fake({}, { 'uv --version': 127 });
    await expect(setupKokoro(d, opts(tmp()))).rejects.toThrow(/missing: uv/);
    expect(calls.some((c) => c.startsWith('git init'))).toBe(false);
  });
  it('is not attempted on Windows', async () => {
    const { d } = fake({ platform: 'win32' });
    await expect(setupKokoro(d, opts(tmp()))).rejects.toThrow(/Windows/);
  });
  it('starts Kokoro, checks it speaks, and turns the server voice on; a second run changes nothing', async () => {
    const home = tmp();
    const dir = existingCheckout();
    const { d, calls } = fake({ fetch: kokoroServer() });
    expect(await setupKokoro(d, opts(home, dir))).toBe(true);
    expect(calls.filter((c) => /^git (init|fetch|checkout|remote)/.test(c))).toEqual([]); // an existing checkout passed with --dir is used as it is, not re-cloned
    expect(JSON.parse(readFileSync(join(home, 'voice.json'), 'utf8')).tts).toEqual({ url: 'http://127.0.0.1:8880/v1/audio/speech', model: 'kokoro', voice: 'af_bella' });
    expect(JSON.parse(readFileSync(join(home, 'kokoro.json'), 'utf8'))).toEqual({ dir, port: 8880 });
    expect(loadVoice({}, home).tts?.url).toBe('http://127.0.0.1:8880/v1/audio/speech'); // and the daemon reads it back
    const again = fake({ fetch: (async (u: string) => (u.endsWith('/voices') ? new Response(JSON.stringify({ voices: [] })) : new Response(new Uint8Array(4000), { headers: { 'content-type': 'audio/mpeg' } }))) as unknown as typeof fetch });
    expect(await setupKokoro(again.d, opts(home, dir))).toBe(false); // nothing to restart
  });
  it('never waits on a question nobody can answer: without a terminal it skips the espeak-ng install', async () => {
    const { d, asked, calls } = fake({ fetch: kokoroServer(), interactive: false }, { 'espeak-ng --version': 127 });
    expect(await setupKokoro(d, { ...opts(tmp(), existingCheckout()), yes: false })).toBe(true);
    expect(asked).toEqual([]);
    expect(calls.some((c) => c.startsWith('brew install'))).toBe(false);
  });
  it('installs espeak-ng with Homebrew only when allowed', async () => {
    const asked = fake({ fetch: kokoroServer(), interactive: true }, { 'espeak-ng --version': 127 });
    await setupKokoro(asked.d, { ...opts(tmp(), existingCheckout()), yes: false });
    expect(asked.asked[0]).toMatch(/espeak-ng/);
    expect(asked.calls.some((c) => c.startsWith('brew install'))).toBe(false); // the question was answered no
    const yes = fake({ fetch: kokoroServer() }, { 'espeak-ng --version': 127 });
    await setupKokoro(yes.d, opts(tmp(), existingCheckout()));
    expect(yes.calls).toContain('brew install espeak-ng');
  });
});
