export type SourceId = string;
export type ThreadKey = string;
export type TriggerId = string;
export type EvalId = string;
export type DecisionId = string;
export type TicketId = string;
export type AssignmentId = string;
export type InputId = string;

export type ActorKind = 'person' | 'bot' | 'ci' | 'system';
export type Addressing = 'mention' | 'direct' | 'none';
export type Strength = 'explicit' | 'inferred';

export interface Actor {
  id: string;
  name: string;
  kind: ActorKind;
}

export interface ChannelAddress {
  source: SourceId;
  target: string;
  replyTo?: string;
  label?: string;
}

export interface Trigger {
  id: TriggerId;
  source: SourceId;
  scope: string;
  actor: Actor;
  addressing: Addressing;
  /** Primary thread first; extra threads create Correlations (context only, never routing). */
  threads: ThreadKey[];
  channel: ChannelAddress;
  text: string;
  at: string;
  replyTo?: TriggerId;
  meta?: Record<string, unknown>;
}

export interface HandbackRecord {
  ticketId: TicketId;
  reason: string;
  at: string;
}

export interface TriggerDisposition {
  triggerId: TriggerId;
  status: 'filtered' | 'queued' | 'evaluating' | 'decided' | 'fanned_out';
  filterReason?: string;
  evalId?: EvalId;
  decisionId?: DecisionId;
  deliveredTo: TicketId[];
  attachedTo: TicketId[];
  handedBackBy: HandbackRecord[];
  acknowledgedBy: TicketId[];
  answeredBy: TicketId[];
  requeuedAt?: string;
}

export type AdmissionCellKey =
  | 'listed_unaddressed'
  | 'unlisted_addressed'
  | 'unlisted_unaddressed';

export interface MandateBasis {
  via: 'addressed' | 'followup' | 'admission' | 'bot';
  source: SourceId;
  scope: string;
  sender: string;
  cell?: AdmissionCellKey;
  observation?: boolean;
}

export interface Evaluation {
  id: EvalId;
  threadKey: ThreadKey;
  triggerIds: TriggerId[];
  primaryTriggerId: TriggerId;
  strength: Strength;
  basis: MandateBasis;
  policyVersion: string;
  startedAt: string;
  /** Set when the candidate card actually reaches the Router Session (deadline starts here). */
  deliveredAt?: string;
  deadlineAt?: string;
  pausedMs: number;
}

export interface Reason {
  code: string;
  text: string;
  triggerId?: TriggerId;
  values?: Record<string, unknown>;
}

export type DecisionKind = 'accept' | 'stop' | 'ignore' | 'unavailable';

export interface Decision {
  id: DecisionId;
  threadKey: ThreadKey;
  evalId?: EvalId;
  triggerIds: TriggerId[];
  kind: DecisionKind;
  strength?: Strength;
  policyVersion: string;
  reasons: Reason[];
  ticketId?: TicketId;
  /** True when proactive assessment matched in `observe` mode (recorded without executing). */
  wouldAccept?: boolean;
  /** True when Router skipped full assessment directly from candidate card. */
  ignoredFromCard?: boolean;
  dismissed?: boolean;
  at: string;
}

export interface MatchedRule {
  id: string;
  name: string;
  instructions: string;
  silentAck?: boolean;
}

export interface Mandate {
  policyVersion: string;
  strength: Strength;
  scope: string;
  basis: MandateBasis;
  matchedRules: MatchedRule[];
  grantedAt: string;
  withdrawnAt?: string;
  withdrawnBy?: string;
  revokedAt?: string;
  revokedReason?: string;
}

export type ReportKind =
  | 'progress'
  | 'waiting'
  | 'ready'
  | 'blocked'
  | 'failed'
  | 'dropped';

export interface Attention {
  id: string;
  question: string;
  options?: string[];
  askedAt: string;
  answeredAt?: string;
  answer?: string;
}

export interface Report {
  id: string;
  assignmentId: AssignmentId;
  kind: ReportKind;
  summary: string;
  details?: string;
  attention?: Attention;
  prNumber?: number;
  prUrl?: string;
  at: string;
}

export type AssignmentStatus = 'pending' | 'running' | 'ended';

