/**
 * SqliteStorage: concrete Layer 1 implementation of `domain/StoragePort`.
 * Manages the 3 physically separated SQLite databases (`control.sqlite`, `memory.sqlite`,
 * `corpus.sqlite`), exclusive `DirLock`, migration verification, and VersionedFileStore.
 */
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  formatCorpusPointer,
  type CorpusTieringConfig,
  type CorpusVolumeView,
} from "../domain/corpus-v3.ts";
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
  DeleteProjectResult,
  DocRecordView,
  PresenceView,
  ProjectDetailView,
  ProjectSummaryView,
  RoomMessageDeliveryStatus,
  RoomMessageView,
  RoomView,
  SessionView,
  TimelineLinkView,
  UpdateProjectInput,
} from "../domain/projects.ts";
import type {
  GoalProposalStatus,
  GoalProposalView,
  ProjectMembershipView,
  RoomSteeringHopStats,
} from "../domain/project-governance.ts";
import type { FederatedSearchHit } from "../domain/search-provenance.ts";
import type {
  ManagedStorageKind,
  RelocationJobView,
  RelocationPreflightResult,
  StorageLocationsConfig,
  StorageReconcileReport,
  VaultMissingDocView,
} from "../domain/storage-location.ts";
import type {
  AppendAuditParams,
  AppendEventParams,
  AssignProjectRoleInput,
  CreateGoalProposalInput,
  CorpusCascadeSearchPortParams,
  CorpusCascadeSearchPortResult,
  CorpusFtsIntegrityView,
  CorpusSegmentWithContextView,
  CorpusSourceWatermarkPortView,
  CorpusStorageStatsView,
  CreateProjectInput,
  PostRoomMessageInput,
  RunOnlineBackupPortOptions,
  StorageGenerations,
  StoragePort,
  TieredBackupManifestPortView,
  UpsertSessionInput,
} from "../domain/storage-port.ts";
import type { TimelineMeasure } from "../domain/timeline.ts";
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

export class SqliteStorage implements StoragePort {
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
  private readonly dirLock: DirLock | null;
  private corpusRelocationHooks: CorpusRelocationExternalHooks | null = null;
  private closed = false;

  // ── v2.6 strongly-consistent generation counters & memoized derived state ────────────────
  private controlGen = 1;
  private memoryGen = 1;
  private corpusGen = 1;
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

