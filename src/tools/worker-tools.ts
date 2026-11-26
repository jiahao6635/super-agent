import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve, relative } from 'node:path';
import type { Engine } from '../core/engine.js';
import { isLiveTicket, type AssignmentId, type ReportKind, type TicketId } from '../core/model.js';
import { ticketStage } from '../core/stage.js';
import type { LLMToolDefinition } from '../llm/provider.js';
import type { SqliteStore } from '../store/sqlite-store.js';
import type { AsyncToolRunner, BackgroundJobInfo } from './async-runner.js';

export interface WorkerToolContext {
  ticketId: TicketId;
  assignmentId: AssignmentId;
  workspaceDir: string;
  env: Record<string, string>;
  blockedCommands: string[];
  engine: Engine;
  store: SqliteStore;
  runner: AsyncToolRunner;
  onJobComplete: (job: BackgroundJobInfo) => void;
}

export const WORKER_TOOL_DEFINITIONS: LLMToolDefinition[] = [
  {
    name: 'worker_read',
    description:
      'Read resources scoped strictly to this Ticket ("ticket", "threads", "inputs", or "trigger/<id>").',
    parameters: {
      type: 'object',
      properties: { resource: { type: 'string' } },
      required: ['resource'],
    },
  },
  {
    name: 'worker_ack',
    description: 'Acknowledge a human follow-up message on the Ticket Channel (max 100 words).',
    parameters: {
      type: 'object',
      properties: {
        triggerId: { type: 'string' },
        text: { type: 'string' },
      },
      required: ['text'],
    },
  },
  {
    name: 'worker_report',
    description:
      'Report structured progress or outcome (`progress`, `waiting`, `ready`, `blocked`, `failed`, `dropped`). Use `question` + optional `options` when asking a person for one concrete decision.',
    parameters: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped'],
        },
        summary: { type: 'string' },
        details: { type: 'string' },
        question: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } },
        prNumber: { type: 'number' },
        prUrl: { type: 'string' },
      },
      required: ['kind', 'summary'],
    },
  },
  {
    name: 'worker_handback',
    description:
      'Hand a human follow-up back to the Router once when it asks for work beyond this Ticket Mandate or belongs to another Ticket.',
    parameters: {
      type: 'object',
      properties: {
        triggerId: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['triggerId', 'reason'],
    },
  },
  {
    name: 'worker_thread_follow',
    description: 'Subscribe this Ticket to a related Thread for context only (grants no authority).',
    parameters: {
      type: 'object',
      properties: { threadKey: { type: 'string' } },
      required: ['threadKey'],
    },
  },
  {
    name: 'worker_thread_unrelated',
    description: 'Drop an unrelated attached Thread and hand back its human follow-ups.',
    parameters: {
      type: 'object',
      properties: {
        threadKey: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['threadKey', 'reason'],
    },
  },
  {
    name: 'file_list',
    description: 'List files inside this Ticket isolated workspace directory.',
    parameters: {
      type: 'object',
      properties: { subPath: { type: 'string' } },
    },
  },
  {
    name: 'file_read',
    description: 'Read a file inside this Ticket isolated workspace directory.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
  },
  {
    name: 'file_write',
    description: 'Write a file inside this Ticket isolated workspace directory.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'shell_exec',
    description:
      'Run a shell command in this Ticket isolated workspace. Commands exceeding the foreground limit (5s) automatically move to a background job so the Worker stays interruptible.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        timeoutMs: { type: 'number' },
      },
      required: ['command'],
    },
  },
  {
    name: 'job_output',
    description: 'Inspect output and status of a background shell job.',
    parameters: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
        waitMs: { type: 'number' },
      },
      required: ['jobId'],
    },
  },
  {
    name: 'job_list',
    description: 'List background shell jobs for this Ticket.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'job_kill',
    description: 'Terminate a background shell job owned by this Ticket.',
    parameters: {
      type: 'object',
      properties: { jobId: { type: 'string' } },
      required: ['jobId'],
    },
  },
];

function safeResolve(rootDir: string, relPath: string): string {
  const full = resolve(rootDir, relPath);
  const rel = relative(rootDir, full);
  if (rel.startsWith('..') || resolve(rootDir, rel) !== full) {
    throw new Error(`Path escapes Ticket workspace boundary: ${relPath}`);
  }
  return full;
}

