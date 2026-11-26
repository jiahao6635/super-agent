import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AssignmentId, TicketId } from '../core/model.js';

export type JobStatus = 'running' | 'completed' | 'failed' | 'killed';

export interface BackgroundJobInfo {
  id: string;
  role: 'router' | 'worker';
  ticketId?: TicketId;
  assignmentId?: AssignmentId;
  command: string;
  cwd: string;
  status: JobStatus;
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  stdout: string;
  stderr: string;
  exemptFromTimeout: boolean;
}

export type ShellExecResult =
  | {
      status: 'completed' | 'failed';
      jobId: string;
      exitCode: number | null;
      stdout: string;
      stderr: string;
    }
  | {
      status: 'background';
      jobId: string;
      stdout: string;
      stderr: string;
      note: string;
    };

export interface ShellExecOptions {
  role: 'router' | 'worker';
  command: string;
  cwd: string;
  ticketId?: TicketId;
  assignmentId?: AssignmentId;
  env?: Record<string, string>;
  timeoutMs?: number;
  blockedCommands?: string[];
  onComplete?: (job: BackgroundJobInfo) => void;
}

export interface AsyncToolRunnerConfig {
  /** Foreground wait cap before auto-promoting command to background (default 5000ms). */
  foregroundThresholdMs?: number;
  /** Max background execution window after turn end (default 30 min). */
  maxBackgroundMs?: number;
  /** Output buffer cap per stream in characters. */
  maxOutputChars?: number;
}

interface ActiveJob {
  info: BackgroundJobInfo;
  child: ChildProcess;
  onComplete?: (job: BackgroundJobInfo) => void;
  suppressWake: boolean;
  maxTimer?: ReturnType<typeof setTimeout>;
}

const SLEEP_CMD_RE = /(?:^|[;&|]\s*|\n\s*)(?:\/bin\/)?sleep\b/i;

/**
 * Non-blocking Async Tool Runner (matching DeepSeek Super-agent's async tool
 * pattern & docs/003-execution.md / docs/007-architecture.md).
 *
 * Key properties:
 * 1. Commands exceeding `foregroundThresholdMs` (default 5s) automatically demote
 *    to background jobs, returning control to the agent loop so it stays responsive
 *    to incoming follow-ups and events.
 * 2. Router `noWait` guard refuses `sleep` commands, timeouts > 30s, and job waits > 5s.
 * 3. Supports command blocklist, isolated cwd & sanitized env, max background duration
 *    enforcement (30m default), handoff exemption for review servers, and clean kill
 *    on Assignment termination.
 */
export class AsyncToolRunner {
  private readonly foregroundThresholdMs: number;
  private readonly maxBackgroundMs: number;
  private readonly maxOutputChars: number;
  private readonly jobs = new Map<string, ActiveJob>();
  private readonly history = new Map<string, BackgroundJobInfo>();

  constructor(config?: AsyncToolRunnerConfig) {
    this.foregroundThresholdMs = config?.foregroundThresholdMs ?? 5_000;
    this.maxBackgroundMs = config?.maxBackgroundMs ?? 30 * 60_000;
    this.maxOutputChars = config?.maxOutputChars ?? 32_000;
  }

  /**
   * Router `noWait` guard: refuses blocking sleeps or excessive wait limits so
   * the main Router Session never stalls incoming Triggers.
   */
  static validateNoWait(role: 'router' | 'worker', command: string, timeoutMs?: number): void {
    if (role !== 'router') return;
    if (SLEEP_CMD_RE.test(command)) {
      throw new Error(
        'noWait guard: Router Session may not invoke `sleep`. Reports and job results arrive automatically.',
      );
    }
    if (timeoutMs !== undefined && timeoutMs > 30_000) {
      throw new Error('noWait guard: Router shell timeoutMs cannot exceed 30000ms.');
    }
  }

  private static validateBlockedCommands(command: string, blockedCommands?: string[]): void {
    if (!blockedCommands || blockedCommands.length === 0) return;
    for (const blocked of blockedCommands) {
      const escaped = blocked.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?:^|[;&|\\s])${escaped}(?:\\s|$|[;&|])`);
      if (re.test(command)) {
        throw new Error(`Blocked command refused by execution environment: "${blocked}"`);
      }
    }
  }

  async exec(options: ShellExecOptions): Promise<ShellExecResult> {
    AsyncToolRunner.validateNoWait(options.role, options.command, options.timeoutMs);
    AsyncToolRunner.validateBlockedCommands(options.command, options.blockedCommands);

    const jobId = `job_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const startedAt = new Date().toISOString();

    // Sanitize environment: keep basic POSIX PATH/HOME/LANG, inject explicit execution vars, strip secrets
    const safeEnv: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: process.env.HOME ?? options.cwd,
      LANG: process.env.LANG ?? 'en_US.UTF-8',
      ...(options.env ?? {}),
    };

