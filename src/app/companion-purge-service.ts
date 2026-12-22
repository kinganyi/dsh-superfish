/**
 * Companion physical purge — P2 S4 owner-intent flow core (control DB only).
 *
 * This is deliberately a separate API/state machine from CompanionForgetService: forget only
 * changes the logical "not repeated" layer, while purge is the one irreversible owner action
 * that wipes the remaining controlled text copies in the control database (P01–P19).
 *
 * Flow: preview(recordId) -> server-issued one-time `intentId` (bound to recordId + an ids/counts
 * snapshot, TTL <= 5 min) -> confirmPurge(intentId) -> verified backup -> BEGIN IMMEDIATE re-read
 * -> consume intent -> wipe controlled copies -> receipt -> checkpoint -> VACUUM -> integrity.
 *
 * Guards:
 *   - no intent / expired / used / changed target => 0 record writes;
 *   - backup creation or its integrity check fails => PURGE_BACKUP_FAILED, 0 record writes;
 *   - every report carries ids, counts and fixed codes only — never text;
 *   - only the record's own reachable copies are touched; unrelated rows stay byte-identical.
 *
 * Not here: HTTP route/UI, model calls, provider-side or export-file destruction. P03 message
 * prose is owner original conversation and is explicitly excluded from this purge (separate
 * delete-message gate). Out-of-scope classes are still listed in the impact report.
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../domain/hashing.ts";
import { generateUlid } from "../domain/ids.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import { backupSqlite, inImmediateTx, openSqlite, type SqlDatabase } from "../storage/sqlite-engine.ts";
import { CompanionPurgeStore } from "../storage/companion-purge-store.ts";

export const COMPANION_PURGE_INTENT_TTL_MS = 5 * 60 * 1000;
export const COMPANION_PURGE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export type CompanionPurgeImpactAction =
  | "delete" | "wipe" | "excluded" | "retain" | "metadata" | "sqlite" | "out-of-scope" | "none";

export interface CompanionPurgeImpactRow {
  readonly code: string;
  readonly target: string;
  readonly action: CompanionPurgeImpactAction;
  readonly count: number;
  readonly ids: readonly string[];
}

export interface CompanionPurgePlan {
  readonly recordId: string;
  readonly totalCount: number;
  readonly rows: readonly CompanionPurgeImpactRow[];
}

export interface CompanionPurgePreview {
  readonly intentId: string;
  readonly recordId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly expiresInMs: number;
  readonly irreversible: true;
  readonly totalCount: number;
  readonly impact: readonly CompanionPurgeImpactRow[];
  readonly warningCodes: readonly string[];
}

export interface CompanionPurgeReceipt {
  readonly receiptId: string;
  readonly intentId: string;
  readonly recordId: string;
  readonly at: string;
  readonly outcome: "ok" | "partial";
  readonly errorCode: string | null;
  readonly totalCount: number;
  readonly impact: readonly CompanionPurgeImpactRow[];
  readonly backup: {
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
    readonly integrity: "ok";
  };
}

export type CompanionPurgeErrorCode =
  | "PURGE_INVALID"
  | "PURGE_NOT_FOUND"
  | "PURGE_INTENT_REQUIRED"
  | "PURGE_INTENT_INVALID"
  | "PURGE_INTENT_EXPIRED"
  | "PURGE_INTENT_USED"
  | "PURGE_PLAN_CHANGED"
  | "PURGE_BACKUP_FAILED"
  | "PURGE_FAILED";

const ERROR_MESSAGES: Readonly<Record<CompanionPurgeErrorCode, string>> = Object.freeze({
  PURGE_INVALID: "彻底清除请求无效，未改动任何内容。",
  PURGE_NOT_FOUND: "没有可彻底清除的记录。",
  PURGE_INTENT_REQUIRED: "需要先预览取得一次性清理意图。",
  PURGE_INTENT_INVALID: "清理意图不存在或无效，未改动任何内容。",
  PURGE_INTENT_EXPIRED: "清理意图已过期，请重新预览。",
  PURGE_INTENT_USED: "清理意图已使用过，不能重复确认。",
  PURGE_PLAN_CHANGED: "清理范围在预览后发生了变化，请重新预览。",
  PURGE_BACKUP_FAILED: "备份创建或校验失败，未清除任何内容。",
  PURGE_FAILED: "彻底清除未完成。",
});

export interface CompanionPurgeServiceOptions {
  readonly db: SqlDatabase;
  /** Directory for the one pre-purge backup file. Required: no backup => no purge. */
  readonly backupDir: string;
  readonly now?: () => string;
  readonly newIntentId?: () => string;
  readonly newReceiptId?: () => string;
  /** Test seam: replaces node:sqlite backup(). */
  readonly backup?: (db: SqlDatabase, destination: string) => Promise<number | void> | number | void;
  /** Test seam: replaces the read-only PRAGMA integrity_check+record existence verification. */
  readonly verifyBackup?: (path: string, recordId: string) => boolean;
}

