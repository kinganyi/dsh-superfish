/**
 * StoragePort: pure domain-facing storage contract implemented by Layer 1 (`src/storage/`).
 * Keeps `src/domain/` 100% free of `node:sqlite`, `node:fs`, and `@deepseek-ai/*`.
 */
import type { StoredEventRow } from "./events-hashchain.ts";
import type { DbMigrationHealth, OverviewSummary } from "./types.ts";

export interface AppendEventParams {
  readonly type: string;
  readonly actor: { readonly kind: string; readonly id: string };
  readonly subject: { readonly kind: string; readonly id: string };
  readonly payload: Readonly<Record<string, unknown>>;
  readonly refs: ReadonlyArray<{ readonly kind: string; readonly id: string }>;
  readonly traceId: string;
  readonly causeEventId?: string | null;
}

export interface AppendAuditParams {
  readonly actorKind: string;
  readonly actorId: string;
  readonly action: string;
  readonly targetKind: string;
  readonly targetId: string;
  readonly decision: "allow" | "deny";
  readonly reason: string;
  readonly traceId: string;
  readonly eventId?: string | null;
}

export interface StoragePort {
  readonly dataDir: string;
  getMigrationHealth(): {
    readonly control: DbMigrationHealth;
    readonly memory: DbMigrationHealth;
    readonly corpus: DbMigrationHealth;
  };
  getOverviewCounts(): OverviewSummary;
  getMemoryHashVectors(): { readonly contentVector?: string; readonly bodyVector?: string };
  iterateAllEvents(): Iterable<StoredEventRow>;
  hasEtlReceipt(): boolean;
  appendEvent(params: AppendEventParams): { readonly seq: number; readonly eventId: string; readonly hash: string };
  appendAudit(params: AppendAuditParams): { readonly auditId: string };
  getSetting(key: string): Record<string, unknown> | null;
  setSetting(key: string, value: Record<string, unknown>, updatedBy: string): void;
  close(): void;
}
