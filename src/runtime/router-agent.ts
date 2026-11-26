import type { Engine } from '../core/engine.js';
import type { EvalId, Evaluation, Thread } from '../core/model.js';
import type { PolicyConfig } from '../core/policy.js';
import type { AssessorPort } from '../core/ports.js';
import { isLiveTicket } from '../core/model.js';
import { ticketStage } from '../core/stage.js';
import type { LLMMessage, LLMProvider } from '../llm/provider.js';
import type { EffectsQueue } from '../store/effects.js';
import type { SqliteStore } from '../store/sqlite-store.js';
import {
  executeRouterTool,
  ROUTER_TOOL_DEFINITIONS,
  type RouterToolHost,
} from '../tools/router-tools.js';

const ROUTER_SYSTEM_PROMPT = `You are the Super-agent Router (Main Session), a long-lived lightweight global coordinator.
Core principle: Take as little human attention as possible, and give as much value as possible.

Your responsibilities:
1. Evaluate incoming Trigger batches on a Thread and decide whether to accept (creating an isolated Worker Ticket), attach to an existing Ticket, stop an active Ticket, or ignore.
2. Never do deep coding or run slow/blocking shell commands yourself — delegate concrete execution to isolated Workers.
3. For explicit requests, call \`router_route\`.
4. For inferred (proactive) candidates: if the message clearly touches no enabled Policy rule, ignore directly via \`router_route\` with \`ignoredFromCard: true\`; otherwise call \`router_eval_decide\` evaluating every enabled rule.
5. On a \`follow_up\` notice for a message owned by an active Worker, you may ONLY stop work if the human explicitly asked to stop; otherwise let the Worker decide.`;

export interface RouterAgentConfig {
  model: string;
  provider: LLMProvider;
  store: SqliteStore;
  effects: EffectsQueue;
  getEngine: () => Engine;
  getPolicy: () => PolicyConfig;
  setPaused: (paused: boolean) => void;
  onLog?: (entry: { role: 'router'; kind: string; summary: string; at: string }) => void;
}

/**
 * Layer-1 Global Coordinator (Router / Main Session).
 * Handles durable `assessment`, `relay`, and `notice` effects in strict
 * serialized turns while keeping a compact persisted rolling transcript.
 */
export class RouterAgent implements AssessorPort {
  private readonly model: string;
  private readonly provider: LLMProvider;
  private readonly store: SqliteStore;
  private readonly effects: EffectsQueue;
  private readonly getEngine: () => Engine;
  private readonly getPolicy: () => PolicyConfig;
  private readonly setPaused: (paused: boolean) => void;
  private readonly onLog?: RouterAgentConfig['onLog'];

  private readonly history: LLMMessage[] = [];
  private readonly notices: string[] = [];
  private readonly pendingTurnQueue: Array<() => Promise<void>> = [];
  private turnBusy = false;

  constructor(config: RouterAgentConfig) {
    this.model = config.model;
    this.provider = config.provider;
    this.store = config.store;
    this.effects = config.effects;
    this.getEngine = config.getEngine;
    this.getPolicy = config.getPolicy;
    this.setPaused = config.setPaused;
    this.onLog = config.onLog;

    // Restore compact history if persisted across restarts
    const saved = this.store.kvGet<LLMMessage[]>('router:history');
    if (Array.isArray(saved)) {
      this.history.push(...saved.slice(-24));
    }

    this.effects.handle(
      'assessment',
      async (payload) => {
        const evalId = String(payload.evalId ?? '');
        const primaryTriggerId = String(payload.primaryTriggerId ?? '');
        await this.runSerializedTurn(() => this.handleCandidate(evalId, primaryTriggerId));
      },
      {
        concurrency: 4,
        baseDelayMs: 2_000,
        maxDelayMs: 60_000,
        canRun: () => !this.getPolicy().paused,
      },
    );

    this.effects.handle(
      'relay',
      async (payload) => {
        await this.runSerializedTurn(() => this.handleRelay(payload));
      },
      {
        concurrency: 1,
        ordered: true,
        baseDelayMs: 2_000,
        maxDelayMs: 60_000,
      },
    );

    this.effects.handle(
      'notice',
      async (payload) => {
        // Notices inject context without waking the Router LLM!
        const text = String(payload.text ?? '');
        if (text) {
          this.notices.push(`[${new Date().toISOString()}] ${text}`);
          if (this.notices.length > 30) this.notices.shift();
          this.onLog?.({
            role: 'router',
            kind: 'notice',
            summary: text,
            at: new Date().toISOString(),
          });
        }
      },
      {
        concurrency: 1,
        ordered: true,
        baseDelayMs: 2_000,
        maxDelayMs: 60_000,
      },
    );
  }

  requestEvaluation(evaluation: Evaluation, _thread: Thread): void {
    this.effects.enqueue('assessment', evaluation.id, {
      evalId: evaluation.id,
      threadKey: evaluation.threadKey,
      primaryTriggerId: evaluation.primaryTriggerId,
    });
  }

  releaseEvaluation(evalId: EvalId): void {
    this.effects.cancel('assessment', evalId);
  }

