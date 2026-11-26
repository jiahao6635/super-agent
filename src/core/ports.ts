import type {
  AssignmentId,
  Decision,
  DecisionId,
  EvalId,
  Evaluation,
  InputId,
  OutboxMessage,
  Thread,
  ThreadKey,
  Ticket,
  TicketId,
  Trigger,
  TriggerDisposition,
  TriggerId,
} from './model.js';
import type { PolicyConfig } from './policy.js';

export interface Repositories {
  /** Runs `fn` inside a single atomic DB transaction. Callbacks passed to `afterCommit` execute only after commit. */
  atomic<T>(fn: () => T): T;
  afterCommit(fn: () => void): void;

  triggers: {
    get(id: TriggerId): Trigger | undefined;
    save(trigger: Trigger): void;
    list(limit?: number): Trigger[];
    byThread(threadKey: ThreadKey, limit?: number): Trigger[];
  };
  dispositions: {
    get(triggerId: TriggerId): TriggerDisposition | undefined;
    save(disposition: TriggerDisposition): void;
  };
  threads: {
    get(key: ThreadKey): Thread | undefined;
    save(thread: Thread): void;
    active(): Thread[];
    list(limit?: number): Thread[];
  };
  tickets: {
    get(id: TicketId): Ticket | undefined;
    save(ticket: Ticket): void;
    open(): Ticket[];
    all(limit?: number): Ticket[];
    byThread(threadKey: ThreadKey): Ticket[];
  };
  decisions: {
    get(id: DecisionId): Decision | undefined;
    save(decision: Decision): void;
    byThread(threadKey: ThreadKey, limit?: number): Decision[];
    recent(limit?: number): Decision[];
  };
}

export interface SourceScope {
  acceptsTrigger(trigger: Trigger): { accepted: true } | { accepted: false; reason: string };
  listensToThread(source: string, threadKey: ThreadKey): boolean;
}

export interface AssessorPort {
  requestEvaluation(evaluation: Evaluation, thread: Thread): void;
  releaseEvaluation(evalId: EvalId): void;
}

export interface ExecutorPort {
  prepareTicket?(ticket: Ticket): { shortName?: string; directory?: string };
  launchAssignment(ticketId: TicketId, assignmentId: AssignmentId): void;
  deliverInputs(ticketId: TicketId, assignmentId: AssignmentId, inputIds: InputId[]): void;
  stopAssignment(ticketId: TicketId, assignmentId: AssignmentId, reason: string): void;
}

export interface OutboxPort {
  enqueue(message: OutboxMessage): void;
}

export type DomainEvent =
  | { type: 'trigger.received'; trigger: Trigger; disposition: TriggerDisposition }
  | { type: 'eval.started'; evaluation: Evaluation }
  | { type: 'decision.recorded'; decision: Decision }
  | { type: 'ticket.created'; ticket: Ticket }
  | { type: 'ticket.resumed'; ticket: Ticket; triggerId?: TriggerId }
  | { type: 'ticket.ended'; ticket: Ticket }
  | { type: 'assignment.started'; ticketId: TicketId; assignmentId: AssignmentId }
  | { type: 'assignment.ended'; ticketId: TicketId; assignmentId: AssignmentId; reason: string }
  | { type: 'report.recorded'; ticketId: TicketId; assignmentId: AssignmentId; kind: string; summary: string; hasAttention: boolean }
  | { type: 'thread.subscribed'; threadKey: ThreadKey; ticketId: TicketId; contextOnly: boolean }
  | { type: 'thread.unsubscribed'; threadKey: ThreadKey; ticketId: TicketId }
  | { type: 'trigger.requeued'; triggerId: TriggerId; threadKey: ThreadKey; reason: string }
  | { type: 'policy.changed'; fromVersion: string; toVersion: string; affectedTicketIds: TicketId[] };

export interface EnginePorts {
  repos: Repositories;
  getPolicy: () => PolicyConfig;
  sourceScope: SourceScope;
  assessor: AssessorPort;
  executor: ExecutorPort;
  outbox: OutboxPort;
  now?: () => Date;
  emit?: (event: DomainEvent) => void;
}
