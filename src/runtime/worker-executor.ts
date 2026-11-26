import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Engine } from '../core/engine.js';
import {
  isLiveTicket,
  latestAssignment,
  latestReport,
  type AssignmentId,
  type InputId,
  type Ticket,
  type TicketId,
} from '../core/model.js';
import type { PolicyConfig } from '../core/policy.js';
import type { ExecutorPort } from '../core/ports.js';
import { waitsForPerson } from '../core/stage.js';
import { isTransientError, type LLMMessage, type LLMProvider } from '../llm/provider.js';
import { Later, type EffectsQueue } from '../store/effects.js';
import type { SqliteStore } from '../store/sqlite-store.js';
import type { AsyncToolRunner, BackgroundJobInfo } from '../tools/async-runner.js';
import {
  executeWorkerTool,
  WORKER_TOOL_DEFINITIONS,
  type WorkerToolContext,
} from '../tools/worker-tools.js';
import type { HealthBoard, HealthWriter } from './health.js';
import type { WorkerSlots } from './slots.js';

const WORKER_SYSTEM_PROMPT = `You are an isolated Super-agent Worker Session assigned to ONE Ticket inside its own dedicated workspace directory.
Rules:
1. Stay strictly inside your Ticket's Mandate and scope. If a human follow-up asks for unrelated work or work beyond scope, call \`worker_handback\` so the Router can re-evaluate it cleanly.
2. Execute work using file and shell tools. Long commands (>5s) automatically move to background jobs; if a shell call returns \`status: "background"\`, yield your turn cleanly and you will be woken automatically when the job completes.
3. Ask at most ONE concrete question at a time via \`worker_report\` with \`question\` (and optional \`options\`) when human judgement is required.
4. Report honestly: \`ready\` when complete or PR is ready for review, \`waiting\` if awaiting external events, \`blocked\` or \`failed\` when stuck, \`dropped\` if there is nothing to act on.`;

export interface WorkerExecutorConfig {
  model: string;
  provider: LLMProvider;
  workRoot: string;
  blockedCommands?: string[];
  prepareCommand?: string;
  store: SqliteStore;
  effects: EffectsQueue;
  runner: AsyncToolRunner;
  slots: WorkerSlots;
  healthBoard?: HealthBoard;
  getEngine: () => Engine;
  getPolicy: () => PolicyConfig;
  onLog?: (entry: {
    role: 'worker';
    ticketId: TicketId;
    assignmentId: AssignmentId;
    summary: string;
    at: string;
  }) => void;
}

/**
 * Layer-2 Isolated Worker Executor.
 * Manages per-Ticket directories, concurrency slots (with reserved human-priority
 * slot), non-blocking background job wakeups, transient provider retries, and
 * crash/restart interruption recovery.
 */
export class WorkerExecutor implements ExecutorPort {
  private readonly model: string;
  private readonly provider: LLMProvider;
  private readonly workRoot: string;
  private readonly blockedCommands: string[];
  private readonly prepareCommand?: string;
  private readonly store: SqliteStore;
  private readonly effects: EffectsQueue;
  private readonly runner: AsyncToolRunner;
  private readonly slots: WorkerSlots;
  private readonly health?: HealthWriter;
  private readonly getEngine: () => Engine;
  private readonly getPolicy: () => PolicyConfig;
  private readonly onLog?: WorkerExecutorConfig['onLog'];

  private readonly activeAbort = new Map<AssignmentId, AbortController>();
  private readonly turnQueues = new Map<TicketId, Promise<void>>();
  private readonly transientRetryCounts = new Map<AssignmentId, number>();