export interface Assignment {
  id: AssignmentId;
  ticketId: TicketId;
  sessionId: string;
  status: AssignmentStatus;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  endReason?: string;
  lastHeartbeatAt?: string;
  reports: Report[];
}

export type TicketInputKind =
  | 'trigger'
  | 'policy_changed'
  | 'note'
  | 'resume'
  | 'recovery'
  | 'status_request';

export interface TicketInput {
  id: InputId;
  kind: TicketInputKind;
  triggerId?: TriggerId;
  fromPerson: boolean;
  text: string;
  createdAt: string;
  deliveredAt?: string;
  deliveredAssignmentId?: AssignmentId;
  readAt?: string;
  acknowledgedAt?: string;
}

export interface FollowedThread {
  threadKey: ThreadKey;
  /** True when the Ticket itself opened this PR/Thread. */
  own: boolean;
  closed?: {
    at: string;
    outcome: 'merged' | 'closed';
  };
}

export type TicketOutcome = 'completed' | 'merged' | 'closed' | 'stopped' | 'dropped';

export interface TicketEnd {
  at: string;
  by: 'person' | 'executor' | 'source' | 'system';
  reason: string;
  outcome: TicketOutcome;
}

export interface Ticket {
  id: TicketId;
  shortName: string;
  title: string;
  origin: {
    triggerId: TriggerId;
    triggerIds: TriggerId[];
    threadKey: ThreadKey;
  };
  mandate: Mandate;
  channels: ChannelAddress[];
  threads: ThreadKey[];
  contextThreads: ThreadKey[];
  follows: FollowedThread[];
  assignments: Assignment[];
  inputs: TicketInput[];
  attention?: Attention;
  deliveryError?: {
    error: string;
    at: string;
  };
  directory?: string;
  createdAt: string;
  updatedAt: string;
  ended?: TicketEnd;
}

export interface Thread {
  key: ThreadKey;
  source: SourceId;
  label: string;
  url?: string;
  subscriptions: TicketId[];
  /** Tickets following this thread strictly for context (no authority, no resume). */
  contextTickets: TicketId[];
  queuedTriggers: TriggerId[];
  runningEval?: Evaluation;
  expiredCount: number;
  correlations: ThreadKey[];
  meta?: Record<string, unknown>;
}

export type ReplyPurpose = 'acknowledgement' | 'answer' | 'result' | 'attention' | 'notice';

export interface OutboxMessage {
  id: string;
  ticketId?: TicketId;
  channel: ChannelAddress;
  purpose: ReplyPurpose;
  text: string;
  createdAt: string;
}

export function makeThreadKey(source: SourceId, externalId: string): ThreadKey {
  return `${source}:${externalId}`;
}

export function latestAssignment(ticket: Ticket): Assignment | undefined {
  return ticket.assignments[ticket.assignments.length - 1];
}

export function runningAssignment(ticket: Ticket): Assignment | undefined {
  const latest = latestAssignment(ticket);
  return latest && latest.status === 'running' ? latest : undefined;
}

export function latestReport(ticket: Ticket): Report | undefined {
  for (let i = ticket.assignments.length - 1; i >= 0; i -= 1) {
    const reports = ticket.assignments[i]?.reports;
    if (reports && reports.length > 0) {
      return reports[reports.length - 1];
    }
  }
  return undefined;
}

export function isLiveTicket(ticket: Ticket): boolean {
  return !ticket.ended;
}

export function isStoppedByPerson(ticket: Ticket): boolean {
  return Boolean(ticket.ended && ticket.ended.outcome === 'stopped') || Boolean(ticket.mandate.withdrawnAt);
}

export function isMandateRevoked(ticket: Ticket): boolean {
  return Boolean(ticket.mandate.revokedAt) || Boolean(ticket.mandate.withdrawnAt);
}

export function followsDone(ticket: Ticket): boolean {
  if (ticket.follows.length === 0) return true;
  const owned = ticket.follows.filter((f) => f.own);
  if (owned.length > 0) {
    return owned.every((f) => Boolean(f.closed));
  }
  return ticket.follows.every((f) => Boolean(f.closed));
}
