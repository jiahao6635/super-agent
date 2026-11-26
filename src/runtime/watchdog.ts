import type { Engine } from '../core/engine.js';
import { latestAssignment, type TicketId } from '../core/model.js';
import { ticketStage } from '../core/stage.js';
import type { EffectsQueue } from '../store/effects.js';
import type { SqliteStore } from '../store/sqlite-store.js';
import type { AsyncToolRunner } from '../tools/async-runner.js';
import type { HealthBoard, HealthWriter } from './health.js';

export interface WatchdogEvent {
  at: string;
  kind:
    | 'eval_expired'
    | 'eval_unavailable'
    | 'worker_stalled_recovered'
    | 'ticket_resumed'
    | 'pass_error';
  message: string;
  details?: Record<string, unknown>;
}

export interface WatchdogConfig {
  store: SqliteStore;
  effects: EffectsQueue;
  runner: AsyncToolRunner;
  getEngine: () => Engine;
  healthBoard: HealthBoard;
  /** Interval between automatic Passes (default 1500ms). */
  passIntervalMs?: number;
  /** Threshold after which a `working` Assignment with no heartbeat or active job is considered stalled (default 5 min). */
  workerStallMs?: number;
  now?: () => number;
  onEvent?: (event: WatchdogEvent) => void;
}

/**
 * External Watchdog & Serialized Passes Loop (matching DeepSeek Super-agent
 * Section 6 "Watchdog" & docs/007-architecture.md).
 *
 * Runs strictly one pass at a time:
 * 1. Drives due Effects from SQLite.
 * 2. Executes Engine.evaluateDue() (starts batched Evals, shifts pause deadlines,
 *    expires stuck Evals, marks 3rd expiry `unavailable`, resumes paused tickets).
 * 3. Detects stalled Worker Assignments (no heartbeat & no active background job
 *    for `workerStallMs`) and triggers self-recovery via `assignmentInterrupted`.
 * 4. Updates `runtime` and `evals` entries on the HealthBoard.
 */
export class ExternalWatchdog {
  private readonly store: SqliteStore;
  private readonly effects: EffectsQueue;
  private readonly runner: AsyncToolRunner;
  private readonly getEngine: () => Engine;
  private readonly passIntervalMs: number;
  private readonly workerStallMs: number;
  private readonly nowFn: () => number;
  private readonly onEvent?: (event: WatchdogEvent) => void;

  private readonly runtimeHealth: HealthWriter;
  private readonly evalsHealth: HealthWriter;
  private readonly events: WatchdogEvent[] = [];

  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private passInProgress = false;
  private passRequestedAgain = false;
  private lastPassAt?: string;
  private totalPasses = 0;

