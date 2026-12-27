/**
 * SqliteStorage: concrete Layer 1 implementation of `domain/StoragePort`.
 * Manages the 3 physically separated SQLite databases (`control.sqlite`, `memory.sqlite`,
 * `corpus.sqlite`), exclusive `DirLock`, migration verification, and VersionedFileStore.
 */
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { formatCorpusPointer } from "../domain/corpus-v3.ts";
import {
  canonicalJson,
  computeEventHash,
  EVENT_SCHEMA,
  GENESIS_HASH,
  type StoredEventRow,
} from "../domain/events-hashchain.ts";
import { redactSecrets } from "../domain/governance-kernel.ts";
import { nextId, nowIso } from "../domain/ids.ts";
import type { ProjectDetailView } from "../domain/projects.ts";
import type { FederatedSearchHit } from "../domain/search-provenance.ts";
import type { ManagedStorageKind } from "../domain/storage-location.ts";
import type {
  AppendAuditParams,
  AppendEventParams,
  CorpusCascadeSearchPortParams,
  CorpusSegmentWithContextView,
  RunOnlineBackupPortOptions,
  StorageGenerations,
  StoragePort,
  TieredBackupManifestPortView,
} from "../domain/storage-port.ts";
import type { DbMigrationHealth, OverviewSummary } from "../domain/types.ts";
import { CorpusV3Store } from "./corpus-v3-store.ts";
import { DirLock } from "./dir-lock.ts";
import { M1GovernanceStore } from "./m1-governance-store.ts";
import { M1PatrolStore } from "./m1-patrol-store.ts";
import { M1KrStore } from "./m1-kr-store.ts";
import { M1ProjectsStore } from "./m1-projects-store.ts";
import { M2BotsFunctionsStore } from "./m2-bots-functions-store.ts";
import { M3MemoryVaultStore } from "./m3-memory-vault-store.ts";
import { M4DecisionEvolutionStore } from "./m4-decision-evolution-store.ts";
import { M5AttentionStore } from "./m5-attention-store.ts";
import { M5CorpusGovernanceStore } from "./m5-corpus-governance-store.ts";
import { M5ExecutorsPolicyStore } from "./m5-executors-policy-store.ts";
import { M5RuntimeStationStore } from "./m5-runtime-station-store.ts";
import {
  runMemoryAccessRetention,
  type MemoryAccessRetentionOptions,
  type MemoryAccessRetentionResult,
} from "./memory-access-retention.ts";
import { ensureMigrations, hasPendingMigrations, verifyMigrations } from "./migrator.ts";
import {
  inImmediateTx,
  openSqlite,
  optimizeBeforeClose,
  registerSqliteDbAlias,
  wrapMutationTrackingDatabase,
  type SqlDatabase,
} from "./sqlite-engine.ts";
import { parseJsonSafe } from "./store-helpers.ts";
import { ToolCarrierStore } from "./tool-carrier-store.ts";
import {
  loadStorageLocations,
  StorageLocationManager,
} from "./storage-location-manager.ts";
import {
  normalizePathForCompare,
  VersionedFileStore,
} from "./versioned-file-store.ts";

export interface OpenStorageOptions {
  readonly dataDir: string;
  readonly lock?: boolean;
  /**
   * Wave2 Y-01: bounded rolling retention for `mem_access` telemetry. Defaults to the safe
   * policy (30 days, 250k hard row cap, 4 batches on boot). Pass `false` to disable automatic
   * maintenance, or an options object to tune it. Explicit `storage.runMemoryAccessRetention()`
   * calls remain available either way.
   */
  readonly memoryAccessRetention?: false | MemoryAccessRetentionOptions;
}

export interface CorpusRelocationExternalHooks {
  readonly onQuiesce?: () => Promise<void> | void;
  readonly onResume?: (newCorpusRoot: string) => Promise<void> | void;
}

export type { StorageGenerations };
export type {
  MemoryAccessRetentionOptions,
  MemoryAccessRetentionResult,
  MemoryAccessVacuumMode,
} from "./memory-access-retention.ts";

function openAndMigrateCorpusReadOnly(
  corpusRoot: string,
  dataDir: string,
): { readonly db: SqlDatabase; readonly missingOnBoot: boolean } {
  const corpusPath = join(corpusRoot, "corpus.sqlite");
  const isRelocated = normalizePathForCompare(corpusRoot) !== normalizePathForCompare(dataDir);

  if (existsSync(corpusPath)) {
    const probe = openSqlite(corpusPath, { readOnly: true, profile: "corpus_ro" });
    let needsMigrate = false;
    try {
      needsMigrate = hasPendingMigrations(probe, "corpus");
    } catch {
      needsMigrate = true;
    }
    if (!needsMigrate) {
      return { db: probe, missingOnBoot: false };
    }
    probe.close();
    const rw = openSqlite(corpusPath, { profile: "corpus_rw" });
    try {
      ensureMigrations(rw, "corpus");
    } finally {
      rw.close();
    }
    return { db: openSqlite(corpusPath, { readOnly: true, profile: "corpus_ro" }), missingOnBoot: false };
  }

  if (isRelocated) {
    // Relocated corpusRoot is missing corpus.sqlite (e.g. unplugged drive or deleted file).
    // Mark `missingOnBoot = true` honestly and safely initialize or degrade to `:memory:` without crashing.
    try {
      mkdirSync(corpusRoot, { recursive: true });
      const rw = openSqlite(corpusPath, { profile: "corpus_rw" });
      try {
        ensureMigrations(rw, "corpus");
      } finally {
        rw.close();
      }
      return { db: openSqlite(corpusPath, { readOnly: true, profile: "corpus_ro" }), missingOnBoot: true };
    } catch {
      const fallbackMem = openSqlite(":memory:", { profile: "ephemeral" });
      ensureMigrations(fallbackMem, "corpus");
      return { db: fallbackMem, missingOnBoot: true };
    }
  }

  const rw = openSqlite(corpusPath, { profile: "corpus_rw" });
  try {
    ensureMigrations(rw, "corpus");
  } finally {
    rw.close();
  }

  return { db: openSqlite(corpusPath, { readOnly: true, profile: "corpus_ro" }), missingOnBoot: false };
}

