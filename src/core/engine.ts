import { randomUUID } from 'node:crypto';
import { UserError } from './errors.js';
import {
  followsDone,
  isLiveTicket,
  isMandateRevoked,
  isStoppedByPerson,
  latestAssignment,
  latestReport,
  type Assignment,
  type AssignmentId,
  type ChannelAddress,
  type Decision,
  type DecisionId,
  type EvalId,
  type Evaluation,
  type InputId,
  type MatchedRule,
  type OutboxMessage,
  type Reason,
  type ReplyPurpose,
  type Report,
  type ReportKind,
  type Thread,
  type ThreadKey,
  type Ticket,
  type TicketId,
  type TicketInput,
  type TicketOutcome,
  type Trigger,
  type TriggerDisposition,
  type TriggerId,
} from './model.js';
import {
  computePolicyEffects,
  computePolicyVersion,
  evaluateAssessment,
  evaluateGate,
  revalidateMandate,
  type AssessmentInput,
  type PolicyConfig,
} from './policy.js';
import type { DomainEvent, EnginePorts } from './ports.js';
import { canRetry, followupOwners, waitsForPerson } from './stage.js';

export type DecideOutcome =
  | {
      kind: 'accept';
      title: string;
      scope: string;
      acknowledgement?: string;
      matchedRules?: MatchedRule[];
      reason: string;
      /** Supplied when accepting an inferred candidate via full Assessment. */
      assessment?: AssessmentInput;
    }
  | {
      kind: 'stop';
      ticketId: TicketId;
      reason: string;
    }
  | {
      kind: 'ignore';
      reason: string;
      ignoredFromCard?: boolean;
      assessment?: AssessmentInput;
    };

export interface ReportSubmission {
  kind: ReportKind;
  summary: string;
  details?: string;
  question?: string;
  options?: string[];
  prNumber?: number;
  prUrl?: string;
}

export interface ReplyRequest {
  ticketId?: TicketId;
  channel: ChannelAddress;
  purpose: ReplyPurpose;
  text: string;
  triggerId?: TriggerId;
}

export interface ReceiveResult {
  status: 'stored' | 'duplicate' | 'filtered';
  triggerId: TriggerId;
  disposition?: TriggerDisposition;
}

function makeShortId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
}

function slugify(title: string, id: string): string {
  const clean = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  const suffix = id.slice(-4);
  return clean ? `${clean}-${suffix}` : `ticket-${suffix}`;
}

/**
 * Pure, synchronous, transactional domain Engine implementing the DeepSeek
 * Super-agent architecture (Intake, Evals, Tickets, Assignments, Replies).
 * Zero direct I/O: all side effects are enqueued through narrow Ports inside
 * atomic transactions and executed only after commit.
 */
export class Engine {
  private readonly ports: EnginePorts;
  private lastPausedAtMs: number | null = null;

  constructor(ports: EnginePorts) {
    this.ports = ports;
  }

