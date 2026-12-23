/**
 * Companion physical-purge ledger store (control database, migration 0044 / v59).
 *
 * Two small structural ledgers only:
 *   - sf_companion_purge_intents: a server-issued, record-bound, one-time, short-TTL confirmation
 *     token (the explicit owner intent is having called preview and then confirm with this id);
 *   - sf_companion_purge_receipts: append-only outcome rows with ids / counts / fixed codes only.
 *
 * Neither table stores prose: no record text, summary text, note, message or stack. There is
 * no foreign key to sf_companion_records (the record is gone after a purge).
 */
import { generateUlid, nowIso } from "../domain/ids.ts";
import { ensureMigrations } from "./migrator.ts";
import type { SqlDatabase } from "./sqlite-engine.ts";
import { registerStoreDatabase } from "./store-database.ts";

export const COMPANION_PURGE_INTENT_ID_PREFIX = "cpi_";
export const COMPANION_PURGE_RECEIPT_ID_PREFIX = "cpr_";

export interface CompanionPurgeIntentRecord {
  readonly intentId: string;
  readonly recordId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly state: "open" | "consumed";
  readonly consumedAt: string | null;
  readonly planDigest: string;
  readonly planJson: string;
}

export interface CompanionPurgeReceiptRecord {
  readonly seq: number;
  readonly receiptId: string;
  readonly intentId: string;
  readonly recordId: string;
  readonly at: string;
  readonly outcome: "ok" | "partial";
  readonly errorCode: string | null;
  readonly totalCount: number;
  readonly tablesJson: string;
  readonly backupPath: string;
  readonly backupSha256: string;
  readonly backupBytes: number;
}

export interface CompanionPurgeStoreOptions {
  readonly now?: () => string;
  readonly newId?: () => string;
  readonly newReceiptId?: () => string;
}

function asIntent(row: Record<string, unknown>): CompanionPurgeIntentRecord {
  return {
    intentId: String(row.intent_id),
    recordId: String(row.record_id),
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
    state: String(row.state) === "consumed" ? "consumed" : "open",
    consumedAt: row.consumed_at === null || row.consumed_at === undefined ? null : String(row.consumed_at),
    planDigest: String(row.plan_digest),
    planJson: String(row.plan_json),
  };
}

function asReceipt(row: Record<string, unknown>): CompanionPurgeReceiptRecord {
  return {
    seq: Number(row.seq),
    receiptId: String(row.receipt_id),
    intentId: String(row.intent_id),
    recordId: String(row.record_id),
    at: String(row.at),
    outcome: String(row.outcome) === "partial" ? "partial" : "ok",
    errorCode: row.error_code === null || row.error_code === undefined ? null : String(row.error_code),
    totalCount: Number(row.total_count),
    tablesJson: String(row.tables_json),
    backupPath: String(row.backup_path),
    backupSha256: String(row.backup_sha256),
    backupBytes: Number(row.backup_bytes),
  };
}

export class CompanionPurgeStore {
  private readonly db: SqlDatabase;
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly newReceiptId: () => string;

  constructor(db: SqlDatabase, options: CompanionPurgeStoreOptions = {}) {
    this.db = db;
    this.now = options.now ?? (() => nowIso());
    this.newId = options.newId ?? (() => `${COMPANION_PURGE_INTENT_ID_PREFIX}${generateUlid()}`);
    this.newReceiptId = options.newReceiptId
      ?? (() => `${COMPANION_PURGE_RECEIPT_ID_PREFIX}${generateUlid()}`);
    ensureMigrations(db, "control");
    registerStoreDatabase(this, db);
  }

  createIntent(input: {
    readonly recordId: string;
    readonly createdAt: string;
    readonly expiresAt: string;
    readonly planDigest: string;
    readonly planJson: string;
  }): CompanionPurgeIntentRecord {
    const intentId = this.newId();
    this.db.prepare(
      `INSERT INTO sf_companion_purge_intents
         (intent_id, record_id, created_at, expires_at, state, consumed_at, plan_digest, plan_json)
       VALUES (?,?,?,?, 'open', NULL, ?, ?)`,
    ).run(intentId, input.recordId, input.createdAt, input.expiresAt, input.planDigest, input.planJson);
    const row = this.db.prepare("SELECT * FROM sf_companion_purge_intents WHERE intent_id=?").get(intentId);
    if (!row) throw new Error("purge intent not found after insert");
    return asIntent(row);
  }

  getIntent(intentId: string): CompanionPurgeIntentRecord | null {
    if (typeof intentId !== "string" || intentId.length === 0) return null;
    const row = this.db.prepare("SELECT * FROM sf_companion_purge_intents WHERE intent_id=?").get(intentId);
    return row ? asIntent(row) : null;
  }

  /** Single use, expiry-checked. Returns true only for the one caller that consumed it. */
  consumeIntent(intentId: string, at: string): boolean {
    const result = this.db.prepare(
      `UPDATE sf_companion_purge_intents SET state='consumed', consumed_at=?
        WHERE intent_id=? AND state='open' AND consumed_at IS NULL
          AND julianday(expires_at) > julianday(?)`,
    ).run(at, intentId, at);
    return Number(result.changes) === 1;
  }

  appendReceipt(input: {
    readonly intentId: string;
    readonly recordId: string;
    readonly at: string;
    readonly outcome: "ok" | "partial";
    readonly errorCode?: string | null;
    readonly totalCount: number;
    readonly tablesJson: string;
    readonly backupPath: string;
    readonly backupSha256: string;
    readonly backupBytes: number;
  }): CompanionPurgeReceiptRecord {
    const receiptId = this.newReceiptId();
    this.db.prepare(
      `INSERT INTO sf_companion_purge_receipts
         (receipt_id, intent_id, record_id, at, outcome, error_code, total_count, tables_json,
          backup_path, backup_sha256, backup_bytes)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      receiptId, input.intentId, input.recordId, input.at, input.outcome, input.errorCode ?? null,
      input.totalCount, input.tablesJson, input.backupPath, input.backupSha256, input.backupBytes,
    );
    const row = this.db.prepare("SELECT * FROM sf_companion_purge_receipts WHERE receipt_id=?").get(receiptId);
    if (!row) throw new Error("purge receipt not found after insert");
    return asReceipt(row);
  }

  listReceipts(recordId?: string): CompanionPurgeReceiptRecord[] {
    const rows = recordId === undefined
      ? this.db.prepare("SELECT * FROM sf_companion_purge_receipts ORDER BY seq ASC").all()
      : this.db.prepare("SELECT * FROM sf_companion_purge_receipts WHERE record_id=? ORDER BY seq ASC").all(recordId);
    return rows.map(asReceipt);
  }
}
