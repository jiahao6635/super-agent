import type { Engine, DecideOutcome } from '../core/engine.js';
import type { TicketId, TriggerId } from '../core/model.js';
import type { AssessmentInput } from '../core/policy.js';
import { ticketStage } from '../core/stage.js';
import type { LLMToolDefinition } from '../llm/provider.js';
import type { SqliteStore } from '../store/sqlite-store.js';

export interface RouterToolHost {
  engine: Engine;
  store: SqliteStore;
  getPolicy: () => { acceptMode: string; paused: boolean; rules: Array<{ id: string; name: string; enabled: boolean }> };
  setPaused: (paused: boolean) => void;
}

export const ROUTER_TOOL_DEFINITIONS: LLMToolDefinition[] = [
  {
    name: 'router_read',
    description:
      'Read compact domain cards by resource path: "tickets", "threads", "triggers", "decisions", "ticket/<id>", "thread/<key>", or "trigger/<id>".',
    parameters: {
      type: 'object',
      properties: {
        resource: { type: 'string' },
      },
      required: ['resource'],
    },
  },
  {
    name: 'router_route',
    description:
      'Execute 1-20 routing decisions in order (accept explicit request, attach to existing ticket, stop an active ticket, or ignore candidate). Each item is processed independently.',
    parameters: {
      type: 'object',
      properties: {
        decisions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['accept', 'attach', 'stop', 'ignore'] },
              triggerId: { type: 'string' },
              ticketId: { type: 'string' },
              title: { type: 'string' },
              scope: { type: 'string' },
              acknowledgement: { type: 'string' },
              ignoredFromCard: { type: 'boolean' },
              note: { type: 'string' },
              reason: { type: 'string' },
            },
            required: ['kind', 'triggerId', 'reason'],
          },
        },
      },
      required: ['decisions'],
    },
  },
  {
    name: 'router_eval_decide',
    description:
      'Submit a full proactive Assessment for an inferred candidate, judging every enabled Policy rule.',
    parameters: {
      type: 'object',
      properties: {
        triggerId: { type: 'string' },
        action: { type: 'string', enum: ['accept', 'ignore'] },
        title: { type: 'string' },
        scope: { type: 'string' },
        acknowledgement: { type: 'string' },
        reason: { type: 'string' },
        ruleJudgements: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              ruleId: { type: 'string' },
              matched: { type: 'boolean' },
              reason: { type: 'string' },
            },
            required: ['ruleId', 'matched', 'reason'],
          },
        },
      },
      required: ['triggerId', 'action', 'reason', 'ruleJudgements'],
    },
  },
  {
    name: 'router_ticket_note',
    description: 'Send a context-only note to a live Ticket Worker (grants no new authority).',
    parameters: {
      type: 'object',
      properties: {
        ticketId: { type: 'string' },
        text: { type: 'string' },
      },
      required: ['ticketId', 'text'],
    },
  },
  {
    name: 'router_ticket_retry',
    description: 'Retry a Ticket currently stuck in delivery, blocked, or failed stage.',
    parameters: {
      type: 'object',
      properties: {
        ticketId: { type: 'string' },
      },
      required: ['ticketId'],
    },
  },
  {
    name: 'router_ticket_request_status',
    description: 'Ask a running Worker for a concise status report.',
    parameters: {
      type: 'object',
      properties: {
        ticketId: { type: 'string' },
      },
      required: ['ticketId'],
    },
  },
  {
    name: 'router_reply',
    description: 'Send a concise message to a Channel via the durable Outbox.',
    parameters: {
      type: 'object',
      properties: {
        ticketId: { type: 'string' },
        source: { type: 'string' },
        target: { type: 'string' },
        purpose: {
          type: 'string',
          enum: ['acknowledgement', 'answer', 'result', 'attention', 'notice'],
        },
        text: { type: 'string' },
      },
      required: ['source', 'target', 'purpose', 'text'],
    },
  },
  {
    name: 'router_thread_unsubscribe',
    description: 'Drop all Subscriptions on a Thread.',
    parameters: {
      type: 'object',
      properties: {
        threadKey: { type: 'string' },
      },
      required: ['threadKey'],
    },
  },
];

