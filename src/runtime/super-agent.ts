import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { Engine } from '../core/engine.js';
import type { Ticket, Trigger } from '../core/model.js';
import {
  computePolicyVersion,
  defaultPolicyConfig,
  type PolicyConfig,
} from '../core/policy.js';
import type { DomainEvent } from '../core/ports.js';
import { ticketStage, needsPerson } from '../core/stage.js';
import { OpenAICompatibleProvider } from '../llm/openai-compat.js';
import type { LLMProvider } from '../llm/provider.js';
import { SimulatorLLMProvider } from '../llm/simulator.js';
import { FeishuSource, type FeishuSourceConfig } from '../sources/feishu.js';
import { GitHubSource, type GitHubSourceConfig } from '../sources/github.js';
import { LocalSource, type LocalInboundEvent } from '../sources/local.js';
import { SourceRegistry } from '../sources/registry.js';
import { EffectsQueue } from '../store/effects.js';
import { Outbox } from '../store/outbox.js';
import { SqliteStore, type SettingsRevisionRecord } from '../store/sqlite-store.js';
import { AsyncToolRunner } from '../tools/async-runner.js';
import { HealthBoard } from './health.js';
import { RouterAgent } from './router-agent.js';
import { WorkerSlots } from './slots.js';
import { ExternalWatchdog, type WatchdogEvent } from './watchdog.js';
import { WorkerExecutor } from './worker-executor.js';

export interface SuperAgentConfig {
  /** Path to SQLite file or `:memory:`. Defaults to `<stateDir>/super-agent.sqlite`. */
  dbPath?: string;
  stateDir?: string;
  workRoot?: string;
  maxWorkers?: number;
  foregroundThresholdMs?: number;
  maxBackgroundMs?: number;
  passIntervalMs?: number;
  workerStallMs?: number;
  prepareCommand?: string;
  blockedCommands?: string[];
  routerModel?: string;
  workerModel?: string;
  provider?: LLMProvider;
  llmApiKey?: string;
  llmBaseUrl?: string;
  initialPolicy?: Partial<PolicyConfig>;
  github?: GitHubSourceConfig;
  feishu?: FeishuSourceConfig;
  now?: () => Date;
}

export interface ActivityLogEntry {
  at: string;
  category: 'domain' | 'router' | 'worker' | 'watchdog';
  type: string;
  summary: string;
  data?: Record<string, unknown>;
}

/**
 * SuperAgentRuntime — Composition Root.
 * Wires Separation of Compute (RouterAgent + WorkerExecutor + LLMProvider),
 * State (SqliteStore + EffectsQueue + Outbox), Environment (AsyncToolRunner +
 * isolated per-Ticket workspaces), External Watchdog, and Multi-Source I/O.
 */
export class SuperAgentRuntime {
  readonly store: SqliteStore;
  readonly healthBoard: HealthBoard;
  readonly slots: WorkerSlots;
  readonly runner: AsyncToolRunner;
  readonly effects: EffectsQueue;
  readonly sources: SourceRegistry;
  readonly localSource: LocalSource;
  readonly githubSource: GitHubSource;
  readonly feishuSource: FeishuSource;
  readonly outbox: Outbox;
  readonly router: RouterAgent;
  readonly executor: WorkerExecutor;
  readonly engine: Engine;
  readonly watchdog: ExternalWatchdog;
  readonly provider: LLMProvider;
  readonly bus = new EventEmitter();

  private policy: PolicyConfig;
  private readonly logs: ActivityLogEntry[] = [];
  private started = false;

