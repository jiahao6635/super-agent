# 000 Philosophy

`super-agent` is a standalone TypeScript implementation of the autonomous agent systems architecture explored in DeepSeek's **"Exploring Super-agent Design: Towards a More Autonomous Agent System"**.

Its central design principle is simple:

> **Take as little human attention as possible, and give as much value as possible.**

Traditional single-session chat agents fail at multi-tasking because **human attention** — not model intelligence — becomes the bottleneck. A human can manually shepherd only 3–5 concurrent chat tabs. Putting everything into one ReAct loop causes serial blocking and context contamination; spawning isolated chats per event sacrifices global continuity.

## Four Pillars of a Super-agent

1. **Continuous**: Users interact with one continuous entity across GitHub, Feishu/Lark, webhooks, and CLI — without manually switching tabs or copying context between sessions.
2. **Efficient**: Multi-tasking runs concurrently across isolated Worker sessions and non-blocking async tools; humans never wait for one job to finish before issuing the next.
3. **Proactive**: Driven by external environment events (CI failures, PR reviews, team chat bug reports) governed by explicit team Policy rules — starting safely in `observe` mode before graduating to `auto`.
4. **Persistent**: State, side-effect queues, and workspaces are separated from ephemeral compute sessions, supervised by an external Watchdog with crash/restart self-recovery.

## Operating Rules

- **Act only when authorized**: explicit requests from allowed senders, or proactive work matching a written team rule.
- **Speak only when actionable**: confirm once, stay quiet while working, notify again only for a deliverable result, one concrete structured question (`Attention`), or an honest failure.
- **Attention-first control panel**: the Web Panel lists first what waits for a person; a healthy, calm system takes almost no visual space.