  enqueueRelay(key: string, payload: Record<string, unknown>): void {
    this.effects.enqueue('relay', key, payload);
  }

  enqueueNotice(key: string, text: string): void {
    this.effects.enqueue('notice', key, { text });
  }

  getRecentHistory(): LLMMessage[] {
    return [...this.history];
  }

  getRecentNotices(): string[] {
    return [...this.notices];
  }

  private runSerializedTurn(fn: () => Promise<void>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const wrapped = async () => {
        try {
          await fn();
          resolve();
        } catch (err) {
          reject(err);
        }
      };
      this.pendingTurnQueue.push(wrapped);
      void this.drainTurns();
    });
  }

  private async drainTurns(): Promise<void> {
    if (this.turnBusy) return;
    this.turnBusy = true;
    try {
      while (this.pendingTurnQueue.length > 0) {
        const next = this.pendingTurnQueue.shift()!;
        await next();
      }
    } finally {
      this.turnBusy = false;
    }
  }

  private async handleCandidate(evalId: string, primaryTriggerId: string): Promise<void> {
    const engine = this.getEngine();
    const cand = engine.candidate(primaryTriggerId);
    if (!cand || cand.evaluation.id !== evalId) {
      return; // Eval already ended or superseded
    }

    // Deadline starts only when candidate actually reaches Router Session!
    engine.candidateDelivered(evalId);

    const policy = this.getPolicy();
    const disp = this.store.dispositions.get(primaryTriggerId);
    const payload = {
      kind: 'candidate',
      evalId: cand.evaluation.id,
      threadKey: cand.thread.key,
      threadLabel: cand.thread.label,
      strength: cand.evaluation.strength,
      acceptMode: policy.acceptMode,
      primaryTriggerId: cand.evaluation.primaryTriggerId,
      triggers: cand.triggers.map((t) => ({
        id: t.id,
        actor: t.actor.name,
        actorId: t.actor.id,
        actorKind: t.actor.kind,
        addressing: t.addressing,
        text: t.text.slice(0, 4000),
        at: t.at,
      })),
      relatedTickets: cand.relatedTickets.slice(0, 8).map((t) => ({
        id: t.id,
        title: t.title,
        stage: ticketStage(t),
        open: isLiveTicket(t),
      })),
      enabledRules: policy.rules
        .filter((r) => r.enabled)
        .map((r) => ({ id: r.id, name: r.name, description: r.description })),
      handedBackReasons: disp?.handedBackBy ?? [],
    };

    await this.runAgentLoop(JSON.stringify(payload), 'candidate');
  }

  private async handleRelay(payload: Record<string, unknown>): Promise<void> {
    await this.runAgentLoop(JSON.stringify(payload), String(payload.kind ?? 'relay'));
  }

  private async runAgentLoop(userContent: string, kind: string): Promise<void> {
    const host: RouterToolHost = {
      engine: this.getEngine(),
      store: this.store,
      getPolicy: this.getPolicy,
      setPaused: this.setPaused,
    };

    // Flush any silent notices as a separate preceding message so the event JSON stays clean
    const noticeMessages: LLMMessage[] =
      this.notices.length > 0
        ? [
            {
              role: 'user',
              content: `Recent silent notices:\n${this.notices.splice(0, this.notices.length).join('\n')}`,
            },
          ]
        : [];

    const turnMessages: LLMMessage[] = [
      { role: 'system', content: ROUTER_SYSTEM_PROMPT },
      ...this.history.slice(-12),
      ...noticeMessages,
      { role: 'user', content: userContent },
    ];

    const finalContentParts: string[] = [];
    for (let step = 0; step < 6; step += 1) {
      const response = await this.provider.chat({
        model: this.model,
        roleHint: 'router',
        messages: turnMessages,
        tools: ROUTER_TOOL_DEFINITIONS,
        temperature: 0.1,
      });

      if (response.content) finalContentParts.push(response.content);

      const assistantMsg: LLMMessage = {
        role: 'assistant',
        content: response.content,
        toolCalls: response.toolCalls.length > 0 ? response.toolCalls : undefined,
      };
      turnMessages.push(assistantMsg);

      if (response.toolCalls.length === 0) break;

      for (const tc of response.toolCalls) {
        let result: unknown;
        try {
          result = await executeRouterTool(host, tc.name, tc.arguments);
        } catch (err: unknown) {
          result = { error: err instanceof Error ? err.message : String(err) };
        }
        turnMessages.push({
          role: 'tool',
          toolCallId: tc.id,
          toolName: tc.name,
          content: JSON.stringify(result),
        });
      }
    }

    // Keep compact rolling history persisted in SQLite KV
    this.history.push(
      { role: 'user', content: userContent.slice(0, 1200) },
      { role: 'assistant', content: finalContentParts.join(' | ').slice(0, 800) || 'Done.' },
    );
    if (this.history.length > 24) {
      this.history.splice(0, this.history.length - 24);
    }
    this.store.kvSet('router:history', this.history);

    this.onLog?.({
      role: 'router',
      kind,
      summary: finalContentParts.join(' | ').slice(0, 240) || `Handled ${kind}`,
      at: new Date().toISOString(),
    });
  }
}
