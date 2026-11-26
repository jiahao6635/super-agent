import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, openSync, closeSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  Decision,
  DecisionId,
  OutboxMessage,
  Thread,
  ThreadKey,
  Ticket,
  TicketId,
  Trigger,
  TriggerDisposition,
  TriggerId,
} from '../core/model.js';
import type { Repositories } from '../core/ports.js';
import { isLiveTicket, latestAssignment } from '../core/model.js';

export const SCHEMA_VERSION = 1;

export type EffectKind =
  | 'assessment'
  | 'launch'
  | 'delivery'
  | 'relay'
  | 'notice'
  | 'reply';

export interface EffectRow {
  kind: EffectKind;
  key: string;
  seq: number;
  payload: Record<string, unknown>;
  attempts: number;
  lastError?: string;
  dueAt: number;
  createdAt: number;
}

export type OutboxReceiptStatus = 'pending' | 'sent' | 'dropped';

export interface OutboxReceipt {
  id: string;
  ticketId?: TicketId;
  conversationKey: string;
  purpose: OutboxMessage['purpose'];
  status: OutboxReceiptStatus;
  createdAt: string;
  settledAt?: string;
  dropReason?: string;
  message: OutboxMessage;
}

export interface SettingsRevisionRecord {
  revision: number;
  origin: 'panel' | 'tool' | 'sync' | 'system';
  policyVersion: string;
  at: string;
  value: unknown;
}

/**
 * Durable SQLite state store using Node.js native `node:sqlite` (`DatabaseSync`).
 * Implements Storage/Compute separation: holds all domain aggregates, durable
 * Effects rows, Outbox receipts, and versioned KV records with atomic transactions
 * and after-commit hooks.
 */
export class SqliteStore implements Repositories {
  private readonly db: DatabaseSync;
  private readonly lockPath?: string;
  private txDepth = 0;
  private commitHooks: Array<() => void> = [];
  private closed = false;

