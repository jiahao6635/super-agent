import type { OutboxMessage, ThreadKey, Trigger } from '../core/model.js';
import type { SourceScope } from '../core/ports.js';
import type { ChannelDispatcher, ChannelSendResult } from '../store/outbox.js';
import type { SourcePlugin } from './types.js';

/**
 * Registry of installed Source plugins implementing both `SourceScope` (inbound
 * filtering & thread listening) and `ChannelDispatcher` (outbound replies).
 */
export class SourceRegistry implements SourceScope, ChannelDispatcher {
  private readonly sources = new Map<string, SourcePlugin>();

  register(source: SourcePlugin): void {
    this.sources.set(source.id, source);
  }

  get(id: string): SourcePlugin | undefined {
    return this.sources.get(id);
  }

  list(): SourcePlugin[] {
    return Array.from(this.sources.values());
  }

  acceptsTrigger(trigger: Trigger): { accepted: true } | { accepted: false; reason: string } {
    const source = this.sources.get(trigger.source);
    if (!source) {
      return { accepted: false, reason: 'source_not_registered' };
    }
    if (!source.enabled) {
      return { accepted: false, reason: 'source_disabled' };
    }
    if (trigger.actor.id === source.botId) {
      return { accepted: false, reason: 'self_message_dropped' };
    }
    return source.acceptsTrigger(trigger);
  }

  listensToThread(sourceId: string, threadKey: ThreadKey): boolean {
    const source = this.sources.get(sourceId);
    if (!source || !source.enabled) return false;
    return source.listensToThread(threadKey);
  }

  async send(message: OutboxMessage): Promise<ChannelSendResult> {
    const source = this.sources.get(message.channel.source);
    if (!source) {
      return { status: 'waiting', reason: 'source_not_installed' };
    }
    if (!source.enabled) {
      return { status: 'waiting', reason: 'source_disabled' };
    }
    return source.send(message);
  }
}
