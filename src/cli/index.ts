#!/usr/bin/env node
// specboard CLI: for humans, and for agent harnesses that have a shell but no MCP.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { callRemote, ensureDaemon } from '../client/api.js';
import { dataDir } from '../daemon/config.js';
import { loadToken } from '../daemon/security.js';
import { GUIDE, TOOLS } from '../shared/tools.js';

const HELP = `specboard - live whiteboard + voice presenter for AI agents

  specboard daemon start|stop|status      manage the background daemon  (start --foreground to run in this terminal)
  specboard open [board] [--print-url]    open the board in your browser (--print-url prints a link that includes your access token)
  specboard call <tool> [--board id] [--args '<json>' | --file path | -]
                                          call any tool: ${TOOLS.map((t) => t.name).join(', ')}
  specboard events [board] [--wait 20]    wait for the user's next question/event
  specboard snapshot [board] --out f.png  save a PNG of the board
  specboard export [board] --out f.json   save the full board model (a "living spec" file you can commit)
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
    const { pid } = JSON.parse(readFileSync(f, 'utf8')) as { pid: number };
    try { process.kill(pid, 'SIGTERM'); console.log('stopped'); } catch { console.log('daemon is not running'); }
  } else if (sub === 'status') {
    try {
      const r = await fetch(`http://127.0.0.1:${JSON.parse(readFileSync(join(dataDir(), 'daemon.json'), 'utf8')).port}/api/health`, { signal: AbortSignal.timeout(1000) });
      console.log(r.ok ? 'running' : 'not healthy');
    } catch { console.log('not running'); }
  } else { console.log(HELP); process.exitCode = 1; }
}

async function open(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, options: { 'print-url': { type: 'boolean' } }, allowPositionals: true });
  const board = positionals[0] ?? 'main';
  const r = await ensureDaemon();
  const res = await callRemote('board_open', { board, open_browser: true });
  console.log(res.opened_browser ? `Opened ${res.url}` : `Board ready at ${res.url} (a browser tab is already viewing it, or none could be opened)`);
  if (values['print-url']) console.log(`${res.url}#t=${loadToken(dataDir())}`);
  void r;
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
  const { ok: _ok, ...res } = await callRemote('board_events', { board: positionals[0] ?? 'main', wait_seconds: Number(values.wait ?? 0) });
  console.log(JSON.stringify(res, null, 2));
}

async function snapshot(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, options: callOptions, allowPositionals: true });
  const res = await callRemote('board_snapshot', { board: positionals[0] ?? 'main' });
  const out = values.out ?? 'board.png';
  writeFileSync(out, Buffer.from(res.image.base64, 'base64'));
  console.log(`saved ${out} (${res.bytes} bytes)`);
}

async function exportBoard(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, options: callOptions, allowPositionals: true });
  const res = await callRemote('board_get', { board: positionals[0] ?? 'main', full: true });
  const out = values.out ?? `${positionals[0] ?? 'main'}.specboard.json`;
  writeFileSync(out, `${JSON.stringify(res.board, null, 2)}\n`);
  console.log(`saved ${out}`);
}

main().catch((e) => { console.error(`specboard: ${(e as Error).message}`); process.exit(1); });