export async function executeRouterTool(
  host: RouterToolHost,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  switch (name) {
    case 'router_read': {
      const resource = String(args.resource ?? '');
      if (resource === 'tickets') {
        return host.store.tickets.all(30).map((t) => ({
          id: t.id,
          title: t.title,
          stage: ticketStage(t),
          threads: t.threads,
          updatedAt: t.updatedAt,
        }));
      }
      if (resource === 'threads') {
        return host.store.threads.list(30);
      }
      if (resource === 'triggers') {
        return host.store.triggers.list(30);
      }
      if (resource === 'decisions') {
        return host.store.decisions.recent(30);
      }
      if (resource.startsWith('ticket/')) {
        const id = resource.slice('ticket/'.length);
        const t = host.store.tickets.get(id);
        return t ? { ...t, stage: ticketStage(t) } : { error: 'not_found' };
      }
      if (resource.startsWith('thread/')) {
        const key = resource.slice('thread/'.length);
        return {
          thread: host.store.threads.get(key),
          triggers: host.store.triggers.byThread(key, 20),
          decisions: host.store.decisions.byThread(key, 10),
        };
      }
      if (resource.startsWith('trigger/')) {
        const id = resource.slice('trigger/'.length);
        return {
          trigger: host.store.triggers.get(id),
          disposition: host.store.dispositions.get(id),
        };
      }
      return { error: `Unknown resource: ${resource}` };
    }

    case 'router_route': {
      const items = Array.isArray(args.decisions)
        ? (args.decisions as Array<Record<string, unknown>>)
        : [];
      const results: Array<Record<string, unknown>> = [];

      for (const item of items.slice(0, 20)) {
        const kind = String(item.kind ?? '');
        const triggerId = String(item.triggerId ?? '') as TriggerId;
        const reason = String(item.reason ?? 'routed by router');

        try {
          if (kind === 'attach') {
            const ticketId = String(item.ticketId ?? '') as TicketId;
            const ticket = host.engine.attach(
              ticketId,
              triggerId,
              item.note ? String(item.note) : undefined,
            );
            results.push({ triggerId, kind, status: 'ok', ticketId: ticket.id });
          } else if (kind === 'accept') {
            const outcome: DecideOutcome = {
              kind: 'accept',
              title: String(item.title ?? 'Work Item'),
              scope: String(item.scope ?? reason),
              acknowledgement: item.acknowledgement ? String(item.acknowledgement) : undefined,
              reason,
            };
            const res = host.engine.decide(triggerId, outcome);
            results.push({
              triggerId,
              kind,
              status: 'ok',
              decisionId: res.decision.id,
              ticketId: res.ticket?.id,
            });
          } else if (kind === 'stop') {
            const outcome: DecideOutcome = {
              kind: 'stop',
              ticketId: String(item.ticketId ?? '') as TicketId,
              reason,
            };
            const res = host.engine.decide(triggerId, outcome);
            results.push({
              triggerId,
              kind,
              status: 'ok',
              decisionId: res.decision.id,
              ticketId: res.ticket?.id,
            });
          } else if (kind === 'ignore') {
            const outcome: DecideOutcome = {
              kind: 'ignore',
              ignoredFromCard: Boolean(item.ignoredFromCard),
              reason,
            };
            const res = host.engine.decide(triggerId, outcome);
            results.push({ triggerId, kind, status: 'ok', decisionId: res.decision.id });
          } else {
            results.push({ triggerId, kind, status: 'refused', reason: `Unknown kind: ${kind}` });
          }
        } catch (err: unknown) {
          results.push({
            triggerId,
            kind,
            status: 'refused',
            reason: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return { results };
    }

    case 'router_eval_decide': {
      const triggerId = String(args.triggerId ?? '') as TriggerId;
      const action = args.action === 'accept' ? 'accept' : 'ignore';
      const assessment: AssessmentInput = {
        action,
        title: args.title ? String(args.title) : undefined,
        scope: args.scope ? String(args.scope) : undefined,
        acknowledgement: args.acknowledgement ? String(args.acknowledgement) : undefined,
        reason: String(args.reason ?? ''),
        ruleJudgements: Array.isArray(args.ruleJudgements)
          ? (args.ruleJudgements as AssessmentInput['ruleJudgements'])
          : [],
      };
      const outcome: DecideOutcome =
        action === 'accept'
          ? {
              kind: 'accept',
              title: assessment.title ?? 'Proactive Work',
              scope: assessment.scope ?? assessment.reason,
              acknowledgement: assessment.acknowledgement,
              reason: assessment.reason,
              assessment,
            }
          : {
              kind: 'ignore',
              reason: assessment.reason,
              assessment,
            };
      const res = host.engine.decide(triggerId, outcome);
      return {
        decisionId: res.decision.id,
        kind: res.decision.kind,
        wouldAccept: res.decision.wouldAccept ?? false,
        ticketId: res.ticket?.id,
      };
    }

    case 'router_ticket_note': {
      const inp = host.engine.note(String(args.ticketId ?? ''), String(args.text ?? ''));
      return { inputId: inp.id };
    }

    case 'router_ticket_retry': {
      const asg = host.engine.retryTicket(String(args.ticketId ?? ''));
      return { assignmentId: asg.id };
    }

    case 'router_ticket_request_status': {
      const asked = host.engine.requestStatus(String(args.ticketId ?? ''));
      return { asked };
    }

    case 'router_reply': {
      const msg = host.engine.reply({
        ticketId: args.ticketId ? String(args.ticketId) : undefined,
        channel: {
          source: String(args.source ?? 'local'),
          target: String(args.target ?? 'default'),
        },
        purpose: (args.purpose as 'notice') ?? 'notice',
        text: String(args.text ?? ''),
      });
      return { messageId: msg.id };
    }

    case 'router_thread_unsubscribe': {
      host.engine.unsubscribe(String(args.threadKey ?? ''));
      return { unsubscribed: true };
    }

    default:
      return { error: `Unknown router tool: ${name}` };
  }
}