export class SqliteStorage {
  readonly dataDir: string;
  readonly controlDb: SqlDatabase;
  readonly memoryDb: SqlDatabase;
  private _corpusDb: SqlDatabase;
  private _corpusV3: CorpusV3Store;
  readonly corpusMissingOnBoot: boolean;
  readonly files: VersionedFileStore;
  private vaultFiles: VersionedFileStore;
  private readonly locationManager: StorageLocationManager;
  private readonly m1: M1ProjectsStore;
  private readonly m1Gov: M1GovernanceStore;
  private readonly m1Kr: M1KrStore;
  private readonly m1Patrol: M1PatrolStore;
  private readonly m2: M2BotsFunctionsStore;
  private readonly m3: M3MemoryVaultStore;
  private readonly m4: M4DecisionEvolutionStore;
  private readonly m5: M5ExecutorsPolicyStore;
  private readonly m5Attention: M5AttentionStore;
  private readonly m5Corpus: M5CorpusGovernanceStore;
  private readonly m5Stations: M5RuntimeStationStore;
  /** v3.7 tool carrier durable grant/audit/spent ledgers on the existing control handle. */
  readonly toolCarrier: ToolCarrierStore;
  private readonly dirLock: DirLock | null;
  private corpusRelocationHooks: CorpusRelocationExternalHooks | null = null;
  private closed = false;

  // ── v2.6 strongly-consistent generation counters & memoized derived state ────────────────
  private controlGen = 1;
  private memoryGen = 1;
  private corpusGen = 1;
  /** ADR-2: post-commit observers of `sf_events` appends (fire-and-forget, never break append). */
  private readonly eventAppendedListeners = new Set<
    (event: { readonly seq: number; readonly eventId: string; readonly type: string }) => void
  >();
  private lastCorpusDataVersion = -1;
  private migrationHealthCache: {
    readonly control: DbMigrationHealth;
    readonly memory: DbMigrationHealth;
    readonly corpus: DbMigrationHealth;
  } | null = null;
  private analystKeyCache: { readonly key: string; readonly keys: ReadonlySet<string> } | null = null;
  private tombstoneKeyCache: { readonly key: string; readonly keys: ReadonlySet<string> } | null = null;
  /** Reused `PRAGMA data_version` statement bound to the current corpus read handle. */
  private corpusDataVersionStmt: {
    readonly handle: SqlDatabase;
    readonly stmt: ReturnType<SqlDatabase["prepare"]>;
  } | null = null;

  get corpusDb(): SqlDatabase {
    return this._corpusDb;
  }

  get corpusV3(): CorpusV3Store {
    return this._corpusV3;
  }

