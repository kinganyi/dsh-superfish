/**
 * Bounded rolling retention for `mem_access` telemetry (Wave2 Y-01).
 *
 * Policy (version 1, all tunable per call):
 *  - Keep at least the newest `retentionDays` of detailed access rows (default 30 days).
 *  - Additionally cap the table at `maxRows` rows (default 250_000; pass null to disable).
 *  - Only rows that have been aggregated into `mem_access_rollup` in the SAME transaction are
 *    deleted; each batch is one short IMMEDIATE transaction.
 *  - After deletions, reclaim pages with incremental vacuum. A legacy `auto_vacuum=NONE`
 *    database is converted once (`PRAGMA auto_vacuum=INCREMENTAL; VACUUM;`) only when rows were
 *    actually deleted; subsequent runs use `PRAGMA incremental_vacuum(512)`.
 *
 * Core audit/provenance tables (mem_entries, mem_utility, mem_admissions, mem_admission_edits,
 * sf_events, sf_audit) are never touched. The rollup keeps exact per-day / entry / actor /
 * session / action counts, first/last timestamps and first/last trace samples.
 *
 * Rollback semantics: this maintenance is forward-only data tiering. The migration itself is
 * additive (index + two tables + triggers); old binaries ignore them. Deleted detail rows are
 * not reconstructable individually — restore the pre-upgrade backup to recover them. Rollup
 * rows and the state row are never deleted by retention.
 */
import { nowIso } from "../domain/ids.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";

export const MEMORY_ACCESS_RETENTION_POLICY_VERSION = 1;

export const MEMORY_ACCESS_RETENTION_DEFAULTS = Object.freeze({
  retentionDays: 30,
  maxRows: 250_000,
  batchSize: 2_000,
  maxBatchesPerRun: 20,
  vacuum: true,
} as const);

export interface MemoryAccessRetentionOptions {
  /** Detail window in days. Integer 1..3650 (default 30). */
  readonly retentionDays?: number;
  /** Hard row cap after the time window is applied; null disables the cap. Default 250_000. */
  readonly maxRows?: number | null;
  /** Rows rolled up + deleted per transaction. Integer 100..10000 (default 2000). */
  readonly batchSize?: number;
  /** Maximum batches for this call (default 20, bounded 1..1000). */
  readonly maxBatchesPerRun?: number;
  /** Reference "now" for deterministic tests/benchmarks (ISO-8601). */
  readonly now?: string;
  /** Run page reclaim after deletions (default true). */
  readonly vacuum?: boolean;
}

export type MemoryAccessVacuumMode =
  | "none"
  | "incremental"
  | "converted-incremental";

export interface MemoryAccessRetentionResult {
  readonly policyVersion: number;
  readonly retentionDays: number;
  readonly maxRows: number | null;
  readonly cutoffIso: string;
  readonly batches: number;
  readonly rolledUpRows: number;
  readonly deletedRows: number;
  readonly rollupGroupsTouched: number;
  readonly remainingRows: number;
  readonly remainingOldRows: number;
  readonly cappedByMaxRows: boolean;
  /** True when no row older than `cutoffIso` remains (batch cap was not exhausted). */
  readonly oldRowsExhausted: boolean;
  readonly vacuumMode: MemoryAccessVacuumMode;
}

interface AccessRow {
  readonly rowid: number | bigint;
  readonly entry_id: string;
  readonly actor_kind: string;
  readonly actor_id: string;
  readonly session_uid: string | null;
  readonly action: string;
  readonly ts: string;
  readonly trace_id: string;
}

interface RollupGroup {
  readonly bucketDay: string;
  readonly entryId: string;
  readonly actorKind: string;
  readonly actorId: string;
  readonly sessionUid: string;
  readonly action: string;
  count: number;
  firstTs: string;
  lastTs: string;
  firstTraceId: string;
  lastTraceId: string;
}

const SELECT_COLUMNS = "rowid, entry_id, actor_kind, actor_id, session_uid, action, ts, trace_id";
const DELETE_CHUNK = 500;

function normalizeInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeMaxRows(value: unknown): number | null {
  if (value === null) return null;
  if (value === undefined) return MEMORY_ACCESS_RETENTION_DEFAULTS.maxRows;
  if (typeof value !== "number" || !Number.isFinite(value)) return MEMORY_ACCESS_RETENTION_DEFAULTS.maxRows;
  return Math.max(1, Math.trunc(value));
}

