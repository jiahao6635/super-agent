import { createHash } from 'node:crypto';
import type {
  AdmissionCellKey,
  Mandate,
  MandateBasis,
  MatchedRule,
  Strength,
  Thread,
  Ticket,
  Trigger,
} from './model.js';

export type AcceptMode = 'off' | 'observe' | 'auto';
export type UnaddressedChoice = 'inferred' | 'ignore';
export type AddressedChoice = 'explicit' | 'inferred' | 'ignore';

export interface AdmissionRow {
  receiveAll: boolean;
  listedUnaddressed: UnaddressedChoice;
  unlistedAddressed: AddressedChoice;
  unlistedUnaddressed: UnaddressedChoice;
}

export interface ProactiveRule {
  id: string;
  name: string;
  description: string;
  instructions: string;
  enabled: boolean;
  silentAck?: boolean;
}

export interface SourcePolicy {
  allowedSenders: string[];
  allowedBots: string[];
  admission: Record<string, AdmissionRow>;
}

export interface PolicyConfig {
  acceptMode: AcceptMode;
  evalTimeoutMs: number;
  paused: boolean;
  rules: ProactiveRule[];
  sources: Record<string, SourcePolicy>;
}

export interface GateAllowed {
  admitted: true;
  strength: Strength;
  basis: MandateBasis;
}

export interface GateDenied {
  admitted: false;
  reason: string;
}

export type GateResult = GateAllowed | GateDenied;

export interface RuleJudgement {
  ruleId: string;
  matched: boolean;
  reason: string;
}

export interface AssessmentInput {
  action: 'accept' | 'ignore';
  title?: string;
  scope?: string;
  acknowledgement?: string;
  reason: string;
  ruleJudgements: RuleJudgement[];
}

export interface AssessmentResult {
  kind: 'accept' | 'ignore';
  wouldAccept: boolean;
  matchedRules: MatchedRule[];
  title?: string;
  scope?: string;
  acknowledgement?: string;
  reason: string;
}

export interface PolicyChangeEffect {
  ticketId: string;
  reasons: string[];
}

export function defaultAdmissionRow(receiveAll = true): AdmissionRow {
  return {
    receiveAll,
    listedUnaddressed: 'inferred',
    unlistedAddressed: 'ignore',
    unlistedUnaddressed: 'ignore',
  };
}

export function defaultPolicyConfig(): PolicyConfig {
  return {
    acceptMode: 'observe',
    evalTimeoutMs: 120_000,
    paused: false,
    rules: [
      {
        id: 'ci-failure-triage',
        name: 'CI Failure Investigation',
        description: 'Investigate default-branch CI failures and prepare a fix draft.',
        instructions:
          'Diagnose failing tests or build logs, reproduce locally in the isolated workspace, and prepare a minimal fix with tests. Do not merge without approval.',
        enabled: true,
        silentAck: true,
      },
      {
        id: 'bug-report-fix',
        name: 'Proactive Bug Fix',
        description: 'Pick up clear, reproducible bug reports posted in monitored channels or issues.',
        instructions:
          'Confirm reproduction first. If requirements or design tradeoffs are ambiguous, ask one concrete question via Attention instead of guessing.',
        enabled: true,
      },
    ],
    sources: {
      local: {
        allowedSenders: ['alice', 'bob', 'maintainer', 'jiahao6635'],
        allowedBots: ['dependabot[bot]', 'github-actions[bot]', 'ci-bot'],
        admission: {
          default: {
            receiveAll: true,
            listedUnaddressed: 'inferred',
            unlistedAddressed: 'ignore',
            unlistedUnaddressed: 'ignore',
          },
          support: {
            receiveAll: true,
            listedUnaddressed: 'inferred',
            unlistedAddressed: 'explicit',
            unlistedUnaddressed: 'ignore',
          },
          ci: {
            receiveAll: true,
            listedUnaddressed: 'ignore',
            unlistedAddressed: 'ignore',
            unlistedUnaddressed: 'inferred',
          },
        },
      },
      github: {
        allowedSenders: ['jiahao6635'],
        allowedBots: ['dependabot[bot]', 'github-actions[bot]'],
        admission: {
          issues: defaultAdmissionRow(true),
          pulls: defaultAdmissionRow(true),
          comments: defaultAdmissionRow(true),
          ci: {
            receiveAll: true,
            listedUnaddressed: 'ignore',
            unlistedAddressed: 'ignore',
            unlistedUnaddressed: 'inferred',
          },
        },
      },
      feishu: {
        allowedSenders: ['alice', 'bob', 'jiahao6635'],
        allowedBots: [],
        admission: {
          default: defaultAdmissionRow(true),
          dm: {
            receiveAll: true,
            listedUnaddressed: 'inferred',
            unlistedAddressed: 'ignore',
            unlistedUnaddressed: 'ignore',
          },
        },
      },
    },
  };
}

