import type { OutboxMessage, ThreadKey, Trigger } from '../core/model.js';
import type { ChannelSendResult } from '../store/outbox.js';

export interface SourcePlugin {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly botId: string;
  enabled: boolean;

  acceptsTrigger(trigger: Trigger): { accepted: true } | { accepted: false; reason: string };
  listensToThread(threadKey: ThreadKey): boolean;
  send(message: OutboxMessage): Promise<ChannelSendResult>;
  statusSummary(): Record<string, unknown>;
}
