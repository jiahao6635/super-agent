import type { TicketId } from '../core/model.js';

export type SlotPriority = 'normal' | 'human';

export interface SlotLease {
  ticketId: TicketId;
  priority: SlotPriority;
  acquiredAt: string;
}

/**
 * Concurrency slot manager for Worker Executors (matching docs/003-execution.md).
 * Allows up to `maxWorkers` normal concurrent tickets, PLUS 1 reserved extra slot
 * exclusively for human follow-ups / status wakes so new background launches can
 * never starve human interaction.
 */
export class WorkerSlots {
  private readonly leases = new Map<TicketId, SlotLease>();
  private maxWorkers: number;

  constructor(maxWorkers = 3) {
    this.maxWorkers = Math.max(1, maxWorkers);
  }

  setMaxWorkers(limit: number): void {
    this.maxWorkers = Math.max(1, limit);
  }

  getMaxWorkers(): number {
    return this.maxWorkers;
  }

  has(ticketId: TicketId): boolean {
    return this.leases.has(ticketId);
  }

  /**
   * Attempts to reserve a worker slot for `ticketId`.
   * - If the ticket already holds a slot, succeeds idempotently.
   * - Normal launches require `active < maxWorkers`.
   * - Human wakes can additionally use 1 reserved overflow slot (`active < maxWorkers + 1`).
   */
  tryAcquire(ticketId: TicketId, priority: SlotPriority = 'normal'): boolean {
    if (this.leases.has(ticketId)) return true;
    const limit = priority === 'human' ? this.maxWorkers + 1 : this.maxWorkers;
    if (this.leases.size >= limit) return false;
    this.leases.set(ticketId, {
      ticketId,
      priority,
      acquiredAt: new Date().toISOString(),
    });
    return true;
  }

  release(ticketId: TicketId): void {
    this.leases.delete(ticketId);
  }

  activeCount(): number {
    return this.leases.size;
  }

  freeNormalSlots(): number {
    return Math.max(0, this.maxWorkers - this.leases.size);
  }

  snapshot(): {
    maxWorkers: number;
    humanReserve: number;
    active: SlotLease[];
  } {
    return {
      maxWorkers: this.maxWorkers,
      humanReserve: 1,
      active: Array.from(this.leases.values()),
    };
  }
}
