import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ticketStage } from '../src/core/stage.js';
import { SuperAgentRuntime } from '../src/runtime/super-agent.js';
import { startHttpServer, type SuperAgentHttpServer } from '../src/server/http.js';

async function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe('End-to-End SuperAgentRuntime + HTTP Panel + Restart Recovery', () => {
  const dirs: string[] = [];
  const servers: SuperAgentHttpServer[] = [];
  const runtimes: SuperAgentRuntime[] = [];

  function makeTempDir(): string {
    const d = mkdtempSync(join(tmpdir(), 'super-agent-e2e-'));
    dirs.push(d);
    return d;
  }

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.close();
    while (runtimes.length > 0) await runtimes.pop()!.stop();
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('executes full explicit task, attention Q&A, async background job, and HTTP panel API', async () => {
    const root = makeTempDir();
    const runtime = new SuperAgentRuntime({
      stateDir: root,
      workRoot: join(root, 'work'),
      foregroundThresholdMs: 180,
      passIntervalMs: 120,
    });
    runtimes.push(runtime);
    runtime.start();

    const http = await startHttpServer(runtime, { port: 0 });
    servers.push(http);

    // 1. Verify Web Panel renders cleanly
    const htmlRes = await fetch(http.url);
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toContain('Super-agent Control Panel');

    // 2. Trigger explicit task via webhook -> isolated workspace artifact created & Ticket completed!
    const postRes = await fetch(`${http.url}/webhooks/local`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        threadId: 'feat-1',
        actorId: 'alice',
        addressing: 'mention',
        text: '@super-agent Implement checkout telemetry summary',
      }),
    });
    expect(postRes.status).toBe(202);

    await waitUntil(() => {
      const tickets = runtime.store.tickets.all();
      return tickets.length === 1 && ticketStage(tickets[0]!) === 'ended/completed';
    });

    const completedTicket = runtime.store.tickets.all()[0]!;
    const summaryFile = join(completedTicket.directory!, 'WORK_SUMMARY.md');
    expect(existsSync(summaryFile)).toBe(true);
    expect(readFileSync(summaryFile, 'utf8')).toContain('checkout telemetry');

    // 3. Trigger structured Attention question -> enters person/answer -> answer via API -> completes!
    await fetch(`${http.url}/api/simulate/scenario`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scenario: 'attention_question' }),
    });

    await waitUntil(() =>
      runtime.store.tickets.all().some((t) => ticketStage(t) === 'person/answer'),
    );

    const attnTicket = runtime.store.tickets
      .all()
      .find((t) => ticketStage(t) === 'person/answer')!;
    expect(attnTicket.attention?.options?.length).toBeGreaterThan(0);

    const ansRes = await fetch(`${http.url}/api/tickets/${attnTicket.id}/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answer: 'Option A: Minimal backwards-compatible patch' }),
    });
    expect(ansRes.status).toBe(200);

    await waitUntil(() => ticketStage(runtime.store.tickets.get(attnTicket.id)!) === 'ended/completed');

    // 4. Trigger async background job (>180ms foreground limit -> auto-promotes & wakes Worker on completion!)
    await fetch(`${http.url}/api/simulate/scenario`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scenario: 'async_background_job' }),
    });

    await waitUntil(
      () => runtime.runner.listJobs().some((j) => j.stdout.includes('ASYNC_BUILD_OK')),
      8000,
    );
    await waitUntil(() => runtime.store.tickets.all().every((t) => Boolean(t.ended)), 5000);

    const ov = (await (await fetch(`${http.url}/api/overview`)).json()) as {
      counts: { ended: number; needsAttention: number };
      outbox: Array<{ status: string }>;
    };
    expect(ov.counts.ended).toBe(3);
    expect(ov.counts.needsAttention).toBe(0);
    expect(ov.outbox.some((o) => o.status === 'sent')).toBe(true);
  });

  it('persists SQLite state across process restart and recovers interrupted running Assignments', async () => {
    const root = makeTempDir();
    const rt1 = new SuperAgentRuntime({
      stateDir: root,
      workRoot: join(root, 'work'),
      passIntervalMs: 120,
    });
    // Manually create an open ticket with a running assignment simulating an abrupt mid-turn crash
    rt1.engine.receive(
      rt1.localSource.buildTrigger({
        id: 'trg_crash',
        threadId: 'crash-1',
        actorId: 'alice',
        addressing: 'mention',
        text: '@super-agent Resume me after crash',
      }),
    );
    rt1.engine.evaluateDue();
    const { ticket } = rt1.engine.decide('trg_crash', {
      kind: 'accept',
      title: 'Crash recovery test',
      scope: 'Verify persistence & recovery',
      reason: 'explicit',
    });
    rt1.engine.assignmentStarted(ticket!.id, ticket!.assignments[0]!.id);
    // Close without ending assignment (simulates sudden process crash)
    await rt1.stop();

    // Boot a brand-new Runtime instance against the same SQLite database!
    const rt2 = new SuperAgentRuntime({
      stateDir: root,
      workRoot: join(root, 'work'),
      passIntervalMs: 120,
    });
    runtimes.push(rt2);
    const recovery = rt2.start();
    expect(recovery.interrupted).toContain(ticket!.id);

    await waitUntil(() => ticketStage(rt2.store.tickets.get(ticket!.id)!) === 'ended/completed');
    const finalTicket = rt2.store.tickets.get(ticket!.id)!;
    expect(finalTicket.assignments.length).toBeGreaterThanOrEqual(2);
    expect(finalTicket.inputs.some((i) => i.kind === 'recovery')).toBe(true);
  });
});
