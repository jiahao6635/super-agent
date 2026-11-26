import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AsyncToolRunner, type BackgroundJobInfo } from '../src/tools/async-runner.js';

describe('AsyncToolRunner & Non-blocking Execution', () => {
  const tempDirs: string[] = [];

  function makeDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'super-agent-async-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('auto-promotes slow commands to background jobs and fires completion wake callback', async () => {
    const runner = new AsyncToolRunner({ foregroundThresholdMs: 120, maxBackgroundMs: 10_000 });
    const cwd = makeDir();
    let completedJob: BackgroundJobInfo | undefined;

    const done = new Promise<BackgroundJobInfo>((resolve) => {
      void runner
        .exec({
          role: 'worker',
          command: 'node -e "setTimeout(() => console.log(\'BG_FINISHED\'), 320)"',
          cwd,
          ticketId: 'tkt_1',
          assignmentId: 'asg_1',
          onComplete: (job) => {
            completedJob = job;
            resolve(job);
          },
        })
        .then((res) => {
          expect(res.status).toBe('background');
          expect(runner.hasActiveJobsForAssignment('asg_1')).toBe(true);
        });
    });

    const job = await done;
    expect(job.status).toBe('completed');
    expect(job.stdout).toContain('BG_FINISHED');
    expect(completedJob?.id).toBe(job.id);
    expect(runner.hasActiveJobsForAssignment('asg_1')).toBe(false);
    runner.killAll();
  });

  it('enforces Router noWait guard (refuses sleep, >30s timeout, and >5s job_output wait)', async () => {
    const runner = new AsyncToolRunner();
    const cwd = makeDir();

    await expect(
      runner.exec({ role: 'router', command: 'sleep 10', cwd }),
    ).rejects.toThrow(/noWait guard/);

    await expect(
      runner.exec({ role: 'router', command: 'echo ok', cwd, timeoutMs: 45_000 }),
    ).rejects.toThrow(/noWait guard/);

    await expect(
      runner.jobOutput('job_x', { role: 'router', waitMs: 10_000 }),
    ).rejects.toThrow(/noWait guard/);
  });

  it('blocks configured forbidden commands and kills jobs cleanly on assignment end without waking', async () => {
    const runner = new AsyncToolRunner({ foregroundThresholdMs: 100 });
    const cwd = makeDir();

    await expect(
      runner.exec({
        role: 'worker',
        command: 'sudo ls',
        cwd,
        blockedCommands: ['sudo'],
      }),
    ).rejects.toThrow(/Blocked command/);

    let woke = false;
    const res = await runner.exec({
      role: 'worker',
      command: 'node -e "setTimeout(() => console.log(\'NEVER\'), 5000)"',
      cwd,
      ticketId: 'tkt_2',
      assignmentId: 'asg_2',
      onComplete: () => {
        woke = true;
      },
    });
    expect(res.status).toBe('background');
    expect(runner.killAssignmentJobs('asg_2', 'stopped')).toBe(1);

    await new Promise((r) => setTimeout(r, 80));
    expect(woke).toBe(false);
    expect(runner.hasActiveJobsForAssignment('asg_2')).toBe(false);
  });
});