/**
 * Computes a stable, deterministic hash covering rules, acceptMode, and all
 * Source policy parts (allowed lists, bot lists, admission tables).
 * Note: `paused` and `evalTimeoutMs` are operational flags, not authorization rules.
 */
export function computePolicyVersion(config: PolicyConfig): string {
  const payload = {
    acceptMode: config.acceptMode,
    rules: [...config.rules]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((r) => ({
        id: r.id,
        name: r.name,
        description: r.description,
        instructions: r.instructions,
        enabled: r.enabled,
        silentAck: Boolean(r.silentAck),
      })),
    sources: Object.keys(config.sources)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        const sp = config.sources[key]!;
        acc[key] = {
          allowedSenders: [...sp.allowedSenders].sort(),
          allowedBots: [...sp.allowedBots].sort(),
          admission: Object.keys(sp.admission)
            .sort()
            .reduce<Record<string, AdmissionRow>>((a2, scope) => {
              a2[scope] = sp.admission[scope]!;
              return a2;
            }, {}),
        };
        return acc;
      }, {}),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

function getAdmissionRow(sourcePolicy: SourcePolicy, scope: string): AdmissionRow {
  return sourcePolicy.admission[scope] ?? sourcePolicy.admission.default ?? defaultAdmissionRow(false);
}

/**
 * Deterministic Layer-1 Gate of Eval.
 * Decides whether a Trigger is admitted, with what Strength (`explicit` or `inferred`),
 * and records the immutable `MandateBasis` for later revalidation.
 */
export function evaluateGate(
  trigger: Trigger,
  thread: Thread,
  threadTickets: Ticket[],
  config: PolicyConfig,
): GateResult {
  const sourcePolicy = config.sources[trigger.source];
  if (!sourcePolicy) {
    return { admitted: false, reason: 'unknown_source_policy' };
  }

  const row = getAdmissionRow(sourcePolicy, trigger.scope);
  const isAddressed = trigger.addressing === 'mention' || trigger.addressing === 'direct';
  const sender = trigger.actor.id;

  // CI trigger (no human sender): uses unlisted_unaddressed cell
  if (trigger.actor.kind === 'ci') {
    if (!row.receiveAll || row.unlistedUnaddressed !== 'inferred') {
      return { admitted: false, reason: 'ci_not_admitted' };
    }
    if (config.acceptMode === 'off') {
      return { admitted: false, reason: 'accept_mode_off' };
    }
    return {
      admitted: true,
      strength: 'inferred',
      basis: {
        via: 'admission',
        source: trigger.source,
        scope: trigger.scope,
        sender,
        cell: 'unlisted_unaddressed',
        observation: true,
      },
    };
  }

  // Bot trigger: listed bots can produce inferred candidates only, never explicit requests
  if (trigger.actor.kind === 'bot' || sender.endsWith('[bot]')) {
    const botAllowed = sourcePolicy.allowedBots.includes(sender);
    if (!botAllowed) {
      return { admitted: false, reason: 'bot_not_allowed' };
    }
    if (!isAddressed && !row.receiveAll) {
      return { admitted: false, reason: 'bot_unaddressed_scope' };
    }
    if (config.acceptMode === 'off') {
      return { admitted: false, reason: 'accept_mode_off' };
    }
    return {
      admitted: true,
      strength: 'inferred',
      basis: {
        via: 'bot',
        source: trigger.source,
        scope: trigger.scope,
        sender,
        observation: true,
      },
    };
  }

  // Human trigger
  const isListed = sourcePolicy.allowedSenders.includes(sender);
  const hasRealTickets = threadTickets.some(
    (t) => t.threads.includes(thread.key) && !t.contextThreads.includes(thread.key),
  );

  // 1. Listed person addressing the agent -> explicit request (works in every accept mode)
  if (isListed && isAddressed) {
    return {
      admitted: true,
      strength: 'explicit',
      basis: {
        via: 'addressed',
        source: trigger.source,
        scope: trigger.scope,
        sender,
      },
    };
  }

  // 2. Unlisted person addressing the agent in an explicit support cell -> explicit takes precedence
  if (!isListed && isAddressed && row.unlistedAddressed === 'explicit') {
    return {
      admitted: true,
      strength: 'explicit',
      basis: {
        via: 'admission',
        source: trigger.source,
        scope: trigger.scope,
        sender,
        cell: 'unlisted_addressed',
      },
    };
  }

  // 3. Follow-up on a Thread that already has non-context Tickets
  if (hasRealTickets) {
    if (isListed) {
      return {
        admitted: true,
        strength: 'explicit',
        basis: {
          via: 'followup',
          source: trigger.source,
          scope: trigger.scope,
          sender,
        },
      };
    }
    if (config.acceptMode === 'off') {
      return { admitted: false, reason: 'accept_mode_off' };
    }
    return {
      admitted: true,
      strength: 'inferred',
      basis: {
        via: 'followup',
        source: trigger.source,
        scope: trigger.scope,
        sender,
        observation: true,
      },
    };
  }

  // 4. Admission table lookup
  let cell: AdmissionCellKey;
  let choice: AddressedChoice;
  if (isListed && !isAddressed) {
    cell = 'listed_unaddressed';
    choice = row.receiveAll ? row.listedUnaddressed : 'ignore';
  } else if (!isListed && isAddressed) {
    cell = 'unlisted_addressed';
    choice = row.unlistedAddressed;
  } else {
    cell = 'unlisted_unaddressed';
    choice = row.receiveAll ? row.unlistedUnaddressed : 'ignore';
  }

  if (choice === 'ignore') {
    return {
      admitted: false,
      reason: isListed ? 'unaddressed_ignored' : 'sender_not_allowed',
    };
  }

  if (choice === 'inferred' && config.acceptMode === 'off') {
    return { admitted: false, reason: 'accept_mode_off' };
  }

  return {
    admitted: true,
    strength: choice,
    basis: {
      via: 'admission',
      source: trigger.source,
      scope: trigger.scope,
      sender,
      cell,
      observation: choice === 'inferred',
    },
  };
}