function countRows(db: SqlDatabase, where: string, ...params: unknown[]): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM mem_access ${where}`).get(...params);
  return Number(row?.n ?? 0);
}

function buildGroups(rows: readonly AccessRow[]): Map<string, RollupGroup> {
  const groups = new Map<string, RollupGroup>();
  for (const row of rows) {
    const ts = String(row.ts);
    const day = ts.slice(0, 10);
    const entryId = String(row.entry_id);
    const actorKind = String(row.actor_kind);
    const actorId = String(row.actor_id);
    const sessionUid = row.session_uid === null || row.session_uid === undefined ? "" : String(row.session_uid);
    const action = String(row.action);
    const key = JSON.stringify([day, entryId, actorKind, actorId, sessionUid, action]);
    const existing = groups.get(key);
    if (existing) {
      existing.count += 1;
      existing.lastTs = ts;
      existing.lastTraceId = String(row.trace_id);
      continue;
    }
    groups.set(key, {
      bucketDay: day,
      entryId,
      actorKind,
      actorId,
      sessionUid,
      action,
      count: 1,
      firstTs: ts,
      lastTs: ts,
      firstTraceId: String(row.trace_id),
      lastTraceId: String(row.trace_id),
    });
  }
  return groups;
}

function recordState(
  db: SqlDatabase,
  cutoffIso: string,
  runAt: string,
  batches: number,
  rows: number,
): void {
  db.prepare(
    `INSERT INTO mem_access_retention_state
       (singleton, policy_version, last_run_at, last_cutoff_ts, batches_run,
        rows_rolled_up, rows_deleted, updated_at)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(singleton) DO UPDATE SET
       policy_version = excluded.policy_version,
       last_run_at = excluded.last_run_at,
       last_cutoff_ts = excluded.last_cutoff_ts,
       batches_run = mem_access_retention_state.batches_run + excluded.batches_run,
       rows_rolled_up = mem_access_retention_state.rows_rolled_up + excluded.rows_rolled_up,
       rows_deleted = mem_access_retention_state.rows_deleted + excluded.rows_deleted,
       updated_at = excluded.updated_at`,
  ).run(
    MEMORY_ACCESS_RETENTION_POLICY_VERSION,
    runAt,
    cutoffIso,
    batches,
    rows,
    rows,
    runAt,
  );
}

function aggregateAndDelete(
  db: SqlDatabase,
  rows: readonly AccessRow[],
  cutoffIso: string,
  runAt: string,
): { readonly deleted: number; readonly groups: number } {
  if (rows.length === 0) return { deleted: 0, groups: 0 };
  const groups = buildGroups(rows);
  const upsert = db.prepare(
    `INSERT INTO mem_access_rollup
       (bucket_day, entry_id, actor_kind, actor_id, session_uid, action,
        access_count, first_ts, last_ts, first_trace_id, last_trace_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(bucket_day, entry_id, actor_kind, actor_id, session_uid, action) DO UPDATE SET
       access_count = mem_access_rollup.access_count + excluded.access_count,
       first_ts = CASE WHEN excluded.first_ts < mem_access_rollup.first_ts
                       THEN excluded.first_ts ELSE mem_access_rollup.first_ts END,
       last_ts = CASE WHEN excluded.last_ts > mem_access_rollup.last_ts
                      THEN excluded.last_ts ELSE mem_access_rollup.last_ts END,
       last_trace_id = excluded.last_trace_id,
       updated_at = excluded.updated_at`,
  );
  for (const g of groups.values()) {
    upsert.run(
      g.bucketDay,
      g.entryId,
      g.actorKind,
      g.actorId,
      g.sessionUid,
      g.action,
      g.count,
      g.firstTs,
      g.lastTs,
      g.firstTraceId,
      g.lastTraceId,
      runAt,
    );
  }

  const ids = rows.map((r) => r.rowid);
  let deleted = 0;
  for (let offset = 0; offset < ids.length; offset += DELETE_CHUNK) {
    const chunk = ids.slice(offset, offset + DELETE_CHUNK);
    const placeholders = chunk.map(() => "?").join(",");
    const result = db.prepare(`DELETE FROM mem_access WHERE rowid IN (${placeholders})`).run(...chunk);
    deleted += Number(result.changes ?? 0);
  }
  if (deleted !== rows.length) {
    throw new Error(
      `MEMORY_ACCESS_RETENTION_DELETE_MISMATCH: selected=${String(rows.length)} deleted=${String(deleted)}`,
    );
  }
  recordState(db, cutoffIso, runAt, 1, deleted);
  return { deleted, groups: groups.size };
}

function reclaimPages(db: SqlDatabase): MemoryAccessVacuumMode {
  try {
    const modeRow = db.prepare("PRAGMA auto_vacuum").get() as Record<string, unknown> | undefined;
    const mode = Number(modeRow?.auto_vacuum ?? 0);
    if (mode === 2) {
      db.exec("PRAGMA incremental_vacuum(512);");
      return "incremental";
    }
    if (mode === 1) return "none";
    // One-time upgrade from legacy NONE (or unset) to INCREMENTAL: the header flag only takes
    // effect after a VACUUM. Called outside any transaction and only when rows were deleted.
    db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
    db.exec("VACUUM;");
    return "converted-incremental";
  } catch {
    // Page reclamation is best-effort; retention's transactional accounting already committed.
    return "none";
  }
}

export function runMemoryAccessRetention(
  db: SqlDatabase,
  options: MemoryAccessRetentionOptions = {},
): MemoryAccessRetentionResult {
  const retentionDays = normalizeInt(
    options.retentionDays,
    MEMORY_ACCESS_RETENTION_DEFAULTS.retentionDays,
    1,
    3650,
  );
  const batchSize = normalizeInt(
    options.batchSize,
    MEMORY_ACCESS_RETENTION_DEFAULTS.batchSize,
    100,
    10_000,
  );
  const maxBatches = normalizeInt(
    options.maxBatchesPerRun,
    MEMORY_ACCESS_RETENTION_DEFAULTS.maxBatchesPerRun,
    1,
    1_000,
  );
  const maxRows = normalizeMaxRows(options.maxRows);
  const runAt = typeof options.now === "string" && Number.isFinite(Date.parse(options.now))
    ? new Date(options.now).toISOString()
    : nowIso();
  const runMs = Date.parse(runAt);
  const cutoffIso = new Date(runMs - retentionDays * 86_400_000).toISOString();
  const vacuum = options.vacuum !== false;

  let batches = 0;
  let deletedRows = 0;
  let groupsTouched = 0;
  let oldRowsExhausted = false;
  let cappedByMaxRows = false;

  // No `rowid` tie-breaker: adding it forces `USE TEMP B-TREE FOR LAST TERM OF ORDER BY` over the
  // whole matched range; `ORDER BY ts` alone walks `idx_mem_access_ts` directly. Ties within the
  // same millisecond may be taken in any order (counts/rollup do not depend on tie order).
  const timeSelect = `SELECT ${SELECT_COLUMNS} FROM mem_access
    WHERE ts < ? ORDER BY ts ASC LIMIT ?`;
  while (batches < maxBatches) {
    const outcome = inImmediateTx(db, () => {
      const rows = db.prepare(timeSelect).all(cutoffIso, batchSize) as unknown as AccessRow[];
      const res = aggregateAndDelete(db, rows, cutoffIso, runAt);
      return { ...res, selected: rows.length };
    });
    if (outcome.selected === 0) {
      oldRowsExhausted = true;
      break;
    }
    batches += 1;
    deletedRows += outcome.deleted;
    groupsTouched += outcome.groups;
    if (outcome.selected < batchSize) {
      oldRowsExhausted = true;
      break;
    }
  }

  // Hard row cap: aggregate + delete the oldest rows beyond maxRows, even if inside the time
  // window. Re-count each iteration because the cap is relative to the current table size.
  if (maxRows !== null && (oldRowsExhausted || batches < maxBatches)) {
    const orderSelect = `SELECT ${SELECT_COLUMNS} FROM mem_access
      ORDER BY ts ASC LIMIT ?`;
    let remaining = countRows(db, "");
    while (remaining > maxRows && batches < maxBatches) {
      cappedByMaxRows = true;
      const overflow = remaining - maxRows;
      const limit = Math.min(batchSize, overflow);
      const outcome = inImmediateTx(db, () => {
        const rows = db.prepare(orderSelect).all(limit) as unknown as AccessRow[];
        const res = aggregateAndDelete(db, rows, cutoffIso, runAt);
        return { ...res, selected: rows.length };
      });
      if (outcome.selected === 0 || outcome.deleted === 0) break;
      batches += 1;
      deletedRows += outcome.deleted;
      groupsTouched += outcome.groups;
      remaining -= outcome.deleted;
    }
  }

  if (batches === 0) {
    inImmediateTx(db, () => recordState(db, cutoffIso, runAt, 0, 0));
  }

  const vacuumMode: MemoryAccessVacuumMode = vacuum && deletedRows > 0
    ? reclaimPages(db)
    : "none";

  return {
    policyVersion: MEMORY_ACCESS_RETENTION_POLICY_VERSION,
    retentionDays,
    maxRows,
    cutoffIso,
    batches,
    rolledUpRows: deletedRows,
    deletedRows,
    rollupGroupsTouched: groupsTouched,
    remainingRows: countRows(db, ""),
    remainingOldRows: countRows(db, "WHERE ts < ?", cutoffIso),
    cappedByMaxRows,
    oldRowsExhausted,
    vacuumMode,
  };
}
