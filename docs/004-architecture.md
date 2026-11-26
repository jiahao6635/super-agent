# 004 System Architecture

## Separation of Compute, State, and Environments

```mermaid
flowchart TB
  subgraph Sources["Event Sources & Channels"]
    GH["GitHub Webhook / API"]
    FS["Feishu / Lark"]
    LOC["Local / CLI / Simulator"]
  end

  subgraph Core["Pure Domain Core (Zero I/O)"]
    ENG["Engine (Intake · Evals · Tickets · Assignments · Replies)"]
    POL["Versioned Policy & Deterministic Gate"]
  end

  subgraph State["Durable State Layer (SQLite WAL)"]
    DB["SqliteStore (triggers · threads · tickets · decisions · kv)"]
    EFF["Transactional Effects Queue (store-first, run-after-commit)"]
    OBX["Ordered Outbox (per-Ticket FIFO receipts)"]
  end

  subgraph Compute["Two-Layer Agent Compute"]
    RTR["Router Agent (Long-lived Global Coordinator + noWait guard)"]
    WRK["Worker Executor (Isolated Sessions + WorkerSlots + Human Reserve)"]
    LLM["Pluggable LLMProvider (DeepSeek / OpenAI-compat / Built-in Simulator)"]
  end

  subgraph Env["Isolated Execution Environments"]
    DIR["Per-Ticket Workspaces (<workRoot>/<shortName>)"]
    ASYNC["AsyncToolRunner (5s foreground -> background auto-promotion)"]
  end

  WD["External Watchdog & HealthBoard"]
  UI["Human-in-the-Loop Web Control Panel (HTTP + SSE)"]

  Sources --> ENG
  ENG --> POL
  ENG --> DB
  ENG --> EFF
  ENG --> OBX
  EFF --> RTR
  EFF --> WRK
  EFF --> OBX
  OBX --> Sources
  RTR <--> LLM
  WRK <--> LLM
  WRK --> DIR
  WRK --> ASYNC
  WD --> ENG
  WD --> EFF
  UI <--> ENG
  UI <--> DB
  UI <--> WD
```

## Module Index

- `src/core/`: Pure synchronous transactional domain model (`model.ts`, `errors.ts`, `stage.ts`, `policy.ts`, `ports.ts`, `engine.ts`).
- `src/store/`: Node 24 native `node:sqlite` persistence (`sqlite-store.ts`), transactional `EffectsQueue` (`effects.ts`), and per-ticket FIFO `Outbox` (`outbox.ts`).
- `src/llm/`: `LLMProvider` contract (`provider.ts`), real DeepSeek/OpenAI-compatible client (`openai-compat.ts`), and zero-config `SimulatorLLMProvider` (`simulator.ts`).
- `src/tools/`: `AsyncToolRunner` (`async-runner.ts`), Router tools (`router-tools.ts`), and Ticket-scoped Worker tools (`worker-tools.ts`).
- `src/runtime/`: `HealthBoard` (`health.ts`), `WorkerSlots` (`slots.ts`), `RouterAgent` (`router-agent.ts`), `WorkerExecutor` (`worker-executor.ts`), `ExternalWatchdog` (`watchdog.ts`), and `SuperAgentRuntime` composition root (`super-agent.ts`).
- `src/sources/`: `SourceRegistry` (`registry.ts`), `LocalSource` (`local.ts`), `GitHubSource` (`github.ts`), and `FeishuSource` (`feishu.ts`).
- `src/server/`: Native HTTP Management API + Webhooks + SSE (`http.ts`) and self-contained Attention-first Web Panel (`panel.ts`).
