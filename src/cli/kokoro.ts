// Local, natural-sounding voice in one command: installs, starts and wires up Kokoro-FastAPI
// (https://github.com/remsky/Kokoro-FastAPI, Apache-2.0), an OpenAI-compatible text-to-speech server around the
// Kokoro-82M model by hexgrad (Apache-2.0 weights). Nothing of either is bundled here: setup clones and downloads them
// from their own sources, at a pinned revision whose model download is itself pinned and checked against a sha256.
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const KOKORO = {
  repo: 'https://github.com/remsky/Kokoro-FastAPI.git',
  /** The revision specboard was tested with. Pinned, so an upstream change cannot alter what gets installed. */
  ref: 'b59f648ba180460f7768c523d277d3c3c9c5a3a9',
  port: 8880,
  model: 'kokoro',
  voice: 'af_bella',
  /** Credited after setup, and offered (never without asking) a GitHub star. */
  projects: [
    { repo: 'remsky/Kokoro-FastAPI', what: 'the Kokoro-FastAPI server, by remsky' },
    { repo: 'hexgrad/kokoro', what: 'the Kokoro-82M model and its inference library, by hexgrad' },
  ],
} as const;

export class KokoroError extends Error {}

export interface RunResult { code: number; out: string }
export interface Deps {
  platform: NodeJS.Platform;
  /** Run to completion. `inherit` streams to the terminal (long installs); otherwise output is captured. */
  run(cmd: string, args: string[], opts?: { cwd?: string; inherit?: boolean }): Promise<RunResult>;
  /** Start the server detached, its output appended to `logFile`. */
  spawnServer(script: string, cwd: string, env: NodeJS.ProcessEnv, logFile: string): number;
  alive(pid: number): boolean;
  commandOf(pid: number): Promise<string | undefined>;
  killGroup(pid: number): void;
  fetch: typeof fetch;
  sleep(ms: number): Promise<void>;
  ask(question: string): Promise<boolean>;
  interactive: boolean;
  log(line: string): void;
}

export function kokoroPaths(home: string) {
  return { dir: join(home, 'kokoro'), log: join(home, 'kokoro.log'), pid: join(home, 'kokoro.pid'), voiceFile: join(home, 'voice.json'), config: join(home, 'kokoro.json') };
}

/** Where setup put Kokoro and which port it uses, so start/stop/status need no flags afterwards. */
export function savedKokoro(home: string): { dir: string; port: number } {
  const p = kokoroPaths(home);
  try {
    const j = JSON.parse(readFileSync(p.config, 'utf8')) as { dir?: unknown; port?: unknown };
    return { dir: typeof j.dir === 'string' ? j.dir : p.dir, port: Number.isInteger(j.port) ? (j.port as number) : KOKORO.port };
  } catch { return { dir: p.dir, port: KOKORO.port }; }
}

const ok = async (p: Promise<RunResult>, what: string): Promise<RunResult> => {
  const r = await p;
  if (r.code !== 0) throw new KokoroError(`${what} failed${r.out.trim() ? `:\n${r.out.trim().split('\n').slice(-8).join('\n')}` : ''}`);
  return r;
};
const has = async (d: Deps, cmd: string) => (await d.run(cmd, ['--version'])).code === 0;

/** Is Kokoro answering on this port, is something else there, or is it free (or still loading)? */
export async function probe(d: Deps, port: number): Promise<'kokoro' | 'busy' | 'free'> {
  try {
    const r = await d.fetch(`http://127.0.0.1:${port}/v1/audio/voices`, { signal: AbortSignal.timeout(2500) });
    if (!r.ok) return 'busy';
    const j = (await r.json().catch(() => null)) as { voices?: unknown } | null;
    return Array.isArray(j?.voices) ? 'kokoro' : 'busy';
  } catch { return 'free'; } // refused, or not accepting yet: Kokoro only listens once its model has loaded
}

/** One real sentence through the same endpoint the daemon will use. */
export async function smokeTest(d: Deps, port: number, voice: string): Promise<void> {
  let r: Response;
  try { r = await d.fetch(`http://127.0.0.1:${port}/v1/audio/speech`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(120_000),
    body: JSON.stringify({ model: KOKORO.model, input: 'specboard voice check.', voice, response_format: 'mp3' }),
  }); } catch (e) {
    throw new KokoroError(`Kokoro is running but failed to speak a test sentence (${(e as Error).message}). Check the Kokoro log in your specboard folder; stop it with: specboard voice kokoro stop`);
  }
  const type = r.headers.get('content-type') ?? '';
  const bytes = (await r.arrayBuffer()).byteLength;
  if (!r.ok || !type.startsWith('audio/') || bytes < 1000) throw new KokoroError(`Kokoro answered but produced no audio (HTTP ${r.status}, ${type || 'no type'}, ${bytes} bytes)`);
}

