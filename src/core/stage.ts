import {
  latestAssignment,
  latestReport,
  isLiveTicket,
  isStoppedByPerson,
  type Ticket,
  type TicketId,
  type TriggerDisposition,
  type TriggerId,
} from './model.js';

export type TicketStage =
  | 'person/delivery'
  | 'person/answer'
  | 'person/review'
  | 'person/blocked'
  | 'person/failed'
  | 'working/queued'
  | 'idle'
  | 'working'
  | 'ended/completed'
  | 'ended/merged'
  | 'ended/closed'
  | 'ended/stopped'
  | 'ended/dropped';

/**
 * True when the latest Report is `blocked` or `failed` and no human message
 * arrived on the Ticket afterwards. While true, automatic Inputs (CI/bots)
 * are held back so the Worker does not spin autonomously.
 */
export function waitsForPerson(ticket: Ticket): boolean {
  if (!isLiveTicket(ticket)) return false;
  const rep = latestReport(ticket);
  if (!rep || (rep.kind !== 'blocked' && rep.kind !== 'failed')) return false;
  const reportTime = rep.at;
  const hasHumanSince = ticket.inputs.some((inp) => inp.fromPerson && inp.createdAt > reportTime);
  return !hasHumanSince;
}

/**
 * Computes the single authoritative stage of a Ticket by reading the priority
 * table from top to bottom (matching docs/003-execution.md).
 */
export function ticketStage(ticket: Ticket): TicketStage {
  if (ticket.ended) {
    return `ended/${ticket.ended.outcome}`;
  }
  if (ticket.deliveryError) {
    return 'person/delivery';
  }
  if (ticket.attention && !ticket.attention.answeredAt) {
    return 'person/answer';
  }
  const rep = latestReport(ticket);
  if (rep?.kind === 'ready') {
    return 'person/review';
  }
  if (waitsForPerson(ticket)) {
    return rep?.kind === 'blocked' ? 'person/blocked' : 'person/failed';
  }
  const latest = latestAssignment(ticket);
  if (!latest || latest.status === 'pending') {
    return 'working/queued';
  }
  if (rep?.kind === 'waiting' || latest.status === 'ended') {
    return 'idle';
  }
  return 'working';
}

export function needsPerson(stage: TicketStage): boolean {
  return stage.startsWith('person/');
}

export function canRetry(ticket: Ticket): boolean {
  if (!isLiveTicket(ticket)) return false;
  const stage = ticketStage(ticket);
  return (
    stage === 'person/delivery' ||
    stage === 'person/blocked' ||
    stage === 'person/failed'
  );
}

/**
 * Returns Ticket IDs that currently own a human follow-up Trigger.
 * Ownership persists while a Ticket is live or ended (without person stop)
 * and hasn't handed the Trigger back.
 */
export function followupOwners(
  triggerId: TriggerId,
  disposition: TriggerDisposition | undefined,
  ticketsById: Map<TicketId, Ticket>,
): TicketId[] {
  if (!disposition) return [];
  const handedBack = new Set(disposition.handedBackBy.map((h) => h.ticketId));
  const candidates = new Set<TicketId>([...disposition.deliveredTo, ...disposition.attachedTo]);
  const owners: TicketId[] = [];
  for (const tid of candidates) {
    if (handedBack.has(tid)) continue;
    const ticket = ticketsById.get(tid);
    if (!ticket) continue;
    if (isLiveTicket(ticket)) {
      owners.push(tid);
    } else if (!isStoppedByPerson(ticket)) {
      // Ended ticket with unread/waiting trigger input ready to resume still owns it
      const hasWaiting = ticket.inputs.some((inp) => inp.triggerId === triggerId && !inp.readAt);
      if (hasWaiting) owners.push(tid);
    }
  }
  return owners;
}
