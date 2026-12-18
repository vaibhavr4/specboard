import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { healthProof } from '../src/daemon/security.js';
import { startDaemon, type Daemon } from '../src/daemon/server.js';
import { applyPatch } from '../src/shared/patch.js';

const TOKEN = 'test-token-test-token-test-token-test-token';
const KEY = 'SECRET-UPSTREAM-KEY';

let daemon: Daemon, base: string, port: number, dir: string, web: string;
let stt: Server, tts: Server, hook: Server;
const seen = { sttAuth: '' as string | undefined, hook: [] as any[], hookAuth: '' as string | undefined, ttsBody: null as any };
let ttsStatus = 200;
let ttsType = 'audio/mpeg';

const listen = (s: Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as any).port)));
const api = (path: string, init: RequestInit = {}) =>
  fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${TOKEN}`, ...(init.headers as object) } });
const tool = async (name: string, args: object = {}) => {
  const r = await api(`/api/tools/${name}`, { method: 'POST', body: JSON.stringify(args), headers: { 'content-type': 'application/json' } });
  return { status: r.status, body: (await r.json()) as any };
};
const connect = (board = 'main', opts: { token?: string | null; origin?: string } = {}) =>
  new Promise<{ ws: WebSocket; msgs: any[] }>((resolve, reject) => {
    const q = new URLSearchParams({ board });
    if (opts.token !== null) q.set('token', opts.token ?? TOKEN);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${q}`, { origin: opts.origin });
    const msgs: any[] = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    ws.once('open', () => resolve({ ws, msgs }));
    ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.once('error', reject);
  });
const until = async (cond: () => boolean, ms = 2000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 10)); } };
const untilAsync = async (cond: () => Promise<boolean>, ms = 2000) => { const t0 = Date.now(); while (!(await cond())) { if (Date.now() - t0 > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 10)); } };
const rawGet = (path: string, headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
  const req = httpRequest({ host: '127.0.0.1', port, path, headers }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
  req.on('error', reject); req.end();
});

beforeAll(async () => {
  stt = createServer((req, res) => {
    seen.sttAuth = req.headers.authorization;
    req.resume();
    req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ text: '  hello board  ' })); });
  });
  tts = createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      try { seen.ttsBody = JSON.parse(b); } catch { seen.ttsBody = null; }
      if (ttsStatus !== 200) { res.statusCode = ttsStatus; res.end(`upstream secret detail ${KEY}`); return; }
      res.setHeader('content-type', ttsType); res.end(Buffer.from('ID3-fake-audio'));
    });
  });
  hook = createServer((req, res) => {
    seen.hookAuth = req.headers.authorization;
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { seen.hook.push(JSON.parse(b)); res.end('ok'); });
  });
  const [sp, tp, hp] = await Promise.all([listen(stt), listen(tts), listen(hook)]);
  dir = mkdtempSync(join(tmpdir(), 'sb-srv-'));
  web = join(dir, 'web');
  mkdirSync(join(web, 'assets'), { recursive: true });
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>t</title>');
  writeFileSync(join(web, 'assets', 'app.js'), 'console.log(1)');
  daemon = await startDaemon({
    dataDir: dir, port: 0, token: TOKEN, webRoot: web,
    voice: {
      stt: { url: `http://127.0.0.1:${sp}/v1/audio/transcriptions`, key: KEY, model: 'whisper-1' },
      tts: { url: `http://127.0.0.1:${tp}/v1/audio/speech`, model: 'tts-1', voice: 'alloy' },
    },
    webhook: { url: `http://127.0.0.1:${hp}/hook`, token: 'hook-secret' },
  });
  port = daemon.port; base = `http://127.0.0.1:${port}`;
});
afterAll(async () => { await daemon.close(); stt.close(); tts.close(); hook.close(); });