/**
 * Revalidates an ended Ticket's Mandate against the current Policy before
 * allowing a human message to resume it (matching docs/002-authorization.md).
 */
export function revalidateMandate(
  mandate: Mandate,
  sourceListensToThread: boolean,
  config: PolicyConfig,
): { valid: true } | { valid: false; reason: string } {
  if (mandate.withdrawnAt) {
    return { valid: false, reason: 'mandate_withdrawn_by_person' };
  }
  if (mandate.revokedAt) {
    return { valid: false, reason: mandate.revokedReason ?? 'mandate_revoked' };
  }
  if (!sourceListensToThread) {
    return { valid: false, reason: 'source_not_listening' };
  }

  const sourcePolicy = config.sources[mandate.basis.source];
  if (!sourcePolicy) {
    return { valid: false, reason: 'source_policy_removed' };
  }

  const checkInferredRules = (): { valid: true } | { valid: false; reason: string } => {
    if (config.acceptMode !== 'auto') {
      return { valid: false, reason: 'accept_mode_not_auto' };
    }
    const enabledIds = new Set(config.rules.filter((r) => r.enabled).map((r) => r.id));
    for (const r of mandate.matchedRules) {
      if (!enabledIds.has(r.id)) {
        return { valid: false, reason: `rule_disabled:${r.id}` };
      }
    }
    return { valid: true };
  };

  const { basis } = mandate;
  if (basis.via === 'followup') {
    if (mandate.strength === 'explicit') return { valid: true };
    return checkInferredRules();
  }

  if (basis.via === 'bot') {
    if (!sourcePolicy.allowedBots.includes(basis.sender)) {
      return { valid: false, reason: 'bot_removed_from_allowlist' };
    }
    return checkInferredRules();
  }

  if (basis.via === 'admission') {
    const row = getAdmissionRow(sourcePolicy, basis.scope);
    const isListed = sourcePolicy.allowedSenders.includes(basis.sender);
    let currentChoice: AddressedChoice = 'ignore';
    if (basis.cell === 'listed_unaddressed') {
      currentChoice = isListed ? row.listedUnaddressed : row.unlistedUnaddressed;
    } else if (basis.cell === 'unlisted_addressed') {
      currentChoice = isListed ? 'explicit' : row.unlistedAddressed;
    } else if (basis.cell === 'unlisted_unaddressed') {
      currentChoice = isListed ? row.listedUnaddressed : row.unlistedUnaddressed;
    }
    if (mandate.strength === 'explicit' && currentChoice !== 'explicit') {
      return { valid: false, reason: 'admission_cell_weakened' };
    }
    if (mandate.strength === 'inferred') {
      if (currentChoice === 'ignore') {
        return { valid: false, reason: 'admission_cell_ignored' };
      }
      return checkInferredRules();
    }
    return { valid: true };
  }

  // Default: `via === 'addressed'` requires sender still on allowed list
  if (!sourcePolicy.allowedSenders.includes(basis.sender)) {
    return { valid: false, reason: 'sender_removed_from_allowlist' };
  }
  return { valid: true };
}