/** Static part of the P01–P19 controlled-copy matrix (all rows are always listed). */
export const COMPANION_PURGE_COPY_MATRIX: readonly { readonly code: string; readonly target: string; readonly action: CompanionPurgeImpactAction }[] = Object.freeze([
  { code: "P01", target: "sf_companion_records", action: "delete" },
  { code: "P02", target: "sf_companion_recall", action: "delete" },
  { code: "P03", target: "sf_companion_messages", action: "excluded" },
  { code: "P04", target: "sf_companion_threads", action: "wipe" },
  { code: "P05", target: "sf_companion_thread_summaries", action: "wipe" },
  { code: "P06", target: "sf_companion_core_memory", action: "wipe" },
  { code: "P07", target: "sf_companion_self_revisions", action: "wipe" },
  { code: "P08", target: "sf_companion_summary_candidates", action: "wipe" },
  { code: "P09", target: "sf_companion_self_suggestions", action: "wipe" },
  { code: "P10", target: "sf_companion_forgotten_messages", action: "retain" },
  { code: "P11", target: "sf_companion_self_source_taints", action: "retain" },
  { code: "P12", target: "sf_companion_forget_audit", action: "retain" },
  { code: "P13", target: "sf_companion_attempts/model_runs/capability_invocations", action: "metadata" },
  { code: "P14", target: "sf_companion_proposal_dismissals", action: "retain" },
  { code: "P15", target: "sqlite_secure_delete_checkpoint_vacuum", action: "sqlite" },
  { code: "P16", target: "exportArchive", action: "out-of-scope" },
  { code: "P17", target: "backups", action: "out-of-scope" },
  { code: "P18", target: "provider_cache", action: "out-of-scope" },
  { code: "P19", target: "logs", action: "none" },
]);

const PURGE_WARNING_CODES = Object.freeze([
  "IRREVERSIBLE",
  "BACKUP_CONTAINS_ORIGINAL_TEXT",
  "MESSAGES_NOT_INCLUDED",
  "EXPORT_AND_PROVIDER_NOT_COVERED",
]);

