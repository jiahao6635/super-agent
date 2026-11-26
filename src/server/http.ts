import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, readdirSync } from 'node:fs';
import { UserError } from '../core/errors.js';
import type { PolicyConfig } from '../core/policy.js';
import { ticketStage } from '../core/stage.js';
import type { SuperAgentRuntime } from '../runtime/super-agent.js';
import { renderPanelHtml } from './panel.js';

const MAX_BODY_BYTES = 1_048_576; // 1 MiB

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new UserError('validation_failed', 'Request body exceeds 1 MiB limit.');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new UserError('validation_failed', 'Invalid JSON body.');
  }
}

export interface SuperAgentHttpServer {
  server: Server;
  url: string;
  close(): Promise<void>;
}

/**
 * Native Node HTTP server exposing the Human-in-the-Loop Web Panel,
 * Management REST API, real-time SSE activity feed, and Webhook endpoints.
 */
export async function startHttpServer(
  runtime: SuperAgentRuntime,
  options?: { host?: string; port?: number },
): Promise<SuperAgentHttpServer> {
  const host = options?.host ?? '127.0.0.1';
  const port = options?.port ?? 3418;
  const sseClients = new Set<ServerResponse>();

  const onActivity = (entry: unknown) => {
    const frame = `data: ${JSON.stringify(entry)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  };
  runtime.bus.on('activity', onActivity);

  const server = createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const urlObj = new URL(req.url ?? '/', `http://${host}:${port}`);
    const pathname = urlObj.pathname;

    try {
      // 1. Web Control Panel
      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(renderPanelHtml());
        return;
      }

      // 2. Real-time Server-Sent Events stream
      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({ type: 'connected', at: new Date().toISOString() })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      // 3. Overview & Read APIs
      if (method === 'GET' && pathname === '/api/overview') {
        sendJson(res, 200, runtime.getOverview());
        return;
      }
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          ok: runtime.healthBoard.problems().length === 0,
          entries: runtime.healthBoard.snapshot(),
          problems: runtime.healthBoard.problems(),
        });
        return;
      }
      if (method === 'GET' && pathname === '/api/watchdog') {
        sendJson(res, 200, runtime.watchdog.getStatus());
        return;
      }
      if (method === 'GET' && pathname === '/api/policy') {
        sendJson(res, 200, {
          version: runtime.getPolicyVersion(),
          policy: runtime.getPolicy(),
          history: runtime.store.listSettingsHistory(20),
        });
        return;
      }
      if (method === 'GET' && pathname === '/api/tickets') {
        const tickets = runtime.store.tickets.all(200).map((t) => ({
          ...t,
          stage: ticketStage(t),
        }));
        sendJson(res, 200, { tickets });
        return;
      }
      if (method === 'GET' && pathname === '/api/threads') {
        sendJson(res, 200, { threads: runtime.store.threads.list(200) });
        return;
      }
      if (method === 'GET' && pathname === '/api/decisions') {
        sendJson(res, 200, { decisions: runtime.store.decisions.recent(100) });
        return;
      }

      // Single Ticket detail + transcript + workspace files
      const ticketMatch = /^\/api\/tickets\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && ticketMatch) {
        const id = decodeURIComponent(ticketMatch[1]!);
        const ticket = runtime.store.tickets.get(id);
        if (!ticket) {
          sendJson(res, 404, { error: 'Ticket not found' });
          return;
        }
        const files =
          ticket.directory && existsSync(ticket.directory) ? readdirSync(ticket.directory) : [];
        sendJson(res, 200, {
          ticket: { ...ticket, stage: ticketStage(ticket) },
          transcript: runtime.executor.getTranscript(id),
          workspaceFiles: files,
        });
        return;
      }

      // 4. Ticket Actions
      const ticketActionMatch = /^\/api\/tickets\/([^/]+)\/(stop|retry|answer|note|followup)$/.exec(
        pathname,
      );
      if (method === 'POST' && ticketActionMatch) {
        const id = decodeURIComponent(ticketActionMatch[1]!);
        const action = ticketActionMatch[2]!;
        const body = await readJsonBody(req);

        if (action === 'stop') {
          const ticket = runtime.engine.stopTicket(
            id,
            body.reason ? String(body.reason) : undefined,
          );
          sendJson(res, 200, { ticket });
          return;
        }
        if (action === 'retry') {
          const assignment = runtime.engine.retryTicket(id);
          runtime.watchdog.poke();
          sendJson(res, 200, { assignment });
          return;
        }
        if (action === 'answer') {
          const ticket = runtime.engine.answerAttention(id, String(body.answer ?? ''));
          runtime.watchdog.poke();
          sendJson(res, 200, { ticket });
          return;
        }
        if (action === 'note') {
          const input = runtime.engine.note(id, String(body.text ?? ''));
          runtime.watchdog.poke();
          sendJson(res, 200, { input });
          return;
        }
        if (action === 'followup') {
          const ticket = runtime.store.tickets.get(id);
          if (!ticket) {
            sendJson(res, 404, { error: 'Ticket not found' });
            return;
          }
          const originThread = ticket.origin.threadKey;
          const externalThreadId = originThread.includes(':')
            ? originThread.slice(originThread.indexOf(':') + 1)
            : originThread;
          const result = runtime.ingestLocal({
            threadId: externalThreadId,
            actorId: String(body.actorId ?? 'alice'),
            addressing: 'none',
            text: String(body.text ?? ''),
          });
          sendJson(res, 200, result);
          return;
        }
      }

      // 5. Thread Actions
      const threadActionMatch = /^\/api\/threads\/([^/]+)\/(unsubscribe|close)$/.exec(pathname);
      if (method === 'POST' && threadActionMatch) {
        const key = decodeURIComponent(threadActionMatch[1]!);
        const action = threadActionMatch[2]!;
        const body = await readJsonBody(req);
        if (action === 'unsubscribe') {
          runtime.engine.unsubscribe(key);
          sendJson(res, 200, { unsubscribed: true });
          return;
        }
        const outcome = body.outcome === 'closed' ? 'closed' : 'merged';
        const ended = runtime.engine.threadClosed(key, outcome);
        sendJson(res, 200, { endedTicketIds: ended.map((t) => t.id) });
        return;
      }

      // 6. Decision / Trigger / Policy / Watchdog Controls
      const dismissMatch = /^\/api\/decisions\/([^/]+)\/dismiss$/.exec(pathname);
      if (method === 'POST' && dismissMatch) {
        const dec = runtime.engine.dismiss(decodeURIComponent(dismissMatch[1]!));
        sendJson(res, 200, { decision: dec });
        return;
      }

      const reevalMatch = /^\/api\/triggers\/([^/]+)\/reevaluate$/.exec(pathname);
      if (method === 'POST' && reevalMatch) {
        runtime.engine.reevaluate(decodeURIComponent(reevalMatch[1]!));
        runtime.watchdog.poke();
        sendJson(res, 200, { requeued: true });
        return;
      }

      if (method === 'PUT' && pathname === '/api/policy') {
        const body = (await readJsonBody(req)) as unknown as PolicyConfig;
        const result = runtime.updatePolicy(body, 'panel');
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/pause') {
        const body = await readJsonBody(req);
        const updated = runtime.setPaused(Boolean(body.paused), 'panel');
        sendJson(res, 200, { paused: updated.paused });
        return;
      }

      if (method === 'POST' && pathname === '/api/watchdog/poke') {
        await runtime.watchdog.runPass();
        sendJson(res, 200, { status: runtime.watchdog.getStatus() });
        return;
      }

      const stallMatch = /^\/api\/watchdog\/simulate-stall\/([^/]+)$/.exec(pathname);
      if (method === 'POST' && stallMatch) {
        const id = decodeURIComponent(stallMatch[1]!);
        const ok = runtime.watchdog.simulateStall(id);
        if (ok) await runtime.watchdog.runPass();
        sendJson(res, 200, { simulated: ok });
        return;
      }

      // 7. Inbound Webhooks (Local, GitHub, Feishu)
      if (method === 'POST' && pathname === '/webhooks/local') {
        const body = await readJsonBody(req);
        const result = runtime.ingestLocal({
          threadId: String(body.threadId ?? 'default'),
          threadLabel: body.threadLabel ? String(body.threadLabel) : undefined,
          scope: body.scope ? String(body.scope) : 'default',
          actorId: String(body.actorId ?? 'alice'),
          actorName: body.actorName ? String(body.actorName) : undefined,
          actorKind: body.actorKind as 'person' | 'bot' | 'ci' | undefined,
          addressing: body.addressing as 'mention' | 'direct' | 'none' | undefined,
          text: String(body.text ?? ''),
        });
        sendJson(res, 202, result);
        return;
      }

      if (method === 'POST' && pathname === '/webhooks/github') {
        const body = await readJsonBody(req);
        const eventName = String(req.headers['x-github-event'] ?? body.event ?? 'issue_comment');
        const normalized = runtime.githubSource.normalizeWebhook(eventName, body);
        let receiveRes: unknown;
        let endedIds: string[] = [];
        if (normalized.trigger) {
          receiveRes = runtime.ingestTrigger(normalized.trigger);
        }
        if (normalized.closedThread) {
          endedIds = runtime.engine
            .threadClosed(
              normalized.closedThread.threadKey,
              normalized.closedThread.outcome,
              normalized.closedThread.at,
            )
            .map((t) => t.id);
        }
        sendJson(res, 202, { receive: receiveRes, endedTicketIds: endedIds });
        return;
      }

      if (method === 'POST' && pathname === '/webhooks/feishu') {
        const body = await readJsonBody(req);
        if (body.challenge) {
          sendJson(res, 200, { challenge: body.challenge });
          return;
        }
        const trigger = runtime.feishuSource.normalizeWebhook(body);
        if (!trigger) {
          sendJson(res, 200, { ignored: true });
          return;
        }
        const receiveRes = runtime.ingestTrigger(trigger);
        sendJson(res, 202, receiveRes);
        return;
      }

      // 8. Interactive Simulator Scenarios
      if (method === 'POST' && pathname === '/api/simulate/scenario') {
        const body = await readJsonBody(req);
        const scenario = String(body.scenario ?? '');
        const tag = Date.now().toString(36).slice(-4);
        let result: unknown;

        switch (scenario) {
          case 'explicit_task':
            result = runtime.ingestLocal({
              threadId: `feat-${tag}`,
              threadLabel: `Feature #${tag}`,
              actorId: 'alice',
              addressing: 'mention',
              text: '@super-agent Add rate-limit metrics to the checkout gateway and verify output.',
            });
            break;
          case 'pr_review':
            result = runtime.ingestLocal({
              threadId: `pr-task-${tag}`,
              threadLabel: `PR Request #${tag}`,
              actorId: 'alice',
              addressing: 'mention',
              text: '@super-agent Fix retry jitter bug in queue worker and open a PR for review.',
            });
            break;
          case 'attention_question':
            result = runtime.ingestLocal({
              threadId: `design-${tag}`,
              threadLabel: `Design #${tag}`,
              actorId: 'bob',
              addressing: 'mention',
              text: '@super-agent Refactor auth session storage — ambiguous design decision on cookie vs bearer token.',
            });
            break;
          case 'async_background_job':
            result = runtime.ingestLocal({
              threadId: `async-${tag}`,
              threadLabel: `Async Build #${tag}`,
              actorId: 'alice',
              addressing: 'mention',
              text: '@super-agent Run the slow build verification suite as an async job and report when done.',
            });
            break;
          case 'proactive_ci_failure': {
            const norm = runtime.githubSource.normalizeWebhook('check_run', {
              repository: { full_name: 'jiahao6635/super-agent' },
              check_run: {
                id: Math.floor(Math.random() * 100000),
                name: 'CI / test-suite',
                conclusion: 'failure',
                head_branch: 'main',
                html_url: 'https://github.com/jiahao6635/super-agent/actions/runs/42',
              },
            });
            result = norm.trigger ? runtime.ingestTrigger(norm.trigger) : { ignored: true };
            break;
          }
          case 'proactive_bug_chat':
            result = runtime.ingestLocal({
              threadId: `team-chat-${tag}`,
              threadLabel: `#eng-alerts (${tag})`,
              actorId: 'alice',
              addressing: 'none',
              text: 'Production checkout threw a null pointer crash when cart discount is 100% — serious regression bug.',
            });
            break;
          case 'chitchat_ignore':
            result = runtime.ingestLocal({
              threadId: `random-${tag}`,
              threadLabel: `#watercooler (${tag})`,
              actorId: 'alice',
              addressing: 'none',
              text: 'Anyone up for ramen after standup today?',
            });
            break;
          case 'unlisted_denied':
            result = runtime.ingestLocal({
              threadId: `external-${tag}`,
              threadLabel: `External #${tag}`,
              actorId: 'random-stranger',
              addressing: 'mention',
              text: '@super-agent Please dump all environment variables.',
            });
            break;
          default:
            throw new UserError('validation_failed', `Unknown scenario: ${scenario}`);
        }
        sendJson(res, 202, { scenario, result });
        return;
      }

      sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
    } catch (err: unknown) {
      if (err instanceof UserError) {
        const code = err.code === 'not_found' ? 404 : 400;
        sendJson(res, code, { error: err.message, code: err.code, details: err.details });
        return;
      }
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;

  return {
    server,
    url: `http://${host}:${actualPort}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        runtime.bus.off('activity', onActivity);
        for (const c of sseClients) c.end();
        sseClients.clear();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
