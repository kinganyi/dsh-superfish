/**
 * SqliteStorage: concrete Layer 1 implementation of `domain/StoragePort`.
 * Manages the 3 physically separated SQLite databases (`control.sqlite`, `memory.sqlite`,
 * `corpus.sqlite`), exclusive `DirLock`, migration verification, and VersionedFileStore.
 */
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  canonicalJson,
  computeEventHash,
  EVENT_SCHEMA,
  GENESIS_HASH,
  redactSecrets,
  type StoredEventRow,
} from "../domain/events-hashchain.ts";
import { nextId, nowIso } from "../domain/ids.ts";
import type {
  AppendAuditParams,
  AppendEventParams,
  StoragePort,
} from "../domain/storage-port.ts";
import type { DbMigrationHealth, OverviewSummary } from "../domain/types.ts";
import { DirLock } from "./dir-lock.ts";
import { ensureMigrations, verifyMigrations } from "./migrator.ts";
import { inImmediateTx, openSqlite, type SqlDatabase } from "./sqlite-engine.ts";
import { VersionedFileStore } from "./versioned-file-store.ts";

export interface OpenStorageOptions {
  readonly dataDir: string;
  readonly lock?: boolean;
}

export class SqliteStorage implements StoragePort {
  readonly dataDir: string;
  readonly controlDb: SqlDatabase;
  readonly memoryDb: SqlDatabase;
  readonly corpusDb: SqlDatabase;
  readonly files: VersionedFileStore;
  private readonly dirLock: DirLock | null;
  private closed = false;

  private constructor(
    dataDir: string,
    controlDb: SqlDatabase,
    memoryDb: SqlDatabase,
    corpusDb: SqlDatabase,
    dirLock: DirLock | null,
  ) {
    this.dataDir = dataDir;
    this.controlDb = controlDb;
    this.memoryDb = memoryDb;
    this.corpusDb = corpusDb;
    this.files = new VersionedFileStore(dataDir);
    this.dirLock = dirLock;
  }

  static open(options: OpenStorageOptions): SqliteStorage {
    const dataDir = resolve(options.dataDir);
    mkdirSync(dataDir, { recursive: true });
    const dirLock = options.lock === false ? null : DirLock.acquire(dataDir);

    let controlDb: SqlDatabase | null = null;
    let memoryDb: SqlDatabase | null = null;
    let corpusDb: SqlDatabase | null = null;
    try {
      controlDb = openSqlite(join(dataDir, "control.sqlite"));
      ensureMigrations(controlDb, "control");

      memoryDb = openSqlite(join(dataDir, "memory.sqlite"));
      ensureMigrations(memoryDb, "memory");

      corpusDb = openSqlite(join(dataDir, "corpus.sqlite"));
      ensureMigrations(corpusDb, "corpus");

      return new SqliteStorage(dataDir, controlDb, memoryDb, corpusDb, dirLock);
    } catch (err) {
      try { controlDb?.close(); } catch { /* ignore */ }
      try { memoryDb?.close(); } catch { /* ignore */ }
      try { corpusDb?.close(); } catch { /* ignore */ }
      dirLock?.release();
      throw err;
    }
  }

  private count(db: SqlDatabase, sql: string, ...params: unknown[]): number {
    const row = db.prepare(sql).get(...params);
    return Number(row?.n ?? 0);
  }

  getMigrationHealth(): {
    readonly control: DbMigrationHealth;
    readonly memory: DbMigrationHealth;
    readonly corpus: DbMigrationHealth;
  } {
    return {
      control: verifyMigrations(this.controlDb, "control"),
      memory: verifyMigrations(this.memoryDb, "memory"),
      corpus: verifyMigrations(this.corpusDb, "corpus"),
    };
  }

