# Super-agent

A standalone, zero-dependency-runtime TypeScript implementation of **DeepSeek's Super-agent architecture** (*"Exploring Super-agent Design: Towards a More Autonomous Agent System"*, Oct 2026).

> **Core Principle:** *Take as little human attention as possible, and give as much value as possible.*

Instead of binding AI work to fragile, single-session chat tabs, `super-agent` operates as a **Continuous, Efficient, Proactive, Persistent** background system: a lightweight always-on **Router** coordinates multi-channel events, isolated **Workers** execute concurrent Tickets in dedicated workspaces with non-blocking **Async Tools**, all state and side effects live durably in **SQLite**, and an external **Watchdog** supervises health, timeouts, and crash recovery.

---

## Architecture Highlights

```mermaid
flowchart LR
  IN["GitHub / Feishu / Local Triggers"] --> ENG["Domain Engine\n(Gate · Eval · Mandate · Subscriptions)"]
  ENG <--> DB[("SQLite Store\n+ Effects Queue\n+ Ordered Outbox")]
  DB --> RTR["Layer 1: Router Agent\n(Global Coordinator · Batching · noWait)"]
  DB --> WRK["Layer 2: Worker Pool\n(Isolated Sessions · Workspaces · +1 Human Slot)"]
  WRK --> TOOLS["Async Tool Runner\n(5s FG -> BG Auto-Promotion)"]
  WD["External Watchdog\n(Deadlines · Stall Recovery · HealthBoard)"] --> ENG
  WD --> DB
  UI["Human-in-the-Loop Web Panel\n(Attention-First UI + Live SSE + Simulator)"] <--> ENG
```

- **Two-Layer Router / Worker Topology**:
  - **Router (`src/runtime/router-agent.ts`)**: Always-on global coordinator with Trigger batching, deterministic Gate + two-stage proactive rule Assessment, `noWait` blocking guard, and silent notice injection.
  - **Workers (`src/runtime/worker-executor.ts`)**: Isolated per-Ticket sessions and workspace directories (`<workRoot>/<shortName>`), bounded by `WorkerSlots` (`maxWorkers` normal slots + **1 reserved human-priority slot**).
- **Strict Event-Driven Domain Core (`src/core/`)**:
  - Pure, synchronous, zero-I/O transactional engine implementing `Source`, `Trigger`, `Thread`, `Correlation`, `Policy` (versioned + Admission Table + `off`/`observe`/`auto` modes), `Eval`, `Mandate` (immutable + revalidation on resume), `Ticket` stages, `Assignment`, and `Subscription` (pass-through follow-ups, Worker `handback`, and `context`-only follows).
- **Non-Blocking Async Tools (`src/tools/async-runner.ts`)**:
  - Shell commands exceeding the foreground threshold (default `5s`) auto-promote into background jobs so Workers remain responsive to incoming messages and wake automatically upon job completion.
- **Separation of Compute, State, and Environments (`src/store/`)**:
  - Built on Node.js native `node:sqlite` (WAL mode, zero C++ compilation!). Every side effect (`assessment`, `launch`, `delivery`, `relay`, `notice`, `reply`) is stored transactionally first and executed strictly after commit with exponential backoff and per-Ticket FIFO Outbox ordering.
- **External Watchdog & Self-Recovery (`src/runtime/watchdog.ts`)**:
  - Supervises Eval deadlines (with pause-aware deadline shifting and 3-expiry `unavailable` marking), detects stalled Workers by heartbeat, and automatically recovers interrupted Assignments on process restart with a Recovery Note and unread Input replay.
- **Pluggable LLM & Zero-Config Simulator (`src/llm/`)**:
  - Works out of the box with the built-in `SimulatorLLMProvider` (no API key needed!) and switches seamlessly to DeepSeek (`https://api.deepseek.com/v1`) or any OpenAI-compatible API when `DEEPSEEK_API_KEY` / `LLM_API_KEY` is set.
- **Human-in-the-Loop Web Control Panel (`src/server/`)**:
  - Attention-first dashboard with live Server-Sent Events (SSE), structured `Attention` Q&A controls, Policy & Accept Mode editor, Watchdog/HealthBoard telemetry, and 8 one-click architecture simulator scenarios.

