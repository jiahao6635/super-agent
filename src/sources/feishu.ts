import { randomUUID } from 'node:crypto';
import {
  makeThreadKey,
  type Addressing,
  type OutboxMessage,
  type ThreadKey,
  type Trigger,
} from '../core/model.js';
import type { ChannelSendResult } from '../store/outbox.js';
import type { SourcePlugin } from './types.js';

export interface FeishuSourceConfig {
  botName?: string;
  webhookUrl?: string;
  enabled?: boolean;
}

/**
 * Feishu / Lark Source & Channel adapter.
 * Normalizes Feishu group/topic/DM webhook events into Triggers and posts
 * replies via configured bot webhook (or local dry-run log).
 */
export class FeishuSource implements SourcePlugin {
  readonly id = 'feishu';
  readonly kind = 'feishu';
  readonly title = 'Feishu / Lark Chat';
  readonly botId: string;
  enabled: boolean;

  private readonly webhookUrl?: string;
  readonly sentLog: Array<{ message: OutboxMessage; sentAt: string; remote: boolean }> = [];

  constructor(config?: FeishuSourceConfig) {
    this.botId = config?.botName ?? 'super-agent';
    this.webhookUrl = config?.webhookUrl;
    this.enabled = config?.enabled ?? true;
  }

  acceptsTrigger(trigger: Trigger): { accepted: true } | { accepted: false; reason: string } {
    if (!trigger.text.trim()) return { accepted: false, reason: 'empty_message' };
    return { accepted: true };
  }

  listensToThread(threadKey: ThreadKey): boolean {
    return threadKey.startsWith('feishu:');
  }

  normalizeWebhook(payload: Record<string, unknown>): Trigger | undefined {
    const event = (payload.event as Record<string, unknown> | undefined) ?? payload;
    const msg = (event.message as Record<string, unknown> | undefined) ?? event;
    const sender = (event.sender as { sender_id?: { user_id?: string; open_id?: string }; sender_type?: string } | undefined);

    const chatId = String(msg.chat_id ?? 'default');
    const rootId = msg.root_id ? String(msg.root_id) : undefined;
    const messageId = String(msg.message_id ?? `fs_${randomUUID().slice(0, 8)}`);
    const chatType = String(msg.chat_type ?? 'group');
    let text = '';
    if (typeof msg.content === 'string') {
      try {
        const parsed = JSON.parse(msg.content) as { text?: string };
        text = parsed.text ?? msg.content;
      } catch {
        text = msg.content;
      }
    } else if (typeof msg.text === 'string') {
      text = msg.text;
    }
    if (!text.trim()) return undefined;

    const actorId =
      sender?.sender_id?.user_id ??
      sender?.sender_id?.open_id ??
      String(event.actorId ?? 'feishu-user');
    const isBot = sender?.sender_type === 'app' || sender?.sender_type === 'bot';
    const isMention =
      new RegExp(`@${this.botId}\\b`, 'i').test(text) ||
      (Array.isArray(msg.mentions) && msg.mentions.length > 0);
    const addressing: Addressing =
      chatType === 'p2p' ? 'direct' : isMention ? 'mention' : 'none';

    const threadExt = rootId ? `${chatId}:${rootId}` : chatId;
    const threadKey = makeThreadKey('feishu', threadExt);

    return {
      id: messageId,
      source: 'feishu',
      scope: chatType === 'p2p' ? 'dm' : 'default',
      actor: { id: actorId, name: actorId, kind: isBot ? 'bot' : 'person' },
      addressing,
      threads: [threadKey],
      channel: { source: 'feishu', target: threadExt, label: `Feishu ${chatType === 'p2p' ? 'DM' : chatId}` },
      text,
      at: new Date().toISOString(),
      meta: { chatId, rootId, chatType, threadLabel: `Feishu ${threadExt}` },
    };
  }

  async send(message: OutboxMessage): Promise<ChannelSendResult> {
    if (this.webhookUrl) {
      const res = await fetch(this.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          msg_type: 'text',
          content: { text: message.text },
        }),
      });
      if (!res.ok) {
        throw new Error(`Feishu webhook failed with HTTP ${res.status}`);
      }
      this.sentLog.unshift({ message, sentAt: new Date().toISOString(), remote: true });
      return { status: 'sent' };
    }
    this.sentLog.unshift({ message, sentAt: new Date().toISOString(), remote: false });
    return { status: 'sent' };
  }

  statusSummary(): Record<string, unknown> {
    return {
      id: this.id,
      kind: this.kind,
      title: this.title,
      enabled: this.enabled,
      botId: this.botId,
      liveWebhookConfigured: Boolean(this.webhookUrl),
      sentCount: this.sentLog.length,
    };
  }
}