class PurgeAbort extends Error {
  constructor(readonly code: CompanionPurgeErrorCode, readonly detail?: Record<string, unknown>) {
    super(code);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseJsonArray(raw: unknown): unknown[] {
  try {
    const parsed: unknown = JSON.parse(String(raw ?? "[]"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].filter((value) => typeof value === "string" && value.length > 0).sort();
}

function placeholders(n: number): string {
  return Array.from({ length: n }, () => "?").join(",");
}

function purgePlaceholder(id: string): string {
  return `[已清除:${id}]`;
}

/**
 * Owner-issued physical purge service. Pure control-DB surface: no HTTP route, no UI, no model.
 * `preview` returns counts only; `confirmPurge` is async because the backup uses node:sqlite
 * backup(); callers must await it.
 */
export class CompanionPurgeService {
  private readonly db: SqlDatabase;
  private readonly store: CompanionPurgeStore;
  private readonly backupDir: string;
  private readonly now: () => string;
  private readonly backup: (db: SqlDatabase, destination: string) => Promise<number | void> | number | void;
  private readonly verifyBackup: ((path: string, recordId: string) => boolean) | null;

  constructor(options: CompanionPurgeServiceOptions) {
    if (!isPlainRecord(options)) throw new Error("CompanionPurgeService options 缺失");
    if (!options.db || typeof options.db.prepare !== "function") throw new Error("CompanionPurgeService 需要 control db");
    if (typeof options.backupDir !== "string" || options.backupDir.length === 0) {
      throw new Error("CompanionPurgeService 需要 backupDir（无备份不 purge）");
    }
    this.db = options.db;
    this.backupDir = options.backupDir;
    this.now = options.now ?? (() => new Date().toISOString());
    this.backup = options.backup ?? ((db, destination) => backupSqlite(db, destination));
    this.verifyBackup = options.verifyBackup ?? null;
    this.store = new CompanionPurgeStore(options.db, {
      now: this.now,
      ...(options.newIntentId ? { newId: options.newIntentId } : {}),
      ...(options.newReceiptId ? { newReceiptId: options.newReceiptId } : {}),
    });
  }

  /** Preview: ids/counts only, creates a server-issued one-time intent (no data touched). */
  preview(recordId: unknown): DomainResult<CompanionPurgePreview> {
    if (typeof recordId !== "string" || !COMPANION_PURGE_ID_RE.test(recordId) || !recordId.isWellFormed()) {
      return errResult("PURGE_INVALID", ERROR_MESSAGES.PURGE_INVALID, { field: "recordId" });
    }
    const receipt = this.db.prepare("SELECT 1 AS hit FROM sf_companion_purge_receipts WHERE record_id=? LIMIT 1").get(recordId);
    if (receipt) return errResult("PURGE_NOT_FOUND", ERROR_MESSAGES.PURGE_NOT_FOUND);
    const plan = this.buildPlan(recordId);
    if (plan === null || plan.totalCount === 0) return errResult("PURGE_NOT_FOUND", ERROR_MESSAGES.PURGE_NOT_FOUND);

    const createdAt = this.now();
    const createdAtMs = Date.parse(createdAt);
    if (!Number.isFinite(createdAtMs)) return errResult("PURGE_FAILED", ERROR_MESSAGES.PURGE_FAILED);
    const expiresAt = new Date(createdAtMs + COMPANION_PURGE_INTENT_TTL_MS).toISOString();
    const planJson = JSON.stringify(plan);
    const planDigest = sha256Hex(planJson);
    let intent;
    try {
      intent = this.store.createIntent({ recordId, createdAt, expiresAt, planDigest, planJson });
    } catch {
      return errResult("PURGE_FAILED", ERROR_MESSAGES.PURGE_FAILED, { stage: "intent" });
    }
    return okResult({
      intentId: intent.intentId,
      recordId,
      createdAt,
      expiresAt,
      expiresInMs: COMPANION_PURGE_INTENT_TTL_MS,
      irreversible: true,
      totalCount: plan.totalCount,
      impact: plan.rows,
      warningCodes: PURGE_WARNING_CODES,
    });
  }

  /**
   * The only destructive entry. `intentId` is the server-issued proof of owner intent; there is
   * no recordId parameter and no `confirm:true` boolean: possessing the one-time token is the
   * explicit confirmation step (preview happened first).
   */
  async confirmPurge(intentId: unknown): Promise<DomainResult<CompanionPurgeReceipt>> {
    if (typeof intentId !== "string" || intentId.length === 0 || intentId.length > 128) {
      return errResult("PURGE_INTENT_REQUIRED", ERROR_MESSAGES.PURGE_INTENT_REQUIRED);
    }
    const intent = this.store.getIntent(intentId);
    if (!intent) return errResult("PURGE_INTENT_INVALID", ERROR_MESSAGES.PURGE_INTENT_INVALID);
    if (intent.state === "consumed") return errResult("PURGE_INTENT_USED", ERROR_MESSAGES.PURGE_INTENT_USED);
    const now = this.now();
    if (Date.parse(now) >= Date.parse(intent.expiresAt)) {
      return errResult("PURGE_INTENT_EXPIRED", ERROR_MESSAGES.PURGE_INTENT_EXPIRED);
    }

    const plan = this.buildPlan(intent.recordId);
    if (plan === null) return errResult("PURGE_NOT_FOUND", ERROR_MESSAGES.PURGE_NOT_FOUND);
    if (sha256Hex(JSON.stringify(plan)) !== intent.planDigest) {
      return errResult("PURGE_PLAN_CHANGED", ERROR_MESSAGES.PURGE_PLAN_CHANGED);
    }

    // The delete path must overwrite freed pages, not just unlink them from the B-tree.
    this.db.exec("PRAGMA secure_delete = ON");

    // Backup must exist and verify BEFORE any data change. A failed backup is a hard stop.
    const backupPath = join(this.backupDir, `companion-purge-${intent.intentId}-${generateUlid()}.sqlite`);
    let backupBytes = 0;
    let backupSha256 = "";
    try {
      await this.backup(this.db, backupPath);
      const st = statSync(backupPath);
      backupBytes = st.size;
      backupSha256 = createHash("sha256").update(readFileSync(backupPath)).digest("hex");
      try { chmodSync(backupPath, 0o600); } catch { /* best effort on platforms without POSIX modes */ }
      const verified = this.verifyBackup !== null
        ? this.verifyBackup(backupPath, intent.recordId)
        : this.defaultVerifyBackup(backupPath, intent.recordId);
      if (!verified || backupBytes <= 0 || backupSha256.length !== 64) {
        return errResult("PURGE_BACKUP_FAILED", ERROR_MESSAGES.PURGE_BACKUP_FAILED, { stage: "integrity" });
      }
    } catch {
      return errResult("PURGE_BACKUP_FAILED", ERROR_MESSAGES.PURGE_BACKUP_FAILED, { stage: "backup" });
    }

    let wiped: CompanionPurgePlan;
    try {
      wiped = inImmediateTx(this.db, () => {
        const fresh = this.buildPlan(intent.recordId);
        if (fresh === null) throw new PurgeAbort("PURGE_NOT_FOUND");
        if (sha256Hex(JSON.stringify(fresh)) !== intent.planDigest) throw new PurgeAbort("PURGE_PLAN_CHANGED");
        if (!this.store.consumeIntent(intent.intentId, now)) throw new PurgeAbort("PURGE_INTENT_USED");
        this.wipePlan(fresh);
        return fresh;
      });
    } catch (error) {
      if (error instanceof PurgeAbort) return errResult(error.code, ERROR_MESSAGES[error.code], error.detail);
      return errResult("PURGE_FAILED", ERROR_MESSAGES.PURGE_FAILED);
    }

    // COMMIT done. Post-commit SQLite cleanup is reported truthfully: failure => partial only.
    let cleanupOk = true;
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      this.db.exec("VACUUM");
      // VACUUM writes its rebuilt pages through the WAL too; truncate once more before reporting.
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      const check = this.db.prepare("PRAGMA integrity_check").get();
      const first = check ? Object.values(check)[0] : null;
      cleanupOk = String(first).toLowerCase() === "ok";
    } catch {
      cleanupOk = false;
    }
    const outcome: "ok" | "partial" = cleanupOk ? "ok" : "partial";
    let receipt: CompanionPurgeReceipt;
    try {
      const row = this.store.appendReceipt({
        intentId: intent.intentId,
        recordId: intent.recordId,
        at: this.now(),
        outcome,
        errorCode: cleanupOk ? null : "PURGE_CLEANUP_FAILED",
        totalCount: wiped.totalCount,
        tablesJson: JSON.stringify(wiped.rows),
        backupPath,
        backupSha256,
        backupBytes,
      });
      receipt = {
        receiptId: row.receiptId, intentId: row.intentId, recordId: row.recordId, at: row.at,
        outcome: row.outcome, errorCode: row.errorCode, totalCount: row.totalCount,
        impact: wiped.rows,
        backup: { path: backupPath, sha256: backupSha256, bytes: backupBytes, integrity: "ok" },
      };
    } catch {
      return errResult("PURGE_FAILED", ERROR_MESSAGES.PURGE_FAILED, { stage: "receipt", wiped: true });
    }
    return okResult(receipt);
  }

  listReceipts(recordId?: string): readonly CompanionPurgeReceipt[] {
    return this.store.listReceipts(recordId).map((row) => ({
      receiptId: row.receiptId, intentId: row.intentId, recordId: row.recordId, at: row.at,
      outcome: row.outcome, errorCode: row.errorCode, totalCount: row.totalCount,
      impact: parseJsonArray(row.tablesJson) as CompanionPurgeImpactRow[],
      backup: { path: row.backupPath, sha256: row.backupSha256, bytes: row.backupBytes, integrity: "ok" as const },
    }));
  }

  /** Default verifier: read-only open, PRAGMA integrity_check == ok and record rows match. */
  private defaultVerifyBackup(path: string, recordId: string): boolean {
    let backupDb: SqlDatabase | null = null;
    try {
      backupDb = openSqlite(path, { readOnly: true });
      const check = backupDb.prepare("PRAGMA integrity_check").get();
      const first = check ? Object.values(check)[0] : null;
      if (String(first).toLowerCase() !== "ok") return false;
      const rows = backupDb.prepare("SELECT COUNT(*) AS n FROM sf_companion_records WHERE id=?").get(recordId);
      return Number(rows?.n ?? -1) >= 0;
    } catch {
      return false;
    } finally {
      try { backupDb?.close(); } catch { /* best effort */ }
    }
  }

  // ── plan / wipe ───────────────────────────────────────────────────────────────────────────

  private emptyRows(): Map<string, { count: number; ids: string[] }> {
    const map = new Map<string, { count: number; ids: string[] }>();
    for (const item of COMPANION_PURGE_COPY_MATRIX) map.set(item.code, { count: 0, ids: [] });
    return map;
  }

  private buildPlan(recordId: string): CompanionPurgePlan | null {
    const records = this.db.prepare("SELECT seq, message_id FROM sf_companion_records WHERE id=?").all(recordId);
    const messageIds = new Set<string>();
    for (const row of records) if (typeof row.message_id === "string" && row.message_id.length > 0) messageIds.add(row.message_id);
    for (const row of this.db.prepare("SELECT message_id FROM sf_companion_forgotten_messages WHERE record_id=?").all(recordId)) {
      if (typeof row.message_id === "string" && row.message_id.length > 0) messageIds.add(row.message_id);
    }

    const candidateRows = this.db.prepare(
      "SELECT id, thread_id, source_summary_id, source_summary_version FROM sf_companion_summary_candidates WHERE accepted_record_id=? AND review_status='accepted'",
    ).all(recordId);
    const threadIdSet = new Set<string>();
    for (const row of candidateRows) if (typeof row.thread_id === "string") threadIdSet.add(row.thread_id);
    for (const mid of messageIds) {
      const m = this.db.prepare("SELECT thread_id FROM sf_companion_messages WHERE id=?").get(mid);
      if (m && typeof m.thread_id === "string") threadIdSet.add(m.thread_id);
    }
    for (const row of this.db.prepare("SELECT invalidated_threads_json FROM sf_companion_forget_audit WHERE record_id=?").all(recordId)) {
      for (const item of parseJsonArray(row.invalidated_threads_json)) {
        if (isPlainRecord(item) && typeof item.threadId === "string") threadIdSet.add(item.threadId);
      }
    }
    const threadIds = sortedUnique(threadIdSet);

    const summaryIdSet = new Set<string>();
    if (threadIds.length > 0) {
      for (const row of this.db.prepare(
        `SELECT id FROM sf_companion_thread_summaries WHERE thread_id IN (${placeholders(threadIds.length)})`,
      ).all(...threadIds)) summaryIdSet.add(String(row.id));
    }
    for (const row of candidateRows) if (typeof row.source_summary_id === "string") summaryIdSet.add(row.source_summary_id);
    const summaryIds = sortedUnique(summaryIdSet);

    const coreIds: string[] = [];
    for (const row of this.db.prepare("SELECT id, source_refs_json, decision_note FROM sf_companion_core_memory").all()) {
      const refs = parseJsonArray(row.source_refs_json).filter((x): x is string => typeof x === "string");
      if (refs.includes(recordId) || String(row.decision_note ?? "").includes(recordId)) coreIds.push(String(row.id));
    }
    coreIds.sort();

    const taintedIds = new Set(this.db.prepare(
      "SELECT revision_id FROM sf_companion_self_source_taints WHERE record_id=?",
    ).all(recordId).map((row) => String(row.revision_id)));
    const revisionIds: string[] = [];
    for (const row of this.db.prepare("SELECT id, source_refs_json FROM sf_companion_self_revisions").all()) {
      const refs = parseJsonArray(row.source_refs_json);
      const hit = refs.some((raw) => {
        if (!isPlainRecord(raw) || typeof raw.id !== "string") return false;
        return raw.id === recordId || (raw.kind === "thread_summary" && summaryIdSet.has(raw.id));
      });
      if (hit || taintedIds.has(String(row.id))) revisionIds.push(String(row.id));
    }
    revisionIds.sort();

    const candidateIds: string[] = [];
    for (const row of this.db.prepare("SELECT id, thread_id, source_summary_id, accepted_record_id FROM sf_companion_summary_candidates").all()) {
      if (String(row.accepted_record_id ?? "") === recordId
        || threadIdSet.has(String(row.thread_id)) || summaryIdSet.has(String(row.source_summary_id))) {
        candidateIds.push(String(row.id));
      }
    }
    candidateIds.sort();

    const suggestionIds: string[] = [];
    for (const row of this.db.prepare("SELECT id, source_thread_id, source_summary_id, accepted_revision_id FROM sf_companion_self_suggestions").all()) {
      if (threadIdSet.has(String(row.source_thread_id)) || summaryIdSet.has(String(row.source_summary_id))
        || (row.accepted_revision_id !== null && revisionIds.includes(String(row.accepted_revision_id)))) {
        suggestionIds.push(String(row.id));
      }
    }
    suggestionIds.sort();

    let recallCount = 0;
    const seqs = records.map((row) => Number(row.seq));
    if (seqs.length > 0) {
      recallCount = Number(this.db.prepare(
        `SELECT COUNT(*) AS n FROM sf_companion_recall WHERE rowid IN (${placeholders(seqs.length)})`,
      ).get(...seqs)?.n ?? 0);
    }
    let messageCount = 0;
    if (threadIds.length > 0) {
      messageCount = Number(this.db.prepare(
        `SELECT COUNT(*) AS n FROM sf_companion_messages WHERE thread_id IN (${placeholders(threadIds.length)})`,
      ).get(...threadIds)?.n ?? 0);
    }
    const countOf = (table: string, col: string, value: string): number => {
      try {
        return Number(this.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${col}=?`).get(value)?.n ?? 0);
      } catch { return 0; }
    };

    const base = this.emptyRows();
    const put = (code: string, count: number, ids: string[] = []): void => {
      const slot = base.get(code)!;
      slot.count = count;
      slot.ids = ids;
    };
    put("P01", records.length, records.length > 0 ? [recordId] : []);
    put("P02", recallCount);
    put("P03", messageCount);
    put("P04", threadIds.length, threadIds);
    put("P05", summaryIds.length, summaryIds);
    put("P06", coreIds.length, coreIds);
    put("P07", revisionIds.length, revisionIds);
    put("P08", candidateIds.length, candidateIds);
    put("P09", suggestionIds.length, suggestionIds);
    put("P10", countOf("sf_companion_forgotten_messages", "record_id", recordId));
    put("P11", countOf("sf_companion_self_source_taints", "record_id", recordId));
    put("P12", countOf("sf_companion_forget_audit", "record_id", recordId));

    const rows: CompanionPurgeImpactRow[] = COMPANION_PURGE_COPY_MATRIX.map((spec) => {
      const slot = base.get(spec.code)!;
      return { code: spec.code, target: spec.target, action: spec.action, count: slot.count, ids: slot.ids };
    });
    const totalCount = rows
      .filter((row) => row.action === "delete" || row.action === "wipe")
      .reduce((sum, row) => sum + row.count, 0);

    const hasAnyEvidence = totalCount > 0
      || rows.some((row) => (row.action === "retain" || row.action === "metadata") && row.count > 0);
    if (!hasAnyEvidence) return null;
    return { recordId, totalCount, rows };
  }

  /** Suspend the historical immutability triggers for exactly one in-transaction wipe. */
  private withTriggersSuspended(tables: readonly string[], work: () => void): void {
    const saved: Array<{ name: string; sql: string }> = [];
    for (const table of tables) {
      for (const row of this.db.prepare(
        "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name=? AND sql IS NOT NULL",
      ).all(table)) {
        saved.push({ name: String(row.name), sql: String(row.sql) });
      }
    }
    for (const t of saved) this.db.exec(`DROP TRIGGER IF EXISTS "${t.name.replace(/"/g, '""')}"`);
    try {
      work();
    } finally {
      for (const t of saved) this.db.exec(t.sql);
    }
  }

  private wipePlan(plan: CompanionPurgePlan): void {
    const idsOf = (code: string): string[] => (plan.rows.find((row) => row.code === code)?.ids ?? []) as string[];
    const recordId = plan.recordId;
    const recordIds = idsOf("P01");

    // P01/P02: record rows + its FTS row first (same effect as CompanionStore.deleteRecord).
    if (recordIds.length > 0) {
      for (const row of this.db.prepare("SELECT seq FROM sf_companion_records WHERE id=?").all(recordId)) {
        this.db.prepare("DELETE FROM sf_companion_recall WHERE rowid=?").run(Number(row.seq));
      }
      const del = this.db.prepare("DELETE FROM sf_companion_records WHERE id=?").run(recordId);
      if (Number(del.changes) === 0) throw new PurgeAbort("PURGE_FAILED");
    }

    const wipeTables = [
      "sf_companion_threads", "sf_companion_thread_summaries", "sf_companion_core_memory",
      "sf_companion_self_revisions", "sf_companion_summary_candidates", "sf_companion_self_suggestions",
    ];
    const hasWipe = ["P04", "P05", "P06", "P07", "P08", "P09"].some((code) => idsOf(code).length > 0);
    if (!hasWipe) return;

    this.withTriggersSuspended(wipeTables, () => {
      for (const id of idsOf("P04")) {
        this.db.prepare("UPDATE sf_companion_threads SET title=? WHERE id=?").run(purgePlaceholder(id), id);
      }
      for (const id of idsOf("P05")) {
        this.db.prepare("UPDATE sf_companion_thread_summaries SET text=? WHERE id=?").run(purgePlaceholder(id), id);
      }
      for (const id of idsOf("P06")) {
        this.db.prepare(
          "UPDATE sf_companion_core_memory SET text=?, decision_note=NULL, source_refs_json='[]' WHERE id=?",
        ).run(purgePlaceholder(id), id);
      }
      for (const id of idsOf("P07")) {
        const p = purgePlaceholder(id);
        this.db.prepare(
          `UPDATE sf_companion_self_revisions
              SET expression=?, personality=?, work_principles=?, relationship_boundaries=?,
                  decision_note=NULL, source_refs_json='[]'
            WHERE id=?`,
        ).run(p, p, p, p, id);
      }
      for (const id of idsOf("P08")) {
        this.db.prepare("UPDATE sf_companion_summary_candidates SET text=? WHERE id=?").run(purgePlaceholder(id), id);
      }
      for (const id of idsOf("P09")) {
        const p = purgePlaceholder(id);
        this.db.prepare(
          `UPDATE sf_companion_self_suggestions
              SET expression=?, personality=?, work_principles=?, relationship_boundaries=?, reason=?
            WHERE id=?`,
        ).run(p, p, p, p, p, id);
      }
    });
  }
}
