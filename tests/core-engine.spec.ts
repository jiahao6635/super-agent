import { describe, expect, it } from 'vitest';
import { Engine } from '../src/core/engine.js';
import { UserError } from '../src/core/errors.js';
import { makeThreadKey, type OutboxMessage, type Trigger } from '../src/core/model.js';
import { defaultPolicyConfig, type PolicyConfig } from '../src/core/policy.js';
import { ticketStage } from '../src/core/stage.js';
import { SqliteStore } from '../src/store/sqlite-store.js';

function createHarness(policyOverride?: Partial<PolicyConfig>) {
  const store = new SqliteStore(':memory:');
  let policy: PolicyConfig = { ...defaultPolicyConfig(), ...policyOverride };
  let nowMs = Date.parse('2026-11-27T00:00:00.000Z');
  const requestedEvals: string[] = [];
  const launched: Array<{ ticketId: string; assignmentId: string }> = [];
  const delivered: Array<{ ticketId: string; assignmentId: string; inputIds: string[] }> = [];
  const stopped: Array<{ ticketId: string; assignmentId: string; reason: string }> = [];
  const outboxMsgs: OutboxMessage[] = [];

  const engine = new Engine({
    repos: store,
    getPolicy: () => policy,
    sourceScope: {
      acceptsTrigger: (t) =>
        t.actor.id === 'super-agent'
          ? { accepted: false, reason: 'self_message_dropped' }
          : { accepted: true },
      listensToThread: () => true,
    },
    assessor: {
      requestEvaluation: (ev) => requestedEvals.push(ev.id),
      releaseEvaluation: () => {},
    },
    executor: {
      launchAssignment: (ticketId, assignmentId) => launched.push({ ticketId, assignmentId }),
      deliverInputs: (ticketId, assignmentId, inputIds) =>
        delivered.push({ ticketId, assignmentId, inputIds }),
      stopAssignment: (ticketId, assignmentId, reason) =>
        stopped.push({ ticketId, assignmentId, reason }),
    },
    outbox: {
      enqueue: (msg) => outboxMsgs.push(msg),
    },
    now: () => new Date(nowMs),
  });

  const makeTrigger = (partial: Partial<Trigger> & { id: string }): Trigger => ({
    source: 'local',
    scope: 'default',
    actor: { id: 'alice', name: 'Alice', kind: 'person' },
    addressing: 'mention',
    threads: [makeThreadKey('local', 't1')],
    channel: { source: 'local', target: 't1' },
    text: '@super-agent Please fix the bug',
    at: new Date(nowMs).toISOString(),
    ...partial,
  });

  return {
    store,
    engine,
    makeTrigger,
    requestedEvals,
    launched,
    delivered,
    stopped,
    outboxMsgs,
    setPolicy: (p: PolicyConfig) => {
      const prev = policy;
      policy = p;
      return engine.policyChanged(prev, p);
    },
    advanceMs: (ms: number) => {
      nowMs += ms;
    },
    nowMs: () => nowMs,
  };
}

