#!/usr/bin/env node
// specboard CLI: for humans, and for agent harnesses that have a shell but no MCP.
import { readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { callRemote, ensureDaemon, knownPort, launchUrl, verifiedHealth } from '../client/api.js';
import { KOKORO, KokoroError, declineKokoro, realDeps, savedKokoro, setupKokoro, startKokoro, statusKokoro, stopKokoro } from './kokoro.js';
import { dataDir } from '../daemon/config.js';
import { loadToken } from '../daemon/security.js';
import { GUIDE, TOOLS } from '../shared/tools.js';

const HELP = `specboard - live whiteboard + voice presenter for AI agents

  specboard daemon start|stop|status      manage the background daemon  (start --foreground to run in this terminal)
  specboard open [board] [--print-url]    open the board in your browser (--print-url prints a single-use link that expires in 60 s)
  specboard call <tool> [--board id] [--args '<json>' | --file path | -]
                                          call any tool: ${TOOLS.map((t) => t.name).join(', ')}
  specboard events [board] [--wait 20]    wait for the user's next question/event
  specboard snapshot [board] --out f.png  save a PNG of the board
  specboard export [board] --out f.json   save the full board model (a "living spec" file you can commit)
  specboard voice kokoro setup            a natural local voice (Kokoro): installs it, starts it and turns it on.
                                          Options: --port 8880, --voice af_bella, --dir <existing checkout>, --yes, --star | --no-star
  specboard voice kokoro start|stop|status
  specboard voice kokoro decline          the user does not want Kokoro: agents stop offering to install it
  specboard mcp                           run the MCP stdio server
  specboard guide                         print the agent usage guide
`;

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case 'daemon': return daemon(rest);
    case 'open': return open(rest);
    case 'call': return call(rest);
    case 'events': return events(rest);
    case 'snapshot': return snapshot(rest);
    case 'export': return exportBoard(rest);
    case 'voice': return voice(rest);
    case 'mcp': { const { runMcp } = await import('../mcp/server.js'); return runMcp(); }
    case 'guide': console.log(GUIDE); return;
    default: console.log(HELP); if (cmd && cmd !== 'help' && cmd !== '--help') process.exitCode = 1;
  }
}

async function daemon(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, options: { foreground: { type: 'boolean' } }, allowPositionals: true });
  const sub = positionals[0] ?? 'status';
  if (sub === 'start') {
    if (values.foreground) { await import('../daemon/main.js'); return; }
    const r = await ensureDaemon();
    console.log(`specboard daemon running at ${r.base}`);
  } else if (sub === 'stop') {
    const f = join(dataDir(), 'daemon.json');
    if (!existsSync(f)) { console.log('daemon is not running'); return; }
    const info = JSON.parse(readFileSync(f, 'utf8')) as { pid: number; port: number };
    const h = await verifiedHealth(`http://127.0.0.1:${info.port}`, loadToken(dataDir()));
    if (!h || h.pid !== info.pid) { rmSync(f, { force: true }); console.log('daemon is not running (removed a stale daemon.json)'); return; } // never signal a recycled pid
    process.kill(h.pid, 'SIGTERM');
    console.log('stopped');
  } else if (sub === 'status') {
    const h = await verifiedHealth(`http://127.0.0.1:${knownPort(dataDir())}`, loadToken(dataDir()));
    console.log(h ? `running (pid ${h.pid}, v${h.version})` : 'not running');
  } else { console.log(HELP); process.exitCode = 1; }
}

/** Restart a running daemon on the port it already uses, so it picks up new settings. Open pages reconnect on their own. */
async function restartDaemon(): Promise<boolean> {
  const dir = dataDir();
  const f = join(dir, 'daemon.json');
  if (!existsSync(f)) return false;
  let info: { pid: number; port: number };
  try { info = JSON.parse(readFileSync(f, 'utf8')); } catch { return false; }
  const base = `http://127.0.0.1:${info.port}`;
  const h = await verifiedHealth(base, loadToken(dir));
  if (!h || h.pid !== info.pid) return false; // never signal a recycled pid
  process.kill(h.pid, 'SIGTERM');
  for (let i = 0; i < 50 && (await verifiedHealth(base, loadToken(dir))); i++) await new Promise((r) => setTimeout(r, 100));
  if (await verifiedHealth(base, loadToken(dir))) { console.log('The specboard daemon did not stop in time; restart it yourself to use the new voice: specboard daemon stop'); return false; }
  process.env.SPECBOARD_PORT ??= String(info.port); // stopping removed daemon.json: without this it would come back on the default port
  await ensureDaemon();
  return true;
}

