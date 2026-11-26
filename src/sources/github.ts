import { randomUUID } from 'node:crypto';
import {
  makeThreadKey,
  type Addressing,
  type OutboxMessage,
  type ThreadKey,
  type Trigger,
} from '../core/model.js';
import type { ChannelSendResult } from '../store/outbox.js';
import type { SourcePlugin } from './types.js';

export interface GitHubSourceConfig {
  repository?: string;
  token?: string;
  botLogin?: string;
  enabled?: boolean;
}

export interface GitHubNormalizedWebhook {
  trigger?: Trigger;
  closedThread?: { threadKey: ThreadKey; outcome: 'merged' | 'closed'; at: string };
}

/**
 * GitHub Source & Channel adapter.
 * Normalizes GitHub webhooks (`issues`, `issue_comment`, `pull_request`,
 * `pull_request_review`, `check_run` / `workflow_run`) into immutable Triggers
 * and PR close/merge signals. When `GITHUB_TOKEN` + `GITHUB_REPO` are configured,
 * posts replies via GitHub's REST API; otherwise records replies locally for inspection.
 */
export class GitHubSource implements SourcePlugin {
  readonly id = 'github';
  readonly kind = 'github';
  readonly title = 'GitHub Repository';
  readonly botId: string;
  enabled: boolean;

  private readonly repository?: string;
  private readonly token?: string;
  readonly sentLog: Array<{ message: OutboxMessage; sentAt: string; remote: boolean }> = [];

  constructor(config?: GitHubSourceConfig) {
    this.repository = config?.repository;
    this.token = config?.token;
    this.botId = config?.botLogin ?? 'super-agent-bot';
    this.enabled = config?.enabled ?? true;
  }

  acceptsTrigger(trigger: Trigger): { accepted: true } | { accepted: false; reason: string } {
    if (this.repository && trigger.meta?.repository && trigger.meta.repository !== this.repository) {
      return { accepted: false, reason: 'other_repository' };
    }
    return { accepted: true };
  }

  listensToThread(threadKey: ThreadKey): boolean {
    return threadKey.startsWith('github:');
  }

