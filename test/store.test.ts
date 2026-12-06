import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { OpError } from '../src/daemon/model.js';
import { BoardStore } from '../src/daemon/store.js';
import { LIMITS } from '../src/shared/protocol.js';

const fresh = () => { const dir = mkdtempSync(join(tmpdir(), 'sb-store-')); return { dir, store: new BoardStore(dir) }; };

describe('BoardStore', () => {
  it('moves an unreadable board file aside instead of crashing, and starts clean', () => {
    const { dir, store } = fresh();
    writeFileSync(join(dir, 'boards', 'rotten.json'), '{not json');
    writeFileSync(join(dir, 'boards', 'shapeless.json'), '{"nodes":1}');
    expect(store.open('rotten').nodes).toEqual([]);
    expect(store.open('shapeless').sections).toEqual([]);
    const left = readdirSync(join(dir, 'boards'));
    expect(left.filter((f) => f.includes('.corrupt-'))).toHaveLength(2); // the user's data is kept, not deleted
    expect(existsSync(join(dir, 'boards', 'rotten.json'))).toBe(false);
  });

  it('undo restores the drawing only: the script, transcript and later edits to them survive', () => {
    const { store } = fresh();
    store.apply('b', [{ op: 'node', id: 'a', label: 'A' }]);
    store.setScript('b', [{ id: 's1', say: 'One.' }, { id: 's2', say: 'Two.' }], 'replace');
    store.apply('b', [{ op: 'node', id: 'x', label: 'X' }]);
    store.addLog('b', 'user', 'hi');
    store.apply('b', [{ op: 'undo' }]);
    const b = store.open('b');
    expect(b.nodes.map((n) => n.id)).toEqual(['a']);
    expect(b.script).toHaveLength(2);
    expect(b.log).toHaveLength(1);
    expect(() => store.apply('b', [{ op: 'undo' }, { op: 'undo' }])).toThrow(OpError); // undo must be alone... and exhausted history errors
  });

  it('only allows a goto to jump forward, so a script can never loop', () => {
    const { store } = fresh();
    const step = (id: string, goto?: string) => ({ id, say: 'x', ...(goto ? { cues: [{ cue: 'goto' as const, step: goto }] } : {}) });
    expect(store.setScript('b', [step('a', 'c'), step('b'), step('c')], 'replace').warnings).toEqual([]);
    expect(() => store.setScript('b', [step('a'), step('b', 'a')], 'replace')).toThrow(/must jump forward/);
    expect(() => store.setScript('b', [step('a', 'a')], 'replace')).toThrow(/must jump forward/);
    expect(store.setScript('b', [step('a', 'ghost')], 'replace').warnings.join()).toMatch(/unknown step 'ghost'/);
    // validated across the whole resulting script, including appended steps
    store.setScript('b', [step('a'), step('b')], 'replace');
    expect(() => store.setScript('b', [step('c', 'a')], 'append')).toThrow(/must jump forward/);
  });

  it('keeps the transcript bounded with monotonically increasing ids', () => {
    const { store } = fresh();
    for (let i = 0; i < LIMITS.maxLog + 25; i++) store.addLog('b', 'agent', `m${i}`);
    const log = store.open('b').log;
    expect(log).toHaveLength(LIMITS.maxLog);
    expect(log.at(-1)!.id).toBe(LIMITS.maxLog + 25); // ids start at 1 and never repeat
    expect(log[0]!.id).toBe(26);
  });

  it('pins nodes the user moved, ignores unknown ids and bumps rev only on real changes', () => {
    const { store } = fresh();
    store.apply('b', [{ op: 'node', id: 'a', label: 'A' }]);
    const rev = store.open('b').rev;
    expect(store.moveNodes('b', [{ id: 'ghost', x: 1, y: 1 }])).toEqual([]);
    expect(store.open('b').rev).toBe(rev);
    expect(store.moveNodes('b', [{ id: 'a', x: 10.4, y: 20.6 }])).toEqual(['a']);
    expect(store.open('b').nodes[0]).toMatchObject({ x: 10, y: 21 });
    expect(store.open('b').rev).toBe(rev + 1);
  });

  it('rejects unsafe board ids before they touch the filesystem', () => {
    const { store } = fresh();
    for (const id of ['../x', 'a/b', '.hidden', 'all', 'constructor', '__proto__', '']) expect(() => store.open(id)).toThrow(OpError);
  });
});
