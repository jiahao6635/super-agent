export interface HealthEntry {
  name: string;
  status: 'ok' | 'degraded' | 'error';
  message?: string;
  updatedAt: string;
  failureCount: number;
}

export interface HealthWriter {
  ok(message?: string): void;
  degraded(message: string): void;
  error(message: string, failureCount?: number): void;
  release(): void;
}

/**
 * Single-writer subsystem HealthBoard (matching docs/007-architecture.md).
 * Each component claims its own named health entry; duplicate claims are refused.
 */
export class HealthBoard {
  private readonly entries = new Map<string, HealthEntry>();
  private readonly owners = new Set<string>();

  claim(name: string): HealthWriter {
    if (this.owners.has(name)) {
      throw new Error(`HealthBoard entry "${name}" is already claimed.`);
    }
    this.owners.add(name);
    this.entries.set(name, {
      name,
      status: 'ok',
      updatedAt: new Date().toISOString(),
      failureCount: 0,
    });

    let active = true;
    return {
      ok: (message?: string) => {
        if (!active) return;
        this.entries.set(name, {
          name,
          status: 'ok',
          message,
          updatedAt: new Date().toISOString(),
          failureCount: 0,
        });
      },
      degraded: (message: string) => {
        if (!active) return;
        const prev = this.entries.get(name);
        this.entries.set(name, {
          name,
          status: 'degraded',
          message,
          updatedAt: new Date().toISOString(),
          failureCount: (prev?.failureCount ?? 0) + 1,
        });
      },
      error: (message: string, failureCount?: number) => {
        if (!active) return;
        const prev = this.entries.get(name);
        this.entries.set(name, {
          name,
          status: 'error',
          message,
          updatedAt: new Date().toISOString(),
          failureCount: failureCount ?? (prev?.failureCount ?? 0) + 1,
        });
      },
      release: () => {
        active = false;
        this.owners.delete(name);
      },
    };
  }

  snapshot(): HealthEntry[] {
    return Array.from(this.entries.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  problems(): HealthEntry[] {
    return this.snapshot().filter((e) => e.status !== 'ok');
  }
}
