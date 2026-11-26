# 003 Execution, Async Tools & Watchdog

## Ticket Stages

`ticketStage(ticket)` (`src/core/stage.ts`) evaluates open Tickets top-to-bottom:

| Stage | Condition | Needs Human? |
| --- | --- | --- |
| `person/delivery` | Delivering an Input to the Worker failed | Yes |
| `person/answer` | Open structured `Attention` question | Yes |
| `person/review` | Latest Report is `ready` with open followed PR(s) | Yes |
| `person/blocked` / `person/failed` | Latest Report is `blocked`/`failed` with no human message since | Yes |
| `working/queued` | No Assignment yet, or latest Assignment is `pending` | No |
| `idle` | Latest Report is `waiting` or Assignment ended | No |
| `working` | Active Worker turn or running background shell job | No |

## Worker Concurrency & Human Priority Slot

`WorkerSlots` (`src/runtime/slots.ts`) enforces `maxWorkers` normal concurrent slots **plus 1 reserved human-priority slot**. Human follow-ups and status wakes can acquire the extra slot when normal slots are saturated, ensuring background proactive work never starves human interaction.

## Async Tool Execution (`src/tools/async-runner.ts`)

- Any `shell_exec` call exceeding `foregroundThresholdMs` (default `5000ms`) automatically promotes to a background job and returns `{ status: "background", jobId }` immediately so the Worker turn stays interruptible.
- While background jobs are active, the Ticket keeps its worker slot without reporting `waiting`; job completion automatically wakes the Worker with stdout/stderr.
- **Router `noWait` Guard**: refuses `sleep` commands, shell timeouts > 30s, and `job_output` waits > 5s on the Router role.
- **Handoff & Cleanup**: human handoff (`ready`, `attention`, `blocked`, `failed`) releases the worker slot immediately while exempting review shell jobs from the 30-minute timeout without waking; ending an Assignment kills its remaining jobs cleanly.

## External Watchdog & Self-Recovery (`src/runtime/watchdog.ts`)

The Watchdog runs serialized passes outside the agent loops:
1. **Eval Deadlines**: shifts deadlines across processing pauses (`paused`), retries expired Evals twice, and records `unavailable` on the 3rd consecutive expiry (updating the `evals` HealthBoard entry).
2. **Stalled Workers**: monitors running Assignments without heartbeats or active background jobs past `workerStallMs` and triggers `engine.assignmentInterrupted(...)`, launching a replacement Assignment with a Recovery Note and re-queued unread Inputs.
3. **Crash / Restart Recovery**: on startup, `WorkerExecutor.recoverOnStartup()` scans open Tickets oldest-first and recovers interrupted Assignments automatically from SQLite.