  constructor(config: WorkerExecutorConfig) {
    this.model = config.model;
    this.provider = config.provider;
    this.workRoot = config.workRoot;
    this.blockedCommands = config.blockedCommands ?? ['rm -rf /', 'sudo'];
    this.prepareCommand = config.prepareCommand;
    this.store = config.store;
    this.effects = config.effects;
    this.runner = config.runner;
    this.slots = config.slots;
    this.health = config.healthBoard?.claim('worker');
    this.getEngine = config.getEngine;
    this.getPolicy = config.getPolicy;
    this.onLog = config.onLog;

    mkdirSync(this.workRoot, { recursive: true });

    this.effects.handle(
      'launch',
      async (payload, row) => {
        const ticketId = String(payload.ticketId ?? '');
        const assignmentId = String(payload.assignmentId ?? '');
        await this.handleLaunch(ticketId, assignmentId, row.attempts);
      },
      {
        concurrency: Math.max(2, this.slots.getMaxWorkers()),
        baseDelayMs: 5_000,
        maxDelayMs: 300_000,
        canRun: () => !this.getPolicy().paused,
      },
    );

    this.effects.handle(
      'delivery',
      async (payload) => {
        const ticketId = String(payload.ticketId ?? '');
        const assignmentId = String(payload.assignmentId ?? '');
        const inputIds = Array.isArray(payload.inputIds)
          ? (payload.inputIds as string[])
          : [];
        await this.handleDelivery(ticketId, assignmentId, inputIds);
      },
      {
        concurrency: 4,
        baseDelayMs: 2_000,
        maxDelayMs: 60_000,
        reportHealth: false, // Delivery failures show directly on their Ticket
        canRun: () => !this.getPolicy().paused,
      },
    );
  }

  prepareTicket(ticket: Ticket): { shortName?: string; directory?: string } {
    return {
      shortName: ticket.shortName,
      directory: join(this.workRoot, ticket.shortName),
    };
  }

  launchAssignment(ticketId: TicketId, assignmentId: AssignmentId): void {
    this.effects.enqueue('launch', `${ticketId}:${assignmentId}`, { ticketId, assignmentId });
  }

  deliverInputs(ticketId: TicketId, assignmentId: AssignmentId, inputIds: InputId[]): void {
    this.effects.enqueue('delivery', `${ticketId}:${assignmentId}`, {
      ticketId,
      assignmentId,
      inputIds,
    });
  }

  stopAssignment(ticketId: TicketId, assignmentId: AssignmentId, reason: string): void {
    this.store.afterCommit(() => {
      const controller = this.activeAbort.get(assignmentId);
      if (controller) {
        controller.abort();
        this.activeAbort.delete(assignmentId);
      }
      this.runner.killAssignmentJobs(assignmentId, reason);
      this.slots.release(ticketId);
      this.effects.cancel('launch', `${ticketId}:${assignmentId}`);
      this.effects.cancel('delivery', `${ticketId}:${assignmentId}`);
    });
  }

  /**
   * Startup crash/restart recovery (matching docs/003-execution.md):
   * Inspects all open Tickets oldest-first. Any running Assignment interrupted
   * mid-work restarts with a Recovery Note and unread Input replay; pending
   * launches not waiting for a person are re-queued.
   */
  recoverOnStartup(): { interrupted: TicketId[]; requeued: TicketId[] } {
    const engine = this.getEngine();
    const openTickets = [...this.store.tickets.open()].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );
    const interrupted: TicketId[] = [];
    const requeued: TicketId[] = [];