  constructor(config: SuperAgentConfig = {}) {
    const stateDir = config.stateDir ?? '.super-agent';
    const dbPath = config.dbPath ?? join(stateDir, 'super-agent.sqlite');
    const workRoot = config.workRoot ?? join(stateDir, 'work');
    const nowFn = config.now ?? (() => new Date());

    this.store = new SqliteStore(dbPath, dbPath === ':memory:' ? undefined : { lockDir: stateDir });
    this.healthBoard = new HealthBoard();
    this.slots = new WorkerSlots(config.maxWorkers ?? 3);
    this.runner = new AsyncToolRunner({
      foregroundThresholdMs: config.foregroundThresholdMs ?? 5_000,
      maxBackgroundMs: config.maxBackgroundMs ?? 30 * 60_000,
    });
    this.effects = new EffectsQueue(this.store, {
      healthBoard: this.healthBoard,
      now: () => nowFn().getTime(),
    });

    // Load or initialize versioned Policy
    const savedPolicy = this.store.kvGet<PolicyConfig>('settings:current');
    if (savedPolicy) {
      this.policy = savedPolicy;
    } else {
      const def = defaultPolicyConfig();
      this.policy = {
        ...def,
        ...config.initialPolicy,
        rules: config.initialPolicy?.rules ?? def.rules,
        sources: config.initialPolicy?.sources ?? def.sources,
      };
      this.store.saveSettingsRevision('system', computePolicyVersion(this.policy), this.policy);
    }

    // Choose LLM provider: explicit provider -> OpenAI-compatible if API key present -> built-in Simulator
    if (config.provider) {
      this.provider = config.provider;
    } else if (config.llmApiKey) {
      this.provider = new OpenAICompatibleProvider({
        baseUrl: config.llmBaseUrl ?? 'https://api.deepseek.com/v1',
        apiKey: config.llmApiKey,
      });
    } else {
      this.provider = new SimulatorLLMProvider();
    }

    // Sources & Channels
    this.sources = new SourceRegistry();
    this.localSource = new LocalSource('super-agent');
    this.githubSource = new GitHubSource(config.github);
    this.feishuSource = new FeishuSource(config.feishu);
    this.sources.register(this.localSource);
    this.sources.register(this.githubSource);
    this.sources.register(this.feishuSource);

    this.outbox = new Outbox({
      store: this.store,
      effects: this.effects,
      dispatcher: this.sources,
      isPaused: () => this.policy.paused,
    });

    // Build Router & WorkerExecutor with getter injection to avoid circular construction
    this.router = new RouterAgent({
      model: config.routerModel ?? 'deepseek-chat',
      provider: this.provider,
      store: this.store,
      effects: this.effects,
      getEngine: () => this.engine,
      getPolicy: () => this.policy,
      setPaused: (paused) => {
        this.setPaused(paused, 'tool');
      },
      onLog: (entry) => {
        this.pushLog({
          at: entry.at,
          category: 'router',
          type: entry.kind,
          summary: entry.summary,
        });
      },
    });

    this.executor = new WorkerExecutor({
      model: config.workerModel ?? 'deepseek-reasoner',
      provider: this.provider,
      workRoot,
      blockedCommands: config.blockedCommands,
      prepareCommand: config.prepareCommand,
      store: this.store,
      effects: this.effects,
      runner: this.runner,
      slots: this.slots,
      healthBoard: this.healthBoard,
      getEngine: () => this.engine,
      getPolicy: () => this.policy,
      onLog: (entry) => {
        this.pushLog({
          at: entry.at,
          category: 'worker',
          type: 'turn',
          summary: `[${entry.ticketId}] ${entry.summary}`,
          data: { ticketId: entry.ticketId, assignmentId: entry.assignmentId },
        });
      },
    });

    this.engine = new Engine({
      repos: this.store,
      getPolicy: () => this.policy,
      sourceScope: this.sources,
      assessor: this.router,
      executor: this.executor,
      outbox: this.outbox,
      now: nowFn,
      emit: (event) => this.handleDomainEvent(event),
    });

    this.watchdog = new ExternalWatchdog({
      store: this.store,
      effects: this.effects,
      runner: this.runner,
      getEngine: () => this.engine,
      healthBoard: this.healthBoard,
      passIntervalMs: config.passIntervalMs ?? 1_500,
      workerStallMs: config.workerStallMs ?? 5 * 60_000,
      now: () => nowFn().getTime(),
      onEvent: (ev: WatchdogEvent) => {
        this.pushLog({
          at: ev.at,
          category: 'watchdog',
          type: ev.kind,
          summary: ev.message,
          data: ev.details,
        });
      },
    });
  }

  start(): { interrupted: string[]; requeued: string[] } {
    if (this.started) return { interrupted: [], requeued: [] };
    this.started = true;
    const recovery = this.executor.recoverOnStartup();
    this.effects.start();
    this.watchdog.start();
    return recovery;
  }

  async stop(): Promise<void> {
    if (!this.started) {
      this.store.close();
      return;
    }
    this.started = false;
    await this.watchdog.stop();
    await this.effects.drain(5_000);
    this.runner.killAll('runtime shutdown');
    this.store.close();
  }

  // ---------------------------------------------------------------------------
  // Policy & Settings Management
  // ---------------------------------------------------------------------------

  getPolicy(): PolicyConfig {
    return structuredClone(this.policy);
  }

  getPolicyVersion(): string {
    return computePolicyVersion(this.policy);
  }

