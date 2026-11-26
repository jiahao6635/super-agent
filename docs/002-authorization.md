# 002 Authorization & Routing

Authorization is enforced by the host (`src/core/policy.ts` and `src/core/engine.ts`), never by trusting arbitrary prompt text.

## Two Paths for a Trigger

1. **Eval Path (New Work)**:
   - Layer 1 (**Deterministic Gate**): inspects sender membership, bot allowlist, addressing (`mention`/`direct`/`none`), and the Source's **Admission Table** to yield `explicit`, `inferred`, or `not admitted`.
   - Layer 2 (**Router Assessment**):
     - `explicit` requests can be routed directly via `router_route` (`accept`, `attach`, `stop`, `ignore`).
     - `inferred` candidates require a full rule-by-rule Assessment via `router_eval_decide` (unless the Router ignores unrelated chatter directly from the candidate card with `ignoredFromCard: true`).
2. **Subscription Pass-through (Continuing Existing Work)**:
   - Triggers on an owned subscribed Thread fan out directly to subscribed Tickets as `Input`s, bypassing the Gate and Eval.
   - While an Executor owns a human follow-up, the Router receives a `follow_up` relay and may **only** `stop` work if the person explicitly asked to stop.
   - If the follow-up exceeds the Ticket's Mandate scope, the Worker calls `worker_handback`, returning the Trigger to the Thread for a fresh Eval.
   - **Context-only Subscriptions** (`worker_thread_follow`) deliver Triggers for visibility only: they grant no authority, do not claim follow-up ownership, and do not resume ended Tickets.

## Accept Modes

| Mode | Effect on Inferred (Proactive) Candidates |
| --- | --- |
| `off` | All inferred candidates are denied at the deterministic Gate. Explicit requests still work. |
| `observe` *(default)* | Router assesses inferred candidates against enabled rules; positive matches are recorded as `ignore` with `wouldAccept: true` and surfaced in the Web Panel without opening Tickets. |
| `auto` | Positive rule assessments open Tickets under matched rule instructions (including `silentAck`). |

## Resume & Mandate Revalidation

An ended Ticket (unless stopped by a person) keeps its Subscriptions and Mandate. When a human later posts on one of its owned Threads, the Engine revalidates the Mandate against the current Policy and Source scope before resuming the Ticket under a fresh Assignment.