  private constructor(
    dataDir: string,
    controlDb: SqlDatabase,
    memoryDb: SqlDatabase,
    corpusDb: SqlDatabase,
    corpusRoot: string,
    vaultRoot: string,
    corpusMissingOnBoot: boolean,
    dirLock: DirLock | null,
  ) {
    this.dataDir = dataDir;
    // Zero-omission write tracking (v2.6): every successful mutating statement on the two
    // single-writer databases bumps its generation, so no write method anywhere in the repository
    // can ever forget to invalidate the engine read cache.
    this.controlDb = wrapMutationTrackingDatabase(controlDb, () => this.bumpControlGen());
    this.memoryDb = wrapMutationTrackingDatabase(memoryDb, () => this.bumpMemoryGen());
    this._corpusDb = corpusDb;
    this.corpusMissingOnBoot = corpusMissingOnBoot;
    this._corpusV3 = new CorpusV3Store({ corpusRoot, db: this._corpusDb, readOnly: true });
    this.files = new VersionedFileStore(dataDir);
    this.vaultFiles = new VersionedFileStore(vaultRoot);

    // Dynamic read-only facade so m3/m4 transparently follow hot-swapped corpusDb handles after relocation.
    const dynamicCorpusDb: SqlDatabase = {
      exec: (sql: string) => this._corpusDb.exec(sql),
      prepare: (sql: string) => this._corpusDb.prepare(sql),
      close: () => this._corpusDb.close(),
    };
    // The facade is not a native DatabaseSync; tell backupSqlite()/unwrapRawSqliteDb() how to
    // reach the *current* native handle (including after relocation hot-swaps or degraded
    // in-memory corpus fallbacks).
    registerSqliteDbAlias(dynamicCorpusDb, () => this._corpusDb);

    this.m1 = new M1ProjectsStore(this.controlDb, this.files);
    this.m1Gov = new M1GovernanceStore(this.controlDb, this.m1);
    this.m1Kr = new M1KrStore(this.controlDb, this.m1);
    this.m1Patrol = new M1PatrolStore(this.controlDb);
    this.m2 = new M2BotsFunctionsStore(this.controlDb, this.files);
    this.m3 = new M3MemoryVaultStore({
      controlDb: this.controlDb,
      memoryDb: this.memoryDb,
      corpusDb: dynamicCorpusDb,
      files: this.files,
      vaultFiles: this.vaultFiles,
      vaultRootPath: vaultRoot,
    });
    this.m5Corpus = new M5CorpusGovernanceStore(this.controlDb);
    this.m4 = new M4DecisionEvolutionStore({
      controlDb: this.controlDb,
      memoryDb: this.memoryDb,
      corpusDb: dynamicCorpusDb,
      m3: this.m3,
      corpusGov: this.m5Corpus,
    });
    this.m5 = new M5ExecutorsPolicyStore({
      controlDb: this.controlDb,
      memoryDb: this.memoryDb,
      corpusDb: dynamicCorpusDb,
      dataDir,
    });
    this.m5Attention = new M5AttentionStore(this.controlDb);
    this.m5Stations = new M5RuntimeStationStore(this.controlDb);
    this.toolCarrier = new ToolCarrierStore(this.controlDb);
    this.locationManager = new StorageLocationManager({
      dataDir,
      controlDb: this.controlDb,
      memoryDb: this.memoryDb,
      getCorpusDb: () => this._corpusDb,
      hooks: {
        onQuiesce: async (kind: ManagedStorageKind) => {
          if (kind === "corpus") {
            if (this.corpusRelocationHooks?.onQuiesce) {
              await this.corpusRelocationHooks.onQuiesce();
            }
            this.closeCorpusReadHandle();
          }
        },
        onResume: async (kind: ManagedStorageKind, newRoot: string) => {
          if (kind === "corpus") {
            this.reopenCorpusReadHandle(newRoot);
            if (this.corpusRelocationHooks?.onResume) {
              await this.corpusRelocationHooks.onResume(newRoot);
            }
          } else if (kind === "vault") {
            this.vaultFiles = new VersionedFileStore(newRoot);
            this.m3.rebindVaultFiles(this.vaultFiles, newRoot);
          }
        },
      },
    });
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
      controlDb = openSqlite(join(dataDir, "control.sqlite"), { profile: "control" });
      ensureMigrations(controlDb, "control");

      memoryDb = openSqlite(join(dataDir, "memory.sqlite"), { profile: "memory" });
      ensureMigrations(memoryDb, "memory");

      const locations = loadStorageLocations(dataDir, controlDb);
      const openedCorpus = openAndMigrateCorpusReadOnly(locations.corpusRoot, dataDir);
      corpusDb = openedCorpus.db;

      const storage = new SqliteStorage(
        dataDir,
        controlDb,
        memoryDb,
        corpusDb,
        locations.corpusRoot,
        locations.vaultRoot,
        openedCorpus.missingOnBoot,
        dirLock,
      );
      // Wave2 Y-01: incremental telemetry-retention pass. Bounded per boot (4 batches by
      // default) so startup never stalls while a large backlog drains over later runs. Any
      // failure here is non-fatal: retention must never block the host from opening its data.
      if (options.memoryAccessRetention !== false) {
        try {
          storage.runMemoryAccessRetention({
            maxBatchesPerRun: 4,
            ...(typeof options.memoryAccessRetention === "object" && options.memoryAccessRetention !== null
              ? options.memoryAccessRetention
              : {}),
          });
        } catch {
          // Best-effort housekeeping; explicit maintenance calls surface errors.
        }
      }
      // Cache the migration health once per boot: `/health` must never re-read migration files.
      storage.primeMigrationHealth();
      return storage;
    } catch (err) {
      try { controlDb?.close(); } catch { /* ignore */ }
      try { memoryDb?.close(); } catch { /* ignore */ }
      try { corpusDb?.close(); } catch { /* ignore */ }
      dirLock?.release();
      throw err;
    }
  }

  /** Registers external corpus single-writer / backfill hooks for zero-lock relocation hot-swapping. */
  setCorpusRelocationHooks(hooks: CorpusRelocationExternalHooks | null): void {
    this.corpusRelocationHooks = hooks;
  }

  /**
   * Wave2 Y-01: run bounded rolling retention for `mem_access` manually/periodically.
   * Wraps the tracked memory handle so caches are invalidated like any other write.
   */
  runMemoryAccessRetention(options: MemoryAccessRetentionOptions = {}): MemoryAccessRetentionResult {
    return runMemoryAccessRetention(this.memoryDb, options);
  }

  /** Closes main-thread read-only `corpus.sqlite` handle prior to managed relocation or teardown. */
  closeCorpusReadHandle(): void {
    try {
      this._corpusDb.close();
    } catch {
      // Already closed
    }
  }

  /** Reopens main-thread read-only `corpus.sqlite` and `CorpusV3Store` at `newCorpusRoot`. */
  reopenCorpusReadHandle(newCorpusRoot: string): void {
    const resolvedRoot = resolve(newCorpusRoot);
    this.closeCorpusReadHandle();
    const reopened = openAndMigrateCorpusReadOnly(resolvedRoot, this.dataDir);
    this._corpusDb = reopened.db;
    this._corpusV3 = new CorpusV3Store({
      corpusRoot: resolvedRoot,
      db: this._corpusDb,
      readOnly: true,
    });
    // Hot-swap = new generation epoch: every cached snapshot captured before the relocation must
    // be unreachable, and the `data_version` baseline has to restart from the new file.
    this.corpusGen += 1;
    this.lastCorpusDataVersion = -1;
    this.corpusDataVersionStmt = null;
    this.analystKeyCache = null;
    this.tombstoneKeyCache = null;
    this.migrationHealthCache = null;
  }

  private computeMigrationHealth(): {
    readonly control: DbMigrationHealth;
    readonly memory: DbMigrationHealth;
    readonly corpus: DbMigrationHealth;
  } {
    return {
      control: verifyMigrations(this.controlDb, "control"),
      memory: verifyMigrations(this.memoryDb, "memory"),
      corpus: verifyMigrations(this.corpusDb, "corpus", { readOnly: true }),
    };
  }

  /** Boot-time memoization of migration health (`/health` must not touch 14–17 `.sql` files). */
  private primeMigrationHealth(): void {
    try {
      this.migrationHealthCache = this.computeMigrationHealth();
    } catch {
      this.migrationHealthCache = null;
    }
  }

  getMigrationHealth(): {
    readonly control: DbMigrationHealth;
    readonly memory: DbMigrationHealth;
    readonly corpus: DbMigrationHealth;
  } {
    if (!this.migrationHealthCache) {
      this.migrationHealthCache = this.computeMigrationHealth();
    }
    return this.migrationHealthCache;
  }

  /** Drops the memoized migration health and recomputes it (relocation / explicit refresh only). */
  refreshMigrationHealth(): {
    readonly control: DbMigrationHealth;
    readonly memory: DbMigrationHealth;
    readonly corpus: DbMigrationHealth;
  } {
    this.migrationHealthCache = null;
    return this.getMigrationHealth();
  }

  /** Single-row primary-key read of `sf_meta.schema_edition` (~0.02 ms). */
  getSchemaEdition(): string {
    const row = this.controlDb.prepare("SELECT value FROM sf_meta WHERE key = 'schema_edition'").get();
    return String(row?.value ?? "v2.1-unified");
  }

  getOverviewCounts(): OverviewSummary {
    // v2.6: 18 independent `COUNT(*)` round-trips collapsed into 2 single-round-trip statements
    // (one per physical database). Measured 51.6 ms warm / 73.3 ms cold -> ~1.2 ms cold.
    const controlRow = this.controlDb
      .prepare(
        `SELECT
           (SELECT value FROM sf_meta WHERE key = 'schema_edition')                          AS schema_edition,
           (SELECT bot_id FROM sf_bots WHERE is_flagship = 1 AND status = 'active' LIMIT 1)  AS flagship_bot_id,
           (SELECT name   FROM sf_bots WHERE is_flagship = 1 AND status = 'active' LIMIT 1)  AS flagship_bot_name,
           (SELECT count(*) FROM sf_approvals WHERE ready_state = 'ready'   AND status = 'pending') AS ready_approvals,
           (SELECT count(*) FROM sf_approvals WHERE ready_state = 'brewing' AND status = 'pending') AS brewing_approvals,
           -- 真实待办：全部 pending approvals（不限 ready_state）；与 memory 侧合并后为 pendingDecisions。
           (SELECT count(*) FROM sf_approvals WHERE status = 'pending')  AS pending_approvals,
           -- 累计已处理：审批通过 = 已采纳，拒绝 = 反例；expired/withdrawn 不计入。
           (SELECT count(*) FROM sf_approvals WHERE status = 'approved') AS adopted_approvals,
           (SELECT count(*) FROM sf_approvals WHERE status = 'rejected') AS rejected_approvals,
           (SELECT count(*) FROM sf_projects  WHERE status <> 'archived')   AS projects,
           (SELECT count(*) FROM sf_streams)                                AS streams,
           (SELECT count(*) FROM sf_docs      WHERE status = 'active')      AS docs,
           (SELECT count(*) FROM sf_bots      WHERE status <> 'retired')    AS bots,
           (SELECT count(*) FROM sf_functions WHERE status <> 'retired')    AS functions,
           (SELECT count(*) FROM sf_function_steps)                         AS function_steps,
           (SELECT count(*) FROM sf_function_cases WHERE status = 'active') AS function_cases,
           -- v2.8 会话身份分级：概览只计可见根会话（子代理/已归档/空壳默认隐藏，数据保留）。
           (SELECT count(*) FROM sf_sessions
             WHERE host <> 'subagent' AND host_archived = 0 AND host_blank = 0) AS sessions,
           (SELECT count(*) FROM sf_sessions
             WHERE host <> 'subagent' AND host_archived = 0 AND host_blank = 0
               AND status IN ('opening', 'active', 'idle'))                    AS active_sessions,
           (SELECT count(*) FROM sf_events)                                 AS events,
           (SELECT count(*) FROM sf_audit)                                  AS audits,
           (SELECT count(*) FROM sf_executors WHERE enabled = 1)            AS executors`,
      )
      .get();

    const memoryRow = this.memoryDb
      .prepare(
        `SELECT
           (SELECT count(*) FROM mem_admissions WHERE ready_state = 'ready'   AND status = 'proposed') AS ready_admissions,
           (SELECT count(*) FROM mem_admissions WHERE ready_state = 'brewing' AND status = 'proposed') AS brewing_admissions,
           -- 真实待办：所有 proposed（ready / brewing / decided / archived 全算），不被 ready 窗口截断。
           (SELECT count(*) FROM mem_admissions WHERE status = 'proposed') AS pending_admissions,
           -- 已采纳/反例；withdrawn 不计入。
           (SELECT count(*) FROM mem_admissions WHERE status IN ('admitted', 'published')) AS adopted_admissions,
           (SELECT count(*) FROM mem_admissions WHERE status = 'rejected') AS rejected_admissions,
           (SELECT count(*) FROM mem_entries WHERE status = 'active') AS memories,
           (SELECT count(*) FROM vault_doc)                           AS vault_docs,
           (SELECT count(*) FROM vault_link WHERE resolution IN ('missing', 'ambiguous')) AS vault_broken_links`,
      )
      .get();

    const flagshipBotId = controlRow?.flagship_bot_id;
    const adoptedDecisions = Number(controlRow?.adopted_approvals ?? 0) + Number(memoryRow?.adopted_admissions ?? 0);
    const rejectedDecisions = Number(controlRow?.rejected_approvals ?? 0) + Number(memoryRow?.rejected_admissions ?? 0);
    return {
      schemaEdition: String(controlRow?.schema_edition ?? "v2.1-unified"),
      dataDir: this.dataDir,
      flagshipBot:
        flagshipBotId === null || flagshipBotId === undefined
          ? null
          : { botId: String(flagshipBotId), name: String(controlRow?.flagship_bot_name ?? "") },
      counts: {
        projects: Number(controlRow?.projects ?? 0),
        streams: Number(controlRow?.streams ?? 0),
        docs: Number(controlRow?.docs ?? 0),
        bots: Number(controlRow?.bots ?? 0),
        functions: Number(controlRow?.functions ?? 0),
        functionSteps: Number(controlRow?.function_steps ?? 0),
        functionCases: Number(controlRow?.function_cases ?? 0),
        sessions: Number(controlRow?.sessions ?? 0),
        activeSessions: Number(controlRow?.active_sessions ?? 0),
        events: Number(controlRow?.events ?? 0),
        audits: Number(controlRow?.audits ?? 0),
        memories: Number(memoryRow?.memories ?? 0),
        vaultDocs: Number(memoryRow?.vault_docs ?? 0),
        vaultBrokenLinks: Number(memoryRow?.vault_broken_links ?? 0),
        readyDecisions: Number(controlRow?.ready_approvals ?? 0) + Number(memoryRow?.ready_admissions ?? 0),
        brewingDecisions: Number(controlRow?.brewing_approvals ?? 0) + Number(memoryRow?.brewing_admissions ?? 0),
        pendingDecisions: Number(controlRow?.pending_approvals ?? 0) + Number(memoryRow?.pending_admissions ?? 0),
        processedDecisions: adoptedDecisions + rejectedDecisions,
        adoptedDecisions,
        rejectedDecisions,
        executors: Number(controlRow?.executors ?? 0),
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

  runControlTx<T>(fn: () => T): T {
    return inImmediateTx(this.controlDb, fn);
  }

  runMemoryTx<T>(fn: () => T): T {
    return inImmediateTx(this.memoryDb, fn);
  }

  /**
   * ADR-2: observe every `sf_events` append (called right after the append's SQLite transaction /
   * savepoint statement returns; callers that need commit-atomicity, like the delegation
   * coordinator, defer their own read via `queueMicrotask`). Observer errors are swallowed.
   */
  onEventAppended(
    listener: (event: { readonly seq: number; readonly eventId: string; readonly type: string }) => void,
  ): () => void {
    this.eventAppendedListeners.add(listener);
    return () => {
      this.eventAppendedListeners.delete(listener);
    };
  }

  appendEvent(params: AppendEventParams): { readonly seq: number; readonly eventId: string; readonly hash: string } {
    if (!params.refs || params.refs.length === 0) {
      throw new Error("appendEvent: refs must contain at least 1 reference");
    }
    const appended = inImmediateTx(this.controlDb, () => {
      const last = this.controlDb
        .prepare("SELECT hash FROM sf_events ORDER BY seq DESC LIMIT 1")
        .get();
      const prevHash = last ? String(last.hash) : GENESIS_HASH;
      const eventId = nextId("event");
      const ts = nowIso();
      const sanitizedPayload = redactSecrets(params.payload);
      const sanitizedTrace = redactSecrets({ trace_id: params.traceId });
      const sanitizedRefs = redactSecrets(params.refs);

      const payloadJson = canonicalJson(sanitizedPayload);
      const traceJson = canonicalJson(sanitizedTrace);
      const refsJson = canonicalJson(sanitizedRefs);
      const actorJson = canonicalJson(params.actor);
      const subjectJson = canonicalJson(params.subject);

      const hash = computeEventHash({
        event_id: eventId,
        ts,
        type: params.type,
        actor: JSON.parse(actorJson),
        subject: JSON.parse(subjectJson),
        payload: JSON.parse(payloadJson),
        cause_event_id: params.causeEventId ?? null,
        refs: JSON.parse(refsJson),
        schema: EVENT_SCHEMA,
        trace: JSON.parse(traceJson),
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
          payloadJson,
          params.causeEventId ?? null,
          refsJson,
          EVENT_SCHEMA,
          traceJson,
          prevHash,
          hash,
          actorJson,
          subjectJson,
        );

      const seq = Number(res.lastInsertRowid);
      const refStmt = this.controlDb.prepare(
        "INSERT OR IGNORE INTO sf_event_refs (event_seq, ref_kind, ref_id) VALUES (?, ?, ?)",
      );
      for (const ref of sanitizedRefs) {
        refStmt.run(seq, ref.kind, ref.id);
      }
      return { seq, eventId, hash };
    });
    for (const listener of this.eventAppendedListeners) {
      try {
        listener({ seq: appended.seq, eventId: appended.eventId, type: params.type });
      } catch {
        /* observers must never break the event append */
      }
    }
    return appended;
  }

  appendAudit(params: AppendAuditParams): { readonly auditId: string } {
    const auditId = nextId("audit");
    const recordedBy = params.recordedBy && params.recordedBy.trim().length > 0 ? params.recordedBy.trim() : "dsh-superfish";
    this.controlDb
      .prepare(
        `INSERT INTO sf_audit
         (audit_id, ts, actor_kind, actor_id, action, target_kind, target_id, decision, reason, trace_id, event_id,
          on_behalf_of, recorded_by, delegation_ref)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        params.onBehalfOf ?? null,
        recordedBy,
        params.delegationRef ?? null,
      );
    return { auditId };
  }

  getSetting(key: string): Record<string, unknown> | null {
    const row = this.controlDb
      .prepare("SELECT value_json FROM sf_settings_kv WHERE key = ?")
      .get(key);
    if (!row) return null;
    return parseJsonSafe<Record<string, unknown> | null>(String(row.value_json), null);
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

  getProjectDetail(projectKey: string): ProjectDetailView | null {
    const detail = this.m1.getProjectDetail(projectKey);
    if (!detail) return null;
    const projectId = detail.project.projectId;
    return {
      ...detail,
      artifactRoots: detail.roots.filter((r) => r.purpose === "artifacts"),
      krProposals: this.m1Kr.listKrProposalsByProject(projectId),
      krDeliveries: this.m1Kr.listKrDeliveriesByProject(projectId),
    };
  }

  getAnalysisBatchOwner(batchId: string): {
    readonly batchId: string;
    readonly analystSessionUid: string | null;
    readonly status: string;
  } | null {
    const row = this.controlDb
      .prepare("SELECT batch_id, analyst_session_uid, status FROM sf_analysis_batches WHERE batch_id = ? LIMIT 1")
      .get(batchId);
    if (!row) return null;
    return {
      batchId: String(row.batch_id),
      analystSessionUid:
        row.analyst_session_uid === null || row.analyst_session_uid === undefined
          ? null
          : String(row.analyst_session_uid),
      status: String(row.status ?? ""),
    };
  }

  runOnlineBackup(options?: RunOnlineBackupPortOptions): Promise<TieredBackupManifestPortView> {
    const volumes = this._corpusV3.listVolumesWithDiskCheck();
    const summary = volumes.map((v) => ({
      volumeId: v.volumeId,
      fileName: v.fileName,
      sha256: v.sha256,
      status: v.status,
    }));
    return this.m5.runOnlineBackup({
      includeCorpus: options?.includeCorpus,
      corpusDbPath: options?.corpusDbPath ?? this._corpusV3.hotDbPath,
      corpusVolumesSummary: options?.corpusVolumesSummary ?? summary,
    });
  }

  searchColdCorpusVolumes(params: CorpusCascadeSearchPortParams): {
    readonly hits: readonly FederatedSearchHit[];
    readonly warnings: readonly string[];
  } {
    const volumes = this._corpusV3.listVolumesWithDiskCheck();
    if (volumes.length === 0) {
      return { hits: [], warnings: [] };
    }
    const cascade = this._corpusV3.searchCascade({ ...params, includeHot: false });
    const coldHits: FederatedSearchHit[] = [];
    for (const h of cascade.hits) {
      if (h.volumeId === "hot") continue;
      coldHits.push({
        source: "corpus",
        authoritative: false,
        id: String(h.segmentId),
        title: h.sessionTitle || `历史会话 ${h.sessionId.slice(0, 8)}`,
        snippet: h.snippet,
        scopeLabel: `历史语料（冷卷 ${h.volumeId}）· ${h.host} · ${h.role}`,
        aiVisible: true,
        score: h.score,
        provenanceKind: "corpus_segment",
        meta: {
          host: h.host,
          sessionId: h.sessionId,
          loc: h.loc,
          part: h.part,
          role: h.role,
          occurredAt: h.occurredAt,
          privacyTier: h.privacyTier,
          projectId: h.projectId,
          pointer: formatCorpusPointer(h.host, h.sessionId, h.loc, h.part, "corpus"),
          volumeId: h.volumeId,
        },
      });
    }
    return { hits: coldHits, warnings: cascade.warnings };
  }

  readCorpusSegmentWithContext(
    segmentId: number,
    volumeId: string = "hot",
    contextRadius: number = 2,
  ): CorpusSegmentWithContextView | null {
    return this._corpusV3.readSegmentWithContext(segmentId, volumeId, contextRadius);
  }

  // ── v2.6 strongly-consistent generation counters (engine read cache) ─────

  /**
   * Current write generations of the three physical databases.
   *
   * `controlGen` / `memoryGen` are bumped by the mutation-tracking proxy on every successful
   * mutating statement (zero omission by construction). `corpusGen` combines the explicit
   * cross-thread push (`bumpCorpusGen`, fed by `corpusWriteSeq`) with a `PRAGMA data_version`
   * fallback probe: that pragma is a 4-byte read of the shared `-shm` header (<0.02 ms) and is
   * guaranteed to change on ANY commit from ANY connection or thread — so a corpus write can never
   * be served stale even if the push notification is missed (worker crash / direct fallback).
   */
  getGenerations(): StorageGenerations {
    try {
      const dataVersion = this.readCorpusDataVersion();
      if (this.lastCorpusDataVersion === -1) {
        this.lastCorpusDataVersion = dataVersion;
      } else if (dataVersion !== this.lastCorpusDataVersion) {
        this.lastCorpusDataVersion = dataVersion;
        this.corpusGen += 1;
      }
    } catch {
      // Corpus handle may be closed mid-relocation: keep the last known generation.
    }
    return { controlGen: this.controlGen, memoryGen: this.memoryGen, corpusGen: this.corpusGen };
  }

  /**
   * Reads `PRAGMA data_version` through a cached statement (a fresh `prepare()` per cache lookup
   * costs ~1 ms on Windows, which would defeat the whole point of a sub-0.1 ms cache hit). The
   * statement is rebound automatically when the corpus read handle is hot-swapped on relocation.
   */
  private readCorpusDataVersion(): number {
    const db = this._corpusDb;
    if (!this.corpusDataVersionStmt || this.corpusDataVersionStmt.handle !== db) {
      this.corpusDataVersionStmt = { handle: db, stmt: db.prepare("PRAGMA data_version") };
    }
    const row = this.corpusDataVersionStmt.stmt.get();
    if (!row) return 0;
    const first = Object.values(row)[0];
    return Number(first ?? 0);
  }

  bumpControlGen(): void {
    this.controlGen += 1;
  }

  bumpMemoryGen(): void {
    this.memoryGen += 1;
  }

  /**
   * Explicit corpus generation push (from `corpus-worker` `corpusWriteSeq` or a storage relocation).
   * Always bumps: a worker restart resets its sequence, and a redundant invalidation is harmless.
   */
  bumpCorpusGen(_writeSeq?: number): void {
    this.corpusGen += 1;
  }

  /**
   * In-memory set of analyst session identifiers (`session_id` + `session_uid`, from BOTH
   * `sf_sessions` and `corpus_session`), memoized per `(controlGen, corpusGen)`.
   * Turns `isAnalystSessionId()` from a 0.8–3 ms double full scan into a 0.0001 ms Set lookup.
   */
  getAnalystSessionKeySet(): ReadonlySet<string> {
    const { controlGen, corpusGen } = this.getGenerations();
    const cacheKey = `${String(controlGen)}:${String(corpusGen)}`;
    const cached = this.analystKeyCache;
    if (cached && cached.key === cacheKey) return cached.keys;

    const keys = new Set<string>();
    try {
      const rows = this.controlDb
        .prepare("SELECT session_id, session_uid FROM sf_sessions WHERE is_analyst = 1")
        .all();
      for (const row of rows) {
        if (row.session_id !== null && row.session_id !== undefined) keys.add(String(row.session_id));
        if (row.session_uid !== null && row.session_uid !== undefined) keys.add(String(row.session_uid));
      }
    } catch {
      // ignore: legacy control schema without is_analyst
    }
    try {
      const rows = this._corpusDb
        .prepare("SELECT session_id, session_uid FROM corpus_session WHERE is_analyst = 1")
        .all();
      for (const row of rows) {
        if (row.session_id !== null && row.session_id !== undefined) keys.add(String(row.session_id));
        if (row.session_uid !== null && row.session_uid !== undefined) keys.add(String(row.session_uid));
      }
    } catch {
      // ignore: corpus handle closed / legacy schema
    }
    const frozen = keys as ReadonlySet<string>;
    this.analystKeyCache = { key: cacheKey, keys: frozen };
    return frozen;
  }

  /**
   * In-memory tombstone key set with `host\0session_id` keys, memoized per `corpusGen`.
   * Lets backfill loops skip tombstoned sessions without one SQL round-trip per file.
   */
  getTombstoneKeySet(): ReadonlySet<string> {
    const { corpusGen } = this.getGenerations();
    const cacheKey = String(corpusGen);
    const cached = this.tombstoneKeyCache;
    if (cached && cached.key === cacheKey) return cached.keys;

    const keys = new Set<string>();
    try {
      const rows = this._corpusDb.prepare("SELECT host, session_id FROM corpus_tombstones").all();
      for (const row of rows) {
        keys.add(`${String(row.host)}\u0000${String(row.session_id)}`);
      }
    } catch {
      // ignore: corpus handle closed / legacy schema
    }
    const frozen = keys as ReadonlySet<string>;
    this.tombstoneKeyCache = { key: cacheKey, keys: frozen };
    return frozen;
  }

  isAnalystSessionId(sessionIdOrUid: string): boolean {
    const clean = typeof sessionIdOrUid === "string" ? sessionIdOrUid.trim() : "";
    if (!clean) return false;
    return this.getAnalystSessionKeySet().has(clean);
  }

  getCorpusLatestEventAt(): string | null {
    try {
      // v2.6: split MAX() so each branch walks `ix_cses_last_event_at` / the started_at PK
      // directly. `MAX(COALESCE(a, b))` could not use any index (full 1,970-row scan).
      const row = this._corpusDb
        .prepare(
          `SELECT COALESCE(
             (SELECT MAX(last_event_at) FROM corpus_session WHERE last_event_at IS NOT NULL),
             (SELECT MAX(started_at) FROM corpus_session WHERE started_at IS NOT NULL)
           ) AS latest`,
        )
        .get();
      if (row && typeof row.latest === "string" && row.latest.trim().length > 0) {
        return row.latest.trim();
      }
      const segRow = this._corpusDb
        .prepare("SELECT MAX(occurred_at) AS latest FROM corpus_segment")
        .get();
      if (segRow && typeof segRow.latest === "string" && segRow.latest.trim().length > 0) {
        return segRow.latest.trim();
      }
      return null;
    } catch {
      return null;
    }
  }

  resolveProjectIdByCwd(cwd: string | null | undefined): string | null {
    if (typeof cwd !== "string" || cwd.trim().length === 0) return null;
    try {
      const matched = this.m1.resolveProjectByCwd(cwd);
      return matched ? matched.projectId : null;
    } catch {
      return null;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    // Incremental statistics maintenance before closing RW handles (best-effort, <1 ms typical).
    optimizeBeforeClose(this.controlDb);
    optimizeBeforeClose(this.memoryDb);
    try { this.controlDb.close(); } catch { /* ignore */ }
    try { this.memoryDb.close(); } catch { /* ignore */ }
    try { this._corpusDb.close(); } catch { /* ignore */ }
    this.dirLock?.release();
  }
}

// ── Mechanical StoragePort delegates (Wave 2 Y-03) ────────────────────────────────────────
// Pure pass-through methods are declared as data and installed on the prototype once at
// module load instead of repeating ~560 lines of identical wrappers. Stateful or non-trivial
// methods stay explicit above: corpus handle lifecycle (corpusDb/corpusV3 getters, relocation
// hooks, read handles), migration health, schema/overview counts, event iteration and
// transactions, hash-chain appends, settings, getProjectDetail/getAnalysisBatchOwner,
// runOnlineBackup, searchColdCorpusVolumes, readCorpusSegmentWithContext, generation counters,
// analyst/tombstone caches, resolveProjectIdByCwd and close.
// The type assertions below fail `tsc` if a delegated name drifts from StoragePort or if the
// target store's signature is no longer assignable. `scripts/verify-y03-cleanup.mjs` also
// proves at runtime that every StoragePort method exists and is callable on a fresh storage.

export interface SqliteStorage extends StoragePort {}

type ForwardStores = {
  readonly m1: M1ProjectsStore;
  readonly m1Gov: M1GovernanceStore;
  readonly m1Kr: M1KrStore;
  readonly m1Patrol: M1PatrolStore;
  readonly m2: M2BotsFunctionsStore;
  readonly m3: M3MemoryVaultStore;
  readonly m4: M4DecisionEvolutionStore;
  readonly m5: M5ExecutorsPolicyStore;
  readonly m5Attention: M5AttentionStore;
  readonly m5Corpus: M5CorpusGovernanceStore;
  readonly m5Stations: M5RuntimeStationStore;
  readonly _corpusV3: CorpusV3Store;
  readonly locationManager: StorageLocationManager;
};

type SameNameForwardTable = {
  readonly [K in keyof ForwardStores]?: readonly (keyof ForwardStores[K] & keyof StoragePort)[];
};
type RenamedForwardTable = {
  readonly [K in keyof ForwardStores]?: {
    readonly [M in keyof StoragePort & string]?: keyof ForwardStores[K];
  };
};

// Single source of truth for the pure pass-through surface. `satisfies` pins every listed
// name to both the store and StoragePort; the AssertNever checks below pin assignability.
const SAME_NAME_FORWARDS = {
  m1: [
    "getFlagshipBot", "listBotsBrief", "listProjects",
    "getProjectStatusById", "createProject", "updateProject",
    "deleteProject", "bindProjectRoot", "listProjectRoots",
    "ensureSessionWorkspaceRoot", "listProjectSessionWorkspaceCwds", "addProjectRoot",
    "removeProjectRoot", "createStream", "deleteStream",
    "updateStreamLeader", "setProjectGovernance", "listKeyResults",
    "upsertKeyResult", "deleteKeyResult", "ensureSteeringRoom",
    "createQuestionTicket", "listQuestionTickets", "getQuestionTicket",
    "escalateQuestionTicket", "resolveQuestionTicket", "patrolProject",
    "saveProjectGoal", "readDocContent", "updateStreamWeight",
    "upsertSession", "getSessionByUid", "getSessionByHostId",
    "getHostSessionIdByUid", "markSessionHostFlags", "listSessions",
    "listSessionsByBot", "listSessionsForLinks", "claimSessionToProject",
    "unclaimSessionFromProject", "switchSessionBot", "upsertTimelineLink",
    "removeTimelineTree", "upsertPresence", "getPresenceBySession",
    "listPresence", "createRoom", "getRoomById",
    "listRooms", "postRoomMessage", "listRoomMessages", "listPendingRoomMessages",
    "getRoomSteeringHopStats",
  ],
  m1Gov: [
    "getRoomMessage", "updateRoomMessageDelivery", "listProjectMemberships",
    "getProjectMembership", "findMembershipsBySessionUid", "assignProjectRole",
    "bindMembershipSession", "removeProjectMembership", "listGoalProposals",
    "getGoalProposal", "createGoalProposal", "settleGoalProposal",
  ],
  m1Kr: [
    "getKeyResult", "listKrProposals", "getKrProposal",
    "createKrProposal", "rejectKrProposal", "settleKrProposalApproval",
    "adoptLegacyKr", "createKr", "updateKrDefinition",
    "getKrDelivery", "listKrDeliveries", "listKrDeliveriesByProject",
    "submitKrDeliveryRow", "acceptKrDeliveryRow", "rejectKrDeliveryRow",
    "withdrawKrDeliveryRow", "updateKrDeliveryCheck", "retireKrRow",
    "reopenKrRow",
  ],
  m1Patrol: [
    "getPatrolFollowup", "getActivePatrolFollowup", "listPatrolFollowups",
    "listPatrolFollowupUrges", "insertPatrolFollowup", "insertPatrolFollowupUrge",
    "updatePatrolFollowupAfterMessage", "updatePatrolFollowupDeliveryState", "updatePatrolFollowupResponse",
    "closePatrolFollowupRow",
  ],
  m2: [
    "listBots", "getBotDetail", "createBot",
    "updateBotVersion", "renameBot", "freezeBotAvoid",
    "setFlagshipBot", "acquireBotWriter", "transferBotWriter",
    "takeoverBotWriter", "releaseBotWriter", "mountBotFunction",
    "unmountBotFunction", "listFunctions", "getFunctionDetail",
    "listPublishedFunctionsDetailed", "createFunction", "importFunctionPackage",
    "getFunctionRevision", "findFunctionsReferencingMemory", "createFunctionRevisionDraft",
    "updateFunctionRevisionDraft", "submitFunctionRevisionProposal", "publishFunctionRevision",
    "mergeFunctions", "setFunctionStatus", "recordFunctionOutcome",
    "countFunctionOutcomeSamplesByActorSince",
    "rollbackFunctionRevision", "addFunctionCase",
  ],
  m4: [
    "findLinkedFunctionForScope", "getFunctionDraftTaskState", "getFunctionDraftWatermark",
    "setFunctionDraftWatermark", "createProposal", "listReadyProposalsByProposer",
    "runPreflightForProposal", "getProposal", "getAdmissionDecisionState", "getEvolutionInbox",
    "listDistilledSignals", "setAdmissionAiDelegation", "reconcilePendingAiDelegations",
    "getAiTask", "adoptProposal", "rejectProposal",
    "snoozeProposal", "recordConversationCaseTag", "enqueueAiTask",
    "listAiTasks", "leaseNextAiTask", "completeAiTask",
    "parkAiTask", "resolveParkedAiTask", "listPendingHighRiskApprovals",
    "decideHighRiskApproval", "getVaultCategoryVocabulary", "getAnalysisOverview",
    "countActiveAnalysisBatches", "pullNextAnalysisBatch", "markSessionAnalyst",
    "reportAnalysisBatch", "updateAnalysisBatchProgress", "failAnalysisBatch",
    "reapStaleAnalysisBatches", "interruptRunningBatchesOnDispose",
  ],
  m3: [
    "writeMemory", "getMemoryDetail", "listMemories",
    "listBotSharedMemories", "setMemoryAiVisible", "forgetMemory",
    "searchFederated", "resolveProvenance2Hop", "listVaultDocs",
    "getVaultDocDetail", "setVaultDocAiVisible", "listVaultBrokenLinks",
    "ingestVaultBatch", "listVaultImportBatches", "rollbackVaultImportBatch",
    "createVaultDoc", "updateVaultDocContent", "moveVaultDoc", "trashVaultDoc",
    "listVaultTrash", "restoreVaultTrash", "purgeVaultTrash",
    "listVaultTags", "backfillVaultTags", "linkMemories",
    "buildMemoryLinksBatch", "getDualBrainGraph", "assembleInjectContext",
    "evaluatePushCandidates",
  ],
  m5: [
    "listExecutors", "getExecutor", "upsertExecutor",
    "updateExecutorProbe", "deleteExecutor", "deleteDecider",
    "listPolicies", "createPolicy", "revokePolicy",
    "listAudits", "createOutboundApproval", "approveOutboundRequest",
    "isOutboundApprovalVerified", "createDestructiveIntent", "decideDestructiveIntent",
    "listDestructiveIntents", "getDestructiveIntent", "listBudgets",
    "setBudgetLimit", "listDeciders", "recordDeciderCall",
    "upsertDecider", "listBackups",
  ],
  m5Stations: [
    "listRuntimeNodes", "getRuntimeNode", "insertRuntimeNode",
    "updateRuntimeNodeRow", "recordRuntimeNodeProbe", "cacheRuntimeNodeWorkerState", "deleteRuntimeNodeRow",
    "countActiveMembershipsForRuntimeNode", "countActiveStationTasksForNode", "setMembershipRuntimeNode",
    "getMembershipRuntimeNode", "createStationTaskRow", "findStationTaskByRoomMembership",
    "getStationTask", "listStationTasks", "listActiveStationTasks",
    "updateStationTaskRow", "markStationTaskReplied",
  ],
  m5Corpus: [
    "recordCorpusAccess", "listCorpusAccessLogs", "createIngestToken",
    "listIngestTokens", "revokeIngestToken", "verifyIngestToken",
    "upsertAdapterState", "listAdapterStates",
  ],
  locationManager: [
    "reconcileManagedStorage", "listMissingVaultDocs", "restoreMissingVaultDoc",
    "confirmDeleteMissingVaultDoc", "rebindMissingVaultRoot",
  ],
  m5Attention: [
    "enqueueAttention", "getAttentionItem", "updateAttentionStatus",
    "listAttentionItems", "getAttentionState",
  ],
} as const satisfies SameNameForwardTable;

const RENAMED_FORWARDS = {
  m1Kr: {
    listKrNudgeCandidates: "listNudgeCandidates",
  },
  _corpusV3: {
    searchCorpusCascade: "searchCascade",
    getCorpusStorageStats: "getStorageStats",
    listCorpusVolumesWithDiskCheck: "listVolumesWithDiskCheck",
    checkCorpusFtsIntegrity: "checkFtsIntegrity",
    listCorpusSourceWatermarks: "listSourceWatermarks",
    isCorpusSessionTombstoned: "isTombstoned",
  },
  locationManager: {
    getStorageLocations: "getLocations",
    preflightStorageRelocation: "preflightRelocation",
    startStorageRelocation: "startRelocation",
    getStorageRelocationJob: "getRelocationJob",
    getActiveStorageRelocationJob: "getActiveRelocationJob",
    listStorageRelocationJobs: "listRelocationJobs",
    waitForStorageRelocation: "waitForRelocation",
  },
} as const satisfies RenamedForwardTable;

type ForwardMismatch<
  K extends keyof ForwardStores,
  Src extends keyof ForwardStores[K],
  Pub extends keyof StoragePort,
> = ForwardStores[K][Src] extends StoragePort[Pub] ? never : `${K}.${string & Pub}`;

type BadSameNameForwards = {
  [K in keyof typeof SAME_NAME_FORWARDS]:
    (typeof SAME_NAME_FORWARDS)[K][number] extends infer M
      ? M extends keyof StoragePort & keyof ForwardStores[K]
        ? ForwardMismatch<K, M, M>
        : `${K}.unexpected-member`
      : never;
}[keyof typeof SAME_NAME_FORWARDS];

type BadRenamedForwards = {
  [K in keyof typeof RENAMED_FORWARDS]: {
    [M in keyof (typeof RENAMED_FORWARDS)[K]]:
      M extends keyof StoragePort
        ? (typeof RENAMED_FORWARDS)[K][M] extends infer Src
          ? Src extends keyof ForwardStores[K]
            ? ForwardStores[K][Src] extends StoragePort[M] ? never : `${K}.${string & M}`
            : never
          : never
        : never;
  }[keyof (typeof RENAMED_FORWARDS)[K]];
}[keyof typeof RENAMED_FORWARDS];

type AssertNever<T extends never> = T;
type _Y03ForwardTypesAreCompatible = AssertNever<BadSameNameForwards | BadRenamedForwards>;

/** Installs one pure delegate on the SqliteStorage prototype (non-enumerable, like a method). */
function installForward(
  proto: object,
  publicName: string,
  storeKey: keyof ForwardStores,
  sourceName: string,
): void {
  if (publicName in proto) {
    throw new Error(`SqliteStorage forward collision: ${publicName}`);
  }
  Object.defineProperty(proto, publicName, {
    configurable: true,
    enumerable: false,
    writable: true,
    value: function sqliteStorageForward(this: Record<string, unknown>, ...args: unknown[]): unknown {
      const store = this[storeKey] as Record<string, unknown> | undefined;
      const fn = store?.[sourceName];
      if (typeof fn !== "function") {
        throw new TypeError(`SqliteStorage forward target is not callable: ${storeKey}.${sourceName}`);
      }
      return fn.apply(store, args);
    },
  });
}

for (const [storeKey, names] of Object.entries(SAME_NAME_FORWARDS)) {
  for (const name of names) {
    installForward(SqliteStorage.prototype, name, storeKey as keyof ForwardStores, name);
  }
}
for (const [storeKey, renames] of Object.entries(RENAMED_FORWARDS)) {
  for (const [publicName, sourceName] of Object.entries(renames)) {
    installForward(SqliteStorage.prototype, publicName, storeKey as keyof ForwardStores, sourceName);
  }
}