/** Clone at a pinned revision (or move an existing managed clone to it). Shallow: only that one revision is fetched. */
export async function ensureClone(d: Deps, dir: string, repo: string, ref: string): Promise<'cloned' | 'updated' | 'unchanged'> {
  const fresh = !existsSync(join(dir, '.git'));
  if (fresh) {
    if (existsSync(dir) && readdirSync(dir).length) throw new KokoroError(`${dir} exists and is not a git checkout; move it away or pass --dir`);
    mkdirSync(dir, { recursive: true });
    await ok(d.run('git', ['init', '-q'], { cwd: dir }), 'git init');
    await ok(d.run('git', ['remote', 'add', 'origin', repo], { cwd: dir }), 'git remote add');
  } else {
    if (/^[0-9a-f]{40}$/.test(ref) && (await d.run('git', ['rev-parse', 'HEAD'], { cwd: dir })).out.trim() === ref) return 'unchanged';
    await ok(d.run('git', ['remote', 'set-url', 'origin', repo], { cwd: dir }), 'git remote set-url');
  }
  await ok(d.run('git', ['fetch', '-q', '--depth', '1', 'origin', ref], { cwd: dir }), `fetching ${repo} at ${ref}`);
  await ok(d.run('git', ['checkout', '-q', '--detach', 'FETCH_HEAD'], { cwd: dir }), 'git checkout');
  return fresh ? 'cloned' : 'updated';
}