    for (const ticket of openTickets) {
      if (waitsForPerson(ticket)) continue;
      const latest = latestAssignment(ticket);
      if (!latest) continue;

      if (latest.status === 'running') {
        const next = engine.assignmentInterrupted(ticket.id, latest.id, 'host restarted');
        if (next) interrupted.push(ticket.id);
      } else if (latest.status === 'pending') {
        this.launchAssignment(ticket.id, latest.id);
        requeued.push(ticket.id);
      }
    }
    return { interrupted, requeued };
  }

  getTranscript(ticketId: TicketId): LLMMessage[] {
    return this.store.kvGet<LLMMessage[]>(`worker:transcript:${ticketId}`) ?? [];
  }

  private saveTranscript(ticketId: TicketId, messages: LLMMessage[]): void {
    this.store.kvSet(`worker:transcript:${ticketId}`, messages.slice(-40));
  }

  private buildExecutionEnv(ticket: Ticket, workspaceDir: string): Record<string, string> {
    return {
      SUPER_AGENT_DIR: workspaceDir,
      SUPER_AGENT_NAME: ticket.shortName,
      SUPER_AGENT_TICKET: ticket.id,
      SUPER_AGENT_BLOCKED_COMMANDS: this.blockedCommands.join(','),
      SUPER_AGENT_SOURCE: ticket.mandate.basis.source,
    };
  }

  private async handleLaunch(
    ticketId: TicketId,
    assignmentId: AssignmentId,
    attempts: number,
  ): Promise<void> {
    const ticket = this.store.tickets.get(ticketId);
    if (!ticket || !isLiveTicket(ticket)) return;
    const assignment = ticket.assignments.find((a) => a.id === assignmentId);
    if (!assignment || assignment.status !== 'pending') return;

    const hasHumanWaiting = ticket.inputs.some((i) => i.fromPerson && !i.deliveredAt);
    const acquired = this.slots.tryAcquire(ticketId, hasHumanWaiting ? 'human' : 'normal');
    if (!acquired) {
      throw new Later(2_000, 'waiting_for_worker_slot');
    }

    const engine = this.getEngine();
    const workspaceDir = ticket.directory ?? join(this.workRoot, ticket.shortName);
    mkdirSync(workspaceDir, { recursive: true });

    // Optional prepare command (e.g., git worktree add) before first Assignment
    if (this.prepareCommand && ticket.assignments.length === 1) {
      const prepRes = await this.runner.exec({
        role: 'worker',
        command: this.prepareCommand,
        cwd: this.workRoot,
        ticketId: ticket.id,
        assignmentId,
        env: this.buildExecutionEnv(ticket, workspaceDir),
        timeoutMs: 600_000,
      });
      if (prepRes.status === 'failed') {
        this.slots.release(ticketId);
        engine.report(ticket.id, {
          kind: 'failed',
          summary: `Workspace prepare command failed (exit ${prepRes.exitCode}): ${prepRes.stderr.slice(0, 300)}`,
        });
        return;
      }
    }

    try {
      // Transition Assignment -> running; Engine automatically enqueues waiting Inputs
      engine.assignmentStarted(ticket.id, assignmentId);
      this.health?.ok();
    } catch (err: unknown) {
      if (isTransientError(err) && attempts < 3) {
        this.slots.release(ticketId);
        throw err;
      }
      this.slots.release(ticketId);
      const msg = err instanceof Error ? err.message : String(err);
      engine.report(ticket.id, { kind: 'failed', summary: `Launch failed: ${msg}` });
    }
  }

  private async handleDelivery(
    ticketId: TicketId,
    assignmentId: AssignmentId,
    inputIds: InputId[],
  ): Promise<void> {
    const ticket = this.store.tickets.get(ticketId);
    if (!ticket || !isLiveTicket(ticket)) return;
    const assignment = ticket.assignments.find((a) => a.id === assignmentId);
    if (!assignment || assignment.status !== 'running') return;

    // Collect undelivered inputs (both explicitly listed and any newly queued)
    const pendingInputs = ticket.inputs.filter(
      (i) => !i.deliveredAt || inputIds.includes(i.id),
    );
    const undelivered = pendingInputs.filter((i) => !i.deliveredAt);
    if (undelivered.length === 0) return;

    const hasHuman = undelivered.some((i) => i.fromPerson);
    const acquired = this.slots.tryAcquire(ticketId, hasHuman ? 'human' : 'normal');
    if (!acquired) {
      throw new Later(2_000, 'waiting_for_worker_slot');
    }

    const engine = this.getEngine();
    try {
      engine.inputsDelivered(
        ticketId,
        assignmentId,
        undelivered.map((i) => i.id),
      );
    } catch (err: unknown) {
      engine.deliveryFailed(
        ticketId,
        assignmentId,
        err instanceof Error ? err.message : String(err),
      );
      throw err;
    }

    await this.enqueueWorkerTurn(ticketId, async () => {
      await this.executeWorkerTurn(
        ticketId,
        assignmentId,
        undelivered.map((i) => i.id),
      );
    });
  }

  private enqueueWorkerTurn(ticketId: TicketId, fn: () => Promise<void>): Promise<void> {
    const prev = this.turnQueues.get(ticketId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.turnQueues.set(ticketId, next);
    return next;
  }

  private async executeWorkerTurn(
    ticketId: TicketId,
    assignmentId: AssignmentId,
    claimedInputIds: InputId[],
    extraPrompt?: string,
  ): Promise<void> {
    const engine = this.getEngine();
    const ticket = this.store.tickets.get(ticketId);
    if (!ticket || !isLiveTicket(ticket)) {
      this.slots.release(ticketId);
      return;
    }

    const assignment = ticket.assignments.find((a) => a.id === assignmentId);
    if (!assignment || assignment.status !== 'running') {
      this.slots.release(ticketId);
      return;
    }

    const workspaceDir = ticket.directory ?? join(this.workRoot, ticket.shortName);
    mkdirSync(workspaceDir, { recursive: true });

    const controller = new AbortController();
    this.activeAbort.set(assignmentId, controller);

    const history = this.getTranscript(ticketId);
    const isResume = ticket.inputs.some((i) => claimedInputIds.includes(i.id) && i.kind === 'resume');
    const isRecovery = ticket.inputs.some(
      (i) => claimedInputIds.includes(i.id) && i.kind === 'recovery',
    );

    const userPayload = extraPrompt
      ? extraPrompt
      : JSON.stringify({
          ticketId: ticket.id,
          shortName: ticket.shortName,
          title: ticket.title,
          scope: ticket.mandate.scope,
          matchedRules: ticket.mandate.matchedRules,
          isResume,
          isRecovery,
          inputs: ticket.inputs.map((i) => ({
            id: i.id,
            kind: i.kind,
            triggerId: i.triggerId,
            fromPerson: i.fromPerson,
            text: i.text,
          })),
        });

    const messages: LLMMessage[] = [
      { role: 'system', content: WORKER_SYSTEM_PROMPT },
      ...history.slice(-16),
      { role: 'user', content: userPayload },
    ];

    // Mark claimed inputs as taken into session history before model call
    if (claimedInputIds.length > 0) {
      engine.inputsRead(ticketId, claimedInputIds);
    }

    const toolCtx: WorkerToolContext = {
      ticketId,
      assignmentId,
      workspaceDir,
      env: this.buildExecutionEnv(ticket, workspaceDir),
      blockedCommands: this.blockedCommands,
      engine,
      store: this.store,
      runner: this.runner,
      onJobComplete: (job: BackgroundJobInfo) => {
        // Background shell job finished -> wake this Worker in the same slot!
        void this.enqueueWorkerTurn(ticketId, async () => {
          const fresh = this.store.tickets.get(ticketId);
          if (!fresh || !isLiveTicket(fresh)) return;
          const wakeText = [
            `[Background job completed]`,
            `jobId: ${job.id}`,
            `command: ${job.command}`,
            `status: ${job.status} (exitCode=${job.exitCode})`,
            job.stdout ? `stdout:\n${job.stdout}` : '',
            job.stderr ? `stderr:\n${job.stderr}` : '',
          ]
            .filter(Boolean)
            .join('\n');
          await this.executeWorkerTurn(ticketId, assignmentId, [], wakeText);
        });
      },
    };

    try {
      let lastAssistantText = '';
      for (let step = 0; step < 10; step += 1) {
        if (controller.signal.aborted) return;
        const freshTicket = this.store.tickets.get(ticketId);
        if (!freshTicket || !isLiveTicket(freshTicket)) break;

        engine.heartbeat(ticketId, assignmentId);

        const response = await this.provider.chat({
          model: this.model,
          roleHint: 'worker',
          messages,
          tools: WORKER_TOOL_DEFINITIONS,
          temperature: 0.2,
          signal: controller.signal,
        });

        if (response.content) lastAssistantText = response.content;

        const assistantMsg: LLMMessage = {
          role: 'assistant',
          content: response.content,
          toolCalls: response.toolCalls.length > 0 ? response.toolCalls : undefined,
        };
        messages.push(assistantMsg);

        if (response.toolCalls.length === 0) break;

        for (const tc of response.toolCalls) {
          let result: unknown;
          try {
            result = await executeWorkerTool(toolCtx, tc.name, tc.arguments);
          } catch (err: unknown) {
            result = { error: err instanceof Error ? err.message : String(err) };
          }
          messages.push({
            role: 'tool',
            toolCallId: tc.id,
            toolName: tc.name,
            content: JSON.stringify(result),
          });
        }
      }

      // Persist transcript excluding system prompt
      this.saveTranscript(ticketId, messages.slice(1));
      this.transientRetryCounts.delete(assignmentId);

      // Post-turn lifecycle & slot management (matching docs/003-execution.md)
      const afterTicket = this.store.tickets.get(ticketId);
      if (!afterTicket || !isLiveTicket(afterTicket)) {
        this.slots.release(ticketId);
        return;
      }

      const rep = latestReport(afterTicket);
      const handedOff =
        Boolean(afterTicket.attention && !afterTicket.attention.answeredAt) ||
        rep?.kind === 'ready' ||
        rep?.kind === 'blocked' ||
        rep?.kind === 'failed';

      if (handedOff) {
        // Human handoff frees worker slot immediately; background jobs stay alive without waking
        this.runner.markHandoffJobs(assignmentId);
        engine.turnEnded(ticketId, assignmentId);
        this.slots.release(ticketId);
      } else if (this.runner.hasActiveJobsForAssignment(assignmentId)) {
        // Background shell jobs still running: keep worker slot & stay `working`, do NOT report waiting!
        this.onLog?.({
          role: 'worker',
          ticketId,
          assignmentId,
          summary: 'Turn yielded while background shell job(s) continue running in slot.',
          at: new Date().toISOString(),
        });
      } else {
        // Turn finished cleanly with no background work and no handoff -> report waiting & free slot
        if (!rep || rep.kind === 'progress') {
          engine.report(ticketId, {
            kind: 'waiting',
            summary: lastAssistantText.slice(0, 240) || 'Turn finished; waiting for next Trigger.',
          });
        }
        engine.turnEnded(ticketId, assignmentId);
        this.slots.release(ticketId);
      }

      this.onLog?.({
        role: 'worker',
        ticketId,
        assignmentId,
        summary: lastAssistantText.slice(0, 220) || 'Worker turn completed',
        at: new Date().toISOString(),
      });
    } catch (err: unknown) {
      if (controller.signal.aborted) {
        this.slots.release(ticketId);
        return;
      }
      const errMsg = err instanceof Error ? err.message : String(err);

      // Retry transient provider/network failures up to 3 times with backoff (15s, 30s, 60s -> scaled in tests)
      if (isTransientError(err)) {
        const retries = (this.transientRetryCounts.get(assignmentId) ?? 0) + 1;
        if (retries <= 3) {
          this.transientRetryCounts.set(assignmentId, retries);
          const delayMs = Math.min(60_000, 1_500 * Math.pow(2, retries - 1));
          this.onLog?.({
            role: 'worker',
            ticketId,
            assignmentId,
            summary: `Transient LLM error (retry ${retries}/3 in ${delayMs}ms): ${errMsg}`,
            at: new Date().toISOString(),
          });
          setTimeout(() => {
            void this.enqueueWorkerTurn(ticketId, async () => {
              await this.executeWorkerTurn(
                ticketId,
                assignmentId,
                [],
                `Continuation after transient provider error (attempt ${retries}/3). Continue your work.`,
              );
            });
          }, delayMs);
          return;
        }
      }

      this.slots.release(ticketId);
      this.health?.error(`Worker ${ticketId} failed: ${errMsg}`);
      const current = this.store.tickets.get(ticketId);
      if (current && isLiveTicket(current)) {
        engine.report(ticketId, {
          kind: 'failed',
          summary: `Worker error: ${errMsg}`,
        });
      }
    } finally {
      this.activeAbort.delete(assignmentId);
    }
  }
}