describe('auth and network hygiene', () => {
  it('serves health without a token but nothing else under /api', async () => {
    expect((await fetch(`${base}/api/health`)).status).toBe(200);
    expect((await fetch(`${base}/api/config`)).status).toBe(401);
    expect((await fetch(`${base}/api/config`, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    expect((await fetch(`${base}/api/config?token=${TOKEN}`)).status).toBe(401); // query tokens are WS-only
    const cfg = await (await api('/api/config')).json();
    expect(cfg.voice).toEqual({ stt: true, tts: true });
  });
  it('rejects foreign Host and Origin headers even with a valid token', async () => {
    expect(await rawGet('/api/config', { host: 'evil.example', authorization: `Bearer ${TOKEN}` })).toBe(403);
    expect(await rawGet('/api/config', { host: `127.0.0.1:${port}`, origin: 'https://evil.example', authorization: `Bearer ${TOKEN}` })).toBe(403);
    expect(await rawGet('/b/main', { host: 'evil.example' })).toBe(403);
  });
  it('rejects websocket connections without a token or from a foreign origin', async () => {
    await expect(connect('main', { token: null })).rejects.toThrow(/401/);
    await expect(connect('main', { token: 'nope' })).rejects.toThrow(/401/);
    await expect(connect('main', { origin: 'https://evil.example' })).rejects.toThrow(/401/);
  });
  it('serves the page with a strict CSP and blocks path traversal', async () => {
    const r = await fetch(`${base}/b/main`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect((await fetch(`${base}/assets/app.js`)).status).toBe(200);
    expect(await rawGet('/..%2f..%2f..%2fetc%2fpasswd', { host: `127.0.0.1:${port}` })).toBe(404);
    expect(await rawGet('/%2e%2e/%2e%2e/etc/passwd', { host: `127.0.0.1:${port}` })).toBe(404);
  });
  it('validates board ids before they reach the filesystem', async () => {
    for (const board of ['../evil', 'a/b', '.hidden', 'x'.repeat(65)]) {
      const r = await tool('board_get', { board });
      expect(r.status).toBe(400);
    }
  });
});

describe('agent tool loop', () => {
  it('draws, presents and reads back', async () => {
    const d = await tool('board_draw', { board: 'loop', ops: [
      { op: 'section', id: 'hld', title: 'High level' },
      { op: 'node', id: 'api', label: 'API', section: 'hld' }, { op: 'node', id: 'db', label: 'DB', section: 'hld', kind: 'store' },
      { op: 'edge', from: 'api', to: 'db' },
    ] });
    expect(d.status).toBe(200);
    expect(d.body.changed).toEqual(expect.arrayContaining(['hld', 'api', 'db', 'api:db']));
    const p = await tool('board_present', { board: 'loop', steps: [{ id: 's1', say: 'Overview.', section: 'hld', show: ['api'] }, { id: 's2', say: 'Storage.', show: ['db', 'ghost'] }] });
    expect(p.body.warnings.join()).toMatch(/ghost/);
    const g = await tool('board_get', { board: 'loop' });
    expect(g.body.script.map((s: any) => s.id)).toEqual(['s1', 's2']);
    const bad = await tool('board_draw', { board: 'loop', ops: [{ op: 'edge', from: 'api', to: 'missing' }] });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/unknown node 'missing'/);
  });
  it('returns schema errors in plain words', async () => {
    const r = await tool('board_draw', { ops: [{ op: 'node', id: 'x' }] });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/label/);
  });
});

describe('user -> agent feedback loop', () => {
  it('attaches user questions to the next tool result and logs them in the transcript', async () => {
    const { ws, msgs } = await connect('fb');
    await until(() => msgs.some((m) => m.t === 'state' && m.reset));
    ws.send(JSON.stringify({ t: 'event', event: { type: 'stop', stepId: 's1' } }));
    ws.send(JSON.stringify({ t: 'event', event: { type: 'question', text: 'Why a queue here?', via: 'voice', stepId: 's1', selection: ['api'] } }));
    await until(() => daemon.events.pending('fb') >= 2);
    const g = await tool('board_get', { board: 'fb', full: true });
    expect(g.body.user_events.map((e: any) => e.type)).toEqual(['stop', 'question']);
    expect(g.body.user_events[1]).toMatchObject({ text: 'Why a queue here?', via: 'voice', selection: ['api'] });
    expect(g.body.board.log.at(-1)).toMatchObject({ role: 'user', text: 'Why a queue here?' });
    expect((await tool('board_get', { board: 'fb' })).body.user_events).toBeUndefined(); // delivered once
    ws.close();
  });
  it('wakes a long-poll when the user speaks and reports script completion', async () => {
    const { ws } = await connect('poll');
    const t0 = Date.now();
    const poll = tool('board_events', { board: 'poll', wait_seconds: 10 });
    setTimeout(() => ws.send(JSON.stringify({ t: 'event', event: { type: 'question', text: 'hello?', via: 'text' } })), 80);
    const r = await poll;
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(r.body.events[0]).toMatchObject({ type: 'question', text: 'hello?' });
    ws.send(JSON.stringify({ t: 'playback', playback: { stepId: 's2', status: 'done' } }));
    await until(() => daemon.events.pending('poll') === 1);
    expect((await tool('board_events', { board: 'poll' })).body.events[0].type).toBe('done');
    ws.close();
  });
  it('pins nodes the user moves and tells the agent', async () => {
    await tool('board_draw', { board: 'mv', ops: [{ op: 'node', id: 'a', label: 'A' }] });
    const { ws } = await connect('mv');
    ws.send(JSON.stringify({ t: 'moved', moves: [{ id: 'a', x: 321, y: 123 }, { id: 'ghost', x: 1, y: 1 }] }));
    await until(() => daemon.events.pending('mv') === 1);
    const g = await tool('board_get', { board: 'mv', full: true });
    expect(g.body.board.nodes[0]).toMatchObject({ x: 321, y: 123 });
    expect(g.body.user_events[0]).toMatchObject({ type: 'edited', ids: ['a'] });
    ws.close();
  });
  it('applies the edits sent with Send to agent, tells the agent with the note, and answers the page', async () => {
    await tool('board_draw', { board: 'collab', ops: [{ op: 'node', id: 'gw', label: 'Gateway' }, { op: 'node', id: 'db', label: 'DB' }, { op: 'edge', from: 'gw', to: 'db' }] });
    const { ws, msgs } = await connect('collab');
    ws.send(JSON.stringify({ t: 'send', note: 'Rate limit before the gateway', stepId: 's1', edits: {
      added: [{ ref: 'k1', label: 'Rate limiter', shape: 'box', x: 900, y: 40 }],
      connected: [{ ref: 'a1', from: 'new:k1', to: 'gw', label: 'allows' }],
      renamed: [{ id: 'db', label: 'Orders DB' }],
      removed: ['gw:db'],
    } }));
    await until(() => msgs.some((m) => m.t === 'sent'));
    expect(msgs.find((m) => m.t === 'sent')).toMatchObject({ ok: true, refs: ['k1', 'a1'] });
    const g = await tool('board_get', { board: 'collab', full: true });
    const b = g.body.board;
    expect(b.nodes.find((n: any) => n.id === 'rate-limiter')).toMatchObject({ label: 'Rate limiter', x: 900, y: 40 });
    expect(b.nodes.find((n: any) => n.id === 'db').label).toBe('Orders DB');
    expect(b.edges.map((e: any) => e.id)).toEqual(['rate-limiter:gw']);
    expect(b.log.at(-1)).toMatchObject({ role: 'user', stepId: 's1' });
    expect(b.log.at(-1).text).toContain('Rate limit before the gateway');
    const ev = g.body.user_events.find((e: any) => e.type === 'board_edits');
    expect(ev).toMatchObject({
      note: 'Rate limit before the gateway', stepId: 's1',
      added: [{ id: 'rate-limiter', label: 'Rate limiter', kind: 'default' }],
      connected: ['rate-limiter:gw'], renamed: [{ id: 'db', from: 'DB', to: 'Orders DB' }], removed: ['gw:db'],
    });
    expect((await tool('board_draw', { board: 'collab', ops: [{ op: 'undo' }] })).status).toBe(200); // the agent can undo them like its own
    expect((await tool('board_get', { board: 'collab', full: true })).body.board.nodes.map((n: any) => n.id)).toEqual(['gw', 'db']);
    ws.close();
  });
  it('answers Send to agent with an error when nothing is left to apply', async () => {
    await tool('board_draw', { board: 'collab2', ops: [{ op: 'node', id: 'a', label: 'A' }] });
    const { ws, msgs } = await connect('collab2');
    ws.send(JSON.stringify({ t: 'send', edits: { added: [], connected: [], renamed: [{ id: 'gone', label: 'x' }], removed: [] } }));
    await until(() => msgs.some((m) => m.t === 'sent'));
    expect(msgs.find((m) => m.t === 'sent')).toMatchObject({ ok: false });
    expect(daemon.events.pending('collab2')).toBe(0);
    ws.send(JSON.stringify({ t: 'send', edits: { added: [{ ref: 'x', label: 'y'.repeat(600), shape: 'box', x: 0, y: 0 }], connected: [], renamed: [], removed: [] } }));
    await new Promise((r) => setTimeout(r, 100)); // over the schema's limit: dropped like any malformed message
    expect(msgs.filter((m) => m.t === 'sent')).toHaveLength(1);
    ws.close();
  });
  it('pushes say and cue messages to the page and warns when nobody is watching', async () => {
    const none = await tool('board_say', { board: 'speak', text: 'nobody home' });
    expect(none.body.spoken).toBe(false);
    const { ws, msgs } = await connect('speak');
    await tool('board_say', { board: 'speak', text: 'Hello' });
    await tool('board_cue', { board: 'speak', cues: [{ cue: 'focus', target: 'nothing' }, { cue: 'play' }] });
    await until(() => msgs.some((m) => m.t === 'say') && msgs.some((m) => m.t === 'cues'));
    expect(msgs.find((m) => m.t === 'say').text).toBe('Hello');
    ws.close();
  });
  it('ignores malformed or oversized client messages without crashing', async () => {
    const { ws } = await connect('junk');
    ws.send('not json'); ws.send(JSON.stringify({ t: 'event', event: { type: 'question', text: 'x'.repeat(5000), via: 'text' } })); ws.send(JSON.stringify({ t: 'moved', moves: 'no' }));
    await new Promise((r) => setTimeout(r, 100));
    expect(daemon.events.pending('junk')).toBe(0);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
  });
  it('forwards user events to the webhook with its bearer token', async () => {
    const { ws } = await connect('wh');
    ws.send(JSON.stringify({ t: 'event', event: { type: 'question', text: 'ping', via: 'text' } }));
    await until(() => seen.hook.some((h) => h.board === 'wh'));
    expect(seen.hook.find((h) => h.board === 'wh')).toMatchObject({ source: 'specboard', board: 'wh', event: { type: 'question', text: 'ping' } });
    expect(seen.hookAuth).toBe('Bearer hook-secret');
    ws.close();
  });
});

describe('one page presents each board', () => {
  const send = (ws: WebSocket, m: object) => ws.send(JSON.stringify(m));
  /** What a page reports, echoing the newest hush it has heard (a page that has not been hushed has heard none). */
  const epochOf = (msgs: any[]) => msgs.filter((m) => m.t === 'hush').at(-1)?.epoch ?? 0;
  const report = (status: string, stepId = 's1', seen = 0) => ({ t: 'playback', playback: { stepId, status }, seen });
  const playing = (stepId = 's1', seen = 0) => report('playing', stepId, seen);
  const settle = () => new Promise((r) => setTimeout(r, 80));
  const count = (msgs: any[], t: string) => msgs.filter((m) => m.t === t).length;
  const playback = async (board: string) => (await tool('board_get', { board })).body.playback;

  it('hushes the other pages when the user starts presenting in one, and only then', async () => {
    const a = await connect('one'), b = await connect('one'), other = await connect('elsewhere');
    send(a.ws, playing());
    await until(() => count(b.msgs, 'hush') === 1);
    expect(count(a.msgs, 'hush')).toBe(0);
    send(b.ws, playing('s1', epochOf(b.msgs)));
    await until(() => count(a.msgs, 'hush') === 1);
    send(b.ws, playing('s2', epochOf(b.msgs))); // already presenting: later steps hush nobody
    await settle();
    expect(count(a.msgs, 'hush')).toBe(1);
    expect(count(other.msgs, 'hush')).toBe(0); // another board is untouched
    [a, b, other].forEach((c) => c.ws.close());
  });

  it('sends the agent\'s spoken replies and audible cues only to the presenting page', async () => {
    const a = await connect('two'), b = await connect('two');
    send(a.ws, playing());
    await until(() => count(b.msgs, 'hush') === 1);
    const said = await tool('board_say', { board: 'two', text: 'Hi' });
    const cued = await tool('board_cue', { board: 'two', cues: [{ cue: 'pulse', target: 'all' }, { cue: 'play' }] });
    await tool('board_present', { board: 'two', steps: [{ id: 'x', say: 'hello' }], autoplay: true });
    await until(() => count(a.msgs, 'say') === 1 && count(a.msgs, 'cues') === 2);
    await settle();
    expect(said.body).toMatchObject({ spoken: true, viewers: 2 });
    expect(cued.body).toMatchObject({ sent: true, viewers: 2 });
    expect(count(b.msgs, 'say')).toBe(0);
    expect(b.msgs.filter((m) => m.t === 'cues').map((m) => m.cues)).toEqual([[{ cue: 'pulse', target: 'all' }]]); // visual only
    expect(a.msgs.filter((m) => m.t === 'cues').map((m) => m.cues.length)).toEqual([2, 1]); // everything, plus the autoplay
    expect(said.body).toBeTruthy();
    const hiAt = b.msgs.findIndex((m) => m.t === 'patch' && m.patch.log?.add?.some((l: any) => l.text === 'Hi'));
    expect(hiAt).toBeGreaterThan(-1); // the transcript still reaches it, as a patch carrying just that line
    expect(Object.keys(b.msgs[hiAt].patch).sort()).toEqual(['log', 'nextLogId', 'rev']);
    a.ws.close(); b.ws.close();
  });

  it('does not let a page that is not presenting rewrite the shared playback or transcript', async () => {
    const a = await connect('three'), b = await connect('three');
    send(a.ws, playing('s1'));
    await until(() => count(b.msgs, 'hush') === 1);
    send(b.ws, { ...report('paused', 'zzz', epochOf(b.msgs)), entry: { stepId: 'zzz', text: 'ghost' } });
    await settle();
    expect(await playback('three')).toEqual({ stepId: 's1', status: 'playing' });
    expect((await tool('board_get', { board: 'three', full: true })).body.board.log).toHaveLength(0);
    a.ws.close(); b.ws.close();
  });

  it('ignores a report sent before the page heard it was hushed, so a race cannot silence both pages', async () => {
    const a = await connect('race'), b = await connect('race');
    send(a.ws, playing('s1'));
    await until(() => count(b.msgs, 'hush') === 1);
    send(b.ws, playing('s2', epochOf(b.msgs))); // the user presses Play in B: A is hushed
    await until(() => count(a.msgs, 'hush') === 1);
    const hushedB = count(b.msgs, 'hush');
    send(a.ws, playing('s1', 0)); // A's next-step report, already in flight when the hush went out
    await settle();
    expect(count(b.msgs, 'hush')).toBe(hushedB); // B keeps the floor
    expect(await playback('race')).toEqual({ stepId: 's2', status: 'playing' });
    send(a.ws, playing('s1', epochOf(a.msgs))); // but when the user presses Play in A afterwards, it does take over
    await until(() => count(b.msgs, 'hush') === hushedB + 1);
    a.ws.close(); b.ws.close();
  });

  it('keeps the floor with the page the user used when another page connects later', async () => {
    const a = await connect('late');
    send(a.ws, playing('s1')); // the user presses Play in the only page
    await untilAsync(async () => (await playback('late')).status === 'playing');
    const b = await connect('late'); // a second tab opens
    await tool('board_say', { board: 'late', text: 'for A' });
    await until(() => count(a.msgs, 'say') === 1);
    expect(count(b.msgs, 'say')).toBe(0);
    a.ws.close(); b.ws.close();
  });

  it('records that the talk stopped when a question in another page silences the presenter', async () => {
    const a = await connect('ask'), b = await connect('ask');
    send(a.ws, playing('s3'));
    await untilAsync(async () => (await playback('ask')).status === 'playing');
    send(b.ws, { t: 'event', event: { type: 'question', text: 'wait, why?', via: 'text' } }); // the user asks in the other tab
    await until(() => count(a.msgs, 'hush') === 1);
    await untilAsync(async () => (await playback('ask')).status === 'paused'); // nothing is talking, so the agent must not see "playing"
    expect((await playback('ask')).stepId).toBe('s3');
    a.ws.close(); b.ws.close();
  });

  it('gives the agent\'s audio to a page on screen rather than a newer background tab, until the user acts', async () => {
    const a = await connect('shown'), b = await connect('shown');
    send(b.ws, { t: 'visible', visible: false }); // b opened in the background
    await settle();
    await tool('board_say', { board: 'shown', text: 'to the visible one' });
    await until(() => count(a.msgs, 'say') === 1);
    expect(count(b.msgs, 'say')).toBe(0);
    send(b.ws, { t: 'event', event: { type: 'question', text: 'now me', via: 'text' } }); // acting in a page beats being on screen
    await until(() => count(a.msgs, 'hush') === 1);
    await tool('board_say', { board: 'shown', text: 'to the one used' });
    await until(() => count(b.msgs, 'say') === 1);
    a.ws.close(); b.ws.close();
  });

  it('lets a page that is not presenting move the shared position while nothing is playing', async () => {
    const a = await connect('idle'), b = await connect('idle');
    await settle();
    send(a.ws, report('paused', 's3')); // A connected first, so B is the default presenter and A is not
    await untilAsync(async () => (await playback('idle')).stepId === 's3');
    a.ws.close(); b.ws.close();
  });

  it('lets Stop in any page silence the presenter and marks playback paused', async () => {
    const a = await connect('four'), b = await connect('four');
    send(a.ws, playing());
    await until(() => count(b.msgs, 'hush') === 1);
    send(b.ws, { t: 'event', event: { type: 'stop' } });
    await until(() => count(a.msgs, 'hush') === 1);
    expect((await playback('four')).status).toBe('paused');
    a.ws.close(); b.ws.close();
  });

  it('moves to another page when the presenter leaves, and does not leave playback stuck on playing', async () => {
    const a = await connect('five'), b = await connect('five');
    send(a.ws, playing());
    await until(() => count(b.msgs, 'hush') === 1);
    a.ws.close();
    await settle();
    expect((await playback('five')).status).toBe('paused');
    await tool('board_say', { board: 'five', text: 'still there?' });
    await until(() => count(b.msgs, 'say') === 1);
    b.ws.close();
  });

  it('defaults to the newest page until the user acts in an older one', async () => {
    const a = await connect('six'), b = await connect('six');
    await tool('board_say', { board: 'six', text: 'first' });
    await until(() => count(b.msgs, 'say') === 1);
    expect(count(a.msgs, 'say')).toBe(0);
    send(a.ws, { t: 'event', event: { type: 'question', text: 'me?', via: 'text' } });
    await until(() => count(b.msgs, 'hush') === 1);
    await tool('board_say', { board: 'six', text: 'second' });
    await until(() => count(a.msgs, 'say') === 1);
    expect(count(b.msgs, 'say')).toBe(1);
    a.ws.close(); b.ws.close();
  });
});

describe('snapshot', () => {
  it('fails clearly with no viewer, and round-trips through a connected page', async () => {
    expect((await tool('board_snapshot', { board: 'snap' })).body.error).toMatch(/no browser/);
    const { ws, msgs } = await connect('snap');
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    ws.on('message', async (d) => {
      const m = JSON.parse(d.toString());
      if (m.t === 'snapshot') await api(`/api/snapshots/${m.reqId}`, { method: 'POST', body: png, headers: { 'content-type': 'image/png' } });
    });
    const r = await tool('board_snapshot', { board: 'snap' });
    expect(r.status).toBe(200);
    expect(Buffer.from(r.body.image.base64, 'base64').equals(png)).toBe(true);
    void msgs;
    ws.close();
  });
});

describe('voice proxies', () => {
  it('transcribes via the configured upstream without leaking its key', async () => {
    const r = await api('/api/stt', { method: 'POST', body: Buffer.from('fake-webm'), headers: { 'content-type': 'audio/webm;codecs=opus' } });
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(JSON.parse(text).text).toBe('hello board');
    expect(text).not.toContain(KEY);
    expect(seen.sttAuth).toBe(`Bearer ${KEY}`);
  });
  it('rejects unsupported and oversized audio', async () => {
    expect((await api('/api/stt', { method: 'POST', body: 'x', headers: { 'content-type': 'text/html' } })).status).toBe(415);
    const big = Buffer.alloc(10 * 1024 * 1024 + 1);
    expect((await api('/api/stt', { method: 'POST', body: big, headers: { 'content-type': 'audio/webm' } })).status).toBe(413);
  });
  it('synthesizes speech, caches repeated lines, and hides upstream error details', async () => {
    const ok = await api('/api/tts', { method: 'POST', body: JSON.stringify({ text: 'Hi' }), headers: { 'content-type': 'application/json' } });
    expect(ok.headers.get('content-type')).toBe('audio/mpeg');
    expect((await ok.arrayBuffer()).byteLength).toBe(14);
    // Repeated identical request hits TtsCache without re-calling upstream
    const hit = await api('/api/tts', { method: 'POST', body: JSON.stringify({ text: 'Hi' }), headers: { 'content-type': 'application/json' } });
    expect(hit.status).toBe(200);
    expect(hit.headers.get('cache-control')).toBe('private, max-age=3600');
    expect((await api('/api/tts', { method: 'POST', body: JSON.stringify({ text: '' }) })).status).toBe(400);
    expect((await api('/api/tts', { method: 'POST', body: JSON.stringify({ text: 'x'.repeat(2001) }) })).status).toBe(400);
    ttsStatus = 500;
    const bad = await api('/api/tts', { method: 'POST', body: JSON.stringify({ text: 'Hi-err' }) });
    ttsStatus = 200;
    expect(bad.status).toBe(502);
    expect(await bad.text()).not.toContain(KEY);
  });
  it('passes a narration speed to the voice server, and leaves it out at 1x', async () => {
    const tts = (body: unknown) => api('/api/tts', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
    expect((await tts({ text: 'Speed-default' })).status).toBe(200);
    expect(seen.ttsBody).toEqual({ model: 'tts-1', input: 'Speed-default', voice: 'alloy', response_format: 'mp3' });
    expect((await tts({ text: 'Speed-fast', speed: 1.5 })).status).toBe(200);
    expect(seen.ttsBody.speed).toBe(1.5);
    expect((await tts({ text: 'Speed-one', speed: 1 })).status).toBe(200);
    expect(seen.ttsBody).not.toHaveProperty('speed');
    for (const bad of [0, 0.1, 4.5, 'fast', null, Number.MAX_VALUE]) expect((await tts({ text: 'Hi', speed: bad })).status).toBe(400);
  });
  it('tells the agent whether a natural voice is set up, and offers Kokoro only until the user says no', async () => {
    const open = async (d: { port: number }) => (await (await fetch(`http://127.0.0.1:${d.port}/api/tools/board_open`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ board: 'v', open_browser: false }) })).json());
    const ready = await open(daemon);
    expect(ready.natural_voice).toBe(true);
    expect(ready.voice_setup).toBeUndefined();
    const home = mkdtempSync(join(tmpdir(), 'sb-voice-'));
    const d = await startDaemon({ dataDir: home, port: 0, token: TOKEN, webRoot: web, voice: {}, platform: 'darwin', openBrowser: () => {} });
    const offered = await open(d);
    expect(offered.natural_voice).toBe(false);
    expect(offered.voice_setup).toMatch(/Ask the user once/);
    expect(offered.voice_setup).toContain('specboard voice kokoro setup --yes');
    expect(offered.voice_setup).toContain('specboard voice kokoro decline');
    writeFileSync(join(home, 'voice.json'), JSON.stringify({ kokoro: 'declined' }));
    const declined = await open(d);
    expect(declined.natural_voice).toBe(false);
    expect(declined.voice_setup).toBeUndefined();
    await d.close();
    const win = await startDaemon({ dataDir: mkdtempSync(join(tmpdir(), 'sb-voice-')), port: 0, token: TOKEN, webRoot: web, voice: {}, platform: 'win32', openBrowser: () => {} });
    expect((await open(win)).voice_setup).toBeUndefined(); // setup does not run there
    await win.close();
  });
  it('reports 501 when voice is not configured', async () => {
    const d2 = await startDaemon({ dataDir: mkdtempSync(join(tmpdir(), 'sb-nv-')), port: 0, token: TOKEN, webRoot: web, voice: {} });
    const r = await fetch(`http://127.0.0.1:${d2.port}/api/stt`, { method: 'POST', body: 'x', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'audio/webm' } });
    expect(r.status).toBe(501);
    await d2.close();
  });
});