  constructor(dbPath: string, options?: { lockDir?: string }) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    if (options?.lockDir) {
      mkdirSync(options.lockDir, { recursive: true });
      this.lockPath = join(options.lockDir, 'super-agent.lock');
      this.acquireLock(this.lockPath);
    }

    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA busy_timeout = 5000;');
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  private acquireLock(lockPath: string): void {
    try {
      const fd = openSync(lockPath, 'wx');
      writeFileSync(fd, `${process.pid}\n${new Date().toISOString()}\n`);
      closeSync(fd);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        // Stale lock recovery could check PID; overwrite cleanly only if process is gone
        writeFileSync(lockPath, `${process.pid}\n${new Date().toISOString()}\n`);
        return;
      }
      throw err;
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS triggers (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        at TEXT NOT NULL,
        json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS trigger_threads (
        thread_key TEXT NOT NULL,
        at TEXT NOT NULL,
        trigger_id TEXT NOT NULL,
        from_person INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (thread_key, trigger_id)
      );
      CREATE INDEX IF NOT EXISTS idx_trigger_threads_order
        ON trigger_threads (thread_key, at, trigger_id);

      CREATE TABLE IF NOT EXISTS dispositions (
        trigger_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS threads (
        key TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 0,
        subscribed INTEGER NOT NULL DEFAULT 0,
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_threads_active ON threads (active) WHERE active = 1;
      CREATE INDEX IF NOT EXISTS idx_threads_subscribed ON threads (subscribed) WHERE subscribed = 1;

      CREATE TABLE IF NOT EXISTS tickets (
        id TEXT PRIMARY KEY,
        open INTEGER NOT NULL DEFAULT 1,
        active INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tickets_open ON tickets (open) WHERE open = 1;

      CREATE TABLE IF NOT EXISTS decisions (
        id TEXT PRIMARY KEY,
        thread_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        at TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_decisions_thread ON decisions (thread_key, at);

      CREATE TABLE IF NOT EXISTS effects (
        kind TEXT NOT NULL,
        effect_key TEXT NOT NULL,
        seq INTEGER NOT NULL,
        payload TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        due_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (kind, effect_key)
      );
      CREATE INDEX IF NOT EXISTS idx_effects_due ON effects (kind, due_at, seq);

      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY,
        ticket_id TEXT,
        conversation_key TEXT NOT NULL,
        purpose TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        settled_at TEXT,
        drop_reason TEXT,
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_conv ON outbox (ticket_id, conversation_key, status, created_at);

      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    const storedVer = this.kvGet<number>('schema_version');
    if (storedVer === undefined) {
      this.kvSet('schema_version', SCHEMA_VERSION);
    } else if (storedVer > SCHEMA_VERSION) {
      throw new Error(
        `Database schema version ${storedVer} is newer than supported version ${SCHEMA_VERSION}.`,
      );
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
    if (this.lockPath) {
      try {
        unlinkSync(this.lockPath);
      } catch {
        // Ignore if already removed
      }
    }
  }

  atomic<T>(fn: () => T): T {
    const outer = this.txDepth === 0;
    const sp = `sp_${this.txDepth}`;
    this.txDepth += 1;

    if (outer) {
      this.db.exec('BEGIN IMMEDIATE');
    } else {
      this.db.exec(`SAVEPOINT ${sp}`);
    }

    try {
      const result = fn();
      if (outer) {
        this.db.exec('COMMIT');
        this.txDepth = 0;
        const hooks = this.commitHooks;
        this.commitHooks = [];
        for (const hook of hooks) {
          hook();
        }
      } else {
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        this.txDepth -= 1;
      }
      return result;
    } catch (err) {
      if (outer) {
        this.db.exec('ROLLBACK');
        this.txDepth = 0;
        this.commitHooks = [];
      } else {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        this.txDepth -= 1;
      }
      throw err;
    }
  }

  afterCommit(fn: () => void): void {
    if (this.txDepth > 0) {
      this.commitHooks.push(fn);
    } else {
      fn();
    }
  }

  // ---------------------------------------------------------------------------
  // Domain Repositories
  // ---------------------------------------------------------------------------

  readonly triggers: Repositories['triggers'] = {
    get: (id: TriggerId) => {
      const row = this.db.prepare('SELECT json FROM triggers WHERE id = ?').get(id) as
        | { json: string }
        | undefined;
      return row ? (JSON.parse(row.json) as Trigger) : undefined;
    },
    save: (trigger: Trigger) => {
      this.db
        .prepare(
          `INSERT INTO triggers (id, source, at, json) VALUES (?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET source = excluded.source, at = excluded.at, json = excluded.json`,
        )
        .run(trigger.id, trigger.source, trigger.at, JSON.stringify(trigger));

      const insertLink = this.db.prepare(
        `INSERT OR REPLACE INTO trigger_threads (thread_key, at, trigger_id, from_person)
         VALUES (?, ?, ?, ?)`,
      );
      const fromPerson = trigger.actor.kind === 'person' ? 1 : 0;
      for (const tk of trigger.threads) {
        insertLink.run(tk, trigger.at, trigger.id, fromPerson);
      }
    },
    list: (limit = 100) => {
      const rows = this.db
        .prepare('SELECT json FROM triggers ORDER BY at DESC, id DESC LIMIT ?')
        .all(limit) as Array<{ json: string }>;
      return rows.map((r) => JSON.parse(r.json) as Trigger);
    },
    byThread: (threadKey: ThreadKey, limit = 100) => {
      const rows = this.db
        .prepare(
          `SELECT t.json FROM trigger_threads tt
           JOIN triggers t ON t.id = tt.trigger_id
           WHERE tt.thread_key = ?
           ORDER BY tt.at ASC, tt.trigger_id ASC
           LIMIT ?`,
        )
        .all(threadKey, limit) as Array<{ json: string }>;
      return rows.map((r) => JSON.parse(r.json) as Trigger);
    },
  };

  readonly dispositions: Repositories['dispositions'] = {
    get: (triggerId: TriggerId) => {
      const row = this.db
        .prepare('SELECT json FROM dispositions WHERE trigger_id = ?')
        .get(triggerId) as { json: string } | undefined;
      return row ? (JSON.parse(row.json) as TriggerDisposition) : undefined;
    },
    save: (disp: TriggerDisposition) => {
      this.db
        .prepare(
          `INSERT INTO dispositions (trigger_id, status, json) VALUES (?, ?, ?)
           ON CONFLICT(trigger_id) DO UPDATE SET status = excluded.status, json = excluded.json`,
        )
        .run(disp.triggerId, disp.status, JSON.stringify(disp));
    },
  };

  readonly threads: Repositories['threads'] = {
    get: (key: ThreadKey) => {
      const row = this.db.prepare('SELECT json FROM threads WHERE key = ?').get(key) as
        | { json: string }
        | undefined;
      return row ? (JSON.parse(row.json) as Thread) : undefined;
    },
    save: (thread: Thread) => {
      const active = thread.queuedTriggers.length > 0 || Boolean(thread.runningEval) ? 1 : 0;
      const subscribed =
        thread.subscriptions.length > 0 || thread.contextTickets.length > 0 ? 1 : 0;
      this.db
        .prepare(
          `INSERT INTO threads (key, source, active, subscribed, json) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET
             source = excluded.source,
             active = excluded.active,
             subscribed = excluded.subscribed,
             json = excluded.json`,
        )
        .run(thread.key, thread.source, active, subscribed, JSON.stringify(thread));
    },
    active: () => {
      const rows = this.db
        .prepare('SELECT json FROM threads WHERE active = 1')
        .all() as Array<{ json: string }>;
      return rows.map((r) => JSON.parse(r.json) as Thread);
    },
    list: (limit = 100) => {
      const rows = this.db
        .prepare('SELECT json FROM threads ORDER BY active DESC, subscribed DESC, key ASC LIMIT ?')
        .all(limit) as Array<{ json: string }>;
      return rows.map((r) => JSON.parse(r.json) as Thread);
    },
  };

  readonly tickets: Repositories['tickets'] = {
    get: (id: TicketId) => {
      const row = this.db.prepare('SELECT json FROM tickets WHERE id = ?').get(id) as
        | { json: string }
        | undefined;
      return row ? (JSON.parse(row.json) as Ticket) : undefined;
    },
    save: (ticket: Ticket) => {
      const open = isLiveTicket(ticket) ? 1 : 0;
      const latest = latestAssignment(ticket);
      const hasUndelivered = ticket.inputs.some((i) => !i.deliveredAt);
      const active =
        open === 1 &&
        (hasUndelivered || latest?.status === 'pending' || latest?.status === 'running')
          ? 1
          : 0;
      this.db
        .prepare(
          `INSERT INTO tickets (id, open, active, updated_at, json) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             open = excluded.open,
             active = excluded.active,
             updated_at = excluded.updated_at,
             json = excluded.json`,
        )
        .run(ticket.id, open, active, ticket.updatedAt, JSON.stringify(ticket));
    },
    open: () => {
      const rows = this.db
        .prepare('SELECT json FROM tickets WHERE open = 1 ORDER BY updated_at DESC')
        .all() as Array<{ json: string }>;
      return rows.map((r) => JSON.parse(r.json) as Ticket);
    },
    all: (limit = 200) => {
      const rows = this.db
        .prepare('SELECT json FROM tickets ORDER BY open DESC, updated_at DESC LIMIT ?')
        .all(limit) as Array<{ json: string }>;
      return rows.map((r) => JSON.parse(r.json) as Ticket);
    },
    byThread: (threadKey: ThreadKey) => {
      const rows = this.db
        .prepare('SELECT json FROM tickets ORDER BY open DESC, updated_at DESC')
        .all() as Array<{ json: string }>;
      return rows
        .map((r) => JSON.parse(r.json) as Ticket)
        .filter((t) => t.threads.includes(threadKey) || t.contextThreads.includes(threadKey));
    },
  };

  readonly decisions: Repositories['decisions'] = {
    get: (id: DecisionId) => {
      const row = this.db.prepare('SELECT json FROM decisions WHERE id = ?').get(id) as
        | { json: string }
        | undefined;
      return row ? (JSON.parse(row.json) as Decision) : undefined;
    },
    save: (decision: Decision) => {
      this.db
        .prepare(
          `INSERT INTO decisions (id, thread_key, kind, at, json) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, json = excluded.json`,
        )
        .run(decision.id, decision.threadKey, decision.kind, decision.at, JSON.stringify(decision));
    },
    byThread: (threadKey: ThreadKey, limit = 50) => {
      const rows = this.db
        .prepare(
          'SELECT json FROM decisions WHERE thread_key = ? ORDER BY at DESC LIMIT ?',
        )
        .all(threadKey, limit) as Array<{ json: string }>;
      return rows.map((r) => JSON.parse(r.json) as Decision);
    },
    recent: (limit = 100) => {
      const rows = this.db
        .prepare('SELECT json FROM decisions ORDER BY at DESC LIMIT ?')
        .all(limit) as Array<{ json: string }>;
      return rows.map((r) => JSON.parse(r.json) as Decision);
    },
  };

  // ---------------------------------------------------------------------------
  // Effects table operations
  // ---------------------------------------------------------------------------

  private nextEffectSeq(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM effects').get() as {
      max_seq: number;
    };
    return Number(row.max_seq) + 1;
  }

  enqueueEffectRow(
    kind: EffectKind,
    key: string,
    payload: Record<string, unknown>,
    nowMs = Date.now(),
  ): void {
    const existing = this.db
      .prepare('SELECT seq FROM effects WHERE kind = ? AND effect_key = ?')
      .get(kind, key) as { seq: number } | undefined;

    if (existing) {
      // Replace payload and make due immediately without changing queue order
      this.db
        .prepare(
          `UPDATE effects SET payload = ?, due_at = ? WHERE kind = ? AND effect_key = ?`,
        )
        .run(JSON.stringify(payload), nowMs, kind, key);
    } else {
      const seq = this.nextEffectSeq();
      this.db
        .prepare(
          `INSERT INTO effects (kind, effect_key, seq, payload, attempts, due_at, created_at)
           VALUES (?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(kind, key, seq, JSON.stringify(payload), nowMs, nowMs);
    }
  }

  listDueEffects(kind: EffectKind, nowMs: number, limit: number): EffectRow[] {
    const rows = this.db
      .prepare(
        `SELECT kind, effect_key, seq, payload, attempts, last_error, due_at, created_at
         FROM effects
         WHERE kind = ? AND due_at <= ?
         ORDER BY seq ASC
         LIMIT ?`,
      )
      .all(kind, nowMs, limit) as Array<{
      kind: EffectKind;
      effect_key: string;
      seq: number;
      payload: string;
      attempts: number;
      last_error: string | null;
      due_at: number;
      created_at: number;
    }>;
    return rows.map((r) => ({
      kind: r.kind,
      key: r.effect_key,
      seq: Number(r.seq),
      payload: JSON.parse(r.payload) as Record<string, unknown>,
      attempts: Number(r.attempts),
      lastError: r.last_error ?? undefined,
      dueAt: Number(r.due_at),
      createdAt: Number(r.created_at),
    }));
  }

  listAllEffects(kind?: EffectKind): EffectRow[] {
    const rows = (
      kind
        ? this.db
            .prepare(
              `SELECT kind, effect_key, seq, payload, attempts, last_error, due_at, created_at
               FROM effects WHERE kind = ? ORDER BY seq ASC`,
            )
            .all(kind)
        : this.db
            .prepare(
              `SELECT kind, effect_key, seq, payload, attempts, last_error, due_at, created_at
               FROM effects ORDER BY seq ASC`,
            )
            .all()
    ) as Array<{
      kind: EffectKind;
      effect_key: string;
      seq: number;
      payload: string;
      attempts: number;
      last_error: string | null;
      due_at: number;
      created_at: number;
    }>;

    return rows.map((r) => ({
      kind: r.kind,
      key: r.effect_key,
      seq: Number(r.seq),
      payload: JSON.parse(r.payload) as Record<string, unknown>,
      attempts: Number(r.attempts),
      lastError: r.last_error ?? undefined,
      dueAt: Number(r.due_at),
      createdAt: Number(r.created_at),
    }));
  }

  deleteEffectRow(kind: EffectKind, key: string): void {
    this.db.prepare('DELETE FROM effects WHERE kind = ? AND effect_key = ?').run(kind, key);
  }

  rescheduleEffectRow(
    kind: EffectKind,
    key: string,
    dueAt: number,
    options?: { incrementAttempt?: boolean; error?: string },
  ): void {
    if (options?.incrementAttempt) {
      this.db
        .prepare(
          `UPDATE effects SET attempts = attempts + 1, last_error = ?, due_at = ?
           WHERE kind = ? AND effect_key = ?`,
        )
        .run(options.error ?? null, dueAt, kind, key);
    } else {
      this.db
        .prepare(`UPDATE effects SET due_at = ? WHERE kind = ? AND effect_key = ?`)
        .run(dueAt, kind, key);
    }
  }

  // ---------------------------------------------------------------------------
  // Outbox receipts
  // ---------------------------------------------------------------------------

  addOutboxReceipt(receipt: OutboxReceipt): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO outbox
          (id, ticket_id, conversation_key, purpose, status, created_at, settled_at, drop_reason, json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        receipt.id,
        receipt.ticketId ?? null,
        receipt.conversationKey,
        receipt.purpose,
        receipt.status,
        receipt.createdAt,
        receipt.settledAt ?? null,
        receipt.dropReason ?? null,
        JSON.stringify(receipt),
      );
  }

  getOutboxReceipt(id: string): OutboxReceipt | undefined {
    const row = this.db.prepare('SELECT json FROM outbox WHERE id = ?').get(id) as
      | { json: string }
      | undefined;
    return row ? (JSON.parse(row.json) as OutboxReceipt) : undefined;
  }

  settleOutboxReceipt(id: string, status: 'sent' | 'dropped', dropReason?: string): void {
    const existing = this.getOutboxReceipt(id);
    if (!existing) return;
    existing.status = status;
    existing.settledAt = new Date().toISOString();
    if (dropReason) existing.dropReason = dropReason;
    this.db
      .prepare(
        `UPDATE outbox SET status = ?, settled_at = ?, drop_reason = ?, json = ? WHERE id = ?`,
      )
      .run(status, existing.settledAt, dropReason ?? null, JSON.stringify(existing), id);
  }

  /**
   * Returns true if an earlier pending receipt for the same Ticket and conversation
   * exists AND has failed fewer than 3 times (preserving ack-before-result FIFO ordering
   * while breaking head-of-line blocking once an earlier message is clearly stuck).
   */
  hasBlockingEarlierReceipt(receipt: OutboxReceipt): boolean {
    if (!receipt.ticketId) return false;
    const rows = this.db
      .prepare(
        `SELECT o.id, COALESCE(e.attempts, 0) AS attempts
         FROM outbox o
         LEFT JOIN effects e ON e.kind = 'reply' AND e.effect_key = o.id
         WHERE o.ticket_id = ?
           AND o.conversation_key = ?
           AND o.status = 'pending'
           AND o.created_at <= ?
           AND o.id != ?
         ORDER BY o.created_at ASC`,
      )
      .all(receipt.ticketId, receipt.conversationKey, receipt.createdAt, receipt.id) as Array<{
      id: string;
      attempts: number;
    }>;

    return rows.some((r) => Number(r.attempts) < 3);
  }

  listOutboxReceipts(limit = 100): OutboxReceipt[] {
    const rows = this.db
      .prepare('SELECT json FROM outbox ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<{ json: string }>;
    return rows.map((r) => JSON.parse(r.json) as OutboxReceipt);
  }

  // ---------------------------------------------------------------------------
  // Typed Key-Value + Settings History
  // ---------------------------------------------------------------------------

  kvGet<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row ? (JSON.parse(row.value) as T) : undefined;
  }

  kvSet(key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), new Date().toISOString());
  }

  kvDelete(key: string): void {
    this.db.prepare('DELETE FROM kv WHERE key = ?').run(key);
  }

  saveSettingsRevision(
    origin: SettingsRevisionRecord['origin'],
    policyVersion: string,
    value: unknown,
  ): SettingsRevisionRecord {
    return this.atomic(() => {
      const currentRev = this.kvGet<number>('settings:revision') ?? 0;
      const nextRev = currentRev + 1;
      const record: SettingsRevisionRecord = {
        revision: nextRev,
        origin,
        policyVersion,
        at: new Date().toISOString(),
        value,
      };
      this.kvSet('settings:revision', nextRev);
      this.kvSet('settings:current', value);
      this.kvSet(`settings:version:${nextRev}`, record);
      return record;
    });
  }

  listSettingsHistory(limit = 20): SettingsRevisionRecord[] {
    const currentRev = this.kvGet<number>('settings:revision') ?? 0;
    const history: SettingsRevisionRecord[] = [];
    for (let r = currentRev; r >= Math.max(1, currentRev - limit + 1); r -= 1) {
      const rec = this.kvGet<SettingsRevisionRecord>(`settings:version:${r}`);
      if (rec) history.push(rec);
    }
    return history;
  }
}