function updateVoiceFile(file: string, change: (cur: Record<string, unknown>) => Record<string, unknown>): void {
  let cur: Record<string, unknown> = {};
  try { const j = JSON.parse(readFileSync(file, 'utf8')); if (j && typeof j === 'object' && !Array.isArray(j)) cur = j; } catch { /* new or unreadable: start over */ }
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(change(cur), null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  chmodSync(file, 0o600);
}

/** The url/model/voice the daemon reads. Other keys in the file are kept (except a past "no thanks"); the file never holds a key. */
export function writeVoiceFile(file: string, tts: { url: string; model: string; voice: string }): void {
  updateVoiceFile(file, ({ kokoro: _declined, ...cur }) => ({ ...cur, tts }));
}

/** The user said no to Kokoro: agents stop offering it (board_open leaves out voice_setup). Setup clears this. */
export function declineKokoro(home: string): string {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  updateVoiceFile(kokoroPaths(home).voiceFile, (cur) => ({ ...cur, kokoro: 'declined' }));
  return 'OK: agents will not offer to install Kokoro again. To set it up later, run: specboard voice kokoro setup';
}

function startScript(d: Deps, dir: string): string {
  const name = d.platform === 'darwin' ? 'start-gpu_mac.sh' : d.platform === 'linux' ? 'start-cpu.sh' : '';
  if (!name) throw new KokoroError('automatic Kokoro setup supports macOS and Linux; on Windows run Kokoro-FastAPI with Docker (see docs/voice.md)');
  if (!existsSync(join(dir, name))) throw new KokoroError(`${join(dir, name)} not found: is ${dir} a Kokoro-FastAPI checkout?`);
  return name;
}

const SCRIPT_RE = /start-gpu_mac\.sh|start-cpu\.sh|start-gpu\.sh/;
/** The server specboard started, if kokoro.pid still names a live process running a Kokoro start script (not a recycled pid). */
async function ourServer(d: Deps, home: string): Promise<{ pid: number; port: number } | undefined> {
  try {
    const info = JSON.parse(readFileSync(kokoroPaths(home).pid, 'utf8')) as { pid: number; port: number };
    if (!Number.isInteger(info.pid) || !d.alive(info.pid)) return undefined;
    return SCRIPT_RE.test((await d.commandOf(info.pid)) ?? '') ? info : undefined;
  } catch { return undefined; }
}

export interface StartOpts { home: string; dir: string; port: number; timeoutMs: number }

/** Start Kokoro (unless it already answers on the port) and wait until it serves. Returns how it got there. */
export async function startKokoro(d: Deps, o: StartOpts): Promise<'already-running' | 'started'> {
  const state = await probe(d, o.port);
  if (state === 'kokoro') return 'already-running';
  if (state === 'busy') throw new KokoroError(`port ${o.port} is in use by something that is not Kokoro; pick another with --port`);
  const p = kokoroPaths(o.home);
  const loading = await ourServer(d, o.home);
  let pid: number;
  if (loading && loading.port === o.port) { // started earlier and still loading (e.g. a setup that timed out): wait for it, never start a second
    pid = loading.pid;
    d.log(`Kokoro is still starting from an earlier run (pid ${pid}); waiting for it.`);
  } else {
    const script = startScript(d, o.dir);
    mkdirSync(o.home, { recursive: true, mode: 0o700 });
    // HOST=127.0.0.1: the script's own default is 0.0.0.0, which would offer the server to everyone on your network.
    pid = d.spawnServer(script, o.dir, { ...process.env, HOST: '127.0.0.1', PORT: String(o.port) }, p.log);
    writeFileSync(p.pid, JSON.stringify({ pid, port: o.port, dir: o.dir, started: Date.now() }), { mode: 0o600 });
    d.log(`Starting Kokoro on 127.0.0.1:${o.port} (log: ${p.log}). The first start installs its packages and can take several minutes.`);
  }
  const t0 = Date.now();
  for (;;) {
    if ((await probe(d, o.port)) === 'kokoro') return 'started';
    if (!d.alive(pid)) { rmSync(p.pid, { force: true }); throw new KokoroError(`Kokoro exited before it was ready. Last lines of ${p.log}:\n${tail(p.log)}`); }
    if (Date.now() - t0 > o.timeoutMs) throw new KokoroError(`Kokoro is still not ready after ${Math.round(o.timeoutMs / 1000)} s; it keeps starting in the background. Check ${p.log}, then run: specboard voice kokoro status`);
    await d.sleep(2000);
  }
}

function tail(file: string, n = 15): string {
  try { return readFileSync(file, 'utf8').trimEnd().split('\n').slice(-n).join('\n'); } catch { return '(no log)'; }
}

/** Stop a Kokoro that specboard started. One started some other way is left alone, and so is a recycled pid. */
export async function stopKokoro(d: Deps, home: string): Promise<string> {
  const p = kokoroPaths(home);
  if (!existsSync(p.pid)) return 'Kokoro was not started by specboard (no kokoro.pid); stop it where it runs.';
  const info = await ourServer(d, home);
  if (!info) { rmSync(p.pid, { force: true }); return 'Kokoro is not running (removed a stale kokoro.pid).'; }
  d.killGroup(info.pid);
  for (let i = 0; i < 20 && d.alive(info.pid); i++) await d.sleep(250);
  rmSync(p.pid, { force: true });
  return `Stopped Kokoro (port ${info.port}).`;
}

export async function statusKokoro(d: Deps, home: string, port: number): Promise<string> {
  const p = kokoroPaths(home);
  let managed = '';
  const info = await ourServer(d, home);
  if (info) { managed = ` (started by specboard, pid ${info.pid})`; port = info.port; }
  const state = await probe(d, port);
  const voice = existsSync(p.voiceFile) ? `voice.json: ${readFileSync(p.voiceFile, 'utf8').trim().replace(/\s+/g, ' ')}` : 'voice.json: none (the page offers only the browser voice)';
  return `${state === 'kokoro' ? `Kokoro is running on 127.0.0.1:${port}${managed}` : state === 'busy' ? `port ${port} answers, but not as Kokoro` : `Kokoro is not running on port ${port}`}\n${voice}`;
}

/**
 * Credit the projects, and offer to star them on GitHub. Only ever with the user's say-so: a question in a terminal,
 * or --star. Without a terminal (an agent, a script) and without --star it only prints the links.
 */
export async function creditAndStar(d: Deps, opts: { star?: boolean; noStar?: boolean }): Promise<void> {
  d.log('\nThe voice comes from open-source projects:');
  for (const p of KOKORO.projects) d.log(`  - ${p.what}: https://github.com/${p.repo}`);
  if (opts.noStar) return;
  const gh = (await has(d, 'gh')) && (await d.run('gh', ['auth', 'status'])).code === 0;
  if (!gh) { d.log('If they help you, consider starring them on GitHub.'); return; }
  const unstarred: string[] = [];
  for (const p of KOKORO.projects) if ((await d.run('gh', ['api', `user/starred/${p.repo}`, '--silent'])).code !== 0) unstarred.push(p.repo);
  if (!unstarred.length) { d.log('You have already starred both. Thank you.'); return; }
  const login = (await d.run('gh', ['api', 'user', '--jq', '.login'])).out.trim();
  const yes = opts.star || (d.interactive && (await d.ask(`Star ${unstarred.join(' and ')} on GitHub${login ? ` as @${login}` : ''}? [y/N] `)));
  if (!yes) { if (!d.interactive) d.log('Run with --star to star them from here, or star them on GitHub.'); return; }
  for (const repo of unstarred) {
    const r = await d.run('gh', ['api', '-X', 'PUT', `user/starred/${repo}`, '--silent']);
    d.log(r.code === 0 ? `  starred ${repo}` : `  could not star ${repo}; you can star it at https://github.com/${repo}`);
  }
}

export interface SetupOpts { home: string; dir?: string; repo: string; ref: string; port: number; voice: string; yes: boolean; timeoutMs: number; star?: boolean; noStar?: boolean }

/** Everything `specboard voice kokoro setup` does. Returns true when voice.json changed (the daemon must restart to use it). */
export async function setupKokoro(d: Deps, o: SetupOpts): Promise<boolean> {
  if (d.platform !== 'darwin' && d.platform !== 'linux') throw new KokoroError('automatic Kokoro setup supports macOS and Linux; on Windows run Kokoro-FastAPI with Docker (see docs/voice.md)');
  const missing = [];
  if (!(await has(d, 'git'))) missing.push('git');
  if (!(await has(d, 'uv'))) missing.push('uv (https://docs.astral.sh/uv/getting-started/installation/)');
  if (missing.length) throw new KokoroError(`missing: ${missing.join(', ')}. Install, then run setup again.`);
  const espeak = await has(d, 'espeak-ng');
  const brewIt = !espeak && d.platform === 'darwin' && (await has(d, 'brew')) && (o.yes || (d.interactive && await d.ask('Kokoro uses espeak-ng for unusual words. Install it with Homebrew? [y/N] ')));
  if (brewIt) await ok(d.run('brew', ['install', 'espeak-ng'], { inherit: true }), 'brew install espeak-ng');
  else if (!espeak) d.log(`Note: espeak-ng is not installed; Kokoro may mispronounce unusual words. Install it with ${d.platform === 'darwin' ? 'brew install espeak-ng' : 'your package manager (e.g. sudo apt install espeak-ng)'}.`);

  const dir = o.dir ?? kokoroPaths(o.home).dir;
  if (!o.dir) {
    d.log(`Fetching Kokoro-FastAPI at ${o.ref.slice(0, 12)} into ${dir}`);
    await ensureClone(d, dir, o.repo, o.ref);
  }
  startScript(d, dir); // fail early on an unsupported platform or a wrong --dir
  if (!existsSync(join(dir, '.venv'))) await ok(d.run('uv', ['venv', '--python', '3.12'], { cwd: dir, inherit: true }), 'creating its Python 3.12 environment'); // its pinned packages may not install on the newest Python

  const how = await startKokoro(d, { home: o.home, dir, port: o.port, timeoutMs: o.timeoutMs });
  d.log(how === 'already-running' ? `Kokoro is already running on 127.0.0.1:${o.port}; using it.` : `Kokoro is ready on 127.0.0.1:${o.port}.`);
  await smokeTest(d, o.port, o.voice);
  d.log('Speech check passed.');

  if (process.env.SPECBOARD_TTS_URL) d.log('Note: SPECBOARD_TTS_URL is set in your environment, and it takes priority over the voice setup just saved. Unset it so the daemon uses Kokoro.');
  const tts = { url: `http://127.0.0.1:${o.port}/v1/audio/speech`, model: KOKORO.model, voice: o.voice };
  const file = kokoroPaths(o.home).voiceFile;
  let before = '';
  try { before = JSON.stringify(JSON.parse(readFileSync(file, 'utf8')).tts); } catch { /* none */ }
  writeVoiceFile(file, tts);
  writeFileSync(kokoroPaths(o.home).config, `${JSON.stringify({ dir, port: o.port }, null, 2)}\n`, { mode: 0o600 });
  await creditAndStar(d, o);
  return before !== JSON.stringify(tts);
}

export function realDeps(): Deps {
  return {
    platform: process.platform,
    run: (cmd, args, opts = {}) => new Promise((resolve) => {
      const c = spawn(cmd, args, { cwd: opts.cwd, stdio: opts.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'] });
      let out = '';
      c.stdout?.on('data', (b) => (out += b)); c.stderr?.on('data', (b) => (out += b));
      c.on('error', () => resolve({ code: 127, out })); // not installed
      c.on('close', (code) => resolve({ code: code ?? 1, out }));
    }),
    spawnServer: (script, cwd, env, logFile) => {
      const log = openSync(logFile, 'a', 0o600);
      const c = spawn('bash', [script], { cwd, env, detached: true, stdio: ['ignore', log, log] });
      c.on('error', () => { /* reported below: no pid */ });
      c.unref();
      if (c.pid === undefined) throw new KokoroError('could not start bash to run the Kokoro start script');
      return c.pid;
    },
    alive: (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } },
    commandOf: (pid) => new Promise((resolve) => {
      const c = spawn('ps', ['-o', 'command=', '-p', String(pid)], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = ''; c.stdout.on('data', (b) => (out += b));
      c.on('close', () => resolve(out.trim() || undefined)); c.on('error', () => resolve(undefined));
    }),
    killGroup: (pid) => { try { process.kill(-pid, 'SIGTERM'); } catch { /* already gone */ } },
    fetch,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    ask: async (q) => {
      const { createInterface } = await import('node:readline/promises');
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try { return /^y(es)?$/i.test((await rl.question(q)).trim()); } finally { rl.close(); }
    },
    interactive: !!process.stdin.isTTY && !!process.stdout.isTTY,
    log: (line) => console.log(line),
  };
}