  updatePolicy(
    next: PolicyConfig,
    origin: SettingsRevisionRecord['origin'] = 'panel',
  ): { revision: SettingsRevisionRecord; affectedTicketIds: string[] } {
    const oldPolicy = this.policy;
    this.policy = structuredClone(next);
    const toVersion = computePolicyVersion(this.policy);
    const revision = this.store.saveSettingsRevision(origin, toVersion, this.policy);
    const affectedTicketIds = this.engine.policyChanged(oldPolicy, this.policy);
    this.router.enqueueNotice(
      `settings:${revision.revision}`,
      `Settings updated (rev ${revision.revision}, mode=${this.policy.acceptMode}, paused=${this.policy.paused}).`,
    );
    this.watchdog.poke();
    return { revision, affectedTicketIds };
  }

  setPaused(paused: boolean, origin: SettingsRevisionRecord['origin'] = 'panel'): PolicyConfig {
    const next = this.getPolicy();
    next.paused = paused;
    this.updatePolicy(next, origin);
    return this.getPolicy();
  }

  // ---------------------------------------------------------------------------
  // Convenience Ingestion Helpers
  // ---------------------------------------------------------------------------

  ingestTrigger(trigger: Trigger) {
    const res = this.engine.receive(trigger);
    this.watchdog.poke();
    return res;
  }

  ingestLocal(event: LocalInboundEvent) {
    const trigger = this.localSource.buildTrigger(event);
    const res = this.ingestTrigger(trigger);
    return { trigger, ...res };
  }

  // ---------------------------------------------------------------------------
  // Attention-First Overview Snapshot (for Web Panel & CLI)
  // ---------------------------------------------------------------------------

  getOverview() {
    const allTickets = this.store.tickets.all(200);
    const enrichedTickets = allTickets.map((t) => ({
      ...t,
      stage: ticketStage(t),
    }));

    const needsAttention = enrichedTickets.filter((t) => needsPerson(t.stage));
    const working = enrichedTickets.filter(
      (t) => t.stage === 'working' || t.stage === 'working/queued',
    );
    const idle = enrichedTickets.filter((t) => t.stage === 'idle');
    const ended = enrichedTickets.filter((t) => t.stage.startsWith('ended/'));

    const recentDecisions = this.store.decisions.recent(80);
    const nowMs = Date.now();
    const unresolvedUnavailable = recentDecisions.filter(
      (d) =>
        d.kind === 'unavailable' &&
        !d.dismissed &&
        nowMs - Date.parse(d.at) < 24 * 60 * 60_000,
    );
    const observeWouldAccept = recentDecisions.filter((d) => d.wouldAccept);

    return {
      provider: this.provider.name,
      policyVersion: this.getPolicyVersion(),
      policy: this.getPolicy(),
      health: this.healthBoard.snapshot(),
      problems: this.healthBoard.problems(),
      slots: this.slots.snapshot(),
      activeJobs: this.runner.listJobs({ activeOnly: true }),
      allJobs: this.runner.listJobs().slice(0, 40),
      pendingEffects: this.effects.listPending(),
      watchdog: this.watchdog.getStatus(),
      sources: this.sources.list().map((s) => s.statusSummary()),
      counts: {
        needsAttention: needsAttention.length,
        working: working.length,
        idle: idle.length,
        ended: ended.length,
        unavailableDecisions: unresolvedUnavailable.length,
        observeWouldAccept: observeWouldAccept.length,
        threads: this.store.threads.list(200).length,
        triggers: this.store.triggers.list(200).length,
      },
      needsAttention,
      unresolvedUnavailable,
      observeWouldAccept: observeWouldAccept.slice(0, 20),
      tickets: enrichedTickets,
      recentDecisions: recentDecisions.slice(0, 40),
      outbox: this.outbox.listReceipts(40),
      localReplies: this.localSource.getReplies(40),
      logs: this.logs.slice(0, 80),
    };
  }

  getLogs(limit = 80): ActivityLogEntry[] {
    return this.logs.slice(0, limit);
  }

  // ---------------------------------------------------------------------------
  // Domain Event -> Router Relays & Silent Notices
  // ---------------------------------------------------------------------------

