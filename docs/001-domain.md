# 001 Domain Model

The pure domain core (`src/core/`) has **zero I/O** and owns every invariant transactionally behind narrow hexagonal ports.

## Core Concepts

| Concept | Definition | Key Invariant |
| --- | --- | --- |
| **Source** | An external event stream & reply channel (`local`, `github`, `feishu`). | Drops bot self-messages and out-of-scope events before entering the Engine. |
| **Trigger** | One immutable event carrying actor identity, addressing (`mention`, `direct`, `none`), thread keys, and text. | Unit of audit and idempotence (`receive` deduplicates by id). |
| **Thread** | Ordered sequence of Triggers defined by the Source. | At most one `Eval` runs per Thread at a time; Triggers arriving meanwhile batch into the next Eval. |
| **Correlation** | Link recorded when a single Trigger belongs to multiple Threads. | Adds context only; **never** routes work. |
| **Policy** | Versioned (`SHA-256`) rules, `acceptMode` (`off`/`observe`/`auto`), Source allowlists, bot lists, and Admission tables. | Changing Policy discards stale running Evals and notifies affected live Tickets without cancelling active work. |
| **Eval** | Two-layer judgement on a Trigger batch: deterministic **Gate** + LLM **Assessment**. | Deadline starts only when the candidate reaches the Router Session. |
| **Mandate** | Immutable authorization created on `accept`, recording Policy version, Strength (`explicit`/`inferred`), scope, basis, and matched rules. | Survives Ticket completion; withdrawn only by a person's `stop` or revoked if revalidation fails on resume. |
| **Ticket** | Durable unit of authorized work owning its Channels, Threads, Inputs, Assignments, Reports, and Attention state. | Defines its own stage independently of Executor sessions. |
| **Assignment** | One concrete binding of a Ticket to an Executor session (`pending -> running -> ended`). | A Ticket can have many Assignments across retries, resumes, and crash recoveries. |
| **Subscription** | Many-to-many link between Threads and Tickets (`owned` vs `context`-only). | Human follow-ups on an owned Thread pass straight to the subscribed Worker without re-running Eval. |