  /**
   * Translates raw GitHub webhook headers + JSON body into a domain Trigger
   * and/or a PR thread-closed event.
   */
  normalizeWebhook(eventName: string, payload: Record<string, unknown>): GitHubNormalizedWebhook {
    const repo = (payload.repository as { full_name?: string } | undefined)?.full_name ?? this.repository ?? 'owner/repo';
    const sender = (payload.sender as { login?: string; type?: string } | undefined);
    const senderLogin = sender?.login ?? 'unknown';
    const isBot = sender?.type === 'Bot' || senderLogin.endsWith('[bot]');
    const mentionRe = new RegExp(`@${this.botId}\\b`, 'i');
    const now = new Date().toISOString();

    if (eventName === 'pull_request') {
      const action = String(payload.action ?? '');
      const pr = payload.pull_request as {
        number?: number;
        title?: string;
        body?: string;
        html_url?: string;
        merged?: boolean;
      } | undefined;
      if (!pr?.number) return {};
      const threadKey = makeThreadKey('github', `pr:${pr.number}`);

      if (action === 'closed') {
        return {
          closedThread: {
            threadKey,
            outcome: pr.merged ? 'merged' : 'closed',
            at: now,
          },
        };
      }
      if (action === 'opened') {
        const text = `${pr.title ?? ''}\n\n${pr.body ?? ''}`.trim();
        const addressing: Addressing = mentionRe.test(text) ? 'mention' : 'none';
        return {
          trigger: {
            id: `gh_pr_${pr.number}_${randomUUID().slice(0, 6)}`,
            source: 'github',
            scope: 'pulls',
            actor: { id: senderLogin, name: senderLogin, kind: isBot ? 'bot' : 'person' },
            addressing,
            threads: [threadKey],
            channel: { source: 'github', target: `issue:${pr.number}`, label: `PR #${pr.number}` },
            text,
            at: now,
            meta: { repository: repo, number: pr.number, threadLabel: `PR #${pr.number}: ${pr.title ?? ''}`, threadUrl: pr.html_url },
          },
        };
      }
      return {};
    }

    if (eventName === 'issues' && payload.action === 'opened') {
      const issue = payload.issue as { number?: number; title?: string; body?: string; html_url?: string } | undefined;
      if (!issue?.number) return {};
      const threadKey = makeThreadKey('github', `issue:${issue.number}`);
      const text = `${issue.title ?? ''}\n\n${issue.body ?? ''}`.trim();
      return {
        trigger: {
          id: `gh_iss_${issue.number}_${randomUUID().slice(0, 6)}`,
          source: 'github',
          scope: 'issues',
          actor: { id: senderLogin, name: senderLogin, kind: isBot ? 'bot' : 'person' },
          addressing: mentionRe.test(text) ? 'mention' : 'none',
          threads: [threadKey],
          channel: { source: 'github', target: `issue:${issue.number}`, label: `Issue #${issue.number}` },
          text,
          at: now,
          meta: { repository: repo, number: issue.number, threadLabel: `Issue #${issue.number}: ${issue.title ?? ''}`, threadUrl: issue.html_url },
        },
      };
    }

    if (eventName === 'issue_comment' && payload.action === 'created') {
      const issue = payload.issue as { number?: number; title?: string; html_url?: string; pull_request?: unknown } | undefined;
      const comment = payload.comment as { id?: number; body?: string; html_url?: string } | undefined;
      if (!issue?.number || !comment?.body) return {};
      const kind = issue.pull_request ? 'pr' : 'issue';
      const threadKey = makeThreadKey('github', `${kind}:${issue.number}`);
      return {
        trigger: {
          id: `gh_cmt_${comment.id ?? randomUUID().slice(0, 8)}`,
          source: 'github',
          scope: 'comments',
          actor: { id: senderLogin, name: senderLogin, kind: isBot ? 'bot' : 'person' },
          addressing: mentionRe.test(comment.body) ? 'mention' : 'none',
          threads: [threadKey],
          channel: { source: 'github', target: `issue:${issue.number}`, label: `${kind.toUpperCase()} #${issue.number}` },
          text: comment.body,
          at: now,
          meta: { repository: repo, number: issue.number, threadLabel: `${kind.toUpperCase()} #${issue.number}: ${issue.title ?? ''}`, threadUrl: comment.html_url ?? issue.html_url },
        },
      };
    }

    if (eventName === 'check_run' || eventName === 'workflow_run') {
      const run = (payload.check_run ?? payload.workflow_run) as {
        id?: number;
        name?: string;
        conclusion?: string;
        html_url?: string;
        head_branch?: string;
      } | undefined;
      if (!run || run.conclusion !== 'failure') return {};
      const branch = run.head_branch ?? 'main';
      const threadKey = makeThreadKey('github', `ci:${branch}`);
      return {
        trigger: {
          id: `gh_ci_${run.id ?? randomUUID().slice(0, 8)}`,
          source: 'github',
          scope: 'ci',
          actor: { id: 'github-actions[bot]', name: 'GitHub Actions', kind: 'ci' },
          addressing: 'none',
          threads: [threadKey],
          channel: { source: 'github', target: `ci:${branch}`, label: `CI (${branch})` },
          text: `CI workflow "${run.name ?? 'checks'}" failed on branch ${branch}. ${run.html_url ?? ''}`.trim(),
          at: now,
          meta: { repository: repo, branch, threadLabel: `CI: ${branch}`, threadUrl: run.html_url },
        },
      };
    }

    return {};
  }

  async send(message: OutboxMessage): Promise<ChannelSendResult> {
    if (this.token && this.repository && message.channel.target.startsWith('issue:')) {
      const num = message.channel.target.slice('issue:'.length);
      const url = `https://api.github.com/repos/${this.repository}/issues/${num}/comments`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${this.token}`,
          'content-type': 'application/json',
          'user-agent': 'super-agent',
        },
        body: JSON.stringify({ body: message.text }),
      });

      if (res.status === 404 || res.status === 410 || res.status === 422) {
        return { status: 'gone', reason: `github_http_${res.status}` };
      }
      if (!res.ok) {
        throw new Error(`GitHub comment API failed with HTTP ${res.status}`);
      }
      this.sentLog.unshift({ message, sentAt: new Date().toISOString(), remote: true });
      return { status: 'sent' };
    }

    // Dry/local delivery when live GitHub token is not configured
    this.sentLog.unshift({ message, sentAt: new Date().toISOString(), remote: false });
    return { status: 'sent' };
  }

  statusSummary(): Record<string, unknown> {
    return {
      id: this.id,
      kind: this.kind,
      title: this.title,
      enabled: this.enabled,
      botId: this.botId,
      repository: this.repository ?? '(webhook / dry-run)',
      liveApiConfigured: Boolean(this.token && this.repository),
      sentCount: this.sentLog.length,
    };
  }
}