---

## Quick Start

Requires **Node.js >= 22.13** (tested on Node 24 with built-in `node:sqlite`).

```bash
git clone https://github.com/jiahao6635/super-agent.git
cd super-agent
npm install
```

### 1. Start the Runtime & Web Control Panel (Zero Config)

```bash
npm run dev
```

Open **http://127.0.0.1:3418** in your browser. Head to the **Simulator & Channels** tab to fire live scenarios (Explicit Requests, PR Review Lifecycles, Structured Attention Questions, Async Background Jobs, Proactive CI Failures in `observe` vs `auto` mode, Follow-ups, Handbacks, and Watchdog Stall Recovery).

### 2. Run the End-to-End Terminal Demo

```bash
npm run demo
```

### 3. Connect a Live DeepSeek / OpenAI-Compatible Model

```bash
export DEEPSEEK_API_KEY="sk-your-key"
export ROUTER_MODEL="deepseek-chat"
export WORKER_MODEL="deepseek-reasoner"
npm run dev
```

See [.env.example](.env.example) for GitHub (`GITHUB_REPO`, `GITHUB_TOKEN`), Feishu (`FEISHU_WEBHOOK_URL`), concurrency (`MAX_WORKERS`), and timeout options.

---

## Verification & Testing

```bash
npm run check   # Runs TypeScript typecheck, full Vitest suite, and production build
```

Test suites:
- `tests/core-engine.spec.ts` — Gate, Admission Table, `off`/`observe`/`auto` modes, Subscriptions, Handback, Context-only follows, PR lifecycle, Mandate revalidation, Policy change notices.
- `tests/store-effects.spec.ts` — SQLite transactional rollback/`afterCommit`, Effects backoff/ordering/HealthBoard, Outbox FIFO ordering & dropped channels.
- `tests/async-tools.spec.ts` — Foreground-to-background auto-promotion, completion wakeups, Router `noWait` guard, command blocklist, assignment-end cleanup.
- `tests/watchdog-recovery.spec.ts` — Eval deadline pause-shifting & 3-expiry `unavailable`, stalled Worker auto-recovery, `WorkerSlots` human-priority reserve.
- `tests/runtime-e2e.spec.ts` — Full `SuperAgentRuntime` + HTTP API + Web Panel + workspace file verification + SQLite crash/restart recovery.

---

## HTTP & Webhook API

| Endpoint | Description |
| --- | --- |
| `GET /` | Human-in-the-Loop Web Control Panel |
| `GET /api/overview` | Attention-first snapshot (tickets, slots, jobs, decisions, outbox, watchdog, logs) |
| `GET /api/events` | Real-time SSE activity stream |
| `GET /api/tickets` · `GET /api/tickets/:id` | List tickets or inspect Ticket + Worker transcript + workspace files |
| `POST /api/tickets/:id/{answer,stop,retry,note,followup}` | Human interventions on active Tickets |
| `GET /api/policy` · `PUT /api/policy` · `POST /api/pause` | Versioned Policy management & processing pause |
| `GET /api/health` · `GET /api/watchdog` · `POST /api/watchdog/poke` | HealthBoard & External Watchdog controls |
| `POST /webhooks/github` | GitHub webhook receiver (`issues`, `issue_comment`, `pull_request`, `check_run`, `workflow_run`) |
| `POST /webhooks/feishu` | Feishu / Lark event webhook receiver |
| `POST /webhooks/local` | Generic JSON Trigger ingestion |

---

## Documentation

Read the numbered architecture docs in order:

- [000 Philosophy](docs/000-philosophy.md)
- [001 Domain Model](docs/001-domain.md)
- [002 Authorization & Routing](docs/002-authorization.md)
- [003 Execution, Async Tools & Watchdog](docs/003-execution.md)
- [004 System Architecture](docs/004-architecture.md)

## Credits & License

Inspired by DeepSeek Harness team's architectural essay *"Exploring Super-agent Design: Towards a More Autonomous Agent System"* and research prototype [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype).

Released under the [MIT License](LICENSE).