async function voice(argv: string[]): Promise<void> {
  const [engine, sub, ...more] = argv;
  if (engine !== 'kokoro' || !['setup', 'start', 'stop', 'status', 'decline'].includes(sub ?? '')) { console.log(HELP); process.exitCode = 1; return; }
  const { values } = parseArgs({
    args: more,
    options: { dir: { type: 'string' }, port: { type: 'string' }, voice: { type: 'string' }, ref: { type: 'string' }, repo: { type: 'string' }, timeout: { type: 'string' }, yes: { type: 'boolean' }, star: { type: 'boolean' }, 'no-star': { type: 'boolean' } },
  });
  const home = dataDir();
  if (sub === 'decline') { console.log(declineKokoro(home)); return; }
  const saved = savedKokoro(home);
  const port = values.port === undefined ? saved.port : Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new KokoroError(`invalid --port '${values.port}'`);
  if (values.voice !== undefined && !/^[a-z0-9_+.-]{1,100}$/i.test(values.voice)) throw new KokoroError(`invalid --voice '${values.voice}'`);
  const timeoutMs = (Number(values.timeout) || 900) * 1000;
  const d = realDeps();
  if (sub === 'setup') {
    const changed = await setupKokoro(d, {
      home, dir: values.dir, repo: values.repo ?? KOKORO.repo, ref: values.ref ?? KOKORO.ref, port, voice: values.voice ?? KOKORO.voice,
      yes: !!values.yes, timeoutMs, star: values.star, noStar: values['no-star'],
    });
    if (changed && (await restartDaemon())) console.log('Restarted the specboard daemon so it uses the new voice.');
    console.log('\nDone. Reload the board page and choose "Server voice" in the voice menu.');
  } else if (sub === 'start') {
    const how = await startKokoro(d, { home, dir: values.dir ?? saved.dir, port, timeoutMs });
    console.log(how === 'already-running' ? `Kokoro is already running on 127.0.0.1:${port}.` : `Kokoro is ready on 127.0.0.1:${port}.`);
  } else if (sub === 'stop') {
    console.log(await stopKokoro(d, home));
  } else {
    console.log(await statusKokoro(d, home, port));
  }
}

async function open(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, options: { 'print-url': { type: 'boolean' } }, allowPositionals: true });
  const board = positionals[0] ?? 'main';
  await ensureDaemon();
  const res = await callRemote('board_open', { board, open_browser: true }, { events: false });
  console.log(res.opened_browser ? `Opened ${res.url}` : `Board ready at ${res.url} (a browser tab is already viewing it, or none could be opened)`);
  if (values['print-url']) console.log(`${await launchUrl(res.url)}\n(single-use link, valid for 60 seconds)`);
}

async function readArgs(values: { args?: string; file?: string }, positionals: string[]): Promise<unknown> {
  if (values.args) return JSON.parse(values.args);
  if (values.file) return JSON.parse(readFileSync(values.file, 'utf8'));
  if (positionals.includes('-')) return JSON.parse(await readStdin());
  return {};
}
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}
const callOptions = { board: { type: 'string' }, args: { type: 'string' }, file: { type: 'string' }, wait: { type: 'string' }, out: { type: 'string' } } as const;

async function call(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, options: callOptions, allowPositionals: true });
  const name = positionals[0];
  if (!name) { console.log(HELP); process.exitCode = 1; return; }
  const args = (await readArgs(values, positionals.slice(1))) as Record<string, unknown>;
  if (values.board) args.board = values.board;
  const { ok: _ok, image, ...res } = await callRemote(name.startsWith('board_') ? name : `board_${name}`, args);
  if (image) res.image = `[png ${res.bytes} bytes; use 'specboard snapshot' to save it]`;
  console.log(JSON.stringify(res, null, 2));
}

async function events(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, options: callOptions, allowPositionals: true });
  const { ok: _ok, ...res } = await callRemote('board_events', { board: positionals[0] ?? 'main', wait_seconds: Math.min(25, Math.max(0, Number(values.wait ?? 0) || 0)) });
  console.log(JSON.stringify(res, null, 2));
}

async function snapshot(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, options: callOptions, allowPositionals: true });
  const res = await callRemote('board_snapshot', { board: positionals[0] ?? 'main' }, { events: false });
  const out = values.out ?? 'board.png';
  writeFileSync(out, Buffer.from(res.image.base64, 'base64'));
  console.log(`saved ${out} (${res.bytes} bytes)`);
}

async function exportBoard(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, options: callOptions, allowPositionals: true });
  const res = await callRemote('board_get', { board: positionals[0] ?? 'main', full: true }, { events: false });
  const out = values.out ?? `${positionals[0] ?? 'main'}.specboard.json`;
  writeFileSync(out, `${JSON.stringify(res.board, null, 2)}\n`);
  console.log(`saved ${out}`);
}

main().catch((e) => { console.error(`specboard: ${(e as Error).message}`); process.exit(1); });
