import { randomUUID } from 'node:crypto';
import type {
  LLMChatRequest,
  LLMChatResponse,
  LLMMessage,
  LLMProvider,
  LLMToolCall,
} from './provider.js';

function callId(): string {
  return `call_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
}

function parseJsonSafe<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1)) as T;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

interface CandidatePayload {
  kind: 'candidate';
  evalId: string;
  threadKey: string;
  strength: 'explicit' | 'inferred';
  primaryTriggerId: string;
  triggers: Array<{ id: string; actor: string; actorKind: string; text: string }>;
  relatedTickets: Array<{ id: string; title: string; stage: string; open: boolean }>;
  enabledRules: Array<{ id: string; name: string; description: string }>;
  handedBackReasons?: Array<{ ticketId: string; reason: string }>;
}

interface FollowUpPayload {
  kind: 'follow_up';
  triggerId: string;
  text: string;
  owners: string[];
}

interface WorkerContextPayload {
  ticketId: string;
  shortName: string;
  title: string;
  scope: string;
  inputs: Array<{ id: string; kind: string; triggerId?: string; fromPerson: boolean; text: string }>;
  isResume?: boolean;
  isRecovery?: boolean;
}

/**
 * Built-in zero-config Simulator LLM Provider.
 * Exercises the EXACT same tool-calling protocol as a live DeepSeek / OpenAI
 * model so the full Router/Worker/Async-Tool/Watchdog/Panel architecture works
 * reliably out of the box without requiring external API credentials.
 */
export class SimulatorLLMProvider implements LLMProvider {
  readonly name = 'simulator';

  async chat(request: LLMChatRequest): Promise<LLMChatResponse> {
    if (request.roleHint === 'router') {
      return this.handleRouter(request.messages);
    }
    return this.handleWorker(request.messages);
  }

  private handleRouter(messages: LLMMessage[]): LLMChatResponse {
    const last = messages[messages.length - 1];
    if (!last) {
      return { content: 'No pending events.', toolCalls: [], finishReason: 'stop' };
    }

    // After tool results come back, complete the Router turn concisely
    if (last.role === 'tool') {
      return {
        content: 'Routing decision recorded.',
        toolCalls: [],
        finishReason: 'stop',
      };
    }

    const parsed = parseJsonSafe<CandidatePayload | FollowUpPayload | { kind: string }>(last.content);
    if (!parsed) {
      return { content: 'Acknowledged.', toolCalls: [], finishReason: 'stop' };
    }

    // 1. Follow-up notice while an Executor owns the message: Router may ONLY stop!
    if (parsed.kind === 'follow_up') {
      const fu = parsed as FollowUpPayload;
      if (/\b(stop|cancel|abort|halt)\b|停止|取消/i.test(fu.text) && fu.owners.length > 0) {
        return {
          content: 'Human requested stopping the active ticket.',
          toolCalls: [
            {
              id: callId(),
              name: 'router_route',
              arguments: {
                decisions: fu.owners.map((ticketId) => ({
                  kind: 'stop',
                  triggerId: fu.triggerId,
                  ticketId,
                  reason: `Human requested stop in follow-up: "${fu.text.slice(0, 80)}"`,
                })),
              },
            },
          ],
          finishReason: 'tool_calls',
        };
      }
      return {
        content: 'Follow-up belongs to the subscribed Worker; Router stays quiet.',
        toolCalls: [],
        finishReason: 'stop',
      };
    }

    // 2. Candidate Evaluation (explicit or inferred)
    if (parsed.kind === 'candidate') {
      const cand = parsed as CandidatePayload;
      const combinedText = cand.triggers.map((t) => t.text).join('\n');
      const openTickets = cand.relatedTickets.filter((t) => t.open);

      // Explicit stop command on a thread with open ticket(s)
      if (
        cand.strength === 'explicit' &&
        /\b(stop|cancel|abort)\b|停止|取消/i.test(combinedText) &&
        openTickets.length > 0
      ) {
        return {
          content: 'Stopping open ticket as requested.',
          toolCalls: [
            {
              id: callId(),
              name: 'router_route',
              arguments: {
                decisions: [
                  {
                    kind: 'stop',
                    triggerId: cand.primaryTriggerId,
                    ticketId: openTickets[0]!.id,
                    reason: 'Explicit stop requested by authorized user.',
                  },
                ],
              },
            },
          ],
          finishReason: 'tool_calls',
        };
      }

      // Explicit candidate -> route directly via router_route
      if (cand.strength === 'explicit') {
        const cleanTitle = this.extractTitle(combinedText);
        return {
          content: `Accepting explicit request: ${cleanTitle}`,
          toolCalls: [
            {
              id: callId(),
              name: 'router_route',
              arguments: {
                decisions: [
                  {
                    kind: 'accept',
                    triggerId: cand.primaryTriggerId,
                    title: cleanTitle,
                    scope: combinedText.slice(0, 280),
                    acknowledgement: `On it — opened a work ticket for "${cleanTitle}" and assigned an isolated Worker.`,
                    reason: 'Authorized explicit request.',
                  },
                ],
              },
            },
          ],
          finishReason: 'tool_calls',
        };
      }

      // Inferred / Proactive candidate -> check quick card ignore vs full rule Assessment
      const looksLikeCI =
        /\b(ci|build|test|pipeline|workflow)\b.*\b(fail|failed|broken|error)\b|ci失败|测试失败|构建失败/i.test(
          combinedText,
        ) || cand.triggers.some((t) => t.actorKind === 'ci');

      const looksLikeBug =
        /\b(bug|crash|exception|regression|broken|panic|null pointer|500 error|fix)\b|崩溃|报错|缺陷|bug/i.test(
          combinedText,
        );

      if (!looksLikeCI && !looksLikeBug) {
        // Plain chat / unrelated discussion: ignore straight from candidate card
        return {
          content: 'No enabled proactive rule applies; ignoring from card.',
          toolCalls: [
            {
              id: callId(),
              name: 'router_route',
              arguments: {
                decisions: [
                  {
                    kind: 'ignore',
                    triggerId: cand.primaryTriggerId,
                    ignoredFromCard: true,
                    reason: 'General discussion does not match any proactive rule.',
                  },
                ],
              },
            },
          ],
          finishReason: 'tool_calls',
        };
      }

      // Full rule-by-rule Assessment via router_eval_decide
      const judgements = cand.enabledRules.map((rule) => {
        if (rule.id === 'ci-failure-triage') {
          return {
            ruleId: rule.id,
            matched: looksLikeCI,
            reason: looksLikeCI
              ? 'Default-branch CI or test failure detected.'
              : 'Not a CI failure event.',
          };
        }
        if (rule.id === 'bug-report-fix') {
          return {
            ruleId: rule.id,
            matched: looksLikeBug && !looksLikeCI,
            reason: looksLikeBug
              ? 'Actionable bug report detected in monitored thread.'
              : 'Not a bug report.',
          };
        }
        return { ruleId: rule.id, matched: false, reason: 'Rule criteria not triggered.' };
      });

      const title = this.extractTitle(combinedText);
      return {
        content: `Proactive assessment matched for "${title}".`,
        toolCalls: [
          {
            id: callId(),
            name: 'router_eval_decide',
            arguments: {
              triggerId: cand.primaryTriggerId,
              action: 'accept',
              title,
              scope: combinedText.slice(0, 280),
              acknowledgement: `Picked up proactively: investigating "${title}" in an isolated Worker.`,
              reason: looksLikeCI
                ? 'Matched CI Failure Investigation rule.'
                : 'Matched Proactive Bug Fix rule.',
              ruleJudgements: judgements,
            },
          },
        ],
        finishReason: 'tool_calls',
      };
    }

    return { content: 'Noted.', toolCalls: [], finishReason: 'stop' };
  }

  private handleWorker(messages: LLMMessage[]): LLMChatResponse {
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    const latestUser = lastUserIdx >= 0 ? messages[lastUserIdx] : undefined;
    const currentTurn = lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : messages;
    const toolMsgs = currentTurn.filter((m) => m.role === 'tool');

    let ctx = latestUser ? parseJsonSafe<WorkerContextPayload>(latestUser.content) : undefined;
    if (!ctx) {
      for (let i = lastUserIdx - 1; i >= 0; i -= 1) {
        if (messages[i]?.role === 'user') {
          ctx = parseJsonSafe<WorkerContextPayload>(messages[i]!.content);
          if (ctx) break;
        }
      }
    }

    const latestInput = ctx?.inputs?.[ctx.inputs.length - 1];
    const combinedInputText = ctx?.inputs?.map((i) => i.text).join('\n') ?? latestUser?.content ?? '';
    const latestText = latestInput?.text ?? combinedInputText;

    // Check tools called ONLY in the current turn (after the latest user message)
    const calledTools = new Set<string>();
    for (const m of currentTurn) {
      if (m.role === 'assistant' && m.toolCalls) {
        for (const tc of m.toolCalls) calledTools.add(tc.name);
      }
    }

    if (calledTools.has('worker_report') || calledTools.has('worker_handback')) {
      return {
        content: 'Worker turn complete.',
        toolCalls: [],
        finishReason: 'stop',
      };
    }

    // Check if a shell command just got promoted to background!
    const lastTool = toolMsgs[toolMsgs.length - 1];
    if (lastTool?.toolName === 'shell_exec') {
      const shellRes = parseJsonSafe<{ status?: string; jobId?: string; stdout?: string; exitCode?: number }>(
        lastTool.content,
      );
      if (shellRes?.status === 'background') {
        // Yield turn cleanly while keeping worker slot; job completion will wake us up!
        return {
          content: `Long-running command promoted to background job ${shellRes.jobId}. Yielding turn until completion.`,
          toolCalls: [],
          finishReason: 'stop',
        };
      }
    }

    // If woken up by a completed background job -> finalize with ready report!
    if (latestUser?.content.includes('[Background job completed]')) {
      return {
        content: 'Background job finished; submitting final report.',
        toolCalls: [
          {
            id: callId(),
            name: 'worker_report',
            arguments: {
              kind: 'ready',
              summary: `Async verification completed cleanly for "${ctx?.title ?? 'task'}".`,
              details: latestUser.content,
            },
          },
        ],
        finishReason: 'tool_calls',
      };
    }

    // Scenario A: Out-of-scope follow-up -> Worker hands back to Router!
    if (
      latestInput?.triggerId &&
      ctx &&
      ctx.inputs.length > 1 &&
      /\b(out of scope|unrelated|separate ticket|different issue|new feature)\b|另开|顺便重构|无关/i.test(
        latestText,
      )
    ) {
      return {
        content: 'Follow-up is beyond this Ticket scope; handing back to Router for fresh evaluation.',
        toolCalls: [
          {
            id: callId(),
            name: 'worker_handback',
            arguments: {
              triggerId: latestInput.triggerId,
              reason: 'Requested change falls outside the active Ticket Mandate scope.',
            },
          },
        ],
        finishReason: 'tool_calls',
      };
    }

    // Scenario B: Ambiguous requirement -> Ask ONE concrete structured Attention question!
    if (
      /\b(ambiguous|design decision|choose between|which approach|clarify)\b|设计选择|选哪个|方案/i.test(
        latestText,
      ) &&
      !latestText.includes('[Human answer to Attention]')
    ) {
      return {
        content: 'Need a concrete design decision from a human before modifying code.',
        toolCalls: [
          {
            id: callId(),
            name: 'worker_report',
            arguments: {
              kind: 'waiting',
              summary: 'Paused for human design decision before implementing changes.',
              question: `How should we proceed on "${ctx?.title ?? 'this change'}"?`,
              options: [
                'Option A: Minimal backwards-compatible patch',
                'Option B: Clean refactor with new interface',
              ],
            },
          },
        ],
        finishReason: 'tool_calls',
      };
    }

    // Scenario C: Simulated failure / blocked state for testing Watchdog & Retry
    if (/\b(simulate fail|force fail|trigger blocked)\b/i.test(latestText) && !ctx?.isRecovery) {
      const isBlocked = /blocked/i.test(latestText);
      return {
        content: isBlocked ? 'Reporting blocked state.' : 'Reporting failure.',
        toolCalls: [
          {
            id: callId(),
            name: 'worker_report',
            arguments: {
              kind: isBlocked ? 'blocked' : 'failed',
              summary: isBlocked
                ? 'Blocked: external dependency or credential unavailable.'
                : 'Failed during simulated verification step.',
            },
          },
        ],
        finishReason: 'tool_calls',
      };
    }

    // Scenario D: Slow / Async command -> triggers foreground-to-background auto-promotion!
    if (
      /\b(slow build|async job|long test|background job)\b|耗时构建|异步任务/i.test(latestText) &&
      !calledTools.has('shell_exec')
    ) {
      return {
        content: 'Running long-running build/test command (will auto-promote to background if it exceeds foreground threshold).',
        toolCalls: [
          {
            id: callId(),
            name: 'shell_exec',
            arguments: {
              command: 'node -e "setTimeout(() => console.log(\'ASYNC_BUILD_OK\'), 700)"',
            },
          },
        ],
        finishReason: 'tool_calls',
      };
    }

    // Step 1 of normal execution: write an artifact file into isolated Ticket workspace
    if (!calledTools.has('file_write')) {
      const safeTitle = ctx?.title ?? 'Super-agent Task';
      const content = [
        `# Work Artifact: ${safeTitle}`,
        '',
        `- Ticket: \`${ctx?.ticketId ?? 'unknown'}\``,
        `- Scope: ${ctx?.scope ?? 'N/A'}`,
        `- Generated At: ${new Date().toISOString()}`,
        '',
        '## Summary of Analysis & Changes',
        'Executed inside isolated per-Ticket workspace directory with verified checks.',
        '',
        '### Latest Input',
        latestText,
        '',
      ].join('\n');

      const toolCalls: LLMToolCall[] = [
        {
          id: callId(),
          name: 'file_write',
          arguments: {
            path: 'WORK_SUMMARY.md',
            content,
          },
        },
      ];

      if (latestInput?.triggerId && /\bfollow.?up\b|补充|继续/i.test(latestText)) {
        toolCalls.unshift({
          id: callId(),
          name: 'worker_ack',
          arguments: {
            triggerId: latestInput.triggerId,
            text: 'Received your follow-up inside the existing Ticket workspace; updating the deliverable now.',
          },
        });
      }

      return {
        content: 'Writing deliverable artifact into isolated Ticket workspace.',
        toolCalls,
        finishReason: 'tool_calls',
      };
    }

    // Step 2: run quick verification command via shell_exec
    if (!calledTools.has('shell_exec')) {
      return {
        content: 'Verifying artifact inside isolated workspace.',
        toolCalls: [
          {
            id: callId(),
            name: 'shell_exec',
            arguments: {
              command: 'node -e "const fs=require(\'fs\'); console.log(\'VERIFIED bytes=\'+fs.statSync(\'WORK_SUMMARY.md\').size)"',
            },
          },
        ],
        finishReason: 'tool_calls',
      };
    }

    // Step 3: submit final ready Report (bind PR if task asks for a PR!)
    const wantsPr = /\b(pr|pull request)\b|提个?\s*pr/i.test(combinedInputText);
    const prNumber = wantsPr ? 100 + Math.floor(Math.random() * 800) : undefined;
    return {
      content: 'Verification passed; reporting ready.',
      toolCalls: [
        {
          id: callId(),
          name: 'worker_report',
          arguments: {
            kind: 'ready',
            summary: wantsPr
              ? `Prepared changes and opened PR #${prNumber} for "${ctx?.title ?? 'task'}". Ready for review.`
              : `Completed "${ctx?.title ?? 'task'}" in isolated workspace and verified WORK_SUMMARY.md.`,
            details: `Artifact written to WORK_SUMMARY.md and verified in isolated directory.`,
            ...(prNumber
              ? {
                  prNumber,
                  prUrl: `https://github.com/example/repo/pull/${prNumber}`,
                }
              : {}),
          },
        },
      ],
      finishReason: 'tool_calls',
    };
  }

  private extractTitle(text: string): string {
    const cleaned = text
      .replace(/@[\w-]+/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) return 'Untitled Work Item';
    return cleaned.length > 72 ? `${cleaned.slice(0, 69)}...` : cleaned;
  }
}