export async function executeWorkerTool(
  ctx: WorkerToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  // Workers lose all tools once their Ticket ends (matching docs/003-execution.md)
  const ticket = ctx.store.tickets.get(ctx.ticketId);
  if (!ticket || !isLiveTicket(ticket)) {
    throw new Error(`Tool "${name}" refused: Ticket ${ctx.ticketId} has ended.`);
  }

  ctx.engine.heartbeat(ctx.ticketId, ctx.assignmentId);

  switch (name) {
    case 'worker_read': {
      const resource = String(args.resource ?? 'ticket');
      if (resource === 'ticket') {
        return {
          id: ticket.id,
          shortName: ticket.shortName,
          title: ticket.title,
          stage: ticketStage(ticket),
          scope: ticket.mandate.scope,
          matchedRules: ticket.mandate.matchedRules,
          threads: ticket.threads,
          contextThreads: ticket.contextThreads,
          follows: ticket.follows,
        };
      }
      if (resource === 'inputs') {
        return ticket.inputs;
      }
      if (resource === 'threads') {
        return [...ticket.threads, ...ticket.contextThreads].map((tk) => ({
          key: tk,
          mode: ticket.threads.includes(tk) ? 'bound' : 'context',
          triggers: ctx.store.triggers.byThread(tk, 20),
        }));
      }
      if (resource.startsWith('trigger/')) {
        const tid = resource.slice('trigger/'.length);
        const allowed =
          ticket.origin.triggerIds.includes(tid) ||
          ticket.inputs.some((i) => i.triggerId === tid);
        if (!allowed) {
          return { error: 'forbidden: trigger is not accessible to this Ticket' };
        }
        return ctx.store.triggers.get(tid) ?? { error: 'not_found' };
      }
      return { error: `Unknown worker resource: ${resource}` };
    }

    case 'worker_ack': {
      const text = String(args.text ?? '').trim();
      const words = text.split(/\s+/).filter(Boolean);
      if (words.length > 100) {
        throw new Error('Acknowledgements are limited to 100 words.');
      }
      const channel = ticket.channels[0];
      if (!channel) throw new Error('Ticket has no reply Channel.');
      const msg = ctx.engine.reply({
        ticketId: ticket.id,
        channel,
        purpose: 'acknowledgement',
        text,
        triggerId: args.triggerId ? String(args.triggerId) : undefined,
      });
      return { messageId: msg.id };
    }

    case 'worker_report': {
      const report = ctx.engine.report(ticket.id, {
        kind: String(args.kind ?? 'progress') as ReportKind,
        summary: String(args.summary ?? ''),
        details: args.details ? String(args.details) : undefined,
        question: args.question ? String(args.question) : undefined,
        options: Array.isArray(args.options) ? args.options.map(String) : undefined,
        prNumber: typeof args.prNumber === 'number' ? args.prNumber : undefined,
        prUrl: args.prUrl ? String(args.prUrl) : undefined,
      });

      // Notify channel when ready or asking a human Attention question
      const channel = ticket.channels[0];
      if (channel) {
        if (report.attention) {
          const optsText = report.attention.options?.length
            ? `\nOptions:\n${report.attention.options.map((o, idx) => `${idx + 1}. ${o}`).join('\n')}`
            : '';
          ctx.engine.reply({
            ticketId: ticket.id,
            channel,
            purpose: 'attention',
            text: `Question on "${ticket.title}": ${report.attention.question}${optsText}`,
          });
        } else if (report.kind === 'ready') {
          const prSuffix = report.prUrl ? ` (${report.prUrl})` : '';
          ctx.engine.reply({
            ticketId: ticket.id,
            channel,
            purpose: 'result',
            text: `${report.summary}${prSuffix}`,
          });
        } else if (report.kind === 'blocked' || report.kind === 'failed') {
          ctx.engine.reply({
            ticketId: ticket.id,
            channel,
            purpose: 'notice',
            text: `[${report.kind.toUpperCase()}] ${report.summary}`,
          });
        }
      }

      return { reportId: report.id, kind: report.kind };
    }

    case 'worker_handback': {
      return ctx.engine.handback(
        ticket.id,
        String(args.triggerId ?? ''),
        String(args.reason ?? 'out of scope'),
      );
    }

    case 'worker_thread_follow': {
      ctx.engine.followForContext(ticket.id, String(args.threadKey ?? ''));
      return { followingForContext: true };
    }

    case 'worker_thread_unrelated': {
      ctx.engine.markUnrelated(
        ticket.id,
        String(args.threadKey ?? ''),
        String(args.reason ?? 'unrelated'),
      );
      return { dropped: true };
    }

    case 'file_list': {
      const target = safeResolve(ctx.workspaceDir, String(args.subPath ?? '.'));
      mkdirSync(target, { recursive: true });
      return { entries: readdirSync(target) };
    }

    case 'file_read': {
      const target = safeResolve(ctx.workspaceDir, String(args.path ?? ''));
      return { content: readFileSync(target, 'utf8').slice(0, 16_000) };
    }

    case 'file_write': {
      const target = safeResolve(ctx.workspaceDir, String(args.path ?? ''));
      mkdirSync(dirname(target), { recursive: true });
      const content = String(args.content ?? '');
      writeFileSync(target, content, 'utf8');
      return { written: true, path: relative(ctx.workspaceDir, target), bytes: Buffer.byteLength(content) };
    }

    case 'shell_exec': {
      return ctx.runner.exec({
        role: 'worker',
        command: String(args.command ?? ''),
        cwd: ctx.workspaceDir,
        ticketId: ctx.ticketId,
        assignmentId: ctx.assignmentId,
        env: ctx.env,
        timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
        blockedCommands: ctx.blockedCommands,
        onComplete: ctx.onJobComplete,
      });
    }

    case 'job_output': {
      return (
        (await ctx.runner.jobOutput(String(args.jobId ?? ''), {
          role: 'worker',
          waitMs: typeof args.waitMs === 'number' ? args.waitMs : 0,
        })) ?? { error: 'job_not_found' }
      );
    }

    case 'job_list': {
      return { jobs: ctx.runner.listJobs({ ticketId: ctx.ticketId }) };
    }

    case 'job_kill': {
      const jobId = String(args.jobId ?? '');
      const owned = ctx.runner.listJobs({ ticketId: ctx.ticketId }).some((j) => j.id === jobId);
      if (!owned) return { killed: false, reason: 'job_not_owned_by_ticket' };
      return { killed: ctx.runner.killJob(jobId, true, 'killed by worker') };
    }

    default:
      return { error: `Unknown worker tool: ${name}` };
  }
}