  private now(): Date {
    return this.ports.now ? this.ports.now() : new Date();
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  private emit(event: DomainEvent): void {
    const listener = this.ports.emit;
    if (!listener) return;
    this.ports.repos.afterCommit(() => listener(event));
  }

  private getOrCreateThread(key: ThreadKey, source: string, label?: string, url?: string): Thread {
    const existing = this.ports.repos.threads.get(key);
    if (existing) {
      if (label && existing.label === key) {
        existing.label = label;
      }
      if (url && !existing.url) {
        existing.url = url;
      }
      return existing;
    }
    const created: Thread = {
      key,
      source,
      label: label ?? key,
      url,
      subscriptions: [],
      contextTickets: [],
      queuedTriggers: [],
      expiredCount: 0,
      correlations: [],
    };
    this.ports.repos.threads.save(created);
    return created;
  }

  private ticketMapFor(ids: Iterable<TicketId>): Map<TicketId, Ticket> {
    const map = new Map<TicketId, Ticket>();
    for (const id of ids) {
      const t = this.ports.repos.tickets.get(id);
      if (t) map.set(id, t);
    }
    return map;
  }

  // ---------------------------------------------------------------------------
  // Sources Role: receive, bindThread, threadClosed
  // ---------------------------------------------------------------------------

  receive(rawTrigger: Trigger): ReceiveResult {
    return this.ports.repos.atomic(() => {
      if (this.ports.repos.triggers.get(rawTrigger.id)) {
        return { status: 'duplicate', triggerId: rawTrigger.id };
      }

      const normalized: Trigger = {
        ...rawTrigger,
        at: new Date(rawTrigger.at || this.nowIso()).toISOString(),
      };
      if (normalized.threads.length === 0) {
        throw new UserError('validation_failed', 'Trigger must belong to at least one Thread.');
      }

      const scopeCheck = this.ports.sourceScope.acceptsTrigger(normalized);
      const disposition: TriggerDisposition = {
        triggerId: normalized.id,
        status: scopeCheck.accepted ? 'queued' : 'filtered',
        filterReason: scopeCheck.accepted ? undefined : scopeCheck.reason,
        deliveredTo: [],
        attachedTo: [],
        handedBackBy: [],
        acknowledgedBy: [],
        answeredBy: [],
      };

      this.ports.repos.triggers.save(normalized);

      if (!scopeCheck.accepted) {
        this.ports.repos.dispositions.save(disposition);
        this.emit({ type: 'trigger.received', trigger: normalized, disposition });
        return { status: 'filtered', triggerId: normalized.id, disposition };
      }

      const policy = this.ports.getPolicy();
      const primaryThreadKey = normalized.threads[0]!;
      const allThreads: Thread[] = normalized.threads.map((tk) =>
        this.getOrCreateThread(
          tk,
          normalized.source,
          (normalized.meta?.threadLabel as string | undefined) ?? tk,
          normalized.meta?.threadUrl as string | undefined,
        ),
      );

      // Record Correlations across multiple threads on one Trigger (context only, never routes)
      if (allThreads.length > 1) {
        for (const t of allThreads) {
          for (const other of allThreads) {
            if (other.key !== t.key && !t.correlations.includes(other.key)) {
              t.correlations.push(other.key);
            }
          }
        }
      }

      const isPerson = normalized.actor.kind === 'person';
      let humanReachedOwnedTicket = false;

      // Subscription fan-out across all Threads this Trigger belongs to
      const deliveredTicketIds = new Set<TicketId>();
      for (const thread of allThreads) {
        // 1. Owned subscriptions
        for (const ticketId of thread.subscriptions) {
          if (deliveredTicketIds.has(ticketId)) continue;
          const ticket = this.ports.repos.tickets.get(ticketId);
          if (!ticket) continue;

          if (isStoppedByPerson(ticket)) continue;

          if (isLiveTicket(ticket)) {
            this.deliverTriggerInputToTicket(ticket, normalized, true, policy.paused);
            deliveredTicketIds.add(ticket.id);
            disposition.deliveredTo.push(ticket.id);
            if (isPerson) humanReachedOwnedTicket = true;
          } else if (isPerson) {
            // Ended ticket (not stopped by person): human message resumes it if Mandate still holds
            if (policy.paused) {
              // Wait until processing resumes; keep pending input on ticket
              this.appendInputToTicket(ticket, {
                id: makeShortId('inp'),
                kind: 'trigger',
                triggerId: normalized.id,
                fromPerson: true,
                text: `[${normalized.actor.name}] ${normalized.text}`,
                createdAt: this.nowIso(),
              });
              this.ports.repos.tickets.save(ticket);
              deliveredTicketIds.add(ticket.id);
              disposition.deliveredTo.push(ticket.id);
              humanReachedOwnedTicket = true;
            } else {
              const resumed = this.tryResumeTicket(ticket, normalized, policy);
              if (resumed) {
                deliveredTicketIds.add(ticket.id);
                disposition.deliveredTo.push(ticket.id);
                humanReachedOwnedTicket = true;
              }
            }
          }
        }

        // 2. Context-only subscriptions (deliver context, grant NO authority, do NOT resume, do NOT take ownership)
        for (const ticketId of thread.contextTickets) {
          if (deliveredTicketIds.has(ticketId)) continue;
          const ticket = this.ports.repos.tickets.get(ticketId);
          if (!ticket || !isLiveTicket(ticket)) continue;
          this.deliverTriggerInputToTicket(ticket, normalized, false, policy.paused);
          deliveredTicketIds.add(ticket.id);
        }
      }

      const primaryThread = allThreads[0]!;
      if (isPerson && humanReachedOwnedTicket) {
        disposition.status = 'fanned_out';
      } else {
        // Queue for Eval on primary Thread (bots/CI always go to Eval independently)
        if (!primaryThread.queuedTriggers.includes(normalized.id)) {
          primaryThread.queuedTriggers.push(normalized.id);
        }
        disposition.status = 'queued';
      }

      for (const thread of allThreads) {
        this.ports.repos.threads.save(thread);
      }
      this.ports.repos.dispositions.save(disposition);
      this.emit({ type: 'trigger.received', trigger: normalized, disposition });
      return { status: 'stored', triggerId: normalized.id, disposition };
    });
  }

  bindThread(ticketId: TicketId, threadKey: ThreadKey, own: boolean): Ticket {
    return this.ports.repos.atomic(() => {
      const ticket = this.requireTicket(ticketId);
      if (!isLiveTicket(ticket)) {
        throw new UserError('invalid_state', `Cannot bind Thread to ended Ticket ${ticketId}.`);
      }

      const existing = ticket.follows.find((f) => f.threadKey === threadKey);
      if (existing) {
        // Reopened PR/Thread clears its closed state
        existing.closed = undefined;
        if (own) existing.own = true;
      } else {
        ticket.follows.push({ threadKey, own });
      }

      if (!ticket.threads.includes(threadKey)) {
        ticket.threads.push(threadKey);
      }

      const source = threadKey.split(':')[0] ?? ticket.mandate.basis.source;
      const thread = this.getOrCreateThread(threadKey, source);
      if (!thread.subscriptions.includes(ticket.id)) {
        thread.subscriptions.push(ticket.id);
      }
      thread.contextTickets = thread.contextTickets.filter((id) => id !== ticket.id);
      ticket.contextThreads = ticket.contextThreads.filter((k) => k !== threadKey);
      ticket.updatedAt = this.nowIso();

      this.ports.repos.threads.save(thread);
      this.ports.repos.tickets.save(ticket);
      this.emit({ type: 'thread.subscribed', threadKey, ticketId: ticket.id, contextOnly: false });
      return ticket;
    });
  }

  threadClosed(threadKey: ThreadKey, outcome: 'merged' | 'closed', at?: string): Ticket[] {
    return this.ports.repos.atomic(() => {
      const closeAt = at ?? this.nowIso();
      const openTickets = this.ports.repos.tickets.open();
      const endedTickets: Ticket[] = [];

      for (const ticket of openTickets) {
        const follow = ticket.follows.find((f) => f.threadKey === threadKey);
        if (!follow) continue;

        follow.closed = { at: closeAt, outcome };
        ticket.updatedAt = this.nowIso();

        if (followsDone(ticket) && !this.hasUnfinishedWorkAfterClose(ticket)) {
          this.finalizeTicket(ticket, {
            at: closeAt,
            by: 'source',
            reason: `Followed thread ${threadKey} ${outcome}.`,
            outcome,
          });
          endedTickets.push(ticket);
        } else {
          this.ports.repos.tickets.save(ticket);
        }
      }
      return endedTickets;
    });
  }

  // ---------------------------------------------------------------------------
  // Passes / Watchdog Role: evaluateDue
  // ---------------------------------------------------------------------------

  evaluateDue(nowMs?: number): {
    startedEvals: Evaluation[];
    expiredEvals: EvalId[];
    unavailableDecisions: Decision[];
    resumedTickets: TicketId[];
  } {
    const policy = this.ports.getPolicy();
    const currentMs = nowMs ?? this.now().getTime();

    if (policy.paused) {
      if (this.lastPausedAtMs === null) {
        this.lastPausedAtMs = currentMs;
      }
      return { startedEvals: [], expiredEvals: [], unavailableDecisions: [], resumedTickets: [] };
    }

    // If resuming from pause, compute how long processing was paused so Eval deadlines shift
    const pauseDeltaMs = this.lastPausedAtMs !== null ? Math.max(0, currentMs - this.lastPausedAtMs) : 0;
    this.lastPausedAtMs = null;

    const startedEvals: Evaluation[] = [];
    const expiredEvals: EvalId[] = [];
    const unavailableDecisions: Decision[] = [];
    const resumedTickets: TicketId[] = [];

    // 1. Resume ended tickets that received a human message while paused
    const allTickets = this.ports.repos.tickets.all(200);
    for (const ticket of allTickets) {
      if (isLiveTicket(ticket) || isStoppedByPerson(ticket) || isMandateRevoked(ticket)) continue;
      const pendingHumanInput = ticket.inputs.find((inp) => inp.fromPerson && !inp.deliveredAt && inp.triggerId);
      if (!pendingHumanInput?.triggerId) continue;

      this.ports.repos.atomic(() => {
        const fresh = this.ports.repos.tickets.get(ticket.id);
        const trig = this.ports.repos.triggers.get(pendingHumanInput.triggerId!);
        if (!fresh || !trig || isLiveTicket(fresh)) return;
        const resumed = this.tryResumeTicket(fresh, trig, policy, pendingHumanInput);
        if (resumed) {
          resumedTickets.push(fresh.id);
        } else {
          // Revalidation failed: release trigger to Eval if no other ticket owns it
          this.requeueTriggerIfUnowned(trig.id, 'mandate_revalidation_failed');
        }
      });
    }

    // 2. Process active threads (shift pause deadlines, expire overdue Evals, start due Evals)
    const activeThreads = this.ports.repos.threads.active();
    const currentPolicyVer = computePolicyVersion(policy);

    for (const threadSnapshot of activeThreads) {
      this.ports.repos.atomic(() => {
        const thread = this.ports.repos.threads.get(threadSnapshot.key);
        if (!thread) return;

        // Handle running Eval deadline
        if (thread.runningEval) {
          const ev = thread.runningEval;
          if (pauseDeltaMs > 0 && ev.deadlineAt) {
            ev.pausedMs += pauseDeltaMs;
            ev.deadlineAt = new Date(Date.parse(ev.deadlineAt) + pauseDeltaMs).toISOString();
            this.ports.repos.threads.save(thread);
          }

          if (ev.deliveredAt && ev.deadlineAt && currentMs >= Date.parse(ev.deadlineAt)) {
            expiredEvals.push(ev.id);
            this.ports.assessor.releaseEvaluation(ev.id);
            thread.runningEval = undefined;
            thread.expiredCount += 1;

            if (thread.expiredCount >= 3) {
              // 3rd consecutive expiry -> record unavailable Decision
              const decision: Decision = {
                id: makeShortId('dec'),
                threadKey: thread.key,
                evalId: ev.id,
                triggerIds: [...ev.triggerIds],
                kind: 'unavailable',
                strength: ev.strength,
                policyVersion: ev.policyVersion,
                reasons: [
                  {
                    code: 'timeout',
                    text: 'Evaluation expired three consecutive times without a Router decision.',
                  },
                ],
                at: new Date(currentMs).toISOString(),
              };
              thread.expiredCount = 0;
              this.ports.repos.decisions.save(decision);
              this.markDispositionsDecided(ev.triggerIds, decision.id, ev.id);
              this.ports.repos.threads.save(thread);
              unavailableDecisions.push(decision);
              this.emit({ type: 'decision.recorded', decision });
            } else {
              // Requeue triggers for retry
              const merged = [...ev.triggerIds, ...thread.queuedTriggers];
              thread.queuedTriggers = Array.from(new Set(merged));
              for (const tid of ev.triggerIds) {
                const disp = this.ports.repos.dispositions.get(tid);
                if (disp) {
                  disp.status = 'queued';
                  disp.evalId = undefined;
                  this.ports.repos.dispositions.save(disp);
                }
              }
              this.ports.repos.threads.save(thread);
            }
          }
        }

        // Start a new Eval if none is running and queued triggers exist
        if (!thread.runningEval && thread.queuedTriggers.length > 0) {
          const batchIds = [...thread.queuedTriggers];
          thread.queuedTriggers = [];

          const batchTriggers = batchIds
            .map((id) => this.ports.repos.triggers.get(id))
            .filter((t): t is Trigger => Boolean(t));

          if (batchTriggers.length === 0) {
            this.ports.repos.threads.save(thread);
            return;
          }

          const threadTickets = this.ports.repos.tickets.byThread(thread.key);

          // Run deterministic Gate on every trigger in batch; highest strength wins
          let chosenPrimary: Trigger | undefined;
          let chosenStrength: 'explicit' | 'inferred' | undefined;
          let chosenBasis: Evaluation['basis'] | undefined;
          const deniedReasons: Reason[] = [];

          for (const trig of batchTriggers) {
            const gate = evaluateGate(trig, thread, threadTickets, policy);
            if (!gate.admitted) {
              deniedReasons.push({
                code: gate.reason,
                text: `Gate denied trigger ${trig.id}: ${gate.reason}`,
                triggerId: trig.id,
              });
              continue;
            }
            if (!chosenPrimary || (chosenStrength === 'inferred' && gate.strength === 'explicit')) {
              chosenPrimary = trig;
              chosenStrength = gate.strength;
              chosenBasis = gate.basis;
            }
          }

          if (!chosenPrimary || !chosenStrength || !chosenBasis) {
            // Entire batch denied by deterministic Gate -> record ignore Decision immediately without waking LLM
            const decision: Decision = {
              id: makeShortId('dec'),
              threadKey: thread.key,
              triggerIds: batchTriggers.map((t) => t.id),
              kind: 'ignore',
              policyVersion: currentPolicyVer,
              reasons: deniedReasons,
              at: new Date(currentMs).toISOString(),
            };
            thread.expiredCount = 0;
            this.ports.repos.decisions.save(decision);
            this.markDispositionsDecided(decision.triggerIds, decision.id);
            this.ports.repos.threads.save(thread);
            this.emit({ type: 'decision.recorded', decision });
            return;
          }

          const evaluation: Evaluation = {
            id: makeShortId('eval'),
            threadKey: thread.key,
            triggerIds: batchTriggers.map((t) => t.id),
            primaryTriggerId: chosenPrimary.id,
            strength: chosenStrength,
            basis: chosenBasis,
            policyVersion: currentPolicyVer,
            startedAt: new Date(currentMs).toISOString(),
            pausedMs: 0,
          };
          thread.runningEval = evaluation;

          for (const tid of evaluation.triggerIds) {
            const disp = this.ports.repos.dispositions.get(tid);
            if (disp) {
              disp.status = 'evaluating';
              disp.evalId = evaluation.id;
              this.ports.repos.dispositions.save(disp);
            }
          }

          this.ports.repos.threads.save(thread);
          this.ports.assessor.requestEvaluation(evaluation, thread);
          startedEvals.push(evaluation);
          this.emit({ type: 'eval.started', evaluation });
        }
      });
    }

    return { startedEvals, expiredEvals, unavailableDecisions, resumedTickets };
  }

  // ---------------------------------------------------------------------------
  // Main Session (Router) Role
  // ---------------------------------------------------------------------------

  candidate(triggerId: TriggerId): { evaluation: Evaluation; thread: Thread; triggers: Trigger[]; relatedTickets: Ticket[] } | undefined {
    const trigger = this.ports.repos.triggers.get(triggerId);
    if (!trigger) return undefined;
    const threadKey = trigger.threads[0];
    if (!threadKey) return undefined;
    const thread = this.ports.repos.threads.get(threadKey);
    if (!thread?.runningEval) return undefined;
    if (!thread.runningEval.triggerIds.includes(triggerId)) return undefined;

    const triggers = thread.runningEval.triggerIds
      .map((id) => this.ports.repos.triggers.get(id))
      .filter((t): t is Trigger => Boolean(t));
    const relatedTickets = this.ports.repos.tickets.byThread(thread.key);
    return { evaluation: thread.runningEval, thread, triggers, relatedTickets };
  }

  candidateDelivered(evalId: EvalId): void {
    this.ports.repos.atomic(() => {
      const policy = this.ports.getPolicy();
      for (const thread of this.ports.repos.threads.active()) {
        if (thread.runningEval?.id === evalId) {
          if (!thread.runningEval.deliveredAt) {
            const now = this.now();
            thread.runningEval.deliveredAt = now.toISOString();
            thread.runningEval.deadlineAt = new Date(
              now.getTime() + policy.evalTimeoutMs,
            ).toISOString();
            this.ports.repos.threads.save(thread);
          }
          return;
        }
      }
    });
  }

  decide(triggerId: TriggerId, outcome: DecideOutcome): { decision: Decision; ticket?: Ticket } {
    return this.ports.repos.atomic(() => {
      const trigger = this.ports.repos.triggers.get(triggerId);
      if (!trigger) {
        throw new UserError('not_found', `Trigger ${triggerId} not found.`);
      }
      const disp = this.ports.repos.dispositions.get(triggerId);
      const policy = this.ports.getPolicy();
      const currentPolicyVer = computePolicyVersion(policy);

      // Check follow-up ownership: while an Executor owns a human follow-up, Router may ONLY stop!
      const ownerMap = this.ticketMapFor([...(disp?.deliveredTo ?? []), ...(disp?.attachedTo ?? [])]);
      const owners = followupOwners(triggerId, disp, ownerMap);
      if (owners.length > 0 && outcome.kind !== 'stop') {
        throw new UserError(
          'followup_owned',
          `Trigger ${triggerId} is owned by active Executor Ticket(s): ${owners.join(', ')}. Router may only stop work.`,
          { owners },
        );
      }

      const primaryThreadKey = trigger.threads[0]!;
      const thread = this.ports.repos.threads.get(primaryThreadKey);
      if (!thread) {
        throw new UserError('not_found', `Thread ${primaryThreadKey} not found.`);
      }

      // Handle stop on an owned follow-up even without a running Eval
      if (outcome.kind === 'stop') {
        const targetTicket = this.requireTicket(outcome.ticketId);
        // Gate check: bots/unlisted cannot stop tickets
        const gate = evaluateGate(trigger, thread, [targetTicket], policy);
        if (!gate.admitted || gate.strength !== 'explicit') {
          throw new UserError(
            'unauthorized',
            `Trigger ${triggerId} does not have explicit authority to stop Ticket ${outcome.ticketId}.`,
          );
        }

        const evalBatchIds = thread.runningEval?.triggerIds.includes(triggerId)
          ? [...thread.runningEval.triggerIds]
          : [triggerId];
        const evalId = thread.runningEval?.triggerIds.includes(triggerId)
          ? thread.runningEval.id
          : undefined;

        if (evalId) {
          this.ports.assessor.releaseEvaluation(evalId);
          thread.runningEval = undefined;
          thread.expiredCount = 0;
        }

        this.withdrawAndStopTicket(targetTicket, trigger.actor.id, outcome.reason);

        const decision: Decision = {
          id: makeShortId('dec'),
          threadKey: thread.key,
          evalId,
          triggerIds: evalBatchIds,
          kind: 'stop',
          strength: gate.strength,
          policyVersion: currentPolicyVer,
          ticketId: targetTicket.id,
          reasons: [{ code: 'said', text: outcome.reason, triggerId }],
          at: this.nowIso(),
        };
        this.ports.repos.decisions.save(decision);
        this.markDispositionsDecided(evalBatchIds, decision.id, evalId);
        this.ports.repos.threads.save(thread);
        this.emit({ type: 'decision.recorded', decision });
        return { decision, ticket: targetTicket };
      }

      // Accept or Ignore requires a running Eval holding this trigger
      const runningEval = thread.runningEval;
      if (!runningEval || !runningEval.triggerIds.includes(triggerId)) {
        throw new UserError(
          'invalid_state',
          `No active Eval holds Trigger ${triggerId} on Thread ${thread.key}.`,
        );
      }

      // Policy version drift check: discard stale Eval and requeue under current version
      if (runningEval.policyVersion !== currentPolicyVer) {
        const staleDecision: Decision = {
          id: makeShortId('dec'),
          threadKey: thread.key,
          evalId: runningEval.id,
          triggerIds: [...runningEval.triggerIds],
          kind: 'unavailable',
          strength: runningEval.strength,
          policyVersion: runningEval.policyVersion,
          reasons: [{ code: 'policyChanged', text: 'Policy changed during evaluation; requeued.' }],
          at: this.nowIso(),
        };
        this.ports.assessor.releaseEvaluation(runningEval.id);
        thread.runningEval = undefined;
        thread.queuedTriggers = Array.from(
          new Set([...runningEval.triggerIds, ...thread.queuedTriggers]),
        );
        this.ports.repos.decisions.save(staleDecision);
        this.ports.repos.threads.save(thread);
        this.emit({ type: 'decision.recorded', decision: staleDecision });
        throw new UserError('policy_mismatch', 'Policy changed; Eval discarded and requeued.');
      }

      // Handle IGNORE
      if (outcome.kind === 'ignore') {
        let wouldAccept = false;
        let reasonText = outcome.reason;
        if (outcome.assessment) {
          const evalRes = evaluateAssessment(outcome.assessment, policy, runningEval.strength);
          wouldAccept = evalRes.wouldAccept;
          reasonText = evalRes.reason;
        }
        const decision: Decision = {
          id: makeShortId('dec'),
          threadKey: thread.key,
          evalId: runningEval.id,
          triggerIds: [...runningEval.triggerIds],
          kind: 'ignore',
          strength: runningEval.strength,
          policyVersion: currentPolicyVer,
          wouldAccept: wouldAccept || undefined,
          ignoredFromCard: outcome.ignoredFromCard || undefined,
          reasons: [
            {
              code: outcome.ignoredFromCard ? 'ignoredFromCard' : 'said',
              text: reasonText,
              triggerId,
            },
          ],
          at: this.nowIso(),
        };
        this.ports.assessor.releaseEvaluation(runningEval.id);
        thread.runningEval = undefined;
        thread.expiredCount = 0;
        this.ports.repos.decisions.save(decision);
        this.markDispositionsDecided(runningEval.triggerIds, decision.id, runningEval.id);
        this.ports.repos.threads.save(thread);
        this.emit({ type: 'decision.recorded', decision });
        return { decision };
      }

      // Handle ACCEPT
      let matchedRules: MatchedRule[] = outcome.matchedRules ?? [];
      let title = outcome.title;
      let scope = outcome.scope;
      let ackText = outcome.acknowledgement;

      if (runningEval.strength === 'inferred') {
        if (!outcome.assessment) {
          throw new UserError(
            'unauthorized',
            'Accepting an inferred candidate requires a full Assessment against enabled Policy rules.',
          );
        }
        const evalRes = evaluateAssessment(outcome.assessment, policy, runningEval.strength);
        if (evalRes.kind === 'ignore') {
          // In `observe` mode (or if no rule matched), record ignore with wouldAccept flag!
          const decision: Decision = {
            id: makeShortId('dec'),
            threadKey: thread.key,
            evalId: runningEval.id,
            triggerIds: [...runningEval.triggerIds],
            kind: 'ignore',
            strength: runningEval.strength,
            policyVersion: currentPolicyVer,
            wouldAccept: evalRes.wouldAccept || undefined,
            reasons: [{ code: evalRes.wouldAccept ? 'observe_would_accept' : 'no_rule_match', text: evalRes.reason, triggerId }],
            at: this.nowIso(),
          };
          this.ports.assessor.releaseEvaluation(runningEval.id);
          thread.runningEval = undefined;
          thread.expiredCount = 0;
          this.ports.repos.decisions.save(decision);
          this.markDispositionsDecided(runningEval.triggerIds, decision.id, runningEval.id);
          this.ports.repos.threads.save(thread);
          this.emit({ type: 'decision.recorded', decision });
          return { decision };
        }
        matchedRules = evalRes.matchedRules;
        title = evalRes.title ?? title;
        scope = evalRes.scope ?? scope;
        ackText = evalRes.acknowledgement ?? ackText;
      }

      const ticketId = makeShortId('tkt');
      const nowIso = this.nowIso();
      const shortName = slugify(title, ticketId);
      const assignmentId = makeShortId('asg');
      const primaryTrigger =
        this.ports.repos.triggers.get(runningEval.primaryTriggerId) ?? trigger;

      const batchTriggers = runningEval.triggerIds
        .map((id) => this.ports.repos.triggers.get(id))
        .filter((t): t is Trigger => Boolean(t));

      const initialInputs: TicketInput[] = batchTriggers.map((bt) => ({
        id: makeShortId('inp'),
        kind: 'trigger',
        triggerId: bt.id,
        fromPerson: bt.actor.kind === 'person',
        text: `[${bt.actor.name}] ${bt.text}`,
        createdAt: nowIso,
      }));

      const firstAssignment: Assignment = {
        id: assignmentId,
        ticketId,
        sessionId: `worker-${ticketId}`,
        status: 'pending',
        createdAt: nowIso,
        reports: [],
      };

      const ticket: Ticket = {
        id: ticketId,
        shortName,
        title,
        origin: {
          triggerId: primaryTrigger.id,
          triggerIds: [...runningEval.triggerIds],
          threadKey: thread.key,
        },
        mandate: {
          policyVersion: currentPolicyVer,
          strength: runningEval.strength,
          scope,
          basis: runningEval.basis,
          matchedRules,
          grantedAt: nowIso,
        },
        channels: [primaryTrigger.channel],
        threads: [thread.key],
        contextThreads: [],
        follows: [],
        assignments: [firstAssignment],
        inputs: initialInputs,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const prep = this.ports.executor.prepareTicket?.(ticket);
      if (prep?.shortName) ticket.shortName = prep.shortName;
      if (prep?.directory) ticket.directory = prep.directory;

      if (!thread.subscriptions.includes(ticket.id)) {
        thread.subscriptions.push(ticket.id);
      }

      const decision: Decision = {
        id: makeShortId('dec'),
        threadKey: thread.key,
        evalId: runningEval.id,
        triggerIds: [...runningEval.triggerIds],
        kind: 'accept',
        strength: runningEval.strength,
        policyVersion: currentPolicyVer,
        ticketId: ticket.id,
        reasons: [{ code: 'startedTicket', text: outcome.reason, triggerId }],
        at: nowIso,
      };

      this.ports.assessor.releaseEvaluation(runningEval.id);
      thread.runningEval = undefined;
      thread.expiredCount = 0;

      this.ports.repos.tickets.save(ticket);
      this.ports.repos.decisions.save(decision);
      this.markDispositionsDecided(runningEval.triggerIds, decision.id, runningEval.id, ticket.id);
      this.ports.repos.threads.save(thread);

      // Enqueue acknowledgement unless a matched rule suppresses it
      const silentAck = matchedRules.some((r) => r.silentAck);
      if (ackText && !silentAck) {
        const msg: OutboxMessage = {
          id: makeShortId('msg'),
          ticketId: ticket.id,
          channel: primaryTrigger.channel,
          purpose: 'acknowledgement',
          text: ackText,
          createdAt: nowIso,
        };
        this.ports.outbox.enqueue(msg);
      }

      // Launch Worker Assignment via Executor port (durable effect)
      this.ports.executor.launchAssignment(ticket.id, assignmentId);

      this.emit({ type: 'decision.recorded', decision });
      this.emit({ type: 'ticket.created', ticket });
      this.emit({
        type: 'thread.subscribed',
        threadKey: thread.key,
        ticketId: ticket.id,
        contextOnly: false,
      });

      return { decision, ticket };
    });
  }

  attach(ticketId: TicketId, triggerId: TriggerId, noteText?: string): Ticket {
    return this.ports.repos.atomic(() => {
      const ticket = this.requireTicket(ticketId);
      const trigger = this.ports.repos.triggers.get(triggerId);
      if (!trigger) throw new UserError('not_found', `Trigger ${triggerId} not found.`);
      if (isStoppedByPerson(ticket)) {
        throw new UserError('already_stopped', `Ticket ${ticketId} was stopped by a person.`);
      }

      const disp = this.ports.repos.dispositions.get(triggerId);
      if (disp?.handedBackBy.some((h) => h.ticketId === ticketId)) {
        throw new UserError(
          'handback_refused',
          `Ticket ${ticketId} already handed back Trigger ${triggerId}; cannot attach it back.`,
        );
      }

      const ownerMap = this.ticketMapFor([...(disp?.deliveredTo ?? []), ...(disp?.attachedTo ?? [])]);
      const owners = followupOwners(triggerId, disp, ownerMap);
      if (owners.length > 0) {
        throw new UserError(
          'followup_owned',
          `Trigger ${triggerId} is already owned by Executor(s): ${owners.join(', ')}.`,
        );
      }

      const primaryThreadKey = trigger.threads[0]!;
      const thread = this.ports.repos.threads.get(primaryThreadKey);
      const policy = this.ports.getPolicy();

      if (!isLiveTicket(ticket)) {
        const resumed = this.tryResumeTicket(ticket, trigger, policy);
        if (!resumed) {
          throw new UserError(
            'unauthorized',
            `Ticket ${ticketId} Mandate failed revalidation and cannot be resumed.`,
          );
        }
      } else {
        this.deliverTriggerInputToTicket(ticket, trigger, true, policy.paused, noteText);
      }

      if (thread) {
        if (!thread.subscriptions.includes(ticket.id)) {
          thread.subscriptions.push(ticket.id);
        }
        if (!ticket.threads.includes(thread.key)) {
          ticket.threads.push(thread.key);
        }
        // End running Eval holding this trigger; requeue any remaining triggers in that batch
        if (thread.runningEval?.triggerIds.includes(triggerId)) {
          const remaining = thread.runningEval.triggerIds.filter((id) => id !== triggerId);
          this.ports.assessor.releaseEvaluation(thread.runningEval.id);
          thread.runningEval = undefined;
          if (remaining.length > 0) {
            thread.queuedTriggers = Array.from(new Set([...remaining, ...thread.queuedTriggers]));
          }
        }
        this.ports.repos.threads.save(thread);
      }

      if (disp) {
        if (!disp.attachedTo.includes(ticket.id)) disp.attachedTo.push(ticket.id);
        disp.status = 'fanned_out';
        this.ports.repos.dispositions.save(disp);
      }

      this.ports.repos.tickets.save(ticket);
      return ticket;
    });
  }

  note(ticketId: TicketId, text: string): TicketInput {
    return this.ports.repos.atomic(() => {
      const ticket = this.requireTicket(ticketId);
      if (!isLiveTicket(ticket)) {
        throw new UserError('invalid_state', `Cannot add note to ended Ticket ${ticketId}.`);
      }
      const input: TicketInput = {
        id: makeShortId('inp'),
        kind: 'note',
        fromPerson: false,
        text,
        createdAt: this.nowIso(),
      };
      this.appendInputToTicket(ticket, input);
      this.ports.repos.tickets.save(ticket);
      const active = latestAssignment(ticket);
      if (active?.status === 'running' && !waitsForPerson(ticket) && !this.ports.getPolicy().paused) {
        this.ports.executor.deliverInputs(ticket.id, active.id, [input.id]);
      }
      return input;
    });
  }

  requestStatus(ticketId: TicketId): boolean {
    return this.ports.repos.atomic(() => {
      const ticket = this.requireTicket(ticketId);
      if (!isLiveTicket(ticket)) return false;
      const active = latestAssignment(ticket);
      if (!active || active.status !== 'running') return false;
      const input: TicketInput = {
        id: makeShortId('inp'),
        kind: 'status_request',
        fromPerson: true,
        text: 'Router requested a concise status update.',
        createdAt: this.nowIso(),
      };
      this.appendInputToTicket(ticket, input);
      this.ports.repos.tickets.save(ticket);
      this.ports.executor.deliverInputs(ticket.id, active.id, [input.id]);
      return true;
    });
  }

  reply(req: ReplyRequest): OutboxMessage {
    return this.ports.repos.atomic(() => {
      const msg: OutboxMessage = {
        id: makeShortId('msg'),
        ticketId: req.ticketId,
        channel: req.channel,
        purpose: req.purpose,
        text: req.text,
        createdAt: this.nowIso(),
      };
      if (req.ticketId && req.triggerId) {
        const disp = this.ports.repos.dispositions.get(req.triggerId);
        if (disp) {
          if (req.purpose === 'acknowledgement' && !disp.acknowledgedBy.includes(req.ticketId)) {
            disp.acknowledgedBy.push(req.ticketId);
          } else if (req.purpose === 'answer' && !disp.answeredBy.includes(req.ticketId)) {
            disp.answeredBy.push(req.ticketId);
          }
          this.ports.repos.dispositions.save(disp);
        }
      }
      this.ports.outbox.enqueue(msg);
      return msg;
    });
  }

  // ---------------------------------------------------------------------------
  // People / Panel Role
  // ---------------------------------------------------------------------------

  stopTicket(ticketId: TicketId, reason = 'Stopped manually by operator.'): Ticket {
    return this.ports.repos.atomic(() => {
      const ticket = this.requireTicket(ticketId);
      this.withdrawAndStopTicket(ticket, 'operator', reason);
      return ticket;
    });
  }

  retryTicket(ticketId: TicketId): Assignment {
    return this.ports.repos.atomic(() => {
      const ticket = this.requireTicket(ticketId);
      if (!canRetry(ticket)) {
        throw new UserError(
          'invalid_state',
          `Ticket ${ticketId} is not in a retryable stage (requires delivery, blocked, or failed).`,
        );
      }
      return this.startReplacementAssignment(ticket, 'Manual retry requested by operator.');
    });
  }

  answerAttention(ticketId: TicketId, answer: string): Ticket {
    return this.ports.repos.atomic(() => {
      const ticket = this.requireTicket(ticketId);
      if (!isLiveTicket(ticket) || !ticket.attention || ticket.attention.answeredAt) {
        throw new UserError('invalid_state', `Ticket ${ticketId} has no open Attention question.`);
      }
      const nowIso = this.nowIso();
      ticket.attention.answeredAt = nowIso;
      ticket.attention.answer = answer;
      const input: TicketInput = {
        id: makeShortId('inp'),
        kind: 'trigger',
        fromPerson: true,
        text: `[Human answer to Attention] ${answer}`,
        createdAt: nowIso,
      };
      this.appendInputToTicket(ticket, input);
      ticket.updatedAt = nowIso;
      this.ports.repos.tickets.save(ticket);

      const active = latestAssignment(ticket);
      if (active?.status === 'running') {
        this.ports.executor.deliverInputs(ticket.id, active.id, [input.id]);
      } else {
        this.startReplacementAssignment(ticket, 'Resumed with human answer.');
      }
      return ticket;
    });
  }

  reevaluate(triggerId: TriggerId): void {
    this.ports.repos.atomic(() => {
      const trigger = this.ports.repos.triggers.get(triggerId);
      if (!trigger) throw new UserError('not_found', `Trigger ${triggerId} not found.`);
      const primaryThreadKey = trigger.threads[0]!;
      const thread = this.getOrCreateThread(primaryThreadKey, trigger.source);
      if (!thread.queuedTriggers.includes(triggerId)) {
        thread.queuedTriggers.push(triggerId);
      }
      const disp = this.ports.repos.dispositions.get(triggerId);
      if (disp) {
        disp.status = 'queued';
        disp.requeuedAt = this.nowIso();
        this.ports.repos.dispositions.save(disp);
      }
      this.ports.repos.threads.save(thread);
      this.emit({
        type: 'trigger.requeued',
        triggerId,
        threadKey: thread.key,
        reason: 'manual_reevaluate',
      });
    });
  }

  unsubscribe(threadKey: ThreadKey): void {
    this.ports.repos.atomic(() => {
      const thread = this.ports.repos.threads.get(threadKey);
      if (!thread) throw new UserError('not_found', `Thread ${threadKey} not found.`);
      const dropped = [...thread.subscriptions, ...thread.contextTickets];
      thread.subscriptions = [];
      thread.contextTickets = [];
      this.ports.repos.threads.save(thread);

      for (const tid of dropped) {
        const ticket = this.ports.repos.tickets.get(tid);
        if (!ticket) continue;
        ticket.threads = ticket.threads.filter((k) => k !== threadKey);
        ticket.contextThreads = ticket.contextThreads.filter((k) => k !== threadKey);
        ticket.follows = ticket.follows.filter((f) => f.threadKey !== threadKey);
        ticket.updatedAt = this.nowIso();
        this.ports.repos.tickets.save(ticket);
        this.emit({ type: 'thread.unsubscribed', threadKey, ticketId: tid });
      }
    });
  }

  dismiss(decisionId: DecisionId): Decision {
    return this.ports.repos.atomic(() => {
      const decision = this.ports.repos.decisions.get(decisionId);
      if (!decision) throw new UserError('not_found', `Decision ${decisionId} not found.`);
      decision.dismissed = true;
      this.ports.repos.decisions.save(decision);
      return decision;
    });
  }

  // ---------------------------------------------------------------------------
  // Executor (Worker) Role
  // ---------------------------------------------------------------------------

  assignmentStarted(ticketId: TicketId, assignmentId: AssignmentId): void {
    this.ports.repos.atomic(() => {
      const ticket = this.requireTicket(ticketId);
      const assignment = this.requireAssignment(ticket, assignmentId);
      const nowIso = this.nowIso();
      assignment.status = 'running';
      assignment.startedAt = assignment.startedAt ?? nowIso;
      assignment.lastHeartbeatAt = nowIso;
      ticket.deliveryError = undefined;
      ticket.updatedAt = nowIso;
      this.ports.repos.tickets.save(ticket);

      const waitingInputs = ticket.inputs.filter((inp) => !inp.deliveredAt);
      if (waitingInputs.length > 0 && !this.ports.getPolicy().paused) {
        this.ports.executor.deliverInputs(
          ticket.id,
          assignment.id,
          waitingInputs.map((i) => i.id),
        );
      }
      this.emit({ type: 'assignment.started', ticketId, assignmentId });
    });
  }

  heartbeat(ticketId: TicketId, assignmentId: AssignmentId): void {
    this.ports.repos.atomic(() => {
      const ticket = this.ports.repos.tickets.get(ticketId);
      if (!ticket) return;
      const assignment = ticket.assignments.find((a) => a.id === assignmentId);
      if (!assignment || assignment.status !== 'running') return;
      assignment.lastHeartbeatAt = this.nowIso();
      this.ports.repos.tickets.save(ticket);
    });
  }

  inputsDelivered(ticketId: TicketId, assignmentId: AssignmentId, inputIds: InputId[]): void {
    this.ports.repos.atomic(() => {
      const ticket = this.requireTicket(ticketId);
      const nowIso = this.nowIso();
      const set = new Set(inputIds);
      for (const inp of ticket.inputs) {
        if (set.has(inp.id)) {
          inp.deliveredAt = nowIso;
          inp.deliveredAssignmentId = assignmentId;
        }
      }
      ticket.deliveryError = undefined;
      ticket.updatedAt = nowIso;
      this.ports.repos.tickets.save(ticket);
    });
  }

  inputsRead(ticketId: TicketId, inputIds: InputId[]): void {
    this.ports.repos.atomic(() => {
      const ticket = this.requireTicket(ticketId);
      const nowIso = this.nowIso();
      const set = new Set(inputIds);
      for (const inp of ticket.inputs) {
        if (set.has(inp.id) && !inp.readAt) {
          inp.readAt = nowIso;
        }
      }
      ticket.updatedAt = nowIso;
      this.ports.repos.tickets.save(ticket);
    });
  }

  turnEnded(ticketId: TicketId, assignmentId: AssignmentId): void {
    this.ports.repos.atomic(() => {
      const ticket = this.ports.repos.tickets.get(ticketId);
      if (!ticket) return;
      const nowIso = this.nowIso();
      for (const inp of ticket.inputs) {
        if (inp.deliveredAssignmentId === assignmentId && !inp.readAt) {
          inp.readAt = nowIso;
        }
      }
      ticket.updatedAt = nowIso;
      this.ports.repos.tickets.save(ticket);
    });
  }

  deliveryFailed(ticketId: TicketId, _assignmentId: AssignmentId, error: string): void {
    this.ports.repos.atomic(() => {
      const ticket = this.requireTicket(ticketId);
      ticket.deliveryError = { error, at: this.nowIso() };
      ticket.updatedAt = this.nowIso();
      this.ports.repos.tickets.save(ticket);
    });
  }

  report(ticketId: TicketId, submission: ReportSubmission): Report {
    return this.ports.repos.atomic(() => {
      const ticket = this.requireTicket(ticketId);
      if (!isLiveTicket(ticket)) {
        throw new UserError('invalid_state', `Ticket ${ticketId} is already ended.`);
      }
      const assignment = latestAssignment(ticket);
      if (!assignment) {
        throw new UserError('invalid_state', `Ticket ${ticketId} has no Assignment.`);
      }

      const nowIso = this.nowIso();
      const attention = submission.question
        ? {
            id: makeShortId('att'),
            question: submission.question,
            options: submission.options,
            askedAt: nowIso,
          }
        : undefined;

      const report: Report = {
        id: makeShortId('rep'),
        assignmentId: assignment.id,
        kind: submission.kind,
        summary: submission.summary,
        details: submission.details,
        attention,
        prNumber: submission.prNumber,
        prUrl: submission.prUrl,
        at: nowIso,
      };
      assignment.reports.push(report);
      assignment.lastHeartbeatAt = nowIso;

      // Mark delivered inputs on this assignment as read
      for (const inp of ticket.inputs) {
        if (inp.deliveredAssignmentId === assignment.id && !inp.readAt) {
          inp.readAt = nowIso;
        }
      }

      if (attention) {
        ticket.attention = attention;
      } else if (submission.kind !== 'progress') {
        ticket.attention = undefined;
      }

      // Bind PR thread if reported
      if (submission.prNumber) {
        const prThreadKey = `${ticket.mandate.basis.source}:pr:${submission.prNumber}`;
        const existing = ticket.follows.find((f) => f.threadKey === prThreadKey);
        if (!existing) {
          ticket.follows.push({ threadKey: prThreadKey, own: true });
        }
        if (!ticket.threads.includes(prThreadKey)) {
          ticket.threads.push(prThreadKey);
        }
        const prThread = this.getOrCreateThread(
          prThreadKey,
          ticket.mandate.basis.source,
          `PR #${submission.prNumber}`,
          submission.prUrl,
        );
        if (!prThread.subscriptions.includes(ticket.id)) {
          prThread.subscriptions.push(ticket.id);
        }
        this.ports.repos.threads.save(prThread);
      }

      ticket.updatedAt = nowIso;

      // Check completion rules
      if (submission.kind === 'dropped') {
        this.finalizeTicket(ticket, {
          at: nowIso,
          by: 'executor',
          reason: submission.summary,
          outcome: 'dropped',
        });
      } else if (submission.kind === 'ready' && !attention) {
        if (ticket.follows.length === 0) {
          this.finalizeTicket(ticket, {
            at: nowIso,
            by: 'executor',
            reason: submission.summary,
            outcome: 'completed',
          });
        } else if (followsDone(ticket)) {
          const lastClosed = [...ticket.follows]
            .filter((f) => f.closed)
            .sort((a, b) => (a.closed!.at > b.closed!.at ? -1 : 1))[0];
          this.finalizeTicket(ticket, {
            at: nowIso,
            by: 'executor',
            reason: submission.summary,
            outcome: lastClosed?.closed?.outcome ?? 'completed',
          });
        } else {
          this.ports.repos.tickets.save(ticket);
        }
      } else {
        this.ports.repos.tickets.save(ticket);
      }

      this.emit({
        type: 'report.recorded',
        ticketId: ticket.id,
        assignmentId: assignment.id,
        kind: report.kind,
        summary: report.summary,
        hasAttention: Boolean(attention),
      });

      return report;
    });
  }

  followForContext(ticketId: TicketId, threadKey: ThreadKey): void {
    this.ports.repos.atomic(() => {
      const ticket = this.requireTicket(ticketId);
      if (!isLiveTicket(ticket)) {
        throw new UserError('invalid_state', `Ticket ${ticketId} is ended.`);
      }
      if (ticket.threads.includes(threadKey)) return; // Already an owned subscription
      const source = threadKey.split(':')[0] ?? ticket.mandate.basis.source;
      const thread = this.getOrCreateThread(threadKey, source);
      if (!thread.contextTickets.includes(ticket.id)) {
        thread.contextTickets.push(ticket.id);
      }
      if (!ticket.contextThreads.includes(threadKey)) {
        ticket.contextThreads.push(threadKey);
      }
      ticket.updatedAt = this.nowIso();
      this.ports.repos.threads.save(thread);
      this.ports.repos.tickets.save(ticket);
      this.emit({ type: 'thread.subscribed', threadKey, ticketId: ticket.id, contextOnly: true });
    });
  }

  handback(ticketId: TicketId, triggerId: TriggerId, reason: string): { queued: boolean } {
    return this.ports.repos.atomic(() => {
      const ticket = this.requireTicket(ticketId);
      const trigger = this.ports.repos.triggers.get(triggerId);
      if (!trigger) throw new UserError('not_found', `Trigger ${triggerId} not found.`);
      const disp = this.ports.repos.dispositions.get(triggerId);
      if (!disp) return { queued: false };

      const ownedByThis =
        disp.deliveredTo.includes(ticket.id) || disp.attachedTo.includes(ticket.id);
      if (!ownedByThis) return { queued: false };
      if (disp.handedBackBy.some((h) => h.ticketId === ticket.id)) {
        return { queued: false };
      }

      disp.handedBackBy.push({ ticketId: ticket.id, reason, at: this.nowIso() });
      this.ports.repos.dispositions.save(disp);

      // Only queue for fresh Eval once NO Ticket owns it anymore
      const ownerMap = this.ticketMapFor([...disp.deliveredTo, ...disp.attachedTo]);
      const remainingOwners = followupOwners(triggerId, disp, ownerMap);
      if (remainingOwners.length === 0 && trigger.actor.kind === 'person') {
        const primaryThreadKey = trigger.threads[0]!;
        const thread = this.getOrCreateThread(primaryThreadKey, trigger.source);
        if (!thread.queuedTriggers.includes(triggerId)) {
          thread.queuedTriggers.push(triggerId);
        }
        disp.status = 'queued';
        this.ports.repos.dispositions.save(disp);
        this.ports.repos.threads.save(thread);
        this.emit({
          type: 'trigger.requeued',
          triggerId,
          threadKey: thread.key,
          reason: `handback:${ticketId}:${reason}`,
        });
        return { queued: true };
      }
      return { queued: false };
    });
  }

  markUnrelated(ticketId: TicketId, threadKey: ThreadKey, reason: string): void {
    this.ports.repos.atomic(() => {
      const ticket = this.requireTicket(ticketId);
      if (ticket.origin.threadKey === threadKey) {
        throw new UserError('invalid_state', 'Cannot drop the Ticket origin Thread.');
      }
      if (ticket.follows.some((f) => f.threadKey === threadKey)) {
        throw new UserError('invalid_state', 'Cannot drop a Source-bound followed Thread.');
      }
      const thread = this.ports.repos.threads.get(threadKey);
      if (thread) {
        thread.subscriptions = thread.subscriptions.filter((id) => id !== ticket.id);
        thread.contextTickets = thread.contextTickets.filter((id) => id !== ticket.id);
        this.ports.repos.threads.save(thread);
      }
      ticket.threads = ticket.threads.filter((k) => k !== threadKey);
      ticket.contextThreads = ticket.contextThreads.filter((k) => k !== threadKey);
      ticket.updatedAt = this.nowIso();
      this.ports.repos.tickets.save(ticket);
      this.emit({ type: 'thread.unsubscribed', threadKey, ticketId: ticket.id });

      // Hand back any owned human triggers from that thread
      const triggers = this.ports.repos.triggers.byThread(threadKey, 100);
      for (const trig of triggers) {
        if (trig.actor.kind === 'person') {
          this.handback(ticket.id, trig.id, reason);
        }
      }
    });
  }

  /**
   * Called at startup or by Watchdog when a running Assignment was interrupted
   * by a crash, restart, or stall. Ends the old Assignment and starts a fresh
   * replacement carrying a Recovery Note + any unread Inputs delivered to the
   * interrupted Assignment.
   */
  assignmentInterrupted(
    ticketId: TicketId,
    assignmentId: AssignmentId,
    reason = 'host restarted',
  ): Assignment | undefined {
    return this.ports.repos.atomic(() => {
      const ticket = this.ports.repos.tickets.get(ticketId);
      if (!ticket || !isLiveTicket(ticket)) return undefined;
      const assignment = ticket.assignments.find((a) => a.id === assignmentId);
      if (!assignment || assignment.status === 'ended') return undefined;

      const rep = latestReport(ticket);
      const hasUnreadInputAfterReport = ticket.inputs.some(
        (inp) => !inp.readAt && (!rep || inp.createdAt >= rep.at),
      );

      // Assignments that already reported waiting/ready/blocked/failed stay as they are
      // unless an unread Input arrived afterwards.
      if (
        rep &&
        ['waiting', 'ready', 'blocked', 'failed'].includes(rep.kind) &&
        !hasUnreadInputAfterReport
      ) {
        return undefined;
      }

      const nowIso = this.nowIso();
      assignment.status = 'ended';
      assignment.endedAt = nowIso;
      assignment.endReason = reason;

      // Re-open unread inputs delivered to the interrupted assignment so the replacement takes them
      for (const inp of ticket.inputs) {
        if (inp.deliveredAssignmentId === assignmentId && !inp.readAt) {
          inp.deliveredAt = undefined;
          inp.deliveredAssignmentId = undefined;
        }
      }

      // Append recovery note
      const recoveryInput: TicketInput = {
        id: makeShortId('inp'),
        kind: 'recovery',
        fromPerson: false,
        text: `Recovery note (${reason}): inspect your workspace directory, git history, and external state before repeating any side effects.`,
        createdAt: nowIso,
      };
      this.appendInputToTicket(ticket, recoveryInput);

      const nextId = makeShortId('asg');
      const nextAssignment: Assignment = {
        id: nextId,
        ticketId: ticket.id,
        sessionId: assignment.sessionId,
        status: 'pending',
        createdAt: nowIso,
        reports: [],
      };
      ticket.assignments.push(nextAssignment);
      ticket.deliveryError = undefined;
      ticket.updatedAt = nowIso;
      this.ports.repos.tickets.save(ticket);

      this.ports.executor.launchAssignment(ticket.id, nextId);
      this.emit({ type: 'assignment.ended', ticketId: ticket.id, assignmentId, reason });
      return nextAssignment;
    });
  }

  // ---------------------------------------------------------------------------
  // Settings Role: policyChanged
  // ---------------------------------------------------------------------------

  policyChanged(oldConfig: PolicyConfig, newConfig: PolicyConfig): TicketId[] {
    return this.ports.repos.atomic(() => {
      const fromVersion = computePolicyVersion(oldConfig);
      const toVersion = computePolicyVersion(newConfig);
      if (fromVersion === toVersion) return [];

      // 1. Discard in-progress Evals under old Policy and requeue their Triggers
      const activeThreads = this.ports.repos.threads.active();
      for (const thread of activeThreads) {
        if (!thread.runningEval) continue;
        const ev = thread.runningEval;
        const dec: Decision = {
          id: makeShortId('dec'),
          threadKey: thread.key,
          evalId: ev.id,
          triggerIds: [...ev.triggerIds],
          kind: 'unavailable',
          strength: ev.strength,
          policyVersion: ev.policyVersion,
          reasons: [{ code: 'policyChanged', text: `Policy updated ${fromVersion} -> ${toVersion}` }],
          at: this.nowIso(),
        };
        this.ports.assessor.releaseEvaluation(ev.id);
        thread.runningEval = undefined;
        thread.queuedTriggers = Array.from(new Set([...ev.triggerIds, ...thread.queuedTriggers]));
        this.ports.repos.decisions.save(dec);
        this.ports.repos.threads.save(thread);
        this.emit({ type: 'decision.recorded', decision: dec });
      }

      // 2. Notify affected open Tickets without cancelling them
      const openTickets = this.ports.repos.tickets.open();
      const effects = computePolicyEffects(openTickets, oldConfig, newConfig);
      const affectedIds: TicketId[] = [];
      const nowIso = this.nowIso();

      for (const eff of effects) {
        const ticket = this.ports.repos.tickets.get(eff.ticketId);
        if (!ticket || !isLiveTicket(ticket)) continue;
        const input: TicketInput = {
          id: makeShortId('inp'),
          kind: 'policy_changed',
          fromPerson: false,
          text: `Policy updated (${fromVersion} -> ${toVersion}):\n- ${eff.reasons.join('\n- ')}`,
          createdAt: nowIso,
        };
        this.appendInputToTicket(ticket, input);
        ticket.updatedAt = nowIso;
        this.ports.repos.tickets.save(ticket);
        affectedIds.push(ticket.id);

        const active = latestAssignment(ticket);
        if (active?.status === 'running' && !waitsForPerson(ticket) && !newConfig.paused) {
          this.ports.executor.deliverInputs(ticket.id, active.id, [input.id]);
        }
      }

      this.emit({
        type: 'policy.changed',
        fromVersion,
        toVersion,
        affectedTicketIds: affectedIds,
      });
      return affectedIds;
    });
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  private requireTicket(ticketId: TicketId): Ticket {
    const ticket = this.ports.repos.tickets.get(ticketId);
    if (!ticket) throw new UserError('not_found', `Ticket ${ticketId} not found.`);
    return ticket;
  }

  private requireAssignment(ticket: Ticket, assignmentId: AssignmentId): Assignment {
    const a = ticket.assignments.find((x) => x.id === assignmentId);
    if (!a) throw new UserError('not_found', `Assignment ${assignmentId} not found on Ticket ${ticket.id}.`);
    return a;
  }

  private appendInputToTicket(ticket: Ticket, input: TicketInput): void {
    ticket.inputs.push(input);
    ticket.updatedAt = input.createdAt;
  }

  private deliverTriggerInputToTicket(
    ticket: Ticket,
    trigger: Trigger,
    isOwnedThread: boolean,
    paused: boolean,
    extraNote?: string,
  ): void {
    const nowIso = this.nowIso();
    const prefix = isOwnedThread ? `[${trigger.actor.name}]` : `[Context thread ${trigger.threads[0]} | ${trigger.actor.name}]`;
    const body = extraNote ? `${prefix} ${trigger.text}\nNote: ${extraNote}` : `${prefix} ${trigger.text}`;
    const input: TicketInput = {
      id: makeShortId('inp'),
      kind: 'trigger',
      triggerId: trigger.id,
      fromPerson: isOwnedThread && trigger.actor.kind === 'person',
      text: body,
      createdAt: nowIso,
    };

    const wasWaitingForPerson = waitsForPerson(ticket);
    this.appendInputToTicket(ticket, input);
    this.ports.repos.tickets.save(ticket);

    if (paused) return;

    // While blocked/failed, automatic (non-human) inputs are recorded but held back
    if (wasWaitingForPerson && !input.fromPerson) return;

    const latest = latestAssignment(ticket);
    if (latest?.status === 'running') {
      this.ports.executor.deliverInputs(ticket.id, latest.id, [input.id]);
    } else if (input.fromPerson && (!latest || latest.status === 'ended')) {
      this.startReplacementAssignment(ticket, 'Human message arrived on held Ticket.');
    }
  }

  private tryResumeTicket(
    ticket: Ticket,
    trigger: Trigger,
    policy: PolicyConfig,
    existingInput?: TicketInput,
  ): boolean {
    const listens = this.ports.sourceScope.listensToThread(
      ticket.mandate.basis.source,
      ticket.origin.threadKey,
    );
    const check = revalidateMandate(ticket.mandate, listens, policy);
    const nowIso = this.nowIso();

    if (!check.valid) {
      ticket.mandate.revokedAt = nowIso;
      ticket.mandate.revokedReason = check.reason;
      ticket.updatedAt = nowIso;
      this.ports.repos.tickets.save(ticket);
      return false;
    }

    // Resume under the same immutable Mandate without a new Eval or Decision!
    ticket.ended = undefined;
    ticket.attention = undefined;
    ticket.deliveryError = undefined;
    if (!existingInput) {
      this.appendInputToTicket(ticket, {
        id: makeShortId('inp'),
        kind: 'resume',
        triggerId: trigger.id,
        fromPerson: true,
        text: `[Resumed by ${trigger.actor.name}] ${trigger.text}`,
        createdAt: nowIso,
      });
    }

    const nextId = makeShortId('asg');
    const nextAssignment: Assignment = {
      id: nextId,
      ticketId: ticket.id,
      sessionId: `worker-${ticket.id}`,
      status: 'pending',
      createdAt: nowIso,
      reports: [],
    };
    ticket.assignments.push(nextAssignment);
    ticket.updatedAt = nowIso;
    this.ports.repos.tickets.save(ticket);

    this.ports.executor.launchAssignment(ticket.id, nextId);
    this.emit({ type: 'ticket.resumed', ticket, triggerId: trigger.id });
    return true;
  }

  private startReplacementAssignment(ticket: Ticket, reason: string): Assignment {
    const nowIso = this.nowIso();
    const current = latestAssignment(ticket);
    if (current && current.status !== 'ended') {
      current.status = 'ended';
      current.endedAt = nowIso;
      current.endReason = reason;
      this.ports.executor.stopAssignment(ticket.id, current.id, reason);
      this.emit({ type: 'assignment.ended', ticketId: ticket.id, assignmentId: current.id, reason });
    }

    // Re-open unread inputs so replacement Assignment receives them
    for (const inp of ticket.inputs) {
      if (!inp.readAt && inp.deliveredAssignmentId === current?.id) {
        inp.deliveredAt = undefined;
        inp.deliveredAssignmentId = undefined;
      }
    }

    const nextId = makeShortId('asg');
    const next: Assignment = {
      id: nextId,
      ticketId: ticket.id,
      sessionId: current?.sessionId ?? `worker-${ticket.id}`,
      status: 'pending',
      createdAt: nowIso,
      reports: [],
    };
    ticket.assignments.push(next);
    ticket.deliveryError = undefined;
    ticket.updatedAt = nowIso;
    this.ports.repos.tickets.save(ticket);
    this.ports.executor.launchAssignment(ticket.id, nextId);
    return next;
  }

  private withdrawAndStopTicket(ticket: Ticket, by: string, reason: string): void {
    const nowIso = this.nowIso();
    ticket.mandate.withdrawnAt = nowIso;
    ticket.mandate.withdrawnBy = by;
    this.finalizeTicket(ticket, {
      at: nowIso,
      by: 'person',
      reason,
      outcome: 'stopped',
    });
  }

  private finalizeTicket(ticket: Ticket, end: Ticket['ended']): void {
    const nowIso = end?.at ?? this.nowIso();
    ticket.ended = end;
    ticket.attention = undefined;
    ticket.deliveryError = undefined;
    ticket.updatedAt = nowIso;

    const current = latestAssignment(ticket);
    if (current && current.status !== 'ended') {
      current.status = 'ended';
      current.endedAt = nowIso;
      current.endReason = end?.reason ?? 'ticket ended';
      this.ports.executor.stopAssignment(ticket.id, current.id, current.endReason);
      this.emit({
        type: 'assignment.ended',
        ticketId: ticket.id,
        assignmentId: current.id,
        reason: current.endReason,
      });
    }

    this.ports.repos.tickets.save(ticket);

    // Release unread human follow-ups back to Eval unless acknowledged, answered, or owned elsewhere
    if (end?.outcome !== 'stopped') {
      for (const inp of ticket.inputs) {
        if (!inp.fromPerson || !inp.triggerId || inp.readAt) continue;
        const disp = this.ports.repos.dispositions.get(inp.triggerId);
        if (!disp) continue;
        if (
          disp.acknowledgedBy.includes(ticket.id) ||
          disp.answeredBy.includes(ticket.id) ||
          disp.handedBackBy.some((h) => h.ticketId === ticket.id)
        ) {
          continue;
        }
        this.requeueTriggerIfUnowned(inp.triggerId, `released_on_ticket_end:${ticket.id}`);
      }
    }

    this.emit({ type: 'ticket.ended', ticket });
  }

  private requeueTriggerIfUnowned(triggerId: TriggerId, reason: string): void {
    const disp = this.ports.repos.dispositions.get(triggerId);
    const trig = this.ports.repos.triggers.get(triggerId);
    if (!disp || !trig) return;
    const ownerMap = this.ticketMapFor([...disp.deliveredTo, ...disp.attachedTo]);
    const remaining = followupOwners(triggerId, disp, ownerMap);
    if (remaining.length > 0) return;

    const primaryThreadKey = trig.threads[0]!;
    const thread = this.getOrCreateThread(primaryThreadKey, trig.source);
    if (!thread.queuedTriggers.includes(triggerId)) {
      thread.queuedTriggers.push(triggerId);
    }
    disp.status = 'queued';
    disp.requeuedAt = this.nowIso();
    this.ports.repos.dispositions.save(disp);
    this.ports.repos.threads.save(thread);
    this.emit({ type: 'trigger.requeued', triggerId, threadKey: thread.key, reason });
  }

  private hasUnfinishedWorkAfterClose(ticket: Ticket): boolean {
    const rep = latestReport(ticket);
    if (!rep) return true;
    // Check if an unread human input arrived after latest non-progress report
    const lastNonProgress = [...ticket.assignments]
      .flatMap((a) => a.reports)
      .filter((r) => r.kind !== 'progress')
      .pop();
    if (!lastNonProgress) return true;
    return ticket.inputs.some((inp) => inp.fromPerson && !inp.readAt && inp.createdAt > lastNonProgress.at);
  }

  private markDispositionsDecided(
    triggerIds: TriggerId[],
    decisionId: DecisionId,
    evalId?: EvalId,
    ticketId?: TicketId,
  ): void {
    for (const tid of triggerIds) {
      const disp = this.ports.repos.dispositions.get(tid);
      if (!disp) continue;
      disp.status = 'decided';
      disp.decisionId = decisionId;
      if (evalId) disp.evalId = evalId;
      if (ticketId && !disp.deliveredTo.includes(ticketId)) {
        disp.deliveredTo.push(ticketId);
      }
      this.ports.repos.dispositions.save(disp);
    }
  }
}
