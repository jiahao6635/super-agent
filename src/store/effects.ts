import type { HealthBoard, HealthWriter } from '../runtime/health.js';
import type { EffectKind, EffectRow, SqliteStore } from './sqlite-store.js';

/**
 * Thrown by an Effect handler to defer execution without counting as a failure
 * (e.g., when processing is paused, no Worker slot is available, or an Outbox
 * message is waiting behind an earlier message).
 */
export class Later extends Error {
  readonly delayMs: number;

  constructor(delayMs: number, reason = 'deferred') {
    super(reason);
    this.name = 'Later';
    this.delayMs = Math.max(50, delayMs);
  }
}

export interface EffectHandlerOptions {
  concurrency: number;
  /** When true (e.g. `relay`, `notice`), a failing head item holds back later items of this kind. */
  ordered?: boolean;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** When true (default), reports error on HealthBoard after 3 consecutive failures. */
  reportHealth?: boolean;
  /** Optional dynamic gate: return false to skip processing while paused. */
  canRun?: () => boolean;
}

type EffectHandlerFn = (payload: Record<string, unknown>, row: EffectRow) => Promise<void> | void;

interface RegisteredHandler {
  run: EffectHandlerFn;
  options: Required<Omit<EffectHandlerOptions, 'canRun'>> & { canRun?: () => boolean };
  health?: HealthWriter;
}

/**
 * Transactional durable side-effect queue (matching docs/007-architecture.md).
 * Commands enqueue effects inside SQLite transactions; execution begins strictly
 * after commit, with per-kind concurrency limits, exponential backoff, `Later`
 * deferral, and HealthBoard reporting after 3 consecutive failures.
 */
export class EffectsQueue {
  private readonly store: SqliteStore;
  private readonly healthBoard?: HealthBoard;
  private readonly handlers = new Map<EffectKind, RegisteredHandler>();
  private readonly inFlight = new Set<string>();
  private readonly inFlightByKind = new Map<EffectKind, number>();
  private running = false;
  private draining = false;
  private tickScheduled = false;
  private nowFn: () => number;

  constructor(store: SqliteStore, options?: { healthBoard?: HealthBoard; now?: () => number }) {
    this.store = store;
    this.healthBoard = options?.healthBoard;
    this.nowFn = options?.now ?? (() => Date.now());
  }

  handle(kind: EffectKind, run: EffectHandlerFn, options: EffectHandlerOptions): void {
    const reportHealth = options.reportHealth ?? kind !== 'delivery';
    const health =
      reportHealth && this.healthBoard ? this.healthBoard.claim(`effect:${kind}`) : undefined;
    this.handlers.set(kind, {
      run,
      options: {
        concurrency: Math.max(1, options.concurrency),
        ordered: options.ordered ?? false,
        baseDelayMs: options.baseDelayMs ?? 2_000,
        maxDelayMs: options.maxDelayMs ?? 60_000,
        reportHealth,
        canRun: options.canRun,
      },
      health,
    });
  }

  enqueue(kind: EffectKind, key: string, payload: Record<string, unknown>): void {
    this.store.enqueueEffectRow(kind, key, payload, this.nowFn());
    this.store.afterCommit(() => {
      if (this.running && !this.draining) {
        this.scheduleTick();
      }
    });
  }

  cancel(kind: EffectKind, key: string): void {
    this.store.deleteEffectRow(kind, key);
  }

  start(): void {
    this.running = true;
    this.draining = false;
    this.scheduleTick();
  }

