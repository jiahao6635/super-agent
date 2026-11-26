import { describe, expect, it } from 'vitest';
import { HealthBoard } from '../src/runtime/health.js';
import { EffectsQueue, Later } from '../src/store/effects.js';
import { Outbox, type ChannelSendResult } from '../src/store/outbox.js';
import { SqliteStore } from '../src/store/sqlite-store.js';

describe('SqliteStore, EffectsQueue, and Ordered Outbox', () => {
  it('runs afterCommit hooks strictly on commit and discards them on rollback', () => {
    const store = new SqliteStore(':memory:');
    const events: string[] = [];

    store.atomic(() => {
      store.kvSet('k1', 'v1');
      store.afterCommit(() => events.push('committed'));
    });
    expect(store.kvGet('k1')).toBe('v1');
    expect(events).toEqual(['committed']);

    expect(() =>
      store.atomic(() => {
        store.kvSet('k2', 'v2');
        store.afterCommit(() => events.push('should-not-fire'));
        throw new Error('boom');
      }),
    ).toThrow('boom');

    expect(store.kvGet('k2')).toBeUndefined();
    expect(events).toEqual(['committed']);
    store.close();
  });

  it('retries failing Effects with exponential backoff, respects Later deferral, and reports HealthBoard errors at 3 failures', async () => {
    const store = new SqliteStore(':memory:');
    const health = new HealthBoard();
    let now = 1_000_000;
    const effects = new EffectsQueue(store, { healthBoard: health, now: () => now });

    let calls = 0;
    effects.handle(
      'relay',
      () => {
        calls += 1;
        if (calls === 1) throw new Later(500, 'not ready');
        if (calls <= 4) throw new Error('transient downstream error');
      },
      { concurrency: 1, ordered: true, baseDelayMs: 1_000, maxDelayMs: 10_000 },
    );

    effects.enqueue('relay', 'r1', { n: 1 });
    effects.enqueue('relay', 'r2', { n: 2 });
    effects.start();

    // Wait for first microtask tick (throws Later(500) -> does not increment attempts)
    await new Promise((r) => setTimeout(r, 20));
    expect(store.listAllEffects('relay')[0]!.attempts).toBe(0);
    expect(health.problems()).toHaveLength(0);

    // Advance past Later delay -> failure #1
    now += 600;
    await effects.processDue();
    expect(store.listAllEffects('relay')[0]!.attempts).toBe(1);

    // Advance past 1s backoff -> failure #2
    now += 1_100;
    await effects.processDue();
    expect(store.listAllEffects('relay')[0]!.attempts).toBe(2);
    expect(health.problems()).toHaveLength(0);

    // Advance past 2s backoff -> failure #3 -> HealthBoard reports error! And r2 is still held behind r1!
    now += 2_100;
    await effects.processDue();
    expect(store.listAllEffects('relay')[0]!.attempts).toBe(3);
    expect(store.listAllEffects('relay')).toHaveLength(2);
    expect(health.problems().some((p) => p.name === 'effect:relay')).toBe(true);

    // Advance past 4s backoff -> succeeds -> both r1 and r2 drain, health recovers to ok!
    now += 4_100;
    await effects.processDue();
    await new Promise((r) => setTimeout(r, 20));
    expect(store.listAllEffects('relay')).toHaveLength(0);
    expect(health.problems()).toHaveLength(0);

    await effects.drain();
    store.close();
  });

  it('preserves per-Ticket per-conversation Outbox FIFO ordering and drops gone channels permanently', async () => {
    const store = new SqliteStore(':memory:');
    let now = 2_000_000;
    const effects = new EffectsQueue(store, { now: () => now });
    const sentOrder: string[] = [];
    let failFirst = true;

    const outbox = new Outbox({
      store,
      effects,
      isPaused: () => false,
      dispatcher: {
        async send(msg): Promise<ChannelSendResult> {
          if (msg.channel.target === 'deleted-thread') {
            return { status: 'gone', reason: 'thread_deleted' };
          }
          if (msg.id === 'm1' && failFirst) {
            failFirst = false;
            throw new Error('rate limited');
          }
          sentOrder.push(msg.id);
          return { status: 'sent' };
        },
      },
    });

    store.atomic(() => {
      outbox.enqueue({
        id: 'm1',
        ticketId: 'tkt_1',
        channel: { source: 'local', target: 'chat-1' },
        purpose: 'acknowledgement',
        text: 'Ack first',
        createdAt: '2026-11-27T00:00:01.000Z',
      });
      outbox.enqueue({
        id: 'm2',
        ticketId: 'tkt_1',
        channel: { source: 'local', target: 'chat-1' },
        purpose: 'result',
        text: 'Result second',
        createdAt: '2026-11-27T00:00:02.000Z',
      });
      outbox.enqueue({
        id: 'm3',
        ticketId: 'tkt_2',
        channel: { source: 'local', target: 'deleted-thread' },
        purpose: 'notice',
        text: 'Gone target',
        createdAt: '2026-11-27T00:00:03.000Z',
      });
    });

    effects.start();
    await new Promise((r) => setTimeout(r, 30));
    // m1 failed once (waiting 5s), so m2 MUST wait behind m1! Meanwhile m3 was settled as dropped.
    expect(sentOrder).toEqual([]);
    expect(store.getOutboxReceipt('m3')?.status).toBe('dropped');
    expect(store.getOutboxReceipt('m3')?.dropReason).toBe('thread_deleted');

    // Advance 6s -> m1 succeeds, then m2 goes out strictly after m1!
    now += 6_000;
    await effects.processDue();
    await new Promise((r) => setTimeout(r, 30));
    expect(sentOrder).toEqual(['m1', 'm2']);
    expect(store.getOutboxReceipt('m1')?.status).toBe('sent');
    expect(store.getOutboxReceipt('m2')?.status).toBe('sent');

    await effects.drain();
    store.close();
  });
});