describe('Core Domain Engine', () => {
  it('deduplicates Triggers and drops self messages via SourceScope', () => {
    const h = createHarness();
    const t1 = h.makeTrigger({ id: 'trg_1' });
    expect(h.engine.receive(t1).status).toBe('stored');
    expect(h.engine.receive(t1).status).toBe('duplicate');

    const botSelf = h.makeTrigger({
      id: 'trg_self',
      actor: { id: 'super-agent', name: 'Super Agent', kind: 'bot' },
    });
    const res = h.engine.receive(botSelf);
    expect(res.status).toBe('filtered');
    expect(res.disposition?.filterReason).toBe('self_message_dropped');
  });

  it('batches Triggers on a Thread, accepts explicit request, and creates Ticket + Mandate + Ack', () => {
    const h = createHarness();
    h.engine.receive(h.makeTrigger({ id: 'trg_1', text: '@super-agent Fix cache leak' }));
    h.engine.receive(h.makeTrigger({ id: 'trg_2', text: 'Here is the stack trace', addressing: 'none' }));

    const due = h.engine.evaluateDue(h.nowMs());
    expect(due.startedEvals).toHaveLength(1);
    expect(due.startedEvals[0]!.triggerIds).toEqual(['trg_1', 'trg_2']);
    expect(due.startedEvals[0]!.strength).toBe('explicit');

    const { decision, ticket } = h.engine.decide('trg_1', {
      kind: 'accept',
      title: 'Fix cache leak',
      scope: 'Locate and fix cache memory leak',
      acknowledgement: 'On it — investigating cache leak.',
      reason: 'Explicit request from allowed user',
    });

    expect(decision.kind).toBe('accept');
    expect(ticket).toBeDefined();
    expect(ticketStage(ticket!)).toBe('working/queued');
    expect(h.launched).toHaveLength(1);
    expect(h.outboxMsgs).toHaveLength(1);
    expect(h.outboxMsgs[0]!.purpose).toBe('acknowledgement');
  });

  it('enforces observe mode vs auto mode for inferred proactive candidates', () => {
    // Observe mode (default): records ignore with wouldAccept=true without opening a Ticket
    const h = createHarness({ acceptMode: 'observe' });
    h.engine.receive(
      h.makeTrigger({
        id: 'trg_ci',
        scope: 'ci',
        actor: { id: 'github-actions[bot]', name: 'CI', kind: 'ci' },
        addressing: 'none',
        text: 'CI test-suite failed on main',
      }),
    );

    const due = h.engine.evaluateDue(h.nowMs());
    expect(due.startedEvals).toHaveLength(1);
    expect(due.startedEvals[0]!.strength).toBe('inferred');

    // Direct accept without assessment is refused for inferred candidates
    expect(() =>
      h.engine.decide('trg_ci', {
        kind: 'accept',
        title: 'Fix CI',
        scope: 'Fix CI',
        reason: 'skip assessment',
      }),
    ).toThrow(UserError);

    const observeRes = h.engine.decide('trg_ci', {
      kind: 'accept',
      title: 'Fix CI failure',
      scope: 'Fix test-suite failure on main',
      reason: 'Matched CI rule',
      assessment: {
        action: 'accept',
        title: 'Fix CI failure',
        scope: 'Fix test-suite failure on main',
        reason: 'CI failed on default branch',
        ruleJudgements: [
          { ruleId: 'ci-failure-triage', matched: true, reason: 'CI failure' },
          { ruleId: 'bug-report-fix', matched: false, reason: 'Not user bug' },
        ],
      },
    });

    expect(observeRes.decision.kind).toBe('ignore');
    expect(observeRes.decision.wouldAccept).toBe(true);
    expect(observeRes.ticket).toBeUndefined();

    // Switch to `auto` mode -> proactive candidate IS accepted (and silentAck suppresses ack!)
    const nextPolicy = { ...defaultPolicyConfig(), acceptMode: 'auto' as const };
    h.setPolicy(nextPolicy);

    h.engine.receive(
      h.makeTrigger({
        id: 'trg_ci_2',
        scope: 'ci',
        actor: { id: 'github-actions[bot]', name: 'CI', kind: 'ci' },
        addressing: 'none',
        text: 'CI build failed again',
      }),
    );
    h.engine.evaluateDue(h.nowMs());

    const autoRes = h.engine.decide('trg_ci_2', {
      kind: 'accept',
      title: 'Fix CI failure #2',
      scope: 'Fix build',
      acknowledgement: 'Should be suppressed by silentAck',
      reason: 'Matched CI rule',
      assessment: {
        action: 'accept',
        title: 'Fix CI failure #2',
        scope: 'Fix build',
        acknowledgement: 'Should be suppressed by silentAck',
        reason: 'CI failed',
        ruleJudgements: [{ ruleId: 'ci-failure-triage', matched: true, reason: 'CI failure' }],
      },
    });

    expect(autoRes.decision.kind).toBe('accept');
    expect(autoRes.ticket).toBeDefined();
    expect(h.outboxMsgs).toHaveLength(0); // silentAck respected
  });

  it('routes human follow-ups directly via Subscription fan-out, blocks Router accept, and supports Worker handback', () => {
    const h = createHarness();
    h.engine.receive(h.makeTrigger({ id: 'trg_1' }));
    h.engine.evaluateDue(h.nowMs());
    const { ticket } = h.engine.decide('trg_1', {
      kind: 'accept',
      title: 'Main task',
      scope: 'Main task',
      reason: 'explicit',
    });
    const asgId = ticket!.assignments[0]!.id;
    h.engine.assignmentStarted(ticket!.id, asgId);

    // Human follow-up on subscribed thread -> fans out directly without creating an Eval
    const fuRes = h.engine.receive(
      h.makeTrigger({
        id: 'trg_fu',
        addressing: 'none',
        text: 'Actually, also refactor the billing module (out of scope)',
      }),
    );
    expect(fuRes.disposition?.status).toBe('fanned_out');
    expect(fuRes.disposition?.deliveredTo).toContain(ticket!.id);

    // While Worker owns the follow-up, Router cannot accept/ignore it
    expect(() =>
      h.engine.decide('trg_fu', {
        kind: 'accept',
        title: 'Duplicate',
        scope: 'Duplicate',
        reason: 'should fail',
      }),
    ).toThrow(UserError);

    // Worker hands it back -> queued for fresh Eval on Thread!
    const hb = h.engine.handback(ticket!.id, 'trg_fu', 'Out of scope for current PR');
    expect(hb.queued).toBe(true);

    // Cannot hand back twice
    expect(h.engine.handback(ticket!.id, 'trg_fu', 'again').queued).toBe(false);

    const due = h.engine.evaluateDue(h.nowMs());
    expect(due.startedEvals).toHaveLength(1);
    expect(due.startedEvals[0]!.primaryTriggerId).toBe('trg_fu');
  });

  it('resumes an ended Ticket under its Mandate, revalidates on Policy change, and stays closed after human stop', () => {
    const h = createHarness();
    h.engine.receive(h.makeTrigger({ id: 'trg_1' }));
    h.engine.evaluateDue(h.nowMs());
    const { ticket } = h.engine.decide('trg_1', {
      kind: 'accept',
      title: 'Short task',
      scope: 'Short task',
      reason: 'explicit',
    });
    h.engine.assignmentStarted(ticket!.id, ticket!.assignments[0]!.id);
    h.engine.report(ticket!.id, { kind: 'ready', summary: 'All done' });
    expect(ticketStage(h.store.tickets.get(ticket!.id)!)).toBe('ended/completed');

    // Human follow-up resumes the ended Ticket under its existing Mandate without Eval!
    h.engine.receive(
      h.makeTrigger({ id: 'trg_resume', addressing: 'none', text: 'One tiny tweak please' }),
    );
    const resumed = h.store.tickets.get(ticket!.id)!;
    expect(resumed.ended).toBeUndefined();
    expect(resumed.assignments).toHaveLength(2);

    // Person stops the Ticket -> withdraws Mandate; subsequent messages go to Eval instead of resuming
    h.engine.stopTicket(ticket!.id, 'No longer needed');
    const stopped = h.store.tickets.get(ticket!.id)!;
    expect(stopped.ended?.outcome).toBe('stopped');
    expect(stopped.mandate.withdrawnAt).toBeDefined();

    const afterStop = h.engine.receive(
      h.makeTrigger({ id: 'trg_after_stop', text: '@super-agent Start fresh' }),
    );
    expect(afterStop.disposition?.status).toBe('queued');
  });

  it('tracks PR follows lifecycle (ready keeps Ticket in person/review until PR merges) and notifies open Tickets on Policy change', () => {
    const h = createHarness();
    h.engine.receive(h.makeTrigger({ id: 'trg_pr' }));
    h.engine.evaluateDue(h.nowMs());
    const { ticket } = h.engine.decide('trg_pr', {
      kind: 'accept',
      title: 'Open PR',
      scope: 'Fix bug via PR',
      reason: 'explicit',
    });
    h.engine.assignmentStarted(ticket!.id, ticket!.assignments[0]!.id);

    // Report ready with PR number -> Ticket stays open in `person/review`!
    h.engine.report(ticket!.id, {
      kind: 'ready',
      summary: 'Opened PR #77',
      prNumber: 77,
      prUrl: 'https://github.com/org/repo/pull/77',
    });
    expect(ticketStage(h.store.tickets.get(ticket!.id)!)).toBe('person/review');

    // Policy removes requester -> delivers policy_changed Input without cancelling open Ticket
    const stricter = defaultPolicyConfig();
    stricter.sources.local!.allowedSenders = ['bob'];
    const affected = h.setPolicy(stricter);
    expect(affected).toContain(ticket!.id);
    expect(h.store.tickets.get(ticket!.id)!.ended).toBeUndefined();

    // Closing/merging the PR ends the Ticket with outcome=merged
    const ended = h.engine.threadClosed('local:pr:77', 'merged');
    expect(ended.map((t) => t.id)).toContain(ticket!.id);
    expect(ticketStage(h.store.tickets.get(ticket!.id)!)).toBe('ended/merged');
  });

  it('keeps context-only Subscriptions separate from authority and follow-up ownership', () => {
    const h = createHarness();
    h.engine.receive(h.makeTrigger({ id: 'trg_1' }));
    h.engine.evaluateDue(h.nowMs());
    const { ticket } = h.engine.decide('trg_1', {
      kind: 'accept',
      title: 'Task A',
      scope: 'Task A',
      reason: 'explicit',
    });
    h.engine.assignmentStarted(ticket!.id, ticket!.assignments[0]!.id);

    const otherThread = makeThreadKey('local', 'other-thread');
    h.engine.followForContext(ticket!.id, otherThread);

    // Message on context thread delivers context to Ticket A, AND still goes to Eval independently!
    const res = h.engine.receive(
      h.makeTrigger({
        id: 'trg_ctx',
        threads: [otherThread],
        channel: { source: 'local', target: 'other-thread' },
        text: '@super-agent Separate task on other thread',
      }),
    );
    expect(res.disposition?.status).toBe('queued');
    const updated = h.store.tickets.get(ticket!.id)!;
    expect(updated.inputs.some((i) => i.triggerId === 'trg_ctx' && !i.fromPerson)).toBe(true);
  });
});