  private count(db: SqlDatabase, sql: string, ...params: unknown[]): number {
    const row = db.prepare(sql).get(...params);
    return Number(row?.n ?? 0);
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

  // ── M1 delegates ──────────────────────────────────────────────────────────
  getFlagshipBot() { return this.m1.getFlagshipBot(); }
  listBotsBrief() { return this.m1.listBotsBrief(); }
  listProjects(): readonly ProjectSummaryView[] { return this.m1.listProjects(); }
  getProjectStatusById(projectId: string): string | null { return this.m1.getProjectStatusById(projectId); }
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
  createProject(input: CreateProjectInput): ProjectSummaryView { return this.m1.createProject(input); }
  updateProject(projectKey: string, patch: UpdateProjectInput): ProjectSummaryView | null { return this.m1.updateProject(projectKey, patch); }
  deleteProject(projectKey: string): DeleteProjectResult | null { return this.m1.deleteProject(projectKey); }
  bindProjectRoot(projectKey: string, rootPath: string | null): ProjectSummaryView | null { return this.m1.bindProjectRoot(projectKey, rootPath); }
  listProjectRoots(projectId: string) { return this.m1.listProjectRoots(projectId); }
  ensureSessionWorkspaceRoot(projectId: string, path: string, label?: string) {
    return this.m1.ensureSessionWorkspaceRoot(projectId, path, label);
  }
  listProjectSessionWorkspaceCwds(projectId: string) {
    return this.m1.listProjectSessionWorkspaceCwds(projectId);
  }
  addProjectRoot(params: Parameters<M1ProjectsStore["addProjectRoot"]>[0]) { return this.m1.addProjectRoot(params); }
  removeProjectRoot(projectKey: string, rootId: string) { return this.m1.removeProjectRoot(projectKey, rootId); }
  createStream(params: Parameters<M1ProjectsStore["createStream"]>[0]) { return this.m1.createStream(params); }
  deleteStream(projectKey: string, streamId: string): boolean { return this.m1.deleteStream(projectKey, streamId); }
  updateStreamLeader(projectKey: string, streamId: string, leaderBotId: string | null, leaderSessionUid?: string | null) {
    return this.m1.updateStreamLeader(projectKey, streamId, leaderBotId, leaderSessionUid);
  }
  setProjectGovernance(projectKey: string, patch: Parameters<M1ProjectsStore["setProjectGovernance"]>[1]) {
    return this.m1.setProjectGovernance(projectKey, patch);
  }
  listKeyResults(projectId: string) { return this.m1.listKeyResults(projectId); }
  upsertKeyResult(params: Parameters<M1ProjectsStore["upsertKeyResult"]>[0]) { return this.m1.upsertKeyResult(params); }
  deleteKeyResult(krId: string) { return this.m1.deleteKeyResult(krId); }
  ensureSteeringRoom(projectId: string, actorId: string) { return this.m1.ensureSteeringRoom(projectId, actorId); }
  createQuestionTicket(params: Parameters<M1ProjectsStore["createQuestionTicket"]>[0]) { return this.m1.createQuestionTicket(params); }
  listQuestionTickets(filter?: Parameters<M1ProjectsStore["listQuestionTickets"]>[0]) { return this.m1.listQuestionTickets(filter); }
  getQuestionTicket(ticketId: string) { return this.m1.getQuestionTicket(ticketId); }
  escalateQuestionTicket(params: Parameters<M1ProjectsStore["escalateQuestionTicket"]>[0]) { return this.m1.escalateQuestionTicket(params); }
  resolveQuestionTicket(params: Parameters<M1ProjectsStore["resolveQuestionTicket"]>[0]) { return this.m1.resolveQuestionTicket(params); }
  patrolProject(projectKey: string) { return this.m1.patrolProject(projectKey); }
  saveProjectGoal(projectKey: string, title: string, content: string, author: string): DocRecordView | null { return this.m1.saveProjectGoal(projectKey, title, content, author); }
  readDocContent(docId: string): { readonly doc: DocRecordView; readonly content: string } | null { return this.m1.readDocContent(docId); }
  updateStreamWeight(projectKey: string, streamId: string, weight: number, updatedBy: string): boolean { return this.m1.updateStreamWeight(projectKey, streamId, weight, updatedBy); }

  upsertSession(input: UpsertSessionInput): SessionView { return this.m1.upsertSession(input); }
  getSessionByUid(sessionUid: string): SessionView | null { return this.m1.getSessionByUid(sessionUid); }
  getSessionByHostId(host: string, hostSessionId: string): SessionView | null { return this.m1.getSessionByHostId(host, hostSessionId); }
  getHostSessionIdByUid(sessionUid: string): string | null { return this.m1.getHostSessionIdByUid(sessionUid); }
  markSessionHostFlags(
    hostSessionId: string,
    flags: { readonly archived?: boolean; readonly blank?: boolean },
  ): boolean { return this.m1.markSessionHostFlags(hostSessionId, flags); }
  listSessions(filter?: { readonly projectId?: string | null; readonly unassignedOnly?: boolean }): readonly SessionView[] { return this.m1.listSessions(filter); }
  listSessionsByBot(botId: string): readonly SessionView[] { return this.m1.listSessionsByBot(botId); }
  listSessionsForLinks(query: { readonly sessionUids?: readonly string[]; readonly hostSessionIds?: readonly string[] }): readonly SessionView[] { return this.m1.listSessionsForLinks(query); }
  claimSessionToProject(sessionUid: string, projectId: string, streamId?: string | null): SessionView | null { return this.m1.claimSessionToProject(sessionUid, projectId, streamId); }
  unclaimSessionFromProject(sessionUid: string): SessionView | null { return this.m1.unclaimSessionFromProject(sessionUid); }
  switchSessionBot(sessionUid: string, botId: string): SessionView | null { return this.m1.switchSessionBot(sessionUid, botId); }
  upsertTimelineLink(params: {
    readonly dshSessionId: string;
    readonly dshTreeId: string;
    readonly treeTitle: string;
    readonly treeCreatedAt?: string | null;
    readonly treeUpdatedAt?: string | null;
    readonly metrics: TimelineMeasure;
  }): TimelineLinkView { return this.m1.upsertTimelineLink(params); }
  removeTimelineTree(params: {
    readonly dshSessionId: string;
    readonly dshTreeId: string;
  }): boolean { return this.m1.removeTimelineTree(params); }

  upsertPresence(params: {
    readonly sessionUid: string;
    readonly writeScopes?: readonly string[];
    readonly activeFiles?: readonly string[];
    readonly status?: "active" | "idle" | "ended";
  }): PresenceView | null { return this.m1.upsertPresence(params); }
  getPresenceBySession(sessionUid: string): PresenceView | null { return this.m1.getPresenceBySession(sessionUid); }
  listPresence(projectId?: string | null): readonly PresenceView[] { return this.m1.listPresence(projectId); }

  createRoom(projectId: string | null, name: string, topic: string, createdBy: string): RoomView { return this.m1.createRoom(projectId, name, topic, createdBy); }
  getRoomById(roomId: string): RoomView | null { return this.m1.getRoomById(roomId); }
  listRooms(projectId?: string | null): readonly RoomView[] { return this.m1.listRooms(projectId); }
  postRoomMessage(input: PostRoomMessageInput): RoomMessageView | null { return this.m1.postRoomMessage(input); }
  listRoomMessages(
    roomId: string,
    limit?: number,
    options?: { readonly threadId?: string | null },
  ): readonly RoomMessageView[] {
    return this.m1.listRoomMessages(roomId, limit, options);
  }
  getRoomSteeringHopStats(
    roomId: string,
    threadId?: string | null,
    beforeMessageId?: string | null,
  ): RoomSteeringHopStats {
    return this.m1.getRoomSteeringHopStats(roomId, threadId, beforeMessageId);
  }
  getRoomMessage(messageId: string): RoomMessageView | null { return this.m1Gov.getRoomMessage(messageId); }
  updateRoomMessageDelivery(
    messageId: string,
    deliveryStatus: RoomMessageDeliveryStatus,
    deliveryDetail: Record<string, unknown>,
  ): RoomMessageView | null {
    return this.m1Gov.updateRoomMessageDelivery(messageId, deliveryStatus, deliveryDetail);
  }

  // ── M1 Governance delegates ───────────────────────────────────────────────
  listProjectMemberships(
    projectKeyOrId: string,
    options?: { readonly includeInactive?: boolean },
  ): readonly ProjectMembershipView[] {
    return this.m1Gov.listProjectMemberships(projectKeyOrId, options);
  }
  getProjectMembership(membershipId: string): ProjectMembershipView | null {
    return this.m1Gov.getProjectMembership(membershipId);
  }
  findMembershipsBySessionUid(sessionUid: string): readonly ProjectMembershipView[] {
    return this.m1Gov.findMembershipsBySessionUid(sessionUid);
  }
  assignProjectRole(params: AssignProjectRoleInput): ProjectMembershipView | null {
    return this.m1Gov.assignProjectRole(params);
  }
  bindMembershipSession(membershipId: string, sessionUid: string | null): ProjectMembershipView | null {
    return this.m1Gov.bindMembershipSession(membershipId, sessionUid);
  }
  removeProjectMembership(projectKeyOrId: string, membershipId: string): boolean {
    return this.m1Gov.removeProjectMembership(projectKeyOrId, membershipId);
  }
  listGoalProposals(projectKeyOrId: string, status?: GoalProposalStatus): readonly GoalProposalView[] {
    return this.m1Gov.listGoalProposals(projectKeyOrId, status);
  }
  getGoalProposal(proposalId: string): GoalProposalView | null {
    return this.m1Gov.getGoalProposal(proposalId);
  }
  createGoalProposal(params: CreateGoalProposalInput): GoalProposalView | null {
    return this.m1Gov.createGoalProposal(params);
  }
  settleGoalProposal(
    proposalId: string,
    decision: "approved" | "rejected",
    actorId: string,
    note?: string,
  ): { readonly proposal: GoalProposalView; readonly appliedDoc: DocRecordView | null } | null {
    return this.m1Gov.settleGoalProposal(proposalId, decision, actorId, note);
  }
  // ── v3.1 KR governance delegates ──────────────────────────────────────────
  getKeyResult(krId: string) { return this.m1Kr.getKeyResult(krId); }
  listKrProposals(projectKeyOrId: string, status?: Parameters<M1KrStore["listKrProposals"]>[1]) {
    return this.m1Kr.listKrProposals(projectKeyOrId, status);
  }
  getKrProposal(proposalId: string) { return this.m1Kr.getKrProposal(proposalId); }
  createKrProposal(params: Parameters<M1KrStore["createKrProposal"]>[0]) { return this.m1Kr.createKrProposal(params); }
  rejectKrProposal(proposalId: string, actorId: string, note: string) {
    return this.m1Kr.rejectKrProposal(proposalId, actorId, note);
  }
  settleKrProposalApproval(
    proposalId: string,
    actorId: string,
    edits: Parameters<M1KrStore["settleKrProposalApproval"]>[2],
    note: string,
  ) {
    return this.m1Kr.settleKrProposalApproval(proposalId, actorId, edits, note);
  }
  adoptLegacyKr(params: Parameters<M1KrStore["adoptLegacyKr"]>[0]) { return this.m1Kr.adoptLegacyKr(params); }
  createKr(params: Parameters<M1KrStore["createKr"]>[0]) { return this.m1Kr.createKr(params); }
  updateKrDefinition(params: Parameters<M1KrStore["updateKrDefinition"]>[0]) { return this.m1Kr.updateKrDefinition(params); }
  getKrDelivery(deliveryId: string) { return this.m1Kr.getKrDelivery(deliveryId); }
  listKrDeliveries(krId: string) { return this.m1Kr.listKrDeliveries(krId); }
  listKrDeliveriesByProject(projectId: string) { return this.m1Kr.listKrDeliveriesByProject(projectId); }
  submitKrDeliveryRow(params: Parameters<M1KrStore["submitKrDeliveryRow"]>[0]) { return this.m1Kr.submitKrDeliveryRow(params); }
  acceptKrDeliveryRow(params: Parameters<M1KrStore["acceptKrDeliveryRow"]>[0]) { return this.m1Kr.acceptKrDeliveryRow(params); }
  rejectKrDeliveryRow(params: Parameters<M1KrStore["rejectKrDeliveryRow"]>[0]) { return this.m1Kr.rejectKrDeliveryRow(params); }
  withdrawKrDeliveryRow(params: Parameters<M1KrStore["withdrawKrDeliveryRow"]>[0]) { return this.m1Kr.withdrawKrDeliveryRow(params); }
  updateKrDeliveryCheck(
    deliveryId: string,
    patch: Parameters<M1KrStore["updateKrDeliveryCheck"]>[1],
  ) { return this.m1Kr.updateKrDeliveryCheck(deliveryId, patch); }
  retireKrRow(params: Parameters<M1KrStore["retireKrRow"]>[0]) { return this.m1Kr.retireKrRow(params); }
  reopenKrRow(params: Parameters<M1KrStore["reopenKrRow"]>[0]) { return this.m1Kr.reopenKrRow(params); }
  listKrNudgeCandidates(
    projectKeyOrId: string | null,
    options?: Parameters<M1KrStore["listNudgeCandidates"]>[1],
  ) { return this.m1Kr.listNudgeCandidates(projectKeyOrId, options); }

  // ── v3.1 Patrol follow-ups ────────────────────────────────────────────────
  getPatrolFollowup(followupId: string) { return this.m1Patrol.getPatrolFollowup(followupId); }
  getActivePatrolFollowup(projectId: string, conditionKey: string) {
    return this.m1Patrol.getActivePatrolFollowup(projectId, conditionKey);
  }
  listPatrolFollowups(projectId: string, options?: { readonly status?: "active" | "all" }) {
    return this.m1Patrol.listPatrolFollowups(projectId, options);
  }
  listPatrolFollowupUrges(followupId: string) { return this.m1Patrol.listPatrolFollowupUrges(followupId); }
  insertPatrolFollowup(params: Parameters<M1PatrolStore["insertPatrolFollowup"]>[0]) {
    return this.m1Patrol.insertPatrolFollowup(params);
  }
  insertPatrolFollowupUrge(params: Parameters<M1PatrolStore["insertPatrolFollowupUrge"]>[0]) {
    this.m1Patrol.insertPatrolFollowupUrge(params);
  }
  updatePatrolFollowupAfterMessage(params: Parameters<M1PatrolStore["updatePatrolFollowupAfterMessage"]>[0]) {
    this.m1Patrol.updatePatrolFollowupAfterMessage(params);
  }
  updatePatrolFollowupDeliveryState(params: Parameters<M1PatrolStore["updatePatrolFollowupDeliveryState"]>[0]) {
    this.m1Patrol.updatePatrolFollowupDeliveryState(params);
  }
  updatePatrolFollowupResponse(params: Parameters<M1PatrolStore["updatePatrolFollowupResponse"]>[0]) {
    this.m1Patrol.updatePatrolFollowupResponse(params);
  }
  closePatrolFollowupRow(params: Parameters<M1PatrolStore["closePatrolFollowupRow"]>[0]) {
    return this.m1Patrol.closePatrolFollowupRow(params);
  }

  // ── M2 delegates ──────────────────────────────────────────────────────────
  listBots() { return this.m2.listBots(); }
  getBotDetail(botId: string) { return this.m2.getBotDetail(botId); }
  createBot(input: Parameters<M2BotsFunctionsStore["createBot"]>[0], actorId: string) { return this.m2.createBot(input, actorId); }
  updateBotVersion(botId: string, input: Parameters<M2BotsFunctionsStore["updateBotVersion"]>[1], actorId: string) { return this.m2.updateBotVersion(botId, input, actorId); }
  renameBot(botId: string, name: string) { return this.m2.renameBot(botId, name); }
  freezeBotAvoid(botId: string, actorId: string) { return this.m2.freezeBotAvoid(botId, actorId); }
  setFlagshipBot(botId: string) { return this.m2.setFlagshipBot(botId); }
  acquireBotWriter(botId: string, sessionUid: string, ttlMs?: number) { return this.m2.acquireBotWriter(botId, sessionUid, ttlMs); }
  transferBotWriter(botId: string, fromSessionUid: string, toSessionUid: string, reason: string, ttlMs?: number) { return this.m2.transferBotWriter(botId, fromSessionUid, toSessionUid, reason, ttlMs); }
  takeoverBotWriter(botId: string, toSessionUid: string, reason: string, force?: boolean, ttlMs?: number) { return this.m2.takeoverBotWriter(botId, toSessionUid, reason, force, ttlMs); }
  releaseBotWriter(botId: string, fromSessionUid: string, reason: string) { return this.m2.releaseBotWriter(botId, fromSessionUid, reason); }
  mountBotFunction(botId: string, functionId: string, note: string, actorId: string) { return this.m2.mountBotFunction(botId, functionId, note, actorId); }
  unmountBotFunction(botId: string, functionId: string, actorId: string) { return this.m2.unmountBotFunction(botId, functionId, actorId); }
  listFunctions(filter?: Parameters<M2BotsFunctionsStore["listFunctions"]>[0]) { return this.m2.listFunctions(filter); }
  getFunctionDetail(functionIdOrSlug: string) { return this.m2.getFunctionDetail(functionIdOrSlug); }
  listPublishedFunctionsDetailed() { return this.m2.listPublishedFunctionsDetailed(); }
  findLinkedFunctionForScope(scopeId: string) { return this.m4.findLinkedFunctionForScope(scopeId); }
  getFunctionDraftTaskState(scope: string) { return this.m4.getFunctionDraftTaskState(scope); }
  getFunctionDraftWatermark(functionId: string) { return this.m4.getFunctionDraftWatermark(functionId); }
  setFunctionDraftWatermark(functionId: string, iso: string) { return this.m4.setFunctionDraftWatermark(functionId, iso); }
  createFunction(input: Parameters<M2BotsFunctionsStore["createFunction"]>[0], actorId: string) { return this.m2.createFunction(input, actorId); }
  importFunctionPackage(pkg: Parameters<M2BotsFunctionsStore["importFunctionPackage"]>[0], actorId: string, publishImmediately?: boolean) { return this.m2.importFunctionPackage(pkg, actorId, publishImmediately); }
  getFunctionRevision(revisionId: string) { return this.m2.getFunctionRevision(revisionId); }
  findFunctionsReferencingMemory(entryId: string) { return this.m2.findFunctionsReferencingMemory(entryId); }
  createFunctionRevisionDraft(
    functionId: string,
    input: Parameters<M2BotsFunctionsStore["createFunctionRevisionDraft"]>[1],
    actorId: string,
  ) {
    return this.m2.createFunctionRevisionDraft(functionId, input, actorId);
  }
  updateFunctionRevisionDraft(
    revisionId: string,
    patch: Parameters<M2BotsFunctionsStore["updateFunctionRevisionDraft"]>[1],
    actorId: string,
  ) {
    return this.m2.updateFunctionRevisionDraft(revisionId, patch, actorId);
  }
  submitFunctionRevisionProposal(revisionId: string, actorId: string) {
    return this.m2.submitFunctionRevisionProposal(revisionId, actorId);
  }
  publishFunctionRevision(
    revisionId: string,
    actorId: string,
    approvalId?: string | null,
    options?: Parameters<M2BotsFunctionsStore["publishFunctionRevision"]>[3],
  ) {
    return this.m2.publishFunctionRevision(revisionId, actorId, approvalId, options);
  }
  mergeFunctions(input: Parameters<M2BotsFunctionsStore["mergeFunctions"]>[0]) {
    return this.m2.mergeFunctions(input);
  }
  setFunctionStatus(functionId: string, status: Parameters<M2BotsFunctionsStore["setFunctionStatus"]>[1], actorId: string, reason?: string) { return this.m2.setFunctionStatus(functionId, status, actorId, reason); }
  recordFunctionOutcome(
    functionId: string,
    success: boolean,
    note: string,
    actor: string,
    options?: Parameters<M2BotsFunctionsStore["recordFunctionOutcome"]>[4],
  ) { return this.m2.recordFunctionOutcome(functionId, success, note, actor, options); }
  rollbackFunctionRevision(params: Parameters<M2BotsFunctionsStore["rollbackFunctionRevision"]>[0]) {
    return this.m2.rollbackFunctionRevision(params);
  }
  addFunctionCase(functionId: string, input: Parameters<M2BotsFunctionsStore["addFunctionCase"]>[1], actorId: string) { return this.m2.addFunctionCase(functionId, input, actorId); }

  // ── M3 delegates ──────────────────────────────────────────────────────────
  writeMemory(input: Parameters<M3MemoryVaultStore["writeMemory"]>[0]) { return this.m3.writeMemory(input); }
  getMemoryDetail(entryId: string) { return this.m3.getMemoryDetail(entryId); }
  listMemories(filter?: Parameters<M3MemoryVaultStore["listMemories"]>[0]) { return this.m3.listMemories(filter); }
  listBotSharedMemories(botId: string, limit?: number) { return this.m3.listBotSharedMemories(botId, limit); }
  setMemoryAiVisible(entryId: string, aiVisible: boolean) { return this.m3.setMemoryAiVisible(entryId, aiVisible); }
  /** v2.7 C2 (#5): permanent forgetting (engine enforces the human gate + `memory.forget` policy). */
  forgetMemory(params: Parameters<M3MemoryVaultStore["forgetMemory"]>[0]) { return this.m3.forgetMemory(params); }
  searchFederated(params: Parameters<M3MemoryVaultStore["searchFederated"]>[0]) { return this.m3.searchFederated(params); }
  resolveProvenance2Hop(kind: Parameters<M3MemoryVaultStore["resolveProvenance2Hop"]>[0], id: string) { return this.m3.resolveProvenance2Hop(kind, id); }
  listVaultDocs(filter?: Parameters<M3MemoryVaultStore["listVaultDocs"]>[0]) { return this.m3.listVaultDocs(filter); }
  getVaultDocDetail(docId: string) { return this.m3.getVaultDocDetail(docId); }
  setVaultDocAiVisible(docId: string, aiVisible: boolean) { return this.m3.setVaultDocAiVisible(docId, aiVisible); }
  listVaultBrokenLinks() { return this.m3.listVaultBrokenLinks(); }
  ingestVaultBatch(params: Parameters<M3MemoryVaultStore["ingestVaultBatch"]>[0]) { return this.m3.ingestVaultBatch(params); }
  listVaultImportBatches() { return this.m3.listVaultImportBatches(); }
  rollbackVaultImportBatch(batchId: string, reason: string) { return this.m3.rollbackVaultImportBatch(batchId, reason); }
  createVaultDoc(params: Parameters<M3MemoryVaultStore["createVaultDoc"]>[0]) { return this.m3.createVaultDoc(params); }
  updateVaultDocContent(params: Parameters<M3MemoryVaultStore["updateVaultDocContent"]>[0]) { return this.m3.updateVaultDocContent(params); }
  trashVaultDoc(params: Parameters<M3MemoryVaultStore["trashVaultDoc"]>[0]) { return this.m3.trashVaultDoc(params); }
  listVaultTrash() { return this.m3.listVaultTrash(); }
  restoreVaultTrash(trashId: string, actorId: string) { return this.m3.restoreVaultTrash(trashId, actorId); }
  purgeVaultTrash(params: Parameters<M3MemoryVaultStore["purgeVaultTrash"]>[0]) { return this.m3.purgeVaultTrash(params); }
  listVaultTags(limit?: number) { return this.m3.listVaultTags(limit); }
  backfillVaultTags() { return this.m3.backfillVaultTags(); }
  linkMemories(input: Parameters<M3MemoryVaultStore["linkMemories"]>[0]) { return this.m3.linkMemories(input); }
  buildMemoryLinksBatch(input?: Parameters<M3MemoryVaultStore["buildMemoryLinksBatch"]>[0]) { return this.m3.buildMemoryLinksBatch(input); }
  getDualBrainGraph(params?: Parameters<M3MemoryVaultStore["getDualBrainGraph"]>[0]) { return this.m3.getDualBrainGraph(params); }
  assembleInjectContext(params: Parameters<M3MemoryVaultStore["assembleInjectContext"]>[0]) { return this.m3.assembleInjectContext(params); }
  evaluatePushCandidates(params: Parameters<M3MemoryVaultStore["evaluatePushCandidates"]>[0]) { return this.m3.evaluatePushCandidates(params); }

  // ── M4 delegates ──────────────────────────────────────────────────────────
  createProposal(input: Parameters<M4DecisionEvolutionStore["createProposal"]>[0]) { return this.m4.createProposal(input); }
  listReadyProposalsByProposer(proposedBy: string, limit?: number) {
    return this.m4.listReadyProposalsByProposer(proposedBy, limit);
  }
  runPreflightForProposal(proposalId: string) { return this.m4.runPreflightForProposal(proposalId); }
  getProposal(proposalId: string) { return this.m4.getProposal(proposalId); }
  getEvolutionInbox() { return this.m4.getEvolutionInbox(); }
  listDistilledSignals(params?: { readonly limit?: number; readonly offset?: number }) { return this.m4.listDistilledSignals(params); }
  setAdmissionAiDelegation(proposalId: string, delegation: Parameters<M4DecisionEvolutionStore["setAdmissionAiDelegation"]>[1]) { return this.m4.setAdmissionAiDelegation(proposalId, delegation); }
  reconcilePendingAiDelegations() { return this.m4.reconcilePendingAiDelegations(); }
  getAiTask(taskId: string) { return this.m4.getAiTask(taskId); }
  adoptProposal(params: Parameters<M4DecisionEvolutionStore["adoptProposal"]>[0]) { return this.m4.adoptProposal(params); }
  rejectProposal(params: Parameters<M4DecisionEvolutionStore["rejectProposal"]>[0]) { return this.m4.rejectProposal(params); }
  snoozeProposal(params: Parameters<M4DecisionEvolutionStore["snoozeProposal"]>[0]) { return this.m4.snoozeProposal(params); }
  recordConversationCaseTag(params: Parameters<M4DecisionEvolutionStore["recordConversationCaseTag"]>[0]) { return this.m4.recordConversationCaseTag(params); }
  enqueueAiTask(params: Parameters<M4DecisionEvolutionStore["enqueueAiTask"]>[0]) { return this.m4.enqueueAiTask(params); }
  listAiTasks(limit?: number) { return this.m4.listAiTasks(limit); }
  leaseNextAiTask(options?: Parameters<M4DecisionEvolutionStore["leaseNextAiTask"]>[0]) {
    return this.m4.leaseNextAiTask(options);
  }
  completeAiTask(taskId: string, actualUnits: number, result: Record<string, unknown>) { return this.m4.completeAiTask(taskId, actualUnits, result); }
  parkAiTask(taskId: string, reasonCode: string, detail: Record<string, unknown>) { return this.m4.parkAiTask(taskId, reasonCode, detail); }
  resolveParkedAiTask(
    taskId: string,
    action: Parameters<M4DecisionEvolutionStore["resolveParkedAiTask"]>[1],
    resolvedBy: string,
    note?: string,
  ) {
    return this.m4.resolveParkedAiTask(taskId, action, resolvedBy, note);
  }
  // v2.7 C6: `recordUnmountFeedbackSignal` delegation removed together with the m4 implementation.
  listPendingHighRiskApprovals() { return this.m4.listPendingHighRiskApprovals(); }
  decideHighRiskApproval(params: Parameters<M4DecisionEvolutionStore["decideHighRiskApproval"]>[0]) { return this.m4.decideHighRiskApproval(params); }
  getVaultCategoryVocabulary(limit?: number) { return this.m4.getVaultCategoryVocabulary(limit); }
  getAnalysisOverview() { return this.m4.getAnalysisOverview(); }
  countActiveAnalysisBatches() { return this.m4.countActiveAnalysisBatches(); }
  pullNextAnalysisBatch(params: Parameters<M4DecisionEvolutionStore["pullNextAnalysisBatch"]>[0]) { return this.m4.pullNextAnalysisBatch(params); }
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
  markSessionAnalyst(
    sessionUidOrHostSid: string,
    options?: Parameters<M4DecisionEvolutionStore["markSessionAnalyst"]>[1],
  ) {
    return this.m4.markSessionAnalyst(sessionUidOrHostSid, options);
  }
  reportAnalysisBatch(params: Parameters<M4DecisionEvolutionStore["reportAnalysisBatch"]>[0]) { return this.m4.reportAnalysisBatch(params); }
  updateAnalysisBatchProgress(batchId: string, patch: Parameters<M4DecisionEvolutionStore["updateAnalysisBatchProgress"]>[1]) {
    return this.m4.updateAnalysisBatchProgress(batchId, patch);
  }
  failAnalysisBatch(
    batchId: string,
    errorMessage: string,
    processedCount?: number,
    phase?: "failed" | "aborted",
  ) {
    return this.m4.failAnalysisBatch(batchId, errorMessage, processedCount, phase);
  }
  reapStaleAnalysisBatches(
    activeBatchIds: ReadonlySet<string>,
    staleMs?: number,
    options?: { readonly onlyBackendRunner?: boolean },
  ) {
    return this.m4.reapStaleAnalysisBatches(activeBatchIds, staleMs, options);
  }
  interruptRunningBatchesOnDispose(
    activeBatchIds?: ReadonlySet<string>,
    reason?: string,
  ): number {
    return this.m4.interruptRunningBatchesOnDispose(activeBatchIds, reason);
  }

  // ── M5 delegates ──────────────────────────────────────────────────────────
  listExecutors() { return this.m5.listExecutors(); }
  getExecutor(executorId: string) { return this.m5.getExecutor(executorId); }
  upsertExecutor(input: Parameters<M5ExecutorsPolicyStore["upsertExecutor"]>[0]) { return this.m5.upsertExecutor(input); }
  updateExecutorProbe(executorId: string, status: Parameters<M5ExecutorsPolicyStore["updateExecutorProbe"]>[1], detail: string) {
    return this.m5.updateExecutorProbe(executorId, status, detail);
  }
  deleteExecutor(executorId: string) { return this.m5.deleteExecutor(executorId); }

  // ── v3.2 Remote Station delegates (runtime nodes + station tasks) ─────────
  listRuntimeNodes() { return this.m5Stations.listRuntimeNodes(); }
  getRuntimeNode(nodeId: string) { return this.m5Stations.getRuntimeNode(nodeId); }
  insertRuntimeNode(input: Parameters<M5RuntimeStationStore["insertRuntimeNode"]>[0]) { return this.m5Stations.insertRuntimeNode(input); }
  updateRuntimeNodeRow(nodeId: string, patch: Parameters<M5RuntimeStationStore["updateRuntimeNodeRow"]>[1]) { return this.m5Stations.updateRuntimeNodeRow(nodeId, patch); }
  recordRuntimeNodeProbe(nodeId: string, update: Parameters<M5RuntimeStationStore["recordRuntimeNodeProbe"]>[1]) { return this.m5Stations.recordRuntimeNodeProbe(nodeId, update); }
  deleteRuntimeNodeRow(nodeId: string) { return this.m5Stations.deleteRuntimeNodeRow(nodeId); }
  countActiveMembershipsForRuntimeNode(nodeId: string) { return this.m5Stations.countActiveMembershipsForRuntimeNode(nodeId); }
  countActiveStationTasksForNode(nodeId: string) { return this.m5Stations.countActiveStationTasksForNode(nodeId); }
  setMembershipRuntimeNode(membershipId: string, runtimeNodeId: string | null) { return this.m5Stations.setMembershipRuntimeNode(membershipId, runtimeNodeId); }
  getMembershipRuntimeNode(membershipId: string) { return this.m5Stations.getMembershipRuntimeNode(membershipId); }
  createStationTaskRow(input: Parameters<M5RuntimeStationStore["createStationTaskRow"]>[0]) { return this.m5Stations.createStationTaskRow(input); }
  findStationTaskByRoomMembership(roomMessageId: string, membershipId: string) { return this.m5Stations.findStationTaskByRoomMembership(roomMessageId, membershipId); }
  getStationTask(taskId: string) { return this.m5Stations.getStationTask(taskId); }
  listStationTasks(opts?: Parameters<M5RuntimeStationStore["listStationTasks"]>[0]) { return this.m5Stations.listStationTasks(opts); }
  listActiveStationTasks() { return this.m5Stations.listActiveStationTasks(); }
  updateStationTaskRow(taskId: string, patch: Parameters<M5RuntimeStationStore["updateStationTaskRow"]>[1]) { return this.m5Stations.updateStationTaskRow(taskId, patch); }
  markStationTaskReplied(taskId: string, update: Parameters<M5RuntimeStationStore["markStationTaskReplied"]>[1]) { return this.m5Stations.markStationTaskReplied(taskId, update); }
  deleteDecider(deciderId: string) { return this.m5.deleteDecider(deciderId); }
  listPolicies() { return this.m5.listPolicies(); }
  createPolicy(input: Parameters<M5ExecutorsPolicyStore["createPolicy"]>[0]) { return this.m5.createPolicy(input); }
  revokePolicy(policyId: string, reason?: string) { return this.m5.revokePolicy(policyId, reason); }
  listAudits(limit?: number) { return this.m5.listAudits(limit); }
  createOutboundApproval(params: Parameters<M5ExecutorsPolicyStore["createOutboundApproval"]>[0]) {
    return this.m5.createOutboundApproval(params);
  }
  approveOutboundRequest(approvalId: string, actorId: string) { return this.m5.approveOutboundRequest(approvalId, actorId); }
  isOutboundApprovalVerified(approvalId: string, executorId: string) { return this.m5.isOutboundApprovalVerified(approvalId, executorId); }
  // v2.7 C2 (#7) — destructive system intents (human-gated at the engine layer).
  createDestructiveIntent(input: Parameters<M5ExecutorsPolicyStore["createDestructiveIntent"]>[0]) {
    return this.m5.createDestructiveIntent(input);
  }
  decideDestructiveIntent(params: Parameters<M5ExecutorsPolicyStore["decideDestructiveIntent"]>[0]) {
    return this.m5.decideDestructiveIntent(params);
  }
  listDestructiveIntents(filter?: Parameters<M5ExecutorsPolicyStore["listDestructiveIntents"]>[0]) {
    return this.m5.listDestructiveIntents(filter);
  }
  getDestructiveIntent(intentId: string) { return this.m5.getDestructiveIntent(intentId); }
  listBudgets() { return this.m5.listBudgets(); }
  setBudgetLimit(scope: string, limitUnits: number) { return this.m5.setBudgetLimit(scope, limitUnits); }
  listDeciders() { return this.m5.listDeciders(); }
  recordDeciderCall(params: Parameters<M5ExecutorsPolicyStore["recordDeciderCall"]>[0]) { return this.m5.recordDeciderCall(params); }
  upsertDecider(input: Parameters<M5ExecutorsPolicyStore["upsertDecider"]>[0]) { return this.m5.upsertDecider(input); }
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
  listBackups(): readonly TieredBackupManifestPortView[] {
    return this.m5.listBackups();
  }

  // ── v2.5 Corpus v3 Read-Only Queries, Governance, Tokens & Adapters ──────
  searchCorpusCascade(params: CorpusCascadeSearchPortParams): CorpusCascadeSearchPortResult {
    return this._corpusV3.searchCascade(params);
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

  getCorpusStorageStats(tieringConfig?: CorpusTieringConfig): CorpusStorageStatsView {
    return this._corpusV3.getStorageStats(tieringConfig);
  }

  listCorpusVolumesWithDiskCheck(): readonly CorpusVolumeView[] {
    return this._corpusV3.listVolumesWithDiskCheck();
  }

  checkCorpusFtsIntegrity(): CorpusFtsIntegrityView {
    return this._corpusV3.checkFtsIntegrity();
  }

  listCorpusSourceWatermarks(host?: string): readonly CorpusSourceWatermarkPortView[] {
    return this._corpusV3.listSourceWatermarks(host);
  }

  isCorpusSessionTombstoned(host: string, sessionId: string): boolean {
    return this._corpusV3.isTombstoned(host, sessionId);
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

  recordCorpusAccess(input: Parameters<M5CorpusGovernanceStore["recordCorpusAccess"]>[0]) {
    return this.m5Corpus.recordCorpusAccess(input);
  }
  listCorpusAccessLogs(
    limit?: number,
    filter?: Parameters<M5CorpusGovernanceStore["listCorpusAccessLogs"]>[1],
  ) {
    return this.m5Corpus.listCorpusAccessLogs(limit, filter);
  }
  createIngestToken(input: Parameters<M5CorpusGovernanceStore["createIngestToken"]>[0]) {
    return this.m5Corpus.createIngestToken(input);
  }
  listIngestTokens() {
    return this.m5Corpus.listIngestTokens();
  }
  revokeIngestToken(tokenId: string) {
    return this.m5Corpus.revokeIngestToken(tokenId);
  }
  verifyIngestToken(
    plainToken: string,
    options?: Parameters<M5CorpusGovernanceStore["verifyIngestToken"]>[1],
  ) {
    return this.m5Corpus.verifyIngestToken(plainToken, options);
  }
  upsertAdapterState(input: Parameters<M5CorpusGovernanceStore["upsertAdapterState"]>[0]) {
    return this.m5Corpus.upsertAdapterState(input);
  }
  listAdapterStates() {
    return this.m5Corpus.listAdapterStates();
  }

  // ── v2.5 Managed Storage Locations, Relocation & Disk Self-Healing ───────
  getStorageLocations(): StorageLocationsConfig {
    return this.locationManager.getLocations();
  }
  preflightStorageRelocation(kind: ManagedStorageKind, targetPath: string): RelocationPreflightResult {
    return this.locationManager.preflightRelocation(kind, targetPath);
  }
  startStorageRelocation(params: {
    readonly kind: ManagedStorageKind;
    readonly targetPath: string;
    readonly cleanupSource?: boolean;
    readonly actorId: string;
  }) {
    return this.locationManager.startRelocation(params);
  }
  getStorageRelocationJob(jobId: string): RelocationJobView | null {
    return this.locationManager.getRelocationJob(jobId);
  }
  getActiveStorageRelocationJob(): RelocationJobView | null {
    return this.locationManager.getActiveRelocationJob();
  }
  listStorageRelocationJobs(limit?: number): readonly RelocationJobView[] {
    return this.locationManager.listRelocationJobs(limit);
  }
  waitForStorageRelocation(jobId?: string): Promise<RelocationJobView | null> {
    return this.locationManager.waitForRelocation(jobId);
  }
  reconcileManagedStorage(options?: { readonly force?: boolean }): StorageReconcileReport {
    return this.locationManager.reconcileManagedStorage(options);
  }
  listMissingVaultDocs(): readonly VaultMissingDocView[] {
    return this.locationManager.listMissingVaultDocs();
  }
  restoreMissingVaultDoc(docId: string, actorId: string) {
    return this.locationManager.restoreMissingVaultDoc(docId, actorId);
  }
  confirmDeleteMissingVaultDoc(docId: string, reason: string, actorId: string) {
    return this.locationManager.confirmDeleteMissingVaultDoc(docId, reason, actorId);
  }
  rebindMissingVaultRoot(rootFingerprint: string, newRootPath: string, actorId: string) {
    return this.locationManager.rebindMissingVaultRoot(rootFingerprint, newRootPath, actorId);
  }

  // ── M5 Attention delegates ────────────────────────────────────────────────
  enqueueAttention(input: Parameters<M5AttentionStore["enqueueAttention"]>[0]) {
    return this.m5Attention.enqueueAttention(input);
  }
  getAttentionItem(attentionId: string) {
    return this.m5Attention.getAttentionItem(attentionId);
  }
  updateAttentionStatus(
    attentionId: string,
    status: Parameters<M5AttentionStore["updateAttentionStatus"]>[1],
    patch?: Parameters<M5AttentionStore["updateAttentionStatus"]>[2],
  ) {
    return this.m5Attention.updateAttentionStatus(attentionId, status, patch);
  }
  listAttentionItems(filter?: Parameters<M5AttentionStore["listAttentionItems"]>[0]) {
    return this.m5Attention.listAttentionItems(filter);
  }
  getAttentionState(
    targetKind: Parameters<M5AttentionStore["getAttentionState"]>[0],
    targetId: string,
    topicKey: string,
  ) {
    return this.m5Attention.getAttentionState(targetKind, targetId, topicKey);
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