/**
 * Evaluates a proactive Assessment produced by the Router LLM against the
 * current Policy rules and acceptMode (`off` / `observe` / `auto`).
 */
export function evaluateAssessment(
  input: AssessmentInput,
  config: PolicyConfig,
  strength: Strength,
): AssessmentResult {
  const enabledRules = config.rules.filter((r) => r.enabled);
  const byId = new Map(enabledRules.map((r) => [r.id, r]));

  const matchedRules: MatchedRule[] = [];
  for (const j of input.ruleJudgements) {
    const rule = byId.get(j.ruleId);
    if (rule && j.matched) {
      matchedRules.push({
        id: rule.id,
        name: rule.name,
        instructions: rule.instructions,
        silentAck: rule.silentAck,
      });
    }
  }

  if (input.action === 'ignore') {
    return {
      kind: 'ignore',
      wouldAccept: false,
      matchedRules: [],
      reason: input.reason,
    };
  }

  // Explicit strength does not require proactive rule match
  if (strength === 'explicit') {
    return {
      kind: 'accept',
      wouldAccept: false,
      matchedRules,
      title: input.title,
      scope: input.scope,
      acknowledgement: input.acknowledgement,
      reason: input.reason,
    };
  }

  // Inferred candidate: must match at least one enabled rule
  if (matchedRules.length === 0) {
    return {
      kind: 'ignore',
      wouldAccept: false,
      matchedRules: [],
      reason: `no_matching_enabled_rule: ${input.reason}`,
    };
  }

  // In `observe` mode (or `off`), record "would accept" without creating a Ticket!
  if (config.acceptMode !== 'auto') {
    return {
      kind: 'ignore',
      wouldAccept: true,
      matchedRules,
      title: input.title,
      scope: input.scope,
      reason: `[observe mode: would accept under ${matchedRules.map((r) => r.name).join(', ')}] ${input.reason}`,
    };
  }

  return {
    kind: 'accept',
    wouldAccept: false,
    matchedRules,
    title: input.title,
    scope: input.scope,
    acknowledgement: input.acknowledgement,
    reason: input.reason,
  };
}

/**
 * Computes which open Tickets are affected by a Policy update so the Engine
 * delivers targeted `policy_changed` Inputs instead of cancelling active work.
 */
export function computePolicyEffects(
  openTickets: Ticket[],
  oldConfig: PolicyConfig,
  newConfig: PolicyConfig,
): PolicyChangeEffect[] {
  const effects: PolicyChangeEffect[] = [];
  const newRulesById = new Map(newConfig.rules.map((r) => [r.id, r]));

  for (const ticket of openTickets) {
    if (ticket.ended) continue;
    const reasons: string[] = [];

    // 1. Check matched proactive rules
    for (const mr of ticket.mandate.matchedRules) {
      const updated = newRulesById.get(mr.id);
      if (!updated || !updated.enabled) {
        reasons.push(`Matched rule "${mr.name}" (${mr.id}) is no longer enabled.`);
      } else if (updated.instructions !== mr.instructions) {
        reasons.push(
          `Matched rule "${mr.name}" instructions changed to: ${updated.instructions}`,
        );
      }
    }

    // 2. Check proactive acceptMode downgrade
    if (
      ticket.mandate.strength === 'inferred' &&
      oldConfig.acceptMode === 'auto' &&
      newConfig.acceptMode !== 'auto'
    ) {
      reasons.push(`Proactive accept mode changed from auto to ${newConfig.acceptMode}.`);
    }

    // 3. Check requester removal from allowed list
    const newSource = newConfig.sources[ticket.mandate.basis.source];
    if (ticket.mandate.basis.via === 'addressed') {
      if (!newSource?.allowedSenders.includes(ticket.mandate.basis.sender)) {
        reasons.push(
          `Requester "${ticket.mandate.basis.sender}" is no longer on the allowed list for ${ticket.mandate.basis.source}.`,
        );
      }
    } else if (ticket.mandate.basis.via === 'bot') {
      if (!newSource?.allowedBots.includes(ticket.mandate.basis.sender)) {
        reasons.push(
          `Bot "${ticket.mandate.basis.sender}" is no longer on the bot allowlist for ${ticket.mandate.basis.source}.`,
        );
      }
    }

    if (reasons.length > 0) {
      effects.push({ ticketId: ticket.id, reasons });
    }
  }

  return effects;
}