    const child = spawn('sh', ['-c', options.command], {
      cwd: options.cwd,
      env: safeEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const info: BackgroundJobInfo = {
      id: jobId,
      role: options.role,
      ticketId: options.ticketId,
      assignmentId: options.assignmentId,
      command: options.command,
      cwd: options.cwd,
      status: 'running',
      startedAt,
      stdout: '',
      stderr: '',
      exemptFromTimeout: false,
    };

    const active: ActiveJob = {
      info,
      child,
      onComplete: options.onComplete,
      suppressWake: false,
    };
    this.jobs.set(jobId, active);

    const append = (current: string, chunk: Buffer): string => {
      const next = current + chunk.toString('utf8');
      if (next.length > this.maxOutputChars) {
        return next.slice(next.length - this.maxOutputChars);
      }
      return next;
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      info.stdout = append(info.stdout, chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      info.stderr = append(info.stderr, chunk);
    });

    // Enforce max background duration cap
    active.maxTimer = setTimeout(() => {
      if (info.status === 'running' && !info.exemptFromTimeout) {
        this.killJob(jobId, false, `Exceeded max background duration (${this.maxBackgroundMs}ms)`);
      }
    }, this.maxBackgroundMs);

    const waitMs = Math.min(
      options.timeoutMs ?? this.foregroundThresholdMs,
      this.foregroundThresholdMs,
    );

    return new Promise<ShellExecResult>((resolve) => {
      let settledForeground = false;

      const fgTimer = setTimeout(() => {
        if (!settledForeground && info.status === 'running') {
          settledForeground = true;
          resolve({
            status: 'background',
            jobId,
            stdout: info.stdout,
            stderr: info.stderr,
            note: `Command exceeded ${waitMs}ms foreground limit and moved to background job ${jobId}. Completion will wake this session automatically.`,
          });
        }
      }, waitMs);

      const finish = (code: number | null, errMsg?: string) => {
        clearTimeout(fgTimer);
        if (active.maxTimer) clearTimeout(active.maxTimer);
        if (info.status === 'running') {
          info.status = code === 0 && !errMsg ? 'completed' : 'failed';
        }
        info.exitCode = code;
        if (errMsg) info.stderr = `${info.stderr}\n${errMsg}`.trim();
        info.endedAt = new Date().toISOString();

        this.jobs.delete(jobId);
        this.history.set(jobId, { ...info });

        if (!settledForeground) {
          settledForeground = true;
          resolve({
            status: info.status === 'completed' ? 'completed' : 'failed',
            jobId,
            exitCode: code,
            stdout: info.stdout,
            stderr: info.stderr,
          });
        } else if (!active.suppressWake && active.onComplete) {
          active.onComplete({ ...info });
        }
      };

      child.once('error', (err) => finish(1, err.message));
      child.once('close', (code) => finish(code));
    });
  }

  async jobOutput(
    jobId: string,
    options?: { role?: 'router' | 'worker'; waitMs?: number },
  ): Promise<BackgroundJobInfo | undefined> {
    if (options?.role === 'router' && options.waitMs && options.waitMs > 5_000) {
      throw new Error('noWait guard: Router job_output waitMs cannot exceed 5000ms.');
    }

    const active = this.jobs.get(jobId);
    if (!active) {
      return this.history.get(jobId);
    }

    const waitMs = Math.min(options?.waitMs ?? 0, 5_000);
    if (waitMs > 0) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, waitMs);
        active.child.once('close', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }

    return this.jobs.get(jobId)?.info ?? this.history.get(jobId);
  }

  listJobs(filter?: { ticketId?: TicketId; assignmentId?: AssignmentId; activeOnly?: boolean }): BackgroundJobInfo[] {
    const active = Array.from(this.jobs.values()).map((j) => ({ ...j.info }));
    const list = filter?.activeOnly
      ? active
      : [...active, ...Array.from(this.history.values())];
    return list.filter((j) => {
      if (filter?.ticketId && j.ticketId !== filter.ticketId) return false;
      if (filter?.assignmentId && j.assignmentId !== filter.assignmentId) return false;
      return true;
    });
  }

  hasActiveJobsForAssignment(assignmentId: AssignmentId): boolean {
    for (const j of this.jobs.values()) {
      if (j.info.assignmentId === assignmentId && !j.info.exemptFromTimeout) {
        return true;
      }
    }
    return false;
  }

  /**
   * Called at human handoff (ready / attention / blocked / failed): shell jobs
   * may stay alive until Assignment end without holding a worker slot, exempt
   * from the 30m cap, and without waking the Executor on completion.
   */
  markHandoffJobs(assignmentId: AssignmentId): void {
    for (const j of this.jobs.values()) {
      if (j.info.assignmentId === assignmentId) {
        j.info.exemptFromTimeout = true;
        j.suppressWake = true;
      }
    }
  }

  killJob(jobId: string, suppressWake = true, reason?: string): boolean {
    const active = this.jobs.get(jobId);
    if (!active) return false;
    active.suppressWake = suppressWake;
    active.info.status = 'killed';
    if (reason) {
      active.info.stderr = `${active.info.stderr}\n[killed] ${reason}`.trim();
    }
    if (active.maxTimer) clearTimeout(active.maxTimer);
    try {
      active.child.kill('SIGTERM');
    } catch {
      // Ignore already exited
    }
    return true;
  }

  killAssignmentJobs(assignmentId: AssignmentId, reason = 'assignment ended'): number {
    let killed = 0;
    for (const [id, job] of this.jobs.entries()) {
      if (job.info.assignmentId === assignmentId) {
        this.killJob(id, true, reason);
        killed += 1;
      }
    }
    return killed;
  }

  killAll(reason = 'runtime shutdown'): void {
    for (const id of Array.from(this.jobs.keys())) {
      this.killJob(id, true, reason);
    }
  }
}