describe('persistence', () => {
  it('reloads boards after a restart', async () => {
    const d = mkdtempSync(join(tmpdir(), 'sb-persist-'));
    const a = await startDaemon({ dataDir: d, port: 0, token: TOKEN, webRoot: web, voice: {} });
    await fetch(`http://127.0.0.1:${a.port}/api/tools/board_draw`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ board: 'keep', ops: [{ op: 'node', id: 'n', label: 'Persisted' }] }) });
    await a.close();
    const b = await startDaemon({ dataDir: d, port: 0, token: TOKEN, webRoot: web, voice: {} });
    expect(b.store.open('keep').nodes[0]).toMatchObject({ id: 'n', label: 'Persisted' });
    await b.close();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Regression tests for the issues found in the v0 code and security reviews.
describe('hardening', () => {
  const rawUpgrade = (target: string, headers: Record<string, string>) => new Promise<string>((resolve) => {
    const sock = netConnect(port, '127.0.0.1');
    let out = '';
    sock.on('data', (d) => (out += d.toString()));
    sock.on('close', () => resolve(out));
    sock.on('error', () => resolve(out));
    const h = { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers };
    sock.write(`GET ${target} HTTP/1.1\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
    setTimeout(() => sock.destroy(), 400);
  });

  it('does not crash on malformed WebSocket upgrade targets or Host headers, and keeps serving', async () => {
    for (const target of ['//', '///x', '/ws?board=%', 'ws://evil/', '*']) {
      const out = await rawUpgrade(target, { Host: `127.0.0.1:${port}`, Origin: 'https://evil.example' });
      expect(out).not.toContain('101 Switching');
    }
    for (const host of ['a b', '[', '', 'evil.example']) await rawUpgrade('/ws?board=main', { Host: host });
    expect((await fetch(`${base}/api/health`)).status).toBe(200); // still alive
  });

  it('maps bad input to 4xx instead of 500', async () => {
    const post = (body: string, headers: Record<string, string> = {}) => api('/api/tools/board_draw', { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } });
    const bad = await post('{nope');
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/invalid JSON/);
    expect((await post('x'.repeat(2 * 1024 * 1024))).status).toBe(413);
    expect(await rawGet('/%E0%A4%A', { host: `127.0.0.1:${port}` })).toBe(400);
    expect(await rawGet('/%', { host: `127.0.0.1:${port}` })).not.toBe(500);
    const snap = await api('/api/snapshots/00000000-0000-0000-0000-000000000000', { method: 'POST', body: Buffer.alloc(9 * 1024 * 1024), headers: { 'content-type': 'image/png' } });
    expect(snap.status).toBe(413);
  });

  it('puts the CSP on every HTML response, however it is reached', async () => {
    for (const path of ['/', '/b/x', '/index.html']) {
      const r = await fetch(`${base}${path}`);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toContain('text/html');
      expect(r.headers.get('content-security-policy')).toContain("default-src 'self'");
      expect(r.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('proves it holds the token before anyone sends it, and never reveals it', async () => {
    const nonce = 'ab12'.repeat(8);
    const r = await (await fetch(`${base}/api/health?nonce=${nonce}`)).json();
    expect(r.proof).toBe(healthProof(TOKEN, nonce));
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect((await (await fetch(`${base}/api/health`)).json()).proof).toBeUndefined();
    expect((await (await fetch(`${base}/api/health?nonce=nothex`)).json()).proof).toBeUndefined();
  });

  it('trades a single-use launch code for a scoped HttpOnly Host cookie (never leaking the master token)', async () => {
    const { code } = await (await api('/api/launch', { method: 'POST' })).json();
    const exchange = (c: unknown, headers: Record<string, string> = {}) => fetch(`${base}/api/session`, { method: 'POST', body: JSON.stringify({ code: c }), headers: { 'content-type': 'application/json', ...headers } });
    expect((await fetch(`${base}/api/launch`, { method: 'POST' })).status).toBe(401); // minting needs the token
    expect((await exchange(code, { origin: 'https://evil.example' })).status).toBe(403);
    const ok = await exchange(code, { origin: base });
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body).toMatchObject({ ok: true, role: 'host' });
    expect(typeof body.csrfToken).toBe('string');
    expect(body.csrfToken.length).toBeGreaterThanOrEqual(16);
    expect(JSON.stringify(body)).not.toContain(TOKEN);
    const setCookie = ok.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('sb_host_sid=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    const cookie = setCookie.split(';')[0]!;
    // Host cookie works on browser UI endpoints but is explicitly forbidden on agent tool/launch endpoints
    expect((await fetch(`${base}/api/config`, { headers: { cookie } })).status).toBe(200);
    expect((await fetch(`${base}/api/tools/board_get`, { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-specboard-req': '1' }, body: '{}' })).status).toBe(403);
    expect((await fetch(`${base}/api/launch`, { method: 'POST', headers: { cookie, 'x-specboard-req': '1' } })).status).toBe(403);
    expect((await exchange(code)).status).toBe(401); // already used
    for (const bad of ['', 'nope', null, 42, { a: 1 }]) expect((await exchange(bad)).status).toBe(401);
  });

  it('opens the browser with a launch code, never the token, and the agent sees neither', async () => {
    const opened: string[] = [];
    const d = await startDaemon({ dataDir: mkdtempSync(join(tmpdir(), 'sb-open-')), port: 0, token: TOKEN, webRoot: web, voice: {}, openBrowser: (u) => opened.push(u) });
    const r = await fetch(`http://127.0.0.1:${d.port}/api/tools/board_open`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ board: 'o' }) });
    const text = await r.text();
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatch(/\/b\/o#c=[\w-]{20,}$/);
    expect(opened[0]).not.toContain(TOKEN);
    const code = opened[0]!.split('#c=')[1]!;
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(code);
    await d.close();
  });

  it('lets helper commands read without consuming the user\'s pending events', async () => {
    const { ws } = await connect('keep');
    ws.send(JSON.stringify({ t: 'event', event: { type: 'question', text: 'do not lose me', via: 'text' } }));
    await until(() => daemon.events.pending('keep') === 1);
    const peek = await api('/api/tools/board_get', { method: 'POST', body: JSON.stringify({ board: 'keep' }), headers: { 'content-type': 'application/json', 'x-specboard-events': 'none' } });
    expect((await peek.json()).user_events).toBeUndefined();
    expect((await tool('board_get', { board: 'keep' })).body.user_events[0].text).toBe('do not lose me');
    ws.close();
  });

  it('survives a corrupt board file on connect and keeps the bad file aside', async () => {
    writeFileSync(join(dir, 'boards', 'rotten.json'), '{definitely not json');
    const { ws, msgs } = await connect('rotten');
    await until(() => msgs.some((m) => m.t === 'state'));
    expect(msgs.find((m) => m.t === 'state').board.nodes).toEqual([]);
    expect(readdirSync(join(dir, 'boards')).some((f) => f.startsWith('rotten.json.corrupt-'))).toBe(true);
    expect(existsSync(join(dir, 'boards', 'rotten.json'))).toBe(false);
    ws.close();
    expect((await fetch(`${base}/api/health`)).status).toBe(200);
  });

  it('caps connections per board', async () => {
    const open: WebSocket[] = [];
    for (let i = 0; i < 16; i++) open.push((await connect('crowd')).ws);
    await expect(connect('crowd')).rejects.toThrow();
    for (const w of open) w.close();
  });

  it('rejects reserved ids and absurd coordinates through the tool API', async () => {
    const reserved = await tool('board_draw', { board: 'rsv', ops: [{ op: 'node', id: 'constructor', label: 'x' }] });
    expect(reserved.status).toBe(400);
    expect(reserved.body.error).toMatch(/reserved/);
    expect((await tool('board_draw', { board: 'rsv', ops: [{ op: 'node', id: 'a', label: 'x', x: 1e308, y: 0 }] })).status).toBe(400);
    const { ws } = await connect('rsv');
    ws.send(JSON.stringify({ t: 'moved', moves: [{ id: 'a', x: 1e308, y: 0 }] }));
    await new Promise((r) => setTimeout(r, 80));
    expect(daemon.events.pending('rsv')).toBe(0);
    ws.close();
  });

  it('refuses a goto that would loop', async () => {
    const r = await tool('board_present', { board: 'loopy', steps: [{ id: 'a', say: 'x' }, { id: 'b', say: 'y', cues: [{ cue: 'goto', step: 'a' }] }] });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/must jump forward/);
  });

  it('does not relay a non-audio upstream response as speech', async () => {
    ttsType = 'text/html';
    const r = await api('/api/tts', { method: 'POST', body: JSON.stringify({ text: 'Hi-html' }) });
    ttsType = 'audio/mpeg';
    expect(r.status).toBe(502);
    expect(await r.text()).not.toContain('ID3');
  });
});

describe('board updates are sent as patches', () => {
  const send = (ws: WebSocket, m: object) => ws.send(JSON.stringify(m));
  /** The board as a page holds it: the last full state, with every later patch applied in order. */
  const pageBoard = (msgs: any[]) => {
    let board: any, seq = -1;
    for (const m of msgs) {
      if (m.t === 'state') { board = m.board; seq = m.seq; }
      if (m.t === 'patch') { expect(m.seq).toBe(seq + 1); board = applyPatch(board, m.patch); seq = m.seq; }
    }
    return board;
  };

  it('keeps every page equal to the server board, with numbered patches after one full state', async () => {
    const a = await connect('delta');
    await until(() => a.msgs.some((m) => m.t === 'state'));
    await tool('board_draw', { board: 'delta', ops: [{ op: 'section', id: 'api', title: 'API' }, { op: 'node', id: 'gw', label: 'Gateway', section: 'api' }, { op: 'node', id: 'db', label: 'DB', kind: 'store', section: 'api' }, { op: 'edge', from: 'gw', to: 'db' }] });
    const b = await connect('delta'); // joins midway: its full state continues the numbering
    await until(() => b.msgs.some((m) => m.t === 'state'));
    await tool('board_say', { board: 'delta', text: 'One line' });
    await tool('board_draw', { board: 'delta', ops: [{ op: 'update', id: 'gw', label: 'API gateway' }, { op: 'remove', id: 'db' }] });
    await tool('board_draw', { board: 'delta', ops: [{ op: 'undo' }] });
    await until(() => a.msgs.filter((m) => m.t === 'patch').length >= 4 && b.msgs.filter((m) => m.t === 'patch').length >= 3);
    const server = { board: daemon.store.open('delta') };
    for (const c of [a, b]) {
      const page = pageBoard(c.msgs);
      expect(page.nodes).toEqual(server.board.nodes);
      expect(page.edges).toEqual(server.board.edges);
      expect(page.sections).toEqual(server.board.sections);
      expect(page.log).toEqual(server.board.log);
      expect(c.msgs.filter((m) => m.t === 'state')).toHaveLength(1); // nothing re-sent the whole board
    }
    a.ws.close(); b.ws.close();
  });

  it('sends the whole board again to a page that asks to resync', async () => {
    const a = await connect('resync');
    await until(() => a.msgs.some((m) => m.t === 'state'));
    await tool('board_draw', { board: 'resync', ops: [{ op: 'node', id: 'x', label: 'X' }] });
    await until(() => a.msgs.some((m) => m.t === 'patch'));
    send(a.ws, { t: 'resync' });
    await until(() => a.msgs.filter((m) => m.t === 'state').length === 2);
    const again = a.msgs.filter((m) => m.t === 'state')[1];
    expect(again.board.nodes.map((n: any) => n.id)).toContain('x');
    expect(again.seq).toBe(a.msgs.filter((m) => m.t === 'patch').at(-1).seq); // patches continue from it
    expect(again.reset).toBe(false); // a resync never restarts playback
    a.ws.close();
  });
});