  private handleDomainEvent(event: DomainEvent): void {
    const at = new Date().toISOString();

    switch (event.type) {
      case 'trigger.received': {
        this.pushLog({
          at,
          category: 'domain',
          type: event.type,
          summary: `[${event.trigger.source}] ${event.trigger.actor.name}: "${event.trigger.text.slice(0, 80)}" (${event.disposition.status})`,
          data: { triggerId: event.trigger.id, status: event.disposition.status },
        });
        // Human follow-up delivered directly to subscribed Worker(s) -> relay notice to Router
        if (
          event.trigger.actor.kind === 'person' &&
          event.disposition.status === 'fanned_out' &&
          event.disposition.deliveredTo.length > 0
        ) {
          this.router.enqueueRelay(`followup:${event.trigger.id}`, {
            kind: 'follow_up',
            triggerId: event.trigger.id,
            actor: event.trigger.actor.name,
            text: event.trigger.text.slice(0, 600),
            owners: event.disposition.deliveredTo,
            reminder:
              'Executors decide this follow-up. Router may ONLY stop work if the human explicitly asked to stop.',
          });
        }
        break;
      }
      case 'eval.started': {
        this.pushLog({
          at,
          category: 'domain',
          type: event.type,
          summary: `Eval ${event.evaluation.id} started on ${event.evaluation.threadKey} (${event.evaluation.strength}, batch=${event.evaluation.triggerIds.length})`,
          data: { evalId: event.evaluation.id, threadKey: event.evaluation.threadKey },
        });
        break;
      }
      case 'decision.recorded': {
        const suffix = event.decision.wouldAccept ? ' [observe: would accept]' : '';
        this.pushLog({
          at,
          category: 'domain',
          type: event.type,
          summary: `Decision ${event.decision.kind}${suffix} on ${event.decision.threadKey}`,
          data: { decisionId: event.decision.id, kind: event.decision.kind },
        });
        break;
      }
      case 'ticket.created': {
        this.pushLog({
          at,
          category: 'domain',
          type: event.type,
          summary: `Ticket ${event.ticket.id} opened: "${event.ticket.title}"`,
          data: { ticketId: event.ticket.id },
        });
        break;
      }
      case 'ticket.resumed': {
        this.pushLog({
          at,
          category: 'domain',
          type: event.type,
          summary: `Ticket ${event.ticket.id} resumed under existing Mandate`,
          data: { ticketId: event.ticket.id },
        });
        break;
      }
      case 'ticket.ended': {
        this.pushLog({
          at,
          category: 'domain',
          type: event.type,
          summary: `Ticket ${event.ticket.id} ended (${event.ticket.ended?.outcome}): ${event.ticket.ended?.reason}`,
          data: { ticketId: event.ticket.id, outcome: event.ticket.ended?.outcome },
        });
        this.router.enqueueNotice(
          `ticket_ended:${event.ticket.id}:${at}`,
          `Ticket ${event.ticket.id} ("${event.ticket.title}") ended as ${event.ticket.ended?.outcome}.`,
        );
        break;
      }
      case 'report.recorded': {
        this.pushLog({
          at,
          category: 'domain',
          type: event.type,
          summary: `Worker report [${event.kind}] on ${event.ticketId}: ${event.summary.slice(0, 120)}`,
          data: { ticketId: event.ticketId, kind: event.kind, hasAttention: event.hasAttention },
        });
        if (event.hasAttention) {
          this.router.enqueueRelay(`attention:${event.ticketId}:${at}`, {
            kind: 'worker_attention',
            ticketId: event.ticketId,
            summary: event.summary,
          });
        } else if (event.kind !== 'progress') {
          this.router.enqueueRelay(`report:${event.ticketId}:${at}`, {
            kind: 'worker_report',
            ticketId: event.ticketId,
            reportKind: event.kind,
            summary: event.summary.slice(0, 600),
          });
        }
        break;
      }
      case 'trigger.requeued': {
        this.pushLog({
          at,
          category: 'domain',
          type: event.type,
          summary: `Trigger ${event.triggerId} requeued on ${event.threadKey} (${event.reason})`,
          data: { triggerId: event.triggerId, reason: event.reason },
        });
        this.watchdog.poke();
        break;
      }
      case 'policy.changed': {
        this.pushLog({
          at,
          category: 'domain',
          type: event.type,
          summary: `Policy changed ${event.fromVersion} -> ${event.toVersion} (notified ${event.affectedTicketIds.length} open tickets)`,
        });
        break;
      }
      default: {
        this.pushLog({
          at,
          category: 'domain',
          type: event.type,
          summary: `${event.type}`,
        });
      }
    }
  }

  private pushLog(entry: ActivityLogEntry): void {
    this.logs.unshift(entry);
    if (this.logs.length > 250) this.logs.length = 250;
    this.bus.emit('activity', entry);
  }
}

export type { Ticket };
