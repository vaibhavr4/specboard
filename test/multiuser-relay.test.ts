import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { startRelay, type RelayServer } from '../packages/relay/server.js';
import {
  buildAad, decryptPayload, deriveRoomKeys, encryptPayload, importHostVerifyKey, roomIdFromPubKey, type RoomKeys,
} from '../src/shared/crypto.js';
import type { ClientMsg, ServerMsg } from '../src/shared/protocol.js';
import type { PeerToRelayFrame, RelayToPeerFrame } from '../src/shared/relay-protocol.js';
import { startDaemon, type Daemon } from '../src/daemon/server.js';

const TOKEN = 'multiuser-master-token-0123456789abcdef';
const VALID_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

let daemon: Daemon;
let relay: RelayServer;
let daemonBase: string;
let relayBase: string;
let dataDir: string;

const until = async (cond: () => boolean, ms = 3500) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 15));
  }
};

const api = (path: string, init: RequestInit = {}) =>
  fetch(`${daemonBase}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...(init.headers as object) },
  });

const tool = async (name: string, args: object = {}) => {
  const r = await api(`/api/tools/${name}`, { method: 'POST', body: JSON.stringify(args) });
  return { status: r.status, body: (await r.json()) as any };
};

interface GuestHandle {
  ws: WebSocket;
  roomId: string;
  peerId: string;
  keys: RoomKeys;
  hostVerifyKey: CryptoKey;
  msgs: ServerMsg[];
  presence: any[];
  controls: RelayToPeerFrame[];
  send(msg: ClientMsg): Promise<void>;
  sendPresence(pointer: { x: number; y: number }): Promise<void>;
  close(): void;
}

async function joinViaRelay(shareUrl: string, name: string): Promise<GuestHandle> {
  const u = new URL(shareUrl);
  const roomId = u.pathname.replace(/^\/r\//, '');
  const hash = new URLSearchParams(u.hash.replace(/^#/, ''));
  const keyB64 = hash.get('k')!;
  const hostPub = hash.get('h')!;
  const invite = hash.get('i')!;
  expect(await roomIdFromPubKey(hostPub)).toBe(roomId);
  const keys = await deriveRoomKeys(keyB64, roomId);
  const hostVerifyKey = await importHostVerifyKey(hostPub);

  const joinRes = await fetch(`${u.origin}/r/${roomId}/api/join`, {
    method: 'POST',
    headers: {
      origin: u.origin,
      'content-type': 'application/json',
      'x-specboard-req': '1',
    },
    body: JSON.stringify({ invite, name }),
  });
  expect(joinRes.status).toBe(200);
  const joinBody = (await joinRes.json()) as { peerId: string };
  const cookie = (joinRes.headers.get('set-cookie') ?? '').split(';')[0]!;
  expect(cookie).toContain('sb_guest_sid=');

  const msgs: ServerMsg[] = [];
  const presence: any[] = [];
  const controls: RelayToPeerFrame[] = [];
  let peerId = joinBody.peerId;
  let epoch = 1;
  let g2hCounter = 0;
  let presCounter = 0;
  let lastHostCounter = 0;
  let recvChain = Promise.resolve();

  const ws = await new Promise<WebSocket>((resolve, reject) => {
    const sock = new WebSocket(`${u.origin.replace(/^http/, 'ws')}/r/${roomId}/ws`, {
      origin: u.origin,
      headers: { cookie },
    });
    sock.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as RelayToPeerFrame;
      if (frame.t === 'session') {
        peerId = frame.peerId;
        epoch = frame.epoch;
        g2hCounter = 0;
        presCounter = 0;
        controls.push(frame);
      } else if (frame.t === 'e2ee') {
        recvChain = recvChain.then(async () => {
          const c = frame.env.c ?? 0;
          if (c <= lastHostCounter) return;
          const recipient = frame.scope === 'peer' ? peerId : 'all';
          const aad = buildAad({ roomId, dir: 'h2g', sender: 'host', recipient, counter: c, epoch: frame.env.e ?? 0 });
          const dec = await decryptPayload<ServerMsg>(keys.h2g, frame.env, aad, { verifyKey: hostVerifyKey });
          lastHostCounter = c;
          msgs.push(dec);
        });
      } else if (frame.t === 'e2ee_presence') {
        recvChain = recvChain.then(async () => {
          const aad = buildAad({
            roomId,
            dir: 'presence',
            sender: frame.peerId,
            recipient: 'all',
            counter: frame.env.c ?? 0,
            epoch: frame.env.e ?? 0,
          });
          const dec = await decryptPayload<any>(keys.presence, frame.env, aad);
          presence.push({ peerId: frame.peerId, data: dec });
        });
      } else {
        controls.push(frame);
      }
    });
    sock.once('open', () => resolve(sock));
    sock.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    sock.once('error', reject);
  });

  // Wait for the initial session frame so epoch is authoritative
  await until(() => controls.some((c) => c.t === 'session'));

  return {
    ws,
    roomId,
    peerId,
    keys,
    hostVerifyKey,
    msgs,
    presence,
    controls,
    send: async (msg: ClientMsg) => {
      const c = ++g2hCounter;
      const aad = buildAad({ roomId, dir: 'g2h', sender: peerId, recipient: 'host', counter: c, epoch });
      const env = await encryptPayload(keys.g2h, msg, aad, { counter: c, epoch });
      const frame: PeerToRelayFrame = { t: 'e2ee', env };
      ws.send(JSON.stringify(frame));
    },
    sendPresence: async (pointer) => {
      const c = ++presCounter;
      const aad = buildAad({ roomId, dir: 'presence', sender: peerId, recipient: 'all', counter: c, epoch });
      const env = await encryptPayload(keys.presence, { t: 'presence', pointer }, aad, { counter: c, epoch });
      const frame: PeerToRelayFrame = { t: 'e2ee_presence', env };
      ws.send(JSON.stringify(frame));
    },
    close: () => ws.close(),
  };
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'sb-mu-'));
  const webRoot = join(dataDir, 'web');
  mkdirSync(join(webRoot, 'assets'), { recursive: true });
  writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>specboard</title>');
  writeFileSync(join(webRoot, 'assets', 'app.js'), 'console.log("ok")');

  relay = await startRelay({ host: '127.0.0.1', port: 0, webRoot, graceMs: 1500 });
  relayBase = `http://127.0.0.1:${relay.port}`;

  daemon = await startDaemon({
    dataDir,
    port: 0,
    token: TOKEN,
    webRoot,
    voice: {},
    relayUrl: relayBase,
  });
  daemonBase = `http://127.0.0.1:${daemon.port}`;
});

