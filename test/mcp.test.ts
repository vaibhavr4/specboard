// Real MCP client <-> real stdio server <-> auto-started daemon <-> a WebSocket standing in for the browser.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { TOOL_NAMES } from '../src/shared/tools.js';

let client: Client, home: string, port: number;

const freePort = () => new Promise<number>((res) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => res(p)); }); });
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r: any = await client.callTool({ name, arguments: args });
  const text = r.content.find((c: any) => c.type === 'text')?.text ?? '';
  return { isError: !!r.isError, text, json: r.isError ? undefined : JSON.parse(text), content: r.content as any[] };
};
const until = async (cond: () => boolean, ms = 3000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 15)); } };

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'sb-mcp-'));
  port = await freePort();
  client = new Client({ name: 'test-harness', version: '0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['--import', 'tsx', 'src/mcp/server.ts'], cwd: process.cwd(),
    env: { ...process.env, SPECBOARD_HOME: home, SPECBOARD_PORT: String(port) } as Record<string, string>,
  }));
}, 30_000);

afterAll(async () => {
  await client?.close();
  try { process.kill(JSON.parse(readFileSync(join(home, 'daemon.json'), 'utf8')).pid, 'SIGTERM'); } catch { /* already gone */ }
});

describe('specboard over MCP', () => {
  it('advertises all tools and the presenter guide', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
    for (const t of tools) { expect(t.description!.length).toBeGreaterThan(20); expect(t.inputSchema.type).toBe('object'); }
    expect(client.getInstructions()).toMatch(/board_present/);
  });

  it('runs the draw -> present -> listen -> refine loop with the daemon auto-started', async () => {
    const open = await call('board_open', { board: 'spec', title: 'Spec', open_browser: false });
    expect(open.json.url).toContain(`:${port}/b/spec`);
    expect(open.text).not.toMatch(/#[tc]=|token/i); // neither the access token nor a launch code ever reaches the agent

    const draw = await call('board_draw', { board: 'spec', ops: [
      { op: 'section', id: 'hld', title: 'HLD' }, { op: 'node', id: 'a', label: 'A', section: 'hld' }, { op: 'node', id: 'b', label: 'B', section: 'hld' }, { op: 'edge', from: 'a', to: 'b' },
    ] });
    expect(draw.json.changed).toEqual(expect.arrayContaining(['a', 'b', 'a:b']));
    expect((await call('board_present', { board: 'spec', steps: [{ id: 's1', say: 'Hello.', section: 'hld', show: ['a', 'b'] }] })).json.steps).toBe(1);

    // The "browser": connect with the token the daemon wrote to disk and ask a question.
    const token = JSON.parse(readFileSync(join(home, 'auth.json'), 'utf8')).token;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?board=spec&token=${token}`);
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({ t: 'event', event: { type: 'question', text: 'What if B is down?', via: 'voice', stepId: 's1' } }));

    const poll = await call('board_events', { board: 'spec', wait_seconds: 5 });
    expect(poll.json.events[0]).toMatchObject({ type: 'question', text: 'What if B is down?', via: 'voice' });

    // Second question is delivered attached to an ordinary tool result, with no explicit polling.
    ws.send(JSON.stringify({ t: 'event', event: { type: 'question', text: 'And A?', via: 'text' } }));
    await new Promise((r) => setTimeout(r, 100));
    const attached = await call('board_get', { board: 'spec' });
    expect(attached.json.user_events[0]).toMatchObject({ type: 'question', text: 'And A?' });

    await call('board_say', { board: 'spec', text: 'B has a retry queue.' });
    const refined = await call('board_draw', { board: 'spec', ops: [{ op: 'node', id: 'q', label: 'Retry queue', section: 'hld', kind: 'queue' }, { op: 'edge', from: 'a', to: 'q' }] });
    expect(refined.json.changed).toContain('q');
    const full = (await call('board_get', { board: 'spec', full: true })).json.board;
    expect(full.log.map((l: any) => l.role)).toEqual(['user', 'user', 'agent']);
    expect(full.nodes.find((n: any) => n.id === 'a').x).toBeTypeOf('number');
    ws.close();
  });

  it('returns readable tool errors instead of crashing the session', async () => {
    const bad = await call('board_draw', { board: 'spec', ops: [{ op: 'edge', from: 'a', to: 'ghost' }] });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/unknown node 'ghost'/);
    const invalid = await call('board_draw', { board: '../../etc', ops: [] });
    expect(invalid.isError).toBe(true);
    expect((await call('board_get', { board: 'spec' })).isError).toBe(false); // session still healthy
  });
});
