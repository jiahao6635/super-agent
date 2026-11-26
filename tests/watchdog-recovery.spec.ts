import { describe, expect, it } from 'vitest';
import { Engine } from '../src/core/engine.js';
import { makeThreadKey } from '../src/core/model.js';
import { defaultPolicyConfig } from '../src/core/policy.js';
import { HealthBoard } from '../src/runtime/health.js';
import { WorkerSlots } from '../src/runtime/slots.js';
import { ExternalWatchdog } from '../src/runtime/watchdog.js';
import { EffectsQueue } from '../src/store/effects.js';
import { SqliteStore } from '../src/store/sqlite-store.js';
import { AsyncToolRunner } from '../src/tools/async-runner.js';

describe('External Watchdog, Pause Shift, Self-Recovery, and WorkerSlots', () => {
  it('shifts Eval deadlines across pauses and marks unavailable after 3 consecutive expiries', async () => {
    const store = new SqliteStore(':memory:');
    const health = new HealthBoard();
    let nowMs = Date.parse('2026-11-27T01:00:00.000Z');
    const policy = { ...defaultPolicyConfig(), evalTimeoutMs: 10_000 };
    const effects = new EffectsQueue(store, { healthBoard: health, now: () => nowMs });
    const runner = new AsyncToolRunner();

    const engine = new Engine({
      repos: store,
      getPolicy: () => policy,
      sourceScope: { acceptsTrigger: () => ({ accepted: true }), listensToThread: () => true },
      assessor: { requestEvaluation: () => {}, releaseEvaluation: () => {} },
      executor: { launchAssignment: () => {}, deliverInputs: () => {}, stopAssignment: () => {} },
      outbox: { enqueue: () => {} },
      now: () => new Date(nowMs),
    });

    const watchdog = new ExternalWatchdog({
      store,
      effects,
      runner,
      getEngine: () => engine,
      healthBoard: health,
      workerStallMs: 30_000,
      now: () => nowMs,
    });

    engine.receive({
      id: 'trg_timeout',
      source: 'local',
      scope: 'default',
      actor: { id: 'alice', name: 'Alice', kind: 'person' },
      addressing: 'mention',
      threads: [makeThreadKey('local', 'slow-thread')],
      channel: { source: 'local', target: 'slow-thread' },
      text: '@super-agent Please respond',
      at: new Date(nowMs).toISOString(),
    });

    // Pass 1 starts Eval; deadline does NOT start until candidateDelivered!
    await watchdog.runPass();
    const eval1 = store.threads.get('local:slow-thread')!.runningEval!;
    expect(eval1.deadlineAt).toBeUndefined();

    engine.candidateDelivered(eval1.id);
    const deliveredDeadline = Date.parse(store.threads.get('local:slow-thread')!.runningEval!.deadlineAt!);
    expect(deliveredDeadline).toBe(nowMs + 10_000);

    // Pause for 5s -> deadline shifts forward by 5s when resumed!
    policy.paused = true;
    nowMs += 3_000;
    await watchdog.runPass();
    nowMs += 5_000;
    policy.paused = false;
    await watchdog.runPass();
    const shiftedDeadline = Date.parse(store.threads.get('local:slow-thread')!.runningEval!.deadlineAt!);
    expect(shiftedDeadline).toBe(deliveredDeadline + 5_000);

    // Expire attempt #1 -> requeued & immediately starts attempt #2
    nowMs = shiftedDeadline + 100;
    await watchdog.runPass();
    const eval2 = store.threads.get('local:slow-thread')!.runningEval!;
    expect(eval2.id).not.toBe(eval1.id);

    // Expire attempt #2 -> starts attempt #3
    engine.candidateDelivered(eval2.id);
    nowMs += 10_100;
    await watchdog.runPass();
    const eval3 = store.threads.get('local:slow-thread')!.runningEval!;

    // Expire attempt #3 -> records `unavailable` Decision and updates `evals` HealthBoard!
    engine.candidateDelivered(eval3.id);
    nowMs += 10_100;
    await watchdog.runPass();

    const decisions = store.decisions.byThread('local:slow-thread');
    expect(decisions[0]?.kind).toBe('unavailable');
    expect(health.problems().some((p) => p.name === 'evals')).toBe(true);

    // Dismissing resolves the evals health problem
    engine.dismiss(decisions[0]!.id);
    await watchdog.runPass();
    expect(health.problems().some((p) => p.name === 'evals')).toBe(false);

    store.close();
  });

  it('detects stalled Workers and automatically restarts them with a Recovery Note and unread Input replay', async () => {
    const store = new SqliteStore(':memory:');
    const health = new HealthBoard();
    let nowMs = Date.parse('2026-11-27T02:00:00.000Z');
    const policy = defaultPolicyConfig();
    const effects = new EffectsQueue(store, { healthBoard: health, now: () => nowMs });
    const runner = new AsyncToolRunner();
    const launched: string[] = [];

    const engine = new Engine({
      repos: store,
      getPolicy: () => policy,
      sourceScope: { acceptsTrigger: () => ({ accepted: true }), listensToThread: () => true },
      assessor: { requestEvaluation: () => {}, releaseEvaluation: () => {} },
      executor: {
        launchAssignment: (_tid, aid) => launched.push(aid),
        deliverInputs: () => {},
        stopAssignment: () => {},
      },
      outbox: { enqueue: () => {} },
      now: () => new Date(nowMs),
    });

    const watchdog = new ExternalWatchdog({
      store,
      effects,
      runner,
      getEngine: () => engine,
      healthBoard: health,
      workerStallMs: 60_000,
      now: () => nowMs,
    });

    engine.receive({
      id: 'trg_stall',
      source: 'local',
      scope: 'default',
      actor: { id: 'alice', name: 'Alice', kind: 'person' },
      addressing: 'mention',
      threads: [makeThreadKey('local', 'stall-thread')],
      channel: { source: 'local', target: 'stall-thread' },
      text: '@super-agent Build report',
      at: new Date(nowMs).toISOString(),
    });
    engine.evaluateDue(nowMs);
    const { ticket } = engine.decide('trg_stall', {
      kind: 'accept',
      title: 'Build report',
      scope: 'Build report',
      reason: 'explicit',
    });
    const asg1 = ticket!.assignments[0]!.id;
    engine.assignmentStarted(ticket!.id, asg1);
    engine.inputsDelivered(ticket!.id, asg1, [ticket!.inputs[0]!.id]);

    // Advance past workerStallMs without heartbeat
    nowMs += 65_000;
    await watchdog.runPass();

    const recovered = store.tickets.get(ticket!.id)!;
    expect(recovered.assignments).toHaveLength(2);
    expect(recovered.assignments[0]!.status).toBe('ended');
    expect(recovered.assignments[0]!.endReason).toContain('stalled');
    expect(recovered.assignments[1]!.status).toBe('pending');
    // Unread input was reopened for delivery + recovery note appended!
    expect(recovered.inputs[0]!.deliveredAt).toBeUndefined();
    expect(recovered.inputs.some((i) => i.kind === 'recovery')).toBe(true);
    expect(launched).toHaveLength(2);
    expect(watchdog.getStatus().recentEvents.some((e) => e.kind === 'worker_stalled_recovered')).toBe(true);

    store.close();
  });

  it('reserves 1 extra human-priority WorkerSlot so background work cannot starve humans', () => {
    const slots = new WorkerSlots(2);
    expect(slots.tryAcquire('tkt_1', 'normal')).toBe(true);
    expect(slots.tryAcquire('tkt_2', 'normal')).toBe(true);
    // Normal slots are now full
    expect(slots.tryAcquire('tkt_3', 'normal')).toBe(false);
    // Human wake can claim the 1 reserved overflow slot!
    expect(slots.tryAcquire('tkt_human', 'human')).toBe(true);
    // Second overflow is denied
    expect(slots.tryAcquire('tkt_human_2', 'human')).toBe(false);

    slots.release('tkt_1');
    expect(slots.activeCount()).toBe(2);
  });
});