  constructor(config: WatchdogConfig) {
    this.store = config.store;
    this.effects = config.effects;
    this.runner = config.runner;
    this.getEngine = config.getEngine;
    this.passIntervalMs = config.passIntervalMs ?? 1_500;
    this.workerStallMs = config.workerStallMs ?? 5 * 60_000;
    this.nowFn = config.now ?? (() => Date.now());
    this.onEvent = config.onEvent;

    this.runtimeHealth = config.healthBoard.claim('runtime');
    this.evalsHealth = config.healthBoard.claim('evals');
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      void this.runPass();
    }, this.passIntervalMs);
    this.timer.unref?.();
    void this.runPass();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    const deadline = Date.now() + 5_000;
    while (this.passInProgress && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  /** Requests an immediate pass; collapses bursts while a pass is running into one follow-up pass. */
  poke(): void {
    if (!this.running) return;
    if (this.passInProgress) {
      this.passRequestedAgain = true;
      return;
    }
    void this.runPass();
  }

  async runPass(): Promise<void> {
    if (this.passInProgress) {
      this.passRequestedAgain = true;
      return;
    }
    this.passInProgress = true;
    try {
      const nowMs = this.nowFn();
      const engine = this.getEngine();

      // 1. Run Engine due evaluations & retries
      const due = engine.evaluateDue(nowMs);
      for (const evalId of due.expiredEvals) {
        this.record({
          at: new Date(nowMs).toISOString(),
          kind: 'eval_expired',
          message: `Eval ${evalId} exceeded deadline and was requeued.`,
          details: { evalId },
        });
      }
      for (const dec of due.unavailableDecisions) {
        this.record({
          at: new Date(nowMs).toISOString(),
          kind: 'eval_unavailable',
          message: `Thread ${dec.threadKey} recorded unavailable Decision ${dec.id} after 3 expiries.`,
          details: { decisionId: dec.id, threadKey: dec.threadKey },
        });
      }
      for (const ticketId of due.resumedTickets) {
        this.record({
          at: new Date(nowMs).toISOString(),
          kind: 'ticket_resumed',
          message: `Resumed Ticket ${ticketId} after pause.`,
          details: { ticketId },
        });
      }

      // 2. Drive due durable side effects
      await this.effects.processDue();

      // 3. Supervise running Worker Assignments for stalls
      this.checkStalledWorkers(nowMs);

      // 4. Update `evals` health entry (unresolved unavailable Decisions from last hour)
      this.refreshEvalsHealth(nowMs);

      this.totalPasses += 1;
      this.lastPassAt = new Date(nowMs).toISOString();
      this.runtimeHealth.ok();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.runtimeHealth.error(`Watchdog pass failed: ${msg}`);
      this.record({
        at: new Date(this.nowFn()).toISOString(),
        kind: 'pass_error',
        message: msg,
      });
    } finally {
      this.passInProgress = false;
      if (this.passRequestedAgain && this.running) {
        this.passRequestedAgain = false;
        queueMicrotask(() => void this.runPass());
      }
    }
  }

  private checkStalledWorkers(nowMs: number): void {
    const engine = this.getEngine();
    const openTickets = this.store.tickets.open();

    for (const ticket of openTickets) {
      if (ticketStage(ticket) !== 'working') continue;
      const latest = latestAssignment(ticket);
      if (!latest || latest.status !== 'running') continue;

      // Active background jobs legitimately keep a worker slot occupied
      if (this.runner.hasActiveJobsForAssignment(latest.id)) continue;

      const refTime = latest.lastHeartbeatAt ?? latest.startedAt ?? latest.createdAt;
      const ageMs = nowMs - Date.parse(refTime);
      if (ageMs >= this.workerStallMs) {
        const recovered = engine.assignmentInterrupted(
          ticket.id,
          latest.id,
          `watchdog: worker stalled for ${Math.round(ageMs / 1000)}s`,
        );
        if (recovered) {
          this.record({
            at: new Date(nowMs).toISOString(),
            kind: 'worker_stalled_recovered',
            message: `Watchdog detected stalled Worker on Ticket ${ticket.id} (${Math.round(ageMs / 1000)}s without heartbeat) and started recovery Assignment ${recovered.id}.`,
            details: { ticketId: ticket.id, oldAssignmentId: latest.id, newAssignmentId: recovered.id },
          });
        }
      }
    }
  }

  private refreshEvalsHealth(nowMs: number): void {
    const oneHourAgo = nowMs - 60 * 60_000;
    const recentUnavailable = this.store.decisions
      .recent(50)
      .filter(
        (d) =>
          d.kind === 'unavailable' &&
          !d.dismissed &&
          Date.parse(d.at) >= oneHourAgo,
      );

    if (recentUnavailable.length === 0) {
      this.evalsHealth.ok();
    } else {
      this.evalsHealth.error(
        `${recentUnavailable.length} unresolved unavailable evaluation(s) in the last hour.`,
        recentUnavailable.length,
      );
    }
  }

  private record(event: WatchdogEvent): void {
    this.events.unshift(event);
    if (this.events.length > 200) this.events.length = 200;
    this.onEvent?.(event);
  }

  getStatus(): {
    running: boolean;
    totalPasses: number;
    lastPassAt?: string;
    workerStallMs: number;
    passIntervalMs: number;
    recentEvents: WatchdogEvent[];
  } {
    return {
      running: this.running,
      totalPasses: this.totalPasses,
      lastPassAt: this.lastPassAt,
      workerStallMs: this.workerStallMs,
      passIntervalMs: this.passIntervalMs,
      recentEvents: this.events.slice(0, 50),
    };
  }

  /** Helper for tests & simulator: inject a stalled heartbeat timestamp to verify Watchdog self-recovery. */
  simulateStall(ticketId: TicketId): boolean {
    const ticket = this.store.tickets.get(ticketId);
    if (!ticket) return false;
    const latest = latestAssignment(ticket);
    if (!latest || latest.status !== 'running') return false;
    latest.lastHeartbeatAt = new Date(this.nowFn() - this.workerStallMs - 5_000).toISOString();
    this.store.tickets.save(ticket);
    return true;
  }
}
