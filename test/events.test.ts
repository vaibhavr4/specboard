import { describe, expect, it } from 'vitest';
import { EventQueue } from '../src/daemon/events.js';

describe('EventQueue', () => {
  it('delivers each event once', () => {
    const q = new EventQueue();
    q.push('b', { type: 'question', text: 'why?', via: 'text' });
    expect(q.take('b')).toHaveLength(1);
    expect(q.take('b')).toHaveLength(0);
  });
  it('isolates boards', () => {
    const q = new EventQueue();
    q.push('a', { type: 'stop' });
    expect(q.take('b')).toHaveLength(0);
    expect(q.take('a')).toHaveLength(1);
  });
  it('collapses repeated unread stops but not questions', () => {
    const q = new EventQueue();
    q.push('b', { type: 'stop' }); q.push('b', { type: 'stop' });
    q.push('b', { type: 'question', text: 'a', via: 'text' }); q.push('b', { type: 'question', text: 'a', via: 'text' });
    expect(q.take('b').map((e) => e.type)).toEqual(['stop', 'question', 'question']);
  });
  it('long-poll resolves immediately when events are pending and wakes on push', async () => {
    const q = new EventQueue();
    q.push('b', { type: 'done' });
    expect(await q.wait('b', 1000)).toHaveLength(1);
    const p = q.wait('b', 2000);
    setTimeout(() => q.push('b', { type: 'resume' }), 30);
    const t0 = Date.now();
    expect((await p).map((e) => e.type)).toEqual(['resume']);
    expect(Date.now() - t0).toBeLessThan(1500);
  });
  it('long-poll times out empty and honours abort', async () => {
    const q = new EventQueue();
    expect(await q.wait('b', 40)).toEqual([]);
    const ac = new AbortController();
    const p = q.wait('b', 5000, ac.signal);
    setTimeout(() => ac.abort(), 20);
    expect(await p).toEqual([]);
  });
  it('an aborted long-poll does not swallow an event that arrives afterwards', async () => {
    const q = new EventQueue();
    const ac = new AbortController();
    const p = q.wait('b', 5000, ac.signal);
    ac.abort();
    q.push('b', { type: 'question', text: 'still here?', via: 'text' });
    expect(await p).toEqual([]);
    expect(q.take('b')).toHaveLength(1);
  });
});
