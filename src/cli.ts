#!/usr/bin/env node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SuperAgentRuntime } from './runtime/super-agent.js';
import { startHttpServer } from './server/http.js';
import { ticketStage } from './core/stage.js';

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function buildRuntimeFromEnv(overrides?: Partial<ConstructorParameters<typeof SuperAgentRuntime>[0]>) {
  const apiKey = process.env.LLM_API_KEY || process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY;
  const baseUrl =
    process.env.LLM_BASE_URL ||
    (process.env.DEEPSEEK_API_KEY ? 'https://api.deepseek.com/v1' : 'https://api.openai.com/v1');

  return new SuperAgentRuntime({
    stateDir: process.env.SUPER_AGENT_STATE_DIR ?? '.super-agent',
    workRoot: process.env.SUPER_AGENT_WORK_ROOT,
    maxWorkers: envInt('MAX_WORKERS', 3),
    foregroundThresholdMs: envInt('FOREGROUND_TOOL_TIMEOUT_MS', 5_000),
    maxBackgroundMs: envInt('MAX_BACKGROUND_JOB_MS', 30 * 60_000),
    routerModel: process.env.ROUTER_MODEL ?? 'deepseek-chat',
    workerModel: process.env.WORKER_MODEL ?? 'deepseek-reasoner',
    llmApiKey: process.env.LLM_PROVIDER === 'simulator' ? undefined : apiKey,
    llmBaseUrl: baseUrl,
    github: {
      repository: process.env.GITHUB_REPO,
      token: process.env.GITHUB_TOKEN,
      botLogin: process.env.GITHUB_BOT_LOGIN ?? 'super-agent-bot',
    },
    feishu: {
      botName: process.env.FEISHU_BOT_NAME ?? 'super-agent',
      webhookUrl: process.env.FEISHU_WEBHOOK_URL,
    },
    ...overrides,
  });
}

async function waitForIdle(runtime: SuperAgentRuntime, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await runtime.watchdog.runPass();
    await new Promise((r) => setTimeout(r, 80));
    const pendingEffects = runtime.effects.pendingCount();
    const activeJobs = runtime.runner.listJobs({ activeOnly: true }).length;
    const activeSlots = runtime.slots.activeCount();
    const activeThreads = runtime.store.threads.active().length;
    if (pendingEffects === 0 && activeJobs === 0 && activeSlots === 0 && activeThreads === 0) {
      return;
    }
  }
}