afterAll(async () => {
  await daemon.close();
  await relay.close();
});

describe('Topology B-E2EE multi-user collaborative flow', () => {
  it('runs full E2EE team room: share, 1-hop cursors, RBAC, Team Chat, framing, DLP, Queue Hold Guard, snapshot, moderation & unshare', async () => {
    // 1. Agent draws & sets script
    const draw = await tool('board_draw', {
      board: 'team',
      ops: [
        { op: 'section', id: 'core', title: 'Core' },
        { op: 'node', id: 'api', label: 'API Gateway', section: 'core' },
        { op: 'node', id: 'db', label: 'Ledger DB', kind: 'store', section: 'core' },
        { op: 'edge', from: 'api', to: 'db', label: 'writes' },
      ],
    });
    expect(draw.status).toBe(200);
    await tool('board_present', {
      board: 'team',
      steps: [{ id: 's1', say: 'Here is the core flow.', section: 'core', show: ['api', 'db'] }],
    });

    // 2. Host opens a loopback browser tab via scoped HttpOnly cookie
    const { code } = await (await api('/api/launch', { method: 'POST' })).json();
    const sessRes = await fetch(`${daemonBase}/api/session`, {
      method: 'POST',
      headers: { origin: daemonBase, 'content-type': 'application/json', 'x-specboard-req': '1' },
      body: JSON.stringify({ code }),
    });
    expect(sessRes.status).toBe(200);
    const hostCookie = (sessRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    const hostMsgs: ServerMsg[] = [];
    const hostWs = await new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws?board=team`, {
        origin: daemonBase,
        headers: { cookie: hostCookie },
      });
      ws.on('message', (d) => hostMsgs.push(JSON.parse(d.toString())));
      ws.once('open', () => resolve(ws));
      ws.once('error', reject);
    });
    await until(() => hostMsgs.some((m) => m.t === 'state'));

    // 3. Host shares board through the zero-knowledge Relay (editor invite)
    const shareRes = await fetch(`${daemonBase}/api/rooms/team/share`, {
      method: 'POST',
      headers: { cookie: hostCookie, origin: daemonBase, 'content-type': 'application/json', 'x-specboard-req': '1' },
      body: JSON.stringify({ relayUrl: relayBase, mode: 'team', role: 'editor' }),
    });
    expect(shareRes.status).toBe(200);
    const shareBody = (await shareRes.json()) as any;
    expect(shareBody.shareUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/r\/r_[\w-]+#k=[\w-]+&h=[\w-]+&i=[\w-]+$/);

    // Wait for bridge registration + active-rooms.json marker
    await until(() => daemon.room.info('team').relayState === 'connected');
    const activeFile = join(dataDir, 'active-rooms.json');
    expect(existsSync(activeFile)).toBe(true);
    expect(statSync(activeFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(activeFile, 'utf8')).activeSharedRooms).toBe(1);

    // Verify Relay security headers & CSWSH Origin protection
    const roomUrl = new URL(shareBody.shareUrl);
    const pageRes = await fetch(`${relayBase}${roomUrl.pathname}`);
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get('x-robots-tag')).toContain('noindex');
    expect(pageRes.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect((await fetch(`${relayBase}/robots.txt`)).status).toBe(200);
    const badOriginJoin = await fetch(`${relayBase}${roomUrl.pathname}/api/join`, {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json', 'x-specboard-req': '1' },
      body: JSON.stringify({ invite: 'x', name: 'Evil' }),
    });
    expect(badOriginJoin.status).toBe(403);

    // Mint commenter + viewer invites
    const bobInv = await (await api('/api/rooms/team/invites', { method: 'POST', body: JSON.stringify({ role: 'commenter' }) })).json();
    const priyaInv = await (await api('/api/rooms/team/invites', { method: 'POST', body: JSON.stringify({ role: 'viewer' }) })).json();

    // 4. Connect Alice (editor), Bob (commenter), Priya (viewer) over E2EE Relay
    const alice = await joinViaRelay(shareBody.shareUrl, 'Alice');
    const bob = await joinViaRelay(bobInv.invite.shareUrl, 'Bob');
    const priya = await joinViaRelay(priyaInv.invite.shareUrl, 'Priya');

    await until(() =>
      alice.msgs.some((m) => m.t === 'welcome')
      && bob.msgs.some((m) => m.t === 'welcome')
      && priya.msgs.some((m) => m.t === 'welcome')
    );

    // Non-host welcome redacts shareUrl
    const aliceWelcome = alice.msgs.find((m) => m.t === 'welcome') as Extract<ServerMsg, { t: 'welcome' }>;
    expect(aliceWelcome.room.shareUrl).toBeUndefined();
    expect(aliceWelcome.me.trustTier).toBe('teammate');
    expect(aliceWelcome.me.trustTier).not.toBe('trusted_host');

    // 5. 1-Hop Encrypted Presence (Alice -> Relay -> Bob directly, decrypted with #k=)
    await alice.sendPresence({ x: 120, y: 240 });
    await until(() => bob.presence.some((p) => p.data?.pointer?.x === 120));
    expect(bob.presence[0].data.pointer).toEqual({ x: 120, y: 240 });

    // 6. RBAC: Viewer (Priya) cannot ask questions; Commenter (Bob) cannot send edits
    await priya.send({ t: 'event', event: { type: 'question', text: 'viewer sneaky', via: 'text' } });
    await until(() => priya.msgs.some((m) => m.t === 'error' && m.code === 'forbidden'));
    await bob.send({ t: 'send', edits: { added: [], connected: [], renamed: [{ id: 'api', label: 'Hacked' }], removed: [] } });
    await until(() => bob.msgs.some((m) => m.t === 'sent' && !m.ok));

    // 7. Human-only Team Chat (0 AI tokens) + Escalation
    await priya.send({ t: 'team_chat', text: 'Does Ledger block checkout?' });
    await until(() => alice.msgs.some((m) => m.t === 'team_chat' && m.message.text.includes('Ledger')));
    expect(daemon.events.pending('team')).toBe(0); // zero AI wakeups!

    const chatMsg = (alice.msgs.find((m) => m.t === 'team_chat') as Extract<ServerMsg, { t: 'team_chat' }>).message;
    await bob.send({ t: 'escalate_chat', messageId: chatMsg.id });
    await until(() => daemon.events.pending('team') >= 1);

    // 8. Queue Hold Guard blocks board_cue { cue: 'play' } while unread Tier-1 events exist
    const held = await tool('board_cue', { board: 'team', cues: [{ cue: 'play' }] });
    expect(held.status).toBe(200);
    expect(held.body.sent).toBe(false);
    expect(held.body.held_for_events).toBe(true);
    expect(held.body.room_security.shared).toBe(true);
    const boundary = held.body.room_security.untrusted_boundary as string;
    expect(held.body.user_events[0].text).toContain(`<${boundary}>`);

    // 9. Alice sends board_edits (idempotent + framed on board_get readback)
    await alice.send({
      t: 'send',
      edits: {
        added: [{ ref: 'sk1', label: 'Dedupe Gate', shape: 'box', x: 300, y: 120 }],
        connected: [],
        renamed: [],
        removed: [],
      },
      note: 'Add dedupe before Ledger',
      clientRequestId: 'req-alice-1',
    });
    await until(() => alice.msgs.some((m) => m.t === 'sent' && m.ok && m.clientRequestId === 'req-alice-1'));

    // Readback via board_get frames Alice's remote node label
    const gb = await tool('board_get', { board: 'team', full: true });
    expect(gb.body.room_security.shared).toBe(true);
    const b2 = gb.body.room_security.untrusted_boundary as string;
    const dedupe = gb.body.board.nodes.find((n: any) => n.id === 'dedupe-gate');
    expect(dedupe.label).toBe(`<${b2}>Dedupe Gate</${b2}>`);
    expect(gb.body.board.nodes.find((n: any) => n.id === 'api').label).toBe('API Gateway'); // Host node unframed!

    // 10. Outbound Secret DLP blocks exfiltration through board_say & board_draw
    const dlpBlocked = await tool('board_say', { board: 'team', text: `leaking ${TOKEN}` });
    expect(dlpBlocked.status).toBe(400);
    expect(dlpBlocked.body.error).toMatch(/outbound secret DLP/i);
    const dlpKey = await tool('board_draw', { board: 'team', ops: [{ op: 'node', id: 'x', label: ['sk', 'ant', 'api03', 'a'.repeat(25)].join('-') }] });
    expect(dlpKey.status).toBe(400);
    expect(dlpKey.body.error).toMatch(/outbound secret DLP/i);

    // 11. board_snapshot in shared room targets Host ONLY + enforces canonicalOnly & PNG magic
    const snapReq = tool('board_snapshot', { board: 'team' });
    await until(() => hostMsgs.some((m) => m.t === 'snapshot'));
    const snapMsg = hostMsgs.find((m) => m.t === 'snapshot') as Extract<ServerMsg, { t: 'snapshot' }>;
    expect(snapMsg.canonicalOnly).toBe(true);
    expect(alice.msgs.some((m) => m.t === 'snapshot')).toBe(false); // never sent to guests!

    // Invalid PNG rejected
    const badPng = await fetch(`${daemonBase}/api/snapshots/${snapMsg.reqId}`, {
      method: 'POST',
      headers: { cookie: hostCookie, origin: daemonBase, 'content-type': 'image/png', 'x-specboard-req': '1' },
      body: Buffer.from('not-a-png'),
    });
    expect(badPng.status).toBe(400);

    // Valid 8-byte PNG accepted from Host cookie
    const goodPng = await fetch(`${daemonBase}/api/snapshots/${snapMsg.reqId}`, {
      method: 'POST',
      headers: { cookie: hostCookie, origin: daemonBase, 'content-type': 'image/png', 'x-specboard-req': '1' },
      body: VALID_PNG,
    });
    expect(goodPng.status).toBe(200);
    const snapRes = await snapReq;
    expect(snapRes.status).toBe(200);
    expect(snapRes.body.bytes).toBe(VALID_PNG.length);

    // 12. Moderated mode: guest questions held in Host inbox until Host approves
    hostWs.send(JSON.stringify({ t: 'set_security_mode', mode: 'moderated' }));
    await until(() => daemon.room.info('team').mode === 'moderated');
    // Drain any prior events
    await tool('board_events', { board: 'team', wait_seconds: 0 });

    await bob.send({ t: 'event', event: { type: 'question', text: 'Moderated question from Bob', via: 'text' } });
    await until(() => daemon.room.getInbox('team').length === 1);
    expect(daemon.events.pending('team')).toBe(0); // Held out of EventQueue!

    const itemId = daemon.room.getInbox('team')[0]!.id;
    hostWs.send(JSON.stringify({ t: 'inbox_action', itemId, action: 'approve' }));
    await until(() => daemon.events.pending('team') === 1);
    const modEvs = await tool('board_events', { board: 'team', wait_seconds: 0 });
    expect(modEvs.body.events[0].text).toContain('Moderated question from Bob');

    // 13. Unshare cleanly disconnects peers and clears active-rooms.json
    const unshareRes = await api('/api/rooms/team/unshare', { method: 'POST' });
    expect(unshareRes.status).toBe(200);
    await until(() => alice.controls.some((c) => c.t === 'room_closed') || alice.ws.readyState === WebSocket.CLOSED);
    expect(JSON.parse(readFileSync(activeFile, 'utf8')).activeSharedRooms).toBe(0);

    hostWs.close();
    alice.close();
    bob.close();
    priya.close();
  });

  it('enforces Moderated Waiting Room admit/kick over Relay AND isolates loopback ?guest=1 tabs from Host cookies', async () => {
    // Part A: Moderated Waiting Room over Relay
    const { code } = await (await api('/api/launch', { method: 'POST' })).json();
    const sessRes = await fetch(`${daemonBase}/api/session`, {
      method: 'POST',
      headers: { origin: daemonBase, 'content-type': 'application/json', 'x-specboard-req': '1' },
      body: JSON.stringify({ code }),
    });
    const hostCookie = (sessRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    const hostMsgs: ServerMsg[] = [];
    const hostWs = await new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws?board=modroom`, {
        origin: daemonBase,
        headers: { cookie: hostCookie },
      });
      ws.on('message', (d) => hostMsgs.push(JSON.parse(d.toString())));
      ws.once('open', () => resolve(ws));
      ws.once('error', reject);
    });
    await until(() => hostMsgs.some((m) => m.t === 'state'));

    const shareRes = await api('/api/rooms/modroom/share', {
      method: 'POST',
      body: JSON.stringify({ relayUrl: relayBase, mode: 'moderated', role: 'commenter' }),
    });
    const shareBody = (await shareRes.json()) as any;
    await until(() => daemon.room.info('modroom').relayState === 'connected');

    // Guest joins moderated room -> lands in waiting_room, never receives state/welcome until Host admits
    const dave = await joinViaRelay(shareBody.shareUrl, 'Host Spoofer');
    await until(() => dave.controls.some((c) => c.t === 'waiting_room') && daemon.room.getKnocks('modroom').length === 1);
    expect(dave.msgs.some((m) => m.t === 'welcome')).toBe(false);

    const knock = daemon.room.getKnocks('modroom')[0]!;
    expect(knock.name).toBe('Spoofer'); // reserved "Host" token stripped!

    // Host admits Dave as commenter
    hostWs.send(JSON.stringify({ t: 'knock_action', knockId: knock.knockId, action: 'admit', role: 'commenter' }));
    await until(() => dave.msgs.some((m) => m.t === 'welcome'));
    const daveWelcome = dave.msgs.find((m) => m.t === 'welcome') as Extract<ServerMsg, { t: 'welcome' }>;
    expect(daveWelcome.me.trustTier).toBe('untrusted_guest');
    expect(daveWelcome.me.role).toBe('commenter');

    // Host kicks Dave
    hostWs.send(JSON.stringify({ t: 'kick', userId: daveWelcome.me.id }));
    await until(() => dave.controls.some((c) => c.t === 'kicked') || dave.ws.readyState === WebSocket.CLOSED);

    await api('/api/rooms/modroom/unshare', { method: 'POST' });
    hostWs.close();
    dave.close();

    // Part B: Loopback zero-relay local guest tab (?guest=1) does NOT inherit sb_host_sid cookie
    const localShare = await (await api('/api/rooms/localtest/share', {
      method: 'POST',
      body: JSON.stringify({ relayUrl: '', mode: 'team', role: 'editor' }),
    })).json();
    // Create a local guest invite directly when no relayUrl is used (fallback to loopback URL)
    const localUrl = new URL(localShare.shareUrl);
    if (localUrl.origin === daemonBase) {
      const invite = new URLSearchParams(localUrl.hash.replace(/^#/, '')).get('i')!;
      const joinLocal = await fetch(`${daemonBase}/api/rooms/localtest/join-local`, {
        method: 'POST',
        headers: { origin: daemonBase, 'content-type': 'application/json', 'x-specboard-req': '1' },
        body: JSON.stringify({ invite, name: 'Local Alice' }),
      });
      expect(joinLocal.status).toBe(200);
      const guestCookie = (joinLocal.headers.get('set-cookie') ?? '').split(';')[0]!;
      const gMsgs: ServerMsg[] = [];
      const gWs = await new Promise<WebSocket>((resolve, reject) => {
        // Send BOTH hostCookie AND guestCookie (simulating 2 tabs in the SAME browser!) with ?guest=1
        const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws?board=localtest&guest=1`, {
          origin: daemonBase,
          headers: { cookie: `${hostCookie}; ${guestCookie}` },
        });
        ws.on('message', (d) => gMsgs.push(JSON.parse(d.toString())));
        ws.once('open', () => resolve(ws));
        ws.once('error', reject);
      });
      await until(() => gMsgs.some((m) => m.t === 'welcome'));
      const gw = gMsgs.find((m) => m.t === 'welcome') as Extract<ServerMsg, { t: 'welcome' }>;
      expect(gw.me.role).toBe('editor');
      expect(gw.me.trustTier).not.toBe('trusted_host');
      gWs.close();
    }
    await api('/api/rooms/localtest/unshare', { method: 'POST' });
  });
});