  getOverviewCounts(): OverviewSummary {
    const editionRow = this.controlDb
      .prepare("SELECT value FROM sf_meta WHERE key = 'schema_edition'")
      .get();
    const flagshipRow = this.controlDb
      .prepare("SELECT bot_id, name FROM sf_bots WHERE is_flagship = 1 AND status = 'active' LIMIT 1")
      .get();

    const readyApprovals = this.count(
      this.controlDb,
      "SELECT count(*) AS n FROM sf_approvals WHERE ready_state = 'ready' AND status = 'pending'",
    );
    const readyAdmissions = this.count(
      this.memoryDb,
      "SELECT count(*) AS n FROM mem_admissions WHERE ready_state = 'ready' AND status = 'proposed'",
    );
    const brewingApprovals = this.count(
      this.controlDb,
      "SELECT count(*) AS n FROM sf_approvals WHERE ready_state = 'brewing' AND status = 'pending'",
    );
    const brewingAdmissions = this.count(
      this.memoryDb,
      "SELECT count(*) AS n FROM mem_admissions WHERE ready_state = 'brewing' AND status = 'proposed'",
    );

    return {
      schemaEdition: String(editionRow?.value ?? "v2.1-unified"),
      dataDir: this.dataDir,
      flagshipBot: flagshipRow
        ? { botId: String(flagshipRow.bot_id), name: String(flagshipRow.name) }
        : null,
      counts: {
        projects: this.count(this.controlDb, "SELECT count(*) AS n FROM sf_projects WHERE status <> 'archived'"),
        streams: this.count(this.controlDb, "SELECT count(*) AS n FROM sf_streams"),
        docs: this.count(this.controlDb, "SELECT count(*) AS n FROM sf_docs WHERE status = 'active'"),
        bots: this.count(this.controlDb, "SELECT count(*) AS n FROM sf_bots WHERE status <> 'retired'"),
        functions: this.count(this.controlDb, "SELECT count(*) AS n FROM sf_functions WHERE status <> 'retired'"),
        functionSteps: this.count(this.controlDb, "SELECT count(*) AS n FROM sf_function_steps"),
        functionCases: this.count(this.controlDb, "SELECT count(*) AS n FROM sf_function_cases WHERE status = 'active'"),
        sessions: this.count(this.controlDb, "SELECT count(*) AS n FROM sf_sessions"),
        activeSessions: this.count(
          this.controlDb,
          "SELECT count(*) AS n FROM sf_sessions WHERE status IN ('opening', 'active', 'idle')",
        ),
        events: this.count(this.controlDb, "SELECT count(*) AS n FROM sf_events"),
        audits: this.count(this.controlDb, "SELECT count(*) AS n FROM sf_audit"),
        memories: this.count(this.memoryDb, "SELECT count(*) AS n FROM mem_entries WHERE status = 'active'"),
        vaultDocs: this.count(this.memoryDb, "SELECT count(*) AS n FROM vault_doc"),
        vaultBrokenLinks: this.count(
          this.memoryDb,
          "SELECT count(*) AS n FROM vault_link WHERE resolution IN ('missing', 'ambiguous')",
        ),
        readyDecisions: readyApprovals + readyAdmissions,
        brewingDecisions: brewingApprovals + brewingAdmissions,
        executors: this.count(this.controlDb, "SELECT count(*) AS n FROM sf_executors WHERE enabled = 1"),
      },
    };
  }

  getMemoryHashVectors(): { readonly contentVector?: string; readonly bodyVector?: string } {
    const c = this.memoryDb.prepare("SELECT value FROM mem_meta WHERE key = 'content_hash_vector'").get();
    const b = this.memoryDb.prepare("SELECT value FROM mem_meta WHERE key = 'body_hash_vector'").get();
    return {
      contentVector: c ? String(c.value) : undefined,
      bodyVector: b ? String(b.value) : undefined,
    };
  }