async function runServe(): Promise<void> {
  const host = process.env.SUPER_AGENT_HOST ?? '127.0.0.1';
  const port = envInt('SUPER_AGENT_PORT', 3418);
  const runtime = buildRuntimeFromEnv();
  const recovery = runtime.start();
  const http = await startHttpServer(runtime, { host, port });

  console.log('');
  console.log('  Super-agent Runtime (DeepSeek Router/Worker Architecture)');
  console.log('  --------------------------------------------------------');
  console.log(`  Control Panel : ${http.url}`);
  console.log(`  LLM Provider  : ${runtime.provider.name}`);
  console.log(`  Accept Mode   : ${runtime.getPolicy().acceptMode} (Policy v:${runtime.getPolicyVersion()})`);
  console.log(`  Worker Slots  : ${runtime.slots.getMaxWorkers()} normal + 1 human-priority`);
  if (recovery.interrupted.length > 0 || recovery.requeued.length > 0) {
    console.log(
      `  Recovery      : restarted=${recovery.interrupted.length}, requeued=${recovery.requeued.length}`,
    );
  }
  console.log('  Press Ctrl+C to shut down gracefully.');
  console.log('');

  const shutdown = async () => {
    console.log('\nShutting down Super-agent gracefully...');
    await http.close();
    await runtime.stop();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

async function runDemo(): Promise<void> {
  console.log('\n=== DeepSeek Super-agent Architecture — Interactive End-to-End Demo ===\n');

  const demoWorkDir = mkdtempSync(join(tmpdir(), 'super-agent-demo-'));
  const runtime = new SuperAgentRuntime({
    dbPath: ':memory:',
    workRoot: demoWorkDir,
    foregroundThresholdMs: 200, // Fast threshold to demonstrate async background promotion
    passIntervalMs: 250,
  });
  runtime.start();

  try {
    // 1. Explicit request -> Router accepts -> Worker executes in isolated directory
    console.log('1) Explicit request (@super-agent) from allowed user "alice"...');
    runtime.ingestLocal({
      threadId: 'issue-101',
      actorId: 'alice',
      addressing: 'mention',
      text: '@super-agent Fix retry jitter bug and open a PR for review',
    });
    await waitForIdle(runtime);

    const prTicket = runtime.store.tickets.all()[0]!;
    console.log(
      `   -> Ticket ${prTicket.id} opened | stage=${ticketStage(prTicket)} | follows=${prTicket.follows.map((f) => f.threadKey).join(', ')}`,
    );

    // 2. Follow-up pass-through directly to Worker (bypassing Router Eval!)
    console.log('2) Human follow-up on subscribed Thread (direct Pass-through to Worker)...');
    const fu = runtime.ingestLocal({
      threadId: 'issue-101',
      actorId: 'alice',
      addressing: 'none',
      text: 'Please also add a quick follow-up note to WORK_SUMMARY.md',
    });
    await waitForIdle(runtime);
    console.log(`   -> Trigger ${fu.trigger.id} disposition=${fu.disposition?.status} (no Eval needed)`);

    // 3. Out-of-scope follow-up -> Worker hands back to Router for fresh Eval!
    console.log('3) Out-of-scope follow-up -> Worker hands back to Router...');
    runtime.ingestLocal({
      threadId: 'issue-101',
      actorId: 'alice',
      addressing: 'mention',
      text: '@super-agent This is out of scope for this ticket: separately audit billing webhooks',
    });
    await waitForIdle(runtime);
    console.log(`   -> Total tickets after handback re-evaluation: ${runtime.store.tickets.all().length}`);

    // 4. Observe mode proactive CI failure -> recorded as "would accept" without executing!
    console.log('4) Proactive GitHub CI failure in `observe` mode...');
    const ciHook = runtime.githubSource.normalizeWebhook('check_run', {
      repository: { full_name: 'jiahao6635/super-agent' },
      check_run: { id: 7001, name: 'CI / unit-tests', conclusion: 'failure', head_branch: 'main' },
    });
    if (ciHook.trigger) runtime.ingestTrigger(ciHook.trigger);
    await waitForIdle(runtime);
    const observeDec = runtime.store.decisions.recent(10).find((d) => d.wouldAccept);
    console.log(
      `   -> Recorded Decision kind=${observeDec?.kind} wouldAccept=${observeDec?.wouldAccept} (${observeDec?.reasons[0]?.text})`,
    );

    // 5. Async background shell job auto-promotion (>200ms moves to background & wakes Worker)
    console.log('5) Long-running command auto-promoting to background Async Job...');
    runtime.ingestLocal({
      threadId: 'async-202',
      actorId: 'alice',
      addressing: 'mention',
      text: '@super-agent Run the slow build verification suite as an async job',
    });
    await waitForIdle(runtime, 8000);
    const jobs = runtime.runner.listJobs();
    console.log(`   -> Async jobs completed: ${jobs.filter((j) => j.status === 'completed').length}/${jobs.length}`);

    // 6. Summary
    const overview = runtime.getOverview();
    console.log('\n=== Demo Summary ===');
    console.log(`  Tickets      : ${overview.tickets.length} (needsAttention=${overview.counts.needsAttention}, ended=${overview.counts.ended})`);
    console.log(`  Decisions    : ${overview.recentDecisions.length} (observeWouldAccept=${overview.counts.observeWouldAccept})`);
    console.log(`  Outbox Sent  : ${overview.outbox.filter((o) => o.status === 'sent').length}`);
    console.log(`  Watchdog     : ${overview.watchdog.totalPasses} passes, problems=${overview.problems.length}\n`);
  } finally {
    await runtime.stop();
    rmSync(demoWorkDir, { recursive: true, force: true });
  }
}

async function runStatus(): Promise<void> {
  const host = process.env.SUPER_AGENT_HOST ?? '127.0.0.1';
  const port = envInt('SUPER_AGENT_PORT', 3418);
  try {
    const res = await fetch(`http://${host}:${port}/api/overview`);
    if (res.ok) {
      const data = (await res.json()) as Record<string, unknown>;
      console.log(JSON.stringify({ source: 'live-http', counts: data.counts, problems: data.problems, watchdog: data.watchdog }, null, 2));
      return;
    }
  } catch {
    // Fallback to reading local SQLite state directly
  }
  const runtime = buildRuntimeFromEnv();
  const ov = runtime.getOverview();
  console.log(JSON.stringify({ source: 'sqlite-store', counts: ov.counts, policyVersion: ov.policyVersion }, null, 2));
  await runtime.stop();
}

const cmd = process.argv[2] ?? 'serve';
if (cmd === 'serve') {
  void runServe();
} else if (cmd === 'demo') {
  void runDemo();
} else if (cmd === 'status') {
  void runStatus();
} else {
  console.log('Usage: super-agent <serve|demo|status>');
  process.exit(1);
}
