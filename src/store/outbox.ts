import type { OutboxMessage } from '../core/model.js';
import type { OutboxPort } from '../core/ports.js';
import { Later, type EffectsQueue } from './effects.js';
import type { OutboxReceipt, SqliteStore } from './sqlite-store.js';

export type ChannelSendResult =
  | { status: 'sent' }
  | { status: 'waiting'; reason?: string }
  | { status: 'gone'; reason: string };

export interface ChannelDispatcher {
  send(message: OutboxMessage): Promise<ChannelSendResult>;
}

export function conversationKeyOf(message: OutboxMessage): string {
  return `${message.channel.source}:${message.channel.target}`;
}

/**
 * Durable ordered Outbox (matching docs/003-execution.md & docs/007-architecture.md).
 * Writes a receipt and queues a `reply` effect inside the caller's transaction.
 * Guarantees per-Ticket per-conversation FIFO ordering (acknowledgements go out
 * before results), while bypassing head-of-line blocking once an earlier message
 * has failed 3 consecutive times.
 */
export class Outbox implements OutboxPort {
  private readonly store: SqliteStore;
  private readonly effects: EffectsQueue;
  private readonly dispatcher: ChannelDispatcher;
  private readonly isPaused: () => boolean;

  constructor(deps: {
    store: SqliteStore;
    effects: EffectsQueue;
    dispatcher: ChannelDispatcher;
    isPaused: () => boolean;
  }) {
    this.store = deps.store;
    this.effects = deps.effects;
    this.dispatcher = deps.dispatcher;
    this.isPaused = deps.isPaused;

    this.effects.handle(
      'reply',
      async (payload) => {
        const id = String(payload.id ?? '');
        await this.deliverReceipt(id);
      },
      {
        concurrency: 1,
        baseDelayMs: 5_000,
        maxDelayMs: 300_000,
        canRun: () => !this.isPaused(),
      },
    );
  }

  enqueue(message: OutboxMessage): void {
    const receipt: OutboxReceipt = {
      id: message.id,
      ticketId: message.ticketId,
      conversationKey: conversationKeyOf(message),
      purpose: message.purpose,
      status: 'pending',
      createdAt: message.createdAt,
      message,
    };
    this.store.addOutboxReceipt(receipt);
    this.effects.enqueue('reply', message.id, { id: message.id });
  }

  withdraw(id: string, reason = 'withdrawn_by_operator'): void {
    this.store.atomic(() => {
      this.store.settleOutboxReceipt(id, 'dropped', reason);
      this.effects.cancel('reply', id);
    });
  }

  listReceipts(limit = 100): OutboxReceipt[] {
    return this.store.listOutboxReceipts(limit);
  }

  private async deliverReceipt(id: string): Promise<void> {
    const receipt = this.store.getOutboxReceipt(id);
    if (!receipt || receipt.status !== 'pending') return;

    if (this.store.hasBlockingEarlierReceipt(receipt)) {
      throw new Later(5_000, 'waiting_behind_earlier_ticket_message');
    }

    const result = await this.dispatcher.send(receipt.message);
    if (result.status === 'sent') {
      this.store.settleOutboxReceipt(id, 'sent');
      return;
    }
    if (result.status === 'gone') {
      this.store.settleOutboxReceipt(id, 'dropped', result.reason);
      return;
    }
    throw new Later(5_000, result.reason ?? 'source_waiting');
  }
}
