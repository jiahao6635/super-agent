import { randomUUID } from 'node:crypto';
import {
  makeThreadKey,
  type ActorKind,
  type Addressing,
  type OutboxMessage,
  type ThreadKey,
  type Trigger,
} from '../core/model.js';
import type { ChannelSendResult } from '../store/outbox.js';
import type { SourcePlugin } from './types.js';

export interface LocalInboundEvent {
  id?: string;
  threadId: string;
  threadLabel?: string;
  extraThreadIds?: string[];
  scope?: string;
  actorId: string;
  actorName?: string;
  actorKind?: ActorKind;
  addressing?: Addressing;
  text: string;
  at?: string;
  replyTo?: string;
  meta?: Record<string, unknown>;
}

export interface CapturedReply {
  message: OutboxMessage;
  sentAt: string;
}

/**
 * Built-in Local / Interactive / Webhook Source.
 * Captures all outbound Channel replies in memory (surfaced via HTTP API & Web Panel)
 * and builds clean domain Triggers for CLI, Demo, Simulator, and E2E tests.
 */
export class LocalSource implements SourcePlugin {
  readonly id = 'local';
  readonly kind = 'local';
  readonly title = 'Local / Interactive Channel';
  readonly botId: string;
  enabled = true;

  private readonly replies: CapturedReply[] = [];
  private readonly goneTargets = new Set<string>();

  constructor(botId = 'super-agent') {
    this.botId = botId;
  }

  markTargetGone(target: string): void {
    this.goneTargets.add(target);
  }

  acceptsTrigger(trigger: Trigger): { accepted: true } | { accepted: false; reason: string } {
    if (!trigger.text.trim()) {
      return { accepted: false, reason: 'empty_text' };
    }
    return { accepted: true };
  }

  listensToThread(threadKey: ThreadKey): boolean {
    return threadKey.startsWith(`${this.id}:`);
  }

  async send(message: OutboxMessage): Promise<ChannelSendResult> {
    if (this.goneTargets.has(message.channel.target)) {
      return { status: 'gone', reason: 'conversation_deleted' };
    }
    this.replies.unshift({ message, sentAt: new Date().toISOString() });
    if (this.replies.length > 500) {
      this.replies.length = 500;
    }
    return { status: 'sent' };
  }

  getReplies(limit = 100): CapturedReply[] {
    return this.replies.slice(0, limit);
  }

  buildTrigger(input: LocalInboundEvent): Trigger {
    const primary = makeThreadKey(this.id, input.threadId);
    const extras = (input.extraThreadIds ?? []).map((id) => makeThreadKey(this.id, id));
    const hasMention = new RegExp(`@${this.botId}\\b`, 'i').test(input.text);
    const addressing: Addressing =
      input.addressing ?? (hasMention ? 'mention' : 'none');

    return {
      id: input.id ?? `trg_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      source: this.id,
      scope: input.scope ?? 'default',
      actor: {
        id: input.actorId,
        name: input.actorName ?? input.actorId,
        kind: input.actorKind ?? (input.actorId.endsWith('[bot]') ? 'bot' : 'person'),
      },
      addressing,
      threads: [primary, ...extras],
      channel: {
        source: this.id,
        target: input.threadId,
        label: input.threadLabel ?? input.threadId,
      },
      text: input.text,
      at: input.at ?? new Date().toISOString(),
      replyTo: input.replyTo,
      meta: {
        ...(input.meta ?? {}),
        threadLabel: input.threadLabel ?? `#${input.threadId}`,
      },
    };
  }

  statusSummary(): Record<string, unknown> {
    return {
      id: this.id,
      kind: this.kind,
      title: this.title,
      enabled: this.enabled,
      botId: this.botId,
      capturedReplies: this.replies.length,
    };
  }
}