  async drain(timeoutMs = 10_000): Promise<void> {
    this.draining = true;
    this.running = false;
    const deadline = Date.now() + timeoutMs;
    while (this.inFlight.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  pendingCount(kind?: EffectKind): number {
    return this.store.listAllEffects(kind).length;
  }

  listPending(kind?: EffectKind): EffectRow[] {
    return this.store.listAllEffects(kind);
  }

  isIdle(): boolean {
    return this.inFlight.size === 0 && this.pendingCount() === 0;
  }

  private scheduleTick(): void {
    if (this.tickScheduled) return;
    this.tickScheduled = true;
    queueMicrotask(() => {
      this.tickScheduled = false;
      void this.processDue();
    });
  }

  async processDue(): Promise<void> {
    if (!this.running || this.draining) return;
    const now = this.nowFn();
    const promises: Array<Promise<void>> = [];

    for (const [kind, reg] of this.handlers.entries()) {
      if (reg.options.canRun && !reg.options.canRun()) continue;

      const active = this.inFlightByKind.get(kind) ?? 0;
      const available = reg.options.concurrency - active;
      if (available <= 0) continue;

      if (reg.options.ordered) {
        // Strictly check the head item first; if it's delayed/failing, hold back later items
        const allForKind = this.store.listAllEffects(kind);
        const head = allForKind[0];
        if (!head) {
          this.refreshHealth(kind, reg);
          continue;
        }
        if (head.dueAt > now) {
          this.refreshHealth(kind, reg);
          continue;
        }
        const id = `${kind}:${head.key}`;
        if (!this.inFlight.has(id)) {
          promises.push(this.executeRow(head, reg));
        }
        continue;
      }

      const due = this.store.listDueEffects(kind, now, available + this.inFlight.size);
      let dispatched = 0;
      for (const row of due) {
        if (dispatched >= available) break;
        const id = `${kind}:${row.key}`;
        if (this.inFlight.has(id)) continue;
        dispatched += 1;
        promises.push(this.executeRow(row, reg));
      }

      if (dispatched === 0) {
        this.refreshHealth(kind, reg);
      }
    }

    if (promises.length > 0) {
      await Promise.allSettled(promises);
    }
  }

  private async executeRow(row: EffectRow, reg: RegisteredHandler): Promise<void> {
    const id = `${row.kind}:${row.key}`;
    this.inFlight.add(id);
    this.inFlightByKind.set(row.kind, (this.inFlightByKind.get(row.kind) ?? 0) + 1);

    try {
      await reg.run(row.payload, row);
      this.store.deleteEffectRow(row.kind, row.key);
      this.refreshHealth(row.kind, reg);
    } catch (err: unknown) {
      const now = this.nowFn();
      if (err instanceof Later) {
        this.store.rescheduleEffectRow(row.kind, row.key, now + err.delayMs, {
          incrementAttempt: false,
        });
      } else {
        const nextAttempts = row.attempts + 1;
        const backoff = Math.min(
          reg.options.maxDelayMs,
          reg.options.baseDelayMs * Math.pow(2, row.attempts),
        );
        const errMsg = err instanceof Error ? err.message : String(err);
        this.store.rescheduleEffectRow(row.kind, row.key, now + backoff, {
          incrementAttempt: true,
          error: errMsg,
        });
        if (nextAttempts >= 3 && reg.health) {
          reg.health.error(`Effect ${row.kind}/${row.key} failed ${nextAttempts}x: ${errMsg}`, nextAttempts);
        }
      }
    } finally {
      this.inFlight.delete(id);
      this.inFlightByKind.set(
        row.kind,
        Math.max(0, (this.inFlightByKind.get(row.kind) ?? 1) - 1),
      );
      if (this.running && !this.draining) {
        // Trigger follow-up tick if more due work remains
        const remaining = this.store.listDueEffects(row.kind, this.nowFn(), 1);
        if (remaining.length > 0 && !this.inFlight.has(`${row.kind}:${remaining[0]!.key}`)) {
          this.scheduleTick();
        }
      }
    }
  }

  private refreshHealth(kind: EffectKind, reg: RegisteredHandler): void {
    if (!reg.health) return;
    const failing = this.store.listAllEffects(kind).filter((r) => r.attempts >= 3);
    if (failing.length === 0) {
      reg.health.ok();
    } else {
      const worst = failing[0]!;
      reg.health.error(
        `Effect ${kind}/${worst.key} failed ${worst.attempts}x: ${worst.lastError ?? 'unknown'}`,
        worst.attempts,
      );
    }
  }
}