  *iterateAllEvents(): Iterable<StoredEventRow> {
    const stmt = this.controlDb.prepare(
      `SELECT seq, event_id, ts, type, payload, cause_event_id, refs, schema, trace, prev_hash, hash, actor, subject
       FROM sf_events ORDER BY seq ASC`,
    );
    for (const row of stmt.iterate()) {
      yield {
        seq: Number(row.seq),
        event_id: String(row.event_id),
        ts: String(row.ts),
        type: String(row.type),
        payload: String(row.payload),
        cause_event_id: row.cause_event_id === null || row.cause_event_id === undefined ? null : String(row.cause_event_id),
        refs: String(row.refs),
        schema: String(row.schema),
        trace: String(row.trace),
        prev_hash: String(row.prev_hash),
        hash: String(row.hash),
        actor: String(row.actor),
        subject: String(row.subject),
      };
    }
  }

  hasEtlReceipt(): boolean {
    return existsSync(join(this.dataDir, "etl-receipt.json"));
  }

  appendEvent(params: AppendEventParams): { readonly seq: number; readonly eventId: string; readonly hash: string } {
    if (!params.refs || params.refs.length === 0) {
      throw new Error("appendEvent: refs must contain at least 1 reference");
    }
    return inImmediateTx(this.controlDb, () => {
      const last = this.controlDb
        .prepare("SELECT hash FROM sf_events ORDER BY seq DESC LIMIT 1")
        .get();
      const prevHash = last ? String(last.hash) : GENESIS_HASH;
      const eventId = nextId("event");
      const ts = nowIso();
      const sanitizedPayload = redactSecrets(params.payload);
      const traceObj = { trace_id: params.traceId };
      const hash = computeEventHash({
        event_id: eventId,
        ts,
        type: params.type,
        actor: params.actor,
        subject: params.subject,
        payload: sanitizedPayload,
        cause_event_id: params.causeEventId ?? null,
        refs: params.refs,
        schema: EVENT_SCHEMA,
        trace: traceObj,
        prev_hash: prevHash,
      });

      const res = this.controlDb
        .prepare(
          `INSERT INTO sf_events (event_id, ts, type, payload, cause_event_id, refs, schema, trace, prev_hash, hash, actor, subject)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          eventId,
          ts,
          params.type,
          canonicalJson(sanitizedPayload),
          params.causeEventId ?? null,
          canonicalJson(params.refs),
          EVENT_SCHEMA,
          canonicalJson(traceObj),
          prevHash,
          hash,
          canonicalJson(params.actor),
          canonicalJson(params.subject),
        );

      const seq = Number(res.lastInsertRowid);
      const refStmt = this.controlDb.prepare(
        "INSERT OR IGNORE INTO sf_event_refs (event_seq, ref_kind, ref_id) VALUES (?, ?, ?)",
      );
      for (const ref of params.refs) {
        refStmt.run(seq, ref.kind, ref.id);
      }
      return { seq, eventId, hash };
    });
  }

  appendAudit(params: AppendAuditParams): { readonly auditId: string } {
    const auditId = nextId("audit");
    this.controlDb
      .prepare(
        `INSERT INTO sf_audit (audit_id, ts, actor_kind, actor_id, action, target_kind, target_id, decision, reason, trace_id, event_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        auditId,
        nowIso(),
        params.actorKind,
        params.actorId,
        params.action,
        params.targetKind,
        params.targetId,
        params.decision,
        params.reason,
        params.traceId,
        params.eventId ?? null,
      );
    return { auditId };
  }

  getSetting(key: string): Record<string, unknown> | null {
    const row = this.controlDb
      .prepare("SELECT value_json FROM sf_settings_kv WHERE key = ?")
      .get(key);
    if (!row) return null;
    return JSON.parse(String(row.value_json)) as Record<string, unknown>;
  }

  setSetting(key: string, value: Record<string, unknown>, updatedBy: string): void {
    this.controlDb
      .prepare(
        `INSERT INTO sf_settings_kv (key, value_json, updated_at, updated_by)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
      )
      .run(key, JSON.stringify(value), nowIso(), updatedBy);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.controlDb.close(); } catch { /* ignore */ }
    try { this.memoryDb.close(); } catch { /* ignore */ }
    try { this.corpusDb.close(); } catch { /* ignore */ }
    this.dirLock?.release();
  }
}
