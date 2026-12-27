import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import {
  COMPANION_CORE_MEMORY_AUTHOR_KINDS,
  COMPANION_CORE_MEMORY_CATEGORIES,
  COMPANION_CORE_MEMORY_LIMITS,
  COMPANION_CORE_MEMORY_STATUSES,
  CompanionCoreMemoryError,
  type CompanionCoreMemoryCategory,
  type CompanionCoreMemoryEntry,
} from "../src/domain/companion-core-memory.ts";
import type { DomainResult } from "../src/domain/types.ts";
import { CompanionCoreMemoryStore } from "../src/storage/companion-core-memory-store.ts";
import { CompanionSelfStore } from "../src/storage/companion-self-store.ts";
import { ensureMigrations, loadMigrations } from "../src/storage/migrator.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

import { readdirSync } from "node:fs";
const CONTROL_SQL_FILES = readdirSync(new URL("../src/storage/migrations/control", import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name));
const CONTROL_MIGRATION_COUNT = CONTROL_SQL_FILES.length;
const CONTROL_MAX_VERSION = Math.max(...CONTROL_SQL_FILES.map((name) => Number.parseInt(name, 10)));
const controlMigrationsAfter = (version: number): number => CONTROL_SQL_FILES.filter((name) => Number.parseInt(name, 10) > version).length;
const ALL_MIGRATION_COUNT = ["control", "memory", "corpus"].reduce((total, kind) => total + readdirSync(new URL(`../src/storage/migrations/${kind}`, import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name)).length, 0);

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function tempDir(prefix = "sf-core-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

const OWNER = "owner";
const COMPANION = "cmp_core_test";
const T0 = "2026-12-21T10:00:00.000Z";
const T1 = "2026-12-21T10:01:00.000Z";
const T2 = "2026-12-21T10:02:00.000Z";
const MIGRATION_NAME = "0028_v43_companion_core_memory.sql";
const LIMITS = COMPANION_CORE_MEMORY_LIMITS;

function makeClock(start = T0, stepMs = 1000) {
  let current = Date.parse(start);
  return {
    now: () => {
      const value = new Date(current).toISOString();
      current += stepMs;
      return value;
    },
    advance(ms = stepMs): string {
      current += ms;
      return new Date(current).toISOString();
    },
    peek: () => new Date(current).toISOString(),
  };
}

function openDb(file: string): SqlDatabase {
  const db = openSqlite(file, { busyTimeoutMs: 5000 });
  cleanups.push(() => {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  });
  return db;
}

function memoryDb(): SqlDatabase {
  const db = openSqlite(":memory:");
  cleanups.push(() => {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  });
  return db;
}

interface Env {
  readonly dir: string;
  readonly file: string;
  readonly storage: SqliteStorage;
  readonly db: SqlDatabase;
  readonly store: CompanionCoreMemoryStore;
  readonly clock: { now: () => string; advance: (ms?: number) => string; peek: () => string };
  readonly nextId: () => string;
  readonly closeStorage: () => void;
}

function makeEnv(options: {
  readonly now?: () => string;
  readonly companionId?: string;
  readonly ownerId?: string;
  readonly prefix?: string;
  readonly idPrefix?: string;
} = {}): Env {
  const dir = tempDir(options.prefix ?? "sf-core-");
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  let closed = false;
  const closeStorage = () => {
    if (!closed) {
      closed = true;
      storage.close();
    }
  };
  cleanups.push(() => {
    try {
      closeStorage();
    } catch {
      /* already closed */
    }
  });
  const clock = makeClock();
  let seq = 0;
  const idPrefix = options.idPrefix ?? "cm";
  const nextId = () => `${idPrefix}_${String(++seq).padStart(4, "0")}`;
  const store = new CompanionCoreMemoryStore(storage.controlDb, {
    ownerId: options.ownerId ?? OWNER,
    companionId: options.companionId ?? COMPANION,
    now: options.now ?? clock.now,
    newId: nextId,
  });
  return {
    dir,
    file: join(dir, "control.sqlite"),
    storage,
    db: storage.controlDb,
    store,
    clock,
    nextId,
    closeStorage,
  };
}

function expectOk<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  expect(result.effects).toEqual([]);
  return result.data;
}

function expectFail(result: DomainResult<unknown>, code: string): void {
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.code).toBe(code);
    expect(result.effects).toEqual([]);
  }
}

function expectStoreError(fn: () => unknown, code: string): void {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(CompanionCoreMemoryError);
  expect((thrown as CompanionCoreMemoryError).code).toBe(code);
}

function create(store: CompanionCoreMemoryStore, text: string, category: CompanionCoreMemoryCategory = "owner", extra: Record<string, unknown> = {}): CompanionCoreMemoryEntry {
  return expectOk(store.createOwnerEntry({ text, category, ...extra } as Parameters<CompanionCoreMemoryStore["createOwnerEntry"]>[0]));
}

function propose(store: CompanionCoreMemoryStore, text: string, category: CompanionCoreMemoryCategory = "preference", extra: Record<string, unknown> = {}): CompanionCoreMemoryEntry {
  return expectOk(store.proposeFromCompanion({ text, category, ...extra } as Parameters<CompanionCoreMemoryStore["proposeFromCompanion"]>[0]));
}

function countRows(db: SqlDatabase, where: string, ...params: unknown[]): number {
  const row = db.prepare(`SELECT count(*) AS n FROM sf_companion_core_memory WHERE ${where}`).get(...params);
  return Number(row?.n ?? 0);
}

async function raceWaitFor(worker: Worker, expectedType: string): Promise<Record<string, unknown>> {
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`worker timed out waiting for ${expectedType}`)), 20_000);
    const onMessage = (message: Record<string, unknown>) => {
      if (message.type !== expectedType) return;
      clearTimeout(timer);
      worker.off("message", onMessage);
      worker.off("error", onError);
      resolve(message);
    };
    const onError = (error: Error) => {
      clearTimeout(timer);
      worker.off("message", onMessage);
      reject(error);
    };
    worker.on("message", onMessage);
    worker.on("error", onError);
  });
}

interface RaceResult {
  readonly ok: boolean;
  readonly code: string | null;
  readonly id: string | null;
  readonly status: string | null;
  readonly version: number | null;
  readonly message: string | null;
}

async function runRace(file: string, actions: readonly Record<string, unknown>[], prefix: string): Promise<RaceResult[]> {
  const workerUrl = new URL("./helpers/companion-core-memory-race-worker.mjs", import.meta.url);
  const start = new SharedArrayBuffer(4);
  const workers: Worker[] = [];
  try {
    for (let i = 0; i < actions.length; i += 1) {
      const worker = new Worker(workerUrl, {
        workerData: {
          dbPath: file,
          ownerId: OWNER,
          companionId: COMPANION,
          action: actions[i],
          start,
          newId: `cm_${prefix}_${i}`,
        },
      });
      workers.push(worker);
      cleanups.push(() => {
        void worker.terminate();
      });
      const ready = await raceWaitFor(worker, "ready");
      expect(ready.type).toBe("ready");
    }
    const done = workers.map((worker) => raceWaitFor(worker, "done"));
    Atomics.store(new Int32Array(start), 0, 1);
    Atomics.notify(new Int32Array(start), 0, workers.length);
    return (await Promise.all(done)) as unknown as RaceResult[];
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate().catch(() => undefined)));
  }
}

// ── Migration / manifest ─────────────────────────────────────────────────────────────────────

describe("0028 core memory migration and manifest", () => {
  it("M1: manifest is control v35 / 48 SQL files; additive tables, indexes and guards are present", () => {
    const control = loadMigrations("control");
    expect(control).toHaveLength(CONTROL_MIGRATION_COUNT);
    expect(control[26]!.name).toBe("0027_v42_companion_attempts.sql");
    expect(control[26]!.version).toBe(27);
    expect(control[27]!.name).toBe(MIGRATION_NAME);
    expect(control[27]!.version).toBe(28);
    expect(control[28]!.name).toBe("0029_v44_companion_thread_summaries.sql");
    expect(control[28]!.version).toBe(29);
    expect(control[29]!.name).toBe("0030_v45_companion_capability_registry.sql");
    expect(control[29]!.version).toBe(30);
    expect(control[30]!.name).toBe("0031_v46_companion_record_validity.sql");
    expect(control[30]!.version).toBe(31);
    expect(control[31]!.name).toBe("0032_v47_companion_capability_invocations.sql");
    expect(control[31]!.version).toBe(32);
    expect(control[32]!.name).toBe("0033_v48_companion_capability_owner_confirm.sql");
    expect(control[32]!.version).toBe(33);
    expect(control[33]!.name).toBe("0034_v49_companion_proposal_dismissals.sql");
    expect(control[33]!.version).toBe(34);
    expect(control[34]!.name).toBe("0035_v50_companion_summary_auto_policy.sql");
    expect(control[35]!.name).toBe("0036_v51_companion_forgotten_messages.sql");
    expect(control[36]!.name).toBe("0037_v52_companion_self_taints.sql");
    expect(control[37]!.name).toBe("0038_v53_companion_summary_candidates.sql");
    expect(control[37]!.name).toBe("0038_v53_companion_summary_candidates.sql");
    expect(control[35]!.version).toBe(36);
    expect(control[36]!.version).toBe(37);
    expect(control[37]!.version).toBe(38);
    expect(control[37]!.version).toBe(38);
    expect(control[34]!.version).toBe(35);
    expect(loadMigrations("memory")).toHaveLength(11);
    expect(loadMigrations("corpus")).toHaveLength(5);
    expect(control.length + 11 + 5).toBe(ALL_MIGRATION_COUNT);

    const db = memoryDb();
    expect(ensureMigrations(db, "control")).toEqual({ applied: CONTROL_MIGRATION_COUNT, version: CONTROL_MAX_VERSION });
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN "
      + "('sf_companion_core_memory','sf_companion_core_memory_binding') ORDER BY name",
    ).all().map((row) => String(row.name));
    expect(tables).toEqual(["sf_companion_core_memory", "sf_companion_core_memory_binding"]);

    const columns = db.prepare("PRAGMA table_info(sf_companion_core_memory)").all().map((row) => String(row.name));
    expect(columns).toEqual(expect.arrayContaining([
      "id", "owner_id", "category", "text", "source_refs_json", "author_kind", "proposed_by",
      "approved_by", "status", "version", "supersedes_id", "decision_note", "created_at",
      "updated_at", "activated_at", "retired_at",
    ]));
    // No fact/FTS/thread tables are duplicated or referenced by the new schema.
    const coreSql = String(db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='sf_companion_core_memory'",
    ).get()?.sql ?? "");
    expect(coreSql).not.toMatch(/sf_companion_records|sf_companion_self|sf_companion_profile|fts/i);

    const triggerNames = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name IN "
      + "('sf_companion_core_memory','sf_companion_core_memory_binding') ORDER BY name",
    ).all().map((row) => String(row.name));
    expect(triggerNames).toEqual(expect.arrayContaining([
      "trg_sf_companion_core_memory_binding_no_update",
      "trg_sf_companion_core_memory_binding_no_delete",
      "trg_sf_companion_core_memory_no_delete",
      "trg_sf_companion_core_memory_owner_binding",
      "trg_sf_companion_core_memory_insert_guard",
      "trg_sf_companion_core_memory_supersedes_insert_guard",
      "trg_sf_companion_core_memory_source_refs_guard",
      "trg_sf_companion_core_memory_active_insert_quota",
      "trg_sf_companion_core_memory_pending_insert_quota",
      "trg_sf_companion_core_memory_active_update_quota",
      "trg_sf_companion_core_memory_content_immutable",
      "trg_sf_companion_core_memory_supersedes_guard",
      "trg_sf_companion_core_memory_transition",
      "trg_sf_companion_core_memory_terminal_immutable",
    ]));

    const indexes = db.prepare("PRAGMA index_list('sf_companion_core_memory')").all();
    const byName = (name: string) => indexes.find((row) => String(row.name) === name);
    expect(Number(byName("uq_sf_companion_core_memory_active_text")?.unique)).toBe(1);
    expect(Number(byName("uq_sf_companion_core_memory_active_text")?.partial)).toBe(1);
    expect(Number(byName("uq_sf_companion_core_memory_supersedes")?.unique)).toBe(1);
    expect(Number(byName("uq_sf_companion_core_memory_supersedes")?.partial)).toBe(1);
    expect(byName("idx_sf_companion_core_memory_history")).toBeTruthy();

    // Closed exported whitelists line up with the SQL CHECK lists.
    expect([...COMPANION_CORE_MEMORY_CATEGORIES]).toEqual(["owner", "relationship", "agreement", "preference", "boundary"]);
    expect([...COMPANION_CORE_MEMORY_STATUSES]).toEqual(["active", "retired", "proposed", "rejected", "withdrawn"]);
    expect([...COMPANION_CORE_MEMORY_AUTHOR_KINDS]).toEqual(["owner", "companion_model"]);
    expect(LIMITS).toMatchObject({ textMaxChars: 500, maxActiveEntries: 32, maxActiveTextChars: 6000, maxPendingProposals: 16, maxSourceRefs: 8, maxSourceRefChars: 160 });
  });

  it("M2: a real v27 database upgrades to v34 losslessly with all older companion tables byte-identical", () => {
    const dir = tempDir("sf-core-upgrade-");
    const file = join(dir, "control.sqlite");
    const raw = openDb(file);
    const all = loadMigrations("control");
    for (const migration of all.filter((m) => m.version <= 27)) {
      raw.exec(migration.sql);
      raw.prepare("INSERT INTO sf_migrations(version,name,checksum,applied_at) VALUES (?,?,?,?)")
        .run(migration.version, migration.name, migration.checksum, T0);
      raw.exec(`PRAGMA user_version = ${migration.version}`);
    }
    raw.prepare(
      "INSERT INTO sf_companion_profile(singleton,schema_version,id,created_at,model_ref,quiet,allow_context) VALUES (1,1,?,?,?,?,?)",
    ).run("sf_legacy", T0, "provider/legacy-model", 1, 1);
    raw.prepare(
      "INSERT INTO sf_companion_identity(singleton,id,created_at,owner_id,profile_id,bound_at) VALUES (1,?,?,?,?,?)",
    ).run("sf_legacy", T0, OWNER, "sf_legacy", T0);
    raw.prepare("INSERT INTO sf_companion_threads(id,title,created_at,updated_at) VALUES ('thr_old','旧线程',?,?)").run(T0, T0);
    raw.prepare(
      "INSERT INTO sf_companion_messages(seq,id,thread_id,request_id,request_hash,role,text,created_at,details) VALUES (1,'cm_old','thr_old','req_old',NULL,'user','旧消息正文',?,NULL)",
    ).run(T0);
    raw.prepare(
      "INSERT INTO sf_companion_records(seq,id,kind,text,due_at,done,created_at,updated_at,message_id,version,current) VALUES (1,'cr_old','memory','旧记录正文',NULL,0,?,?,'cm_old',1,1)",
    ).run(T0, T0);
    raw.prepare(
      `INSERT INTO sf_companion_self_revisions(
         id, companion_id, revision, status, author_kind, proposed_by, approved_by, reviewed_by,
         decision_note, expression, personality, work_principles, relationship_boundaries,
         parent_revision_id, rollback_of_revision_id, source_refs_json, created_at, updated_at,
         activated_at, retired_at, reviewed_at, version
       ) VALUES ('self_old',?,1,'active','owner',?,?,?,NULL,'清晰','沉稳','先核实','尊重边界',NULL,NULL,'[]',?,?,?,NULL,?,1)`,
    ).run("sf_legacy", OWNER, OWNER, OWNER, T0, T0, T0, T0);
    raw.prepare(
      `INSERT INTO sf_companion_action_capabilities(
         id, owner_id, action, target_kind, target_id, target_revision, bubble_id, issued_by_kind,
         issued_by_id, nonce, token_hash, ttl_seconds, created_at, expires_at, consumed_at,
         consumed_outcome, revoked_at, revoke_reason, version
       ) VALUES ('cac_old','owner','proposal.confirm','proposal','prop_old','n:1',NULL,'owner','owner',NULL,?,10,?,?,NULL,NULL,NULL,NULL,1)`,
    ).run("a".repeat(64), T0, "2026-12-21T10:00:10.000Z");
    raw.prepare(
      `INSERT INTO sf_companion_attempts(
         id, owner_id, request_id, thread_id, surface, input_digest, state, created_at, updated_at, version
       ) VALUES ('att_old','owner','req_old','thr_old','home',?,'requested',?,?,1)`,
    ).run("b".repeat(64), T0, T0);
    const tables = [
      "sf_companion_profile", "sf_companion_identity", "sf_companion_threads",
      "sf_companion_messages", "sf_companion_records", "sf_companion_self_revisions",
      "sf_companion_action_capabilities", "sf_companion_action_capability_audit",
      "sf_companion_attempts", "sf_companion_model_runs",
    ];
    const before = Object.fromEntries(tables.map((table) => [table, raw.prepare(`SELECT * FROM ${table}`).all()]));
    expect(Number(raw.prepare("PRAGMA user_version").get()?.user_version)).toBe(27);
    raw.close();

    const db = openDb(file);
    expect(ensureMigrations(db, "control")).toEqual({ applied: controlMigrationsAfter(27), version: CONTROL_MAX_VERSION });
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    for (const table of tables) {
      if (table === "sf_companion_records") {
        // v31 appends valid_until (NULL for every old row); all original columns stay identical.
        expect(db.prepare(
          "SELECT seq,id,kind,text,due_at,done,created_at,updated_at,message_id,version,current FROM sf_companion_records ORDER BY seq",
        ).all()).toEqual(before[table]);
      } else {
        expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual(before[table]);
      }
    }
    const ledger = db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=28").get();
    expect(ledger?.name).toBe(MIGRATION_NAME);
    expect(ledger?.checksum).toBe(all[27]!.checksum);
    expect(countRows(db, "1=1")).toBe(0);
    expect(Number(db.prepare("SELECT count(*) AS n FROM sf_companion_core_memory_binding").get()?.n)).toBe(0);
    expect(ensureMigrations(db, "control")).toEqual({ applied: 0, version: CONTROL_MAX_VERSION });

    const clock = makeClock();
    const store = new CompanionCoreMemoryStore(db, { ownerId: OWNER, companionId: COMPANION, now: clock.now });
    const entry = create(store, "升级后新增的核心记忆", "agreement");
    expect(entry.status).toBe("active");
    expect(db.prepare("SELECT text FROM sf_companion_records WHERE id='cr_old'").get()?.text).toBe("旧记录正文");
    expect(ensureMigrations(db, "control")).toEqual({ applied: 0, version: CONTROL_MAX_VERSION });
  });

  it("R1: reopening persists entries; a different ownerId or Companion identity binding is rejected", () => {
    const env = makeEnv();
    const a = create(env.store, "主人喜欢先看结论。", "preference", { sourceRefs: ["records:cr_1"] });
    const boundAt = env.store.getBinding().boundAt;
    expect(env.store.getBinding()).toEqual({ ownerId: OWNER, companionId: COMPANION, boundAt });
    env.closeStorage();

    const file = join(env.dir, "control.sqlite");
    const db = openDb(file);
    const clock = makeClock();
    const reopened = new CompanionCoreMemoryStore(db, { ownerId: OWNER, companionId: COMPANION, now: clock.now });
    expect(reopened.getBinding()).toEqual({ ownerId: OWNER, companionId: COMPANION, boundAt });
    expect(reopened.get(a.id)).toEqual(a);
    expect(reopened.listActive()).toEqual([a]);
    expect(() => new CompanionCoreMemoryStore(db, { ownerId: "intruder" })).toThrow(CompanionCoreMemoryError);
    try {
      new CompanionCoreMemoryStore(db, { ownerId: "intruder" });
    } catch (error) {
      expect((error as CompanionCoreMemoryError).code).toBe("CORE_MEMORY_CONFLICT");
    }
    expect(db.prepare("SELECT owner_id FROM sf_companion_core_memory_binding WHERE singleton=1").get()?.owner_id).toBe(OWNER);

    // A core store also refuses an ownerId that disagrees with the already-bound Companion identity.
    const dir2 = tempDir("sf-core-self-bind-");
    const storage2 = SqliteStorage.open({ dataDir: dir2, lock: false, memoryAccessRetention: false });
    cleanups.push(() => {
      try {
        storage2.close();
      } catch {
        /* already closed */
      }
    });
    const selfStore = new CompanionSelfStore(storage2.controlDb, { ownerId: OWNER });
    expect(selfStore.getIdentity().ownerId).toBe(OWNER);
    expect(() => new CompanionCoreMemoryStore(storage2.controlDb, { ownerId: "another_owner" })).toThrow(CompanionCoreMemoryError);
    expect(Number(storage2.controlDb.prepare("SELECT count(*) AS n FROM sf_companion_core_memory_binding").get()?.n)).toBe(0);
  });
});

// ── Owner entries: create/list/get/supersede/retire ───────────────────────────────────────────

describe("owner-authored core memory", () => {
  it("O1: createOwnerEntry writes an active owner-approved row, reachable via get/listActive/effective", () => {
    const env = makeEnv();
    const entry = create(env.store, "  主人偏好先给结论，再给必要依据。  ", "preference", {
      sourceRefs: ["records:cr_src", "self:self_v3"],
    });
    expect(entry).toMatchObject({
      id: "cm_0001",
      ownerId: OWNER,
      category: "preference",
      text: "主人偏好先给结论，再给必要依据。",
      sourceRefs: ["records:cr_src", "self:self_v3"],
      authorKind: "owner",
      proposedBy: OWNER,
      approvedBy: OWNER,
      status: "active",
      version: 1,
      supersedesId: null,
      decisionNote: null,
      retiredAt: null,
    });
    expect(entry.activatedAt).toBe(entry.createdAt);
    expect(entry.updatedAt).toBe(entry.createdAt);
    expect(env.store.get(entry.id)).toEqual(entry);
    expect(env.store.listActive()).toEqual([entry]);
    expect(env.store.listPending()).toEqual([]);
    expect(env.store.effectiveForContext()).toEqual({
      items: [{
        id: entry.id, version: 1, category: "preference", text: entry.text,
        sourceRefs: ["records:cr_src", "self:self_v3"], approvedBy: OWNER, activatedAt: entry.activatedAt,
      }],
      totalChars: Array.from(entry.text).length,
    });
    const row = env.db.prepare("SELECT * FROM sf_companion_core_memory WHERE id=?").get(entry.id);
    expect(row).toMatchObject({
      owner_id: OWNER, author_kind: "owner", proposed_by: OWNER, approved_by: OWNER,
      status: "active", version: 1, supersedes_id: null, decision_note: null, retired_at: null,
    });
    expect(row?.source_refs_json).toBe('["records:cr_src","self:self_v3"]');
  });

  it("O2: listActive/effectiveForContext are deterministic by category, createdAt, id and support category filtering", () => {
    let stamp = T0;
    const env = makeEnv({ now: () => stamp });
    create(env.store, "偏好一", "preference");
    create(env.store, "边界一", "boundary");
    create(env.store, "约定一", "agreement");
    create(env.store, "边界二", "boundary");
    stamp = T1;
    create(env.store, "主人一", "owner");
    const active = env.store.listActive();
    expect(active.map((e) => e.id)).toEqual(["cm_0003", "cm_0002", "cm_0004", "cm_0005", "cm_0001"]);
    expect(active.map((e) => e.category)).toEqual(["agreement", "boundary", "boundary", "owner", "preference"]);
    expect(env.store.listActive({ category: "boundary" }).map((e) => e.id)).toEqual(["cm_0002", "cm_0004"]);
    expect(env.store.listActive({ category: "relationship" })).toEqual([]);
    const context = env.store.effectiveForContext();
    expect(context.items.map((item) => item.id)).toEqual(active.map((e) => e.id));
    expect(context.totalChars).toBe(active.reduce((sum, e) => sum + Array.from(e.text).length, 0));
    expect(env.store.listPending()).toEqual([]);
  });

  it("O3: exact duplicate active text is rejected and the partial unique index blocks raw duplicates", () => {
    const env = makeEnv();
    const first = create(env.store, "先确认再行动。", "agreement");
    const dup = env.store.createOwnerEntry({ text: "先确认再行动。", category: "owner" });
    expectFail(dup, "CORE_MEMORY_CONFLICT");
    expect(countRows(env.db, "owner_id=? AND status='active'", OWNER)).toBe(1);
    expect(() => env.db.prepare(
      "INSERT INTO sf_companion_core_memory(id, owner_id, category, text, source_refs_json, author_kind, proposed_by, approved_by, status, version, created_at, updated_at, activated_at) "
      + "VALUES ('cm_raw_dup', ?, 'owner', ?, '[]', 'owner', ?, ?, 'active', 1, ?, ?, ?)",
    ).run(OWNER, "先确认再行动。", OWNER, OWNER, T2, T2, T2)).toThrow();
    expect(countRows(env.db, "1=1")).toBe(1);

    const retired = expectOk(env.store.retireOwnerEntry(first.id));
    expect(retired.status).toBe("retired");
    const reused = create(env.store, "先确认再行动。", "agreement");
    expect(reused.id).not.toBe(first.id);
    expect(reused.status).toBe("active");
    expect(env.store.listActive().map((e) => e.id)).toEqual([reused.id]);
  });

  it("O4: owner supersede atomically retires the old active row and inserts a new active row without editing history", () => {
    const env = makeEnv();
    const clock = env.clock;
    const old = create(env.store, "旧约定：每周一同步。", "agreement", { sourceRefs: ["records:cr_a"] });
    clock.advance();
    const replacement = create(env.store, "新约定：每周二同步。", "agreement", {
      sourceRefs: ["records:cr_b"], supersedesId: old.id,
    });
    expect(replacement).toMatchObject({
      id: "cm_0002", status: "active", version: 1, authorKind: "owner", proposedBy: OWNER,
      approvedBy: OWNER, supersedesId: old.id, retiredAt: null,
    });
    expect(replacement.activatedAt).toBe(replacement.createdAt);
    const oldAfter = env.store.get(old.id)!;
    expect(oldAfter).toMatchObject({
      id: old.id, status: "retired", version: 2, retiredAt: replacement.activatedAt,
      updatedAt: replacement.activatedAt, activatedAt: old.activatedAt, category: "agreement",
      text: old.text, sourceRefs: ["records:cr_a"], approvedBy: OWNER, supersedesId: null,
    });
    expect(env.store.listActive().map((e) => e.id)).toEqual([replacement.id]);
    expect(env.store.effectiveForContext().items.map((item) => item.id)).toEqual([replacement.id]);
    expect(env.store.listHistory().map((e) => e.id)).toEqual([replacement.id, old.id]);
    expect(() => env.db.prepare("UPDATE sf_companion_core_memory SET text='篡改历史' WHERE id=?").run(old.id)).toThrow();
    expect(() => env.db.prepare("UPDATE sf_companion_core_memory SET status='active', retired_at=NULL WHERE id=?").run(old.id)).toThrow();
    expect(env.store.get(old.id)).toEqual(oldAfter);

    expectFail(env.store.createOwnerEntry({ text: "不能顶替已退役条目", category: "agreement", supersedesId: old.id }), "CORE_MEMORY_CONFLICT");
    expectFail(env.store.createOwnerEntry({ text: "未知目标", category: "agreement", supersedesId: "cm_missing" }), "CORE_MEMORY_NOT_FOUND");
    expect(countRows(env.db, "1=1")).toBe(2);
  });

  it("O5: supersede chains preserve old rows and categories, reject branches, and paginate history deterministically", () => {
    const env = makeEnv();
    const a = create(env.store, "第一版", "preference");
    env.clock.advance();
    const b = create(env.store, "第二版", "boundary", { supersedesId: a.id });
    env.clock.advance();
    const c = create(env.store, "第三版", "agreement", { supersedesId: b.id });
    expect([c.supersedesId, b.supersedesId, a.supersedesId]).toEqual([b.id, a.id, null]);
    expect(env.store.listHistory().map((e) => `${e.id}:${e.status}:v${e.version}`)).toEqual([
      `${c.id}:active:v1`, `${b.id}:retired:v2`, `${a.id}:retired:v2`,
    ]);
    expect(env.store.get(a.id)?.category).toBe("preference");
    expect(env.store.get(b.id)?.category).toBe("boundary");
    expect(env.store.listHistory({ limit: 2, offset: 1 }).map((e) => e.id)).toEqual([b.id, a.id]);
    expect(env.store.listHistory({ category: "boundary" }).map((e) => e.id)).toEqual([b.id]);
    expect(env.store.listHistory({ offset: 3 })).toEqual([]);
    expectFail(env.store.createOwnerEntry({ text: "分支一", category: "owner", supersedesId: a.id }), "CORE_MEMORY_CONFLICT");
    expectFail(env.store.createOwnerEntry({ text: "分支二", category: "owner", supersedesId: b.id }), "CORE_MEMORY_CONFLICT");
    // A direct second edge for the same superseded row also violates the unique partial index.
    expect(() => env.db.prepare(
      "INSERT INTO sf_companion_core_memory(id, owner_id, category, text, source_refs_json, author_kind, proposed_by, approved_by, status, version, supersedes_id, created_at, updated_at, activated_at) "
      + "VALUES ('cm_raw_branch', ?, 'owner', '分支原始写入', '[]', 'owner', ?, ?, 'active', 1, ?, ?, ?, ?)",
    ).run(OWNER, OWNER, OWNER, b.id, T2, T2, T2)).toThrow();
    expect(countRows(env.db, "status='active'")).toBe(1);
  });

  it("O6: retireOwnerEntry retires only an active row with a bounded note; terminal rows cannot retire again", () => {
    const env = makeEnv();
    const a = create(env.store, "这是一条以后不再生效的约定。", "agreement");
    env.clock.advance();
    const retired = expectOk(env.store.retireOwnerEntry(a.id, { reason: "  记错了  " }));
    expect(retired).toMatchObject({
      id: a.id, status: "retired", version: 2, decisionNote: "记错了", approvedBy: OWNER,
      activatedAt: a.activatedAt, retiredAt: retired.updatedAt,
    });
    expect(retired.retiredAt).not.toBe(a.retiredAt);
    expect(env.store.listActive()).toEqual([]);
    expect(env.store.effectiveForContext()).toEqual({ items: [], totalChars: 0 });
    expect(env.store.listHistory().map((e) => e.id)).toEqual([a.id]);
    expectFail(env.store.retireOwnerEntry(a.id), "CORE_MEMORY_CONFLICT");
    expectFail(env.store.retireOwnerEntry("cm_missing"), "CORE_MEMORY_NOT_FOUND");
    expectFail(env.store.retireOwnerEntry(a.id, { reason: "x".repeat(501) }), "CORE_MEMORY_INVALID");

    const p = propose(env.store, "待审提案不是生效条目。");
    expectFail(env.store.retireOwnerEntry(p.id), "CORE_MEMORY_CONFLICT");
    expect(env.store.get(p.id)).toEqual(p);
    const fresh = create(env.store, "这是一条以后不再生效的约定。", "agreement");
    expect(fresh.id).not.toBe(a.id);
  });

  it("O7: supersede that would exceed the active char quota rolls back the retirement atomically", () => {
    const env = makeEnv();
    // 11 * 500 + 20 + 470 = 5990 active code points.
    for (let i = 0; i < 11; i += 1) create(env.store, "甲".repeat(495) + `A${String(i).padStart(4, "0")}`, "owner");
    const old = create(env.store, "旧".repeat(20), "agreement");
    create(env.store, "填".repeat(470), "owner");
    expect(env.store.effectiveForContext().totalChars).toBe(5990);

    const failed = env.store.createOwnerEntry({
      text: "新".repeat(500), category: "agreement", supersedesId: old.id,
    });
    expectFail(failed, "CORE_MEMORY_QUOTA_EXCEEDED");
    if (!failed.ok) {
      expect(failed.detail).toMatchObject({ quota: "activeChars", limit: 6000, current: 5970, incoming: 500 });
    }
    expect(env.store.get(old.id)).toMatchObject({ status: "active", version: 1, retiredAt: null });
    expect(countRows(env.db, "1=1")).toBe(13);
    expect(countRows(env.db, "status='active'")).toBe(13);
    expect(env.store.effectiveForContext().totalChars).toBe(5990);

    const ok = create(env.store, "新".repeat(10), "agreement", { supersedesId: old.id });
    expect(ok.supersedesId).toBe(old.id);
    expect(env.store.get(old.id)).toMatchObject({ status: "retired", version: 2 });
    expect(env.store.effectiveForContext().totalChars).toBe(5980);
  });
});

// ── Companion proposals, owner decisions, terminal states ────────────────────────────────────

describe("Companion proposals and owner review", () => {
  it("P1: proposeFromCompanion writes companion_model/proposed with approvedBy null and never changes active", () => {
    const env = makeEnv();
    const active = create(env.store, "既有生效条目", "owner");
    env.clock.advance();
    const p = propose(env.store, "她提议：周日不安排工作。", "boundary", { sourceRefs: ["records:cr_prop"] });
    expect(p).toMatchObject({
      id: "cm_0002", ownerId: OWNER, category: "boundary", text: "她提议：周日不安排工作。",
      sourceRefs: ["records:cr_prop"], authorKind: "companion_model", proposedBy: COMPANION,
      approvedBy: null, status: "proposed", version: 1, supersedesId: null, decisionNote: null,
      activatedAt: null, retiredAt: null,
    });
    expect(p.updatedAt).toBe(p.createdAt);
    expect(env.store.get(p.id)).toEqual(p);
    expect(env.store.listActive()).toEqual([active]);
    expect(env.store.effectiveForContext().items.map((item) => item.id)).toEqual([active.id]);
    expect(env.store.listPending()).toEqual([p]);
    const row = env.db.prepare("SELECT author_kind, proposed_by, approved_by, status, activated_at, retired_at FROM sf_companion_core_memory WHERE id=?").get(p.id);
    expect(row).toEqual({
      author_kind: "companion_model", proposed_by: COMPANION, approved_by: null,
      status: "proposed", activated_at: null, retired_at: null,
    });
  });

  it("P2: approveProposal activates the proposal with approvedBy=owner/activatedAt and enforces expectedVersion", () => {
    const env = makeEnv();
    const p = propose(env.store, "主人希望晚上十点后不被打扰。", "boundary");
    expectFail(env.store.approveProposal(p.id, { expectedVersion: 2 }), "CORE_MEMORY_CONFLICT");
    expect(env.store.get(p.id)).toEqual(p);
    env.clock.advance();
    const approved = expectOk(env.store.approveProposal(p.id, { expectedVersion: 1 }));
    expect(approved).toMatchObject({
      id: p.id, status: "active", version: 2, approvedBy: OWNER, authorKind: "companion_model",
      proposedBy: COMPANION, activatedAt: approved.updatedAt, retiredAt: null, supersedesId: null,
    });
    expect(approved.createdAt).toBe(p.createdAt);
    expect(approved.activatedAt).not.toBe(p.createdAt);
    expect(env.store.listPending()).toEqual([]);
    expect(env.store.listActive()).toEqual([approved]);
    expect(env.store.effectiveForContext().items).toEqual([{
      id: p.id, version: 2, category: "boundary", text: p.text, sourceRefs: [],
      approvedBy: OWNER, activatedAt: approved.activatedAt,
    }]);
    expectFail(env.store.approveProposal(p.id), "CORE_MEMORY_CONFLICT");
    expectFail(env.store.rejectProposal(p.id, { reason: "来不及了" }), "CORE_MEMORY_CONFLICT");
    expectFail(env.store.withdrawProposal(p.id), "CORE_MEMORY_CONFLICT");
    expect(env.store.get(p.id)).toEqual(approved);

    const p2 = propose(env.store, "第二条无需 CAS 也能批准。");
    const approved2 = expectOk(env.store.approveProposal(p2.id));
    expect(approved2).toMatchObject({ status: "active", version: 2, approvedBy: OWNER });
  });

  it("P3: approveProposal with supersedesId atomically retires the old active row and links the new one", () => {
    const env = makeEnv();
    const old = create(env.store, "旧偏好：回答尽量简短。", "preference");
    env.clock.advance();
    const p = propose(env.store, "新偏好：回答先给结论，再给例子。", "preference");
    env.clock.advance();
    const approved = expectOk(env.store.approveProposal(p.id, { supersedesId: old.id, expectedVersion: 1 }));
    expect(approved).toMatchObject({
      id: p.id, status: "active", version: 2, approvedBy: OWNER, authorKind: "companion_model",
      proposedBy: COMPANION, supersedesId: old.id, activatedAt: approved.updatedAt,
    });
    const oldAfter = env.store.get(old.id)!;
    expect(oldAfter).toMatchObject({
      id: old.id, status: "retired", version: 2, retiredAt: approved.activatedAt,
      updatedAt: approved.activatedAt, activatedAt: old.activatedAt, supersedesId: null,
    });
    expect(env.store.listActive().map((e) => e.id)).toEqual([p.id]);
    expect(env.store.listPending()).toEqual([]);
    expect(env.store.listHistory().map((e) => e.id)).toEqual([p.id, old.id]);
    expect(env.store.effectiveForContext().items.map((item) => item.id)).toEqual([p.id]);
    expectFail(env.store.approveProposal(p.id, { supersedesId: old.id }), "CORE_MEMORY_CONFLICT");
    expect(countRows(env.db, "status='active'")).toBe(1);
  });

  it("P4: rejectProposal stores a bounded reason and terminal rejected rows cannot be revived, rejected again or withdrawn", () => {
    const env = makeEnv();
    const active = create(env.store, "生效条目");
    const p = propose(env.store, "待驳回的提案");
    env.clock.advance();
    expectFail(env.store.rejectProposal(p.id, { expectedVersion: 2 }), "CORE_MEMORY_CONFLICT");
    const rejected = expectOk(env.store.rejectProposal(p.id, { reason: "  与既有约定冲突  ", expectedVersion: 1 }));
    expect(rejected).toMatchObject({
      id: p.id, status: "rejected", version: 2, decisionNote: "与既有约定冲突",
      approvedBy: null, activatedAt: null, retiredAt: null,
    });
    expect(env.store.listPending()).toEqual([]);
    expect(env.store.listActive().map((e) => e.id)).toEqual([active.id]);
    expect(env.store.effectiveForContext().items.map((item) => item.id)).toEqual([active.id]);
    expectFail(env.store.approveProposal(p.id, { expectedVersion: 2 }), "CORE_MEMORY_CONFLICT");
    expectFail(env.store.rejectProposal(p.id), "CORE_MEMORY_CONFLICT");
    expectFail(env.store.withdrawProposal(p.id, { expectedVersion: 2 }), "CORE_MEMORY_CONFLICT");
    expectFail(env.store.retireOwnerEntry(p.id), "CORE_MEMORY_CONFLICT");
    expect(env.store.get(p.id)).toEqual(rejected);

    const q = propose(env.store, "待驳回的提案");
    expect(q.id).not.toBe(p.id);
    const rejectedNoReason = expectOk(env.store.rejectProposal(q.id));
    expect(rejectedNoReason).toMatchObject({ status: "rejected", decisionNote: null, version: 2 });
    expectFail(env.store.rejectProposal("cm_missing"), "CORE_MEMORY_NOT_FOUND");
  });

  it("P5: withdrawProposal moves only a pending companion proposal to withdrawn and keeps it terminal", () => {
    const env = makeEnv();
    const p = propose(env.store, "待撤回的提案");
    expectFail(env.store.withdrawProposal(p.id, { expectedVersion: 2 }), "CORE_MEMORY_CONFLICT");
    env.clock.advance();
    const withdrawn = expectOk(env.store.withdrawProposal(p.id, { expectedVersion: 1 }));
    expect(withdrawn).toMatchObject({
      id: p.id, status: "withdrawn", version: 2, approvedBy: null, activatedAt: null,
      retiredAt: null, decisionNote: null,
    });
    expect(env.store.listPending()).toEqual([]);
    expect(env.store.effectiveForContext()).toEqual({ items: [], totalChars: 0 });
    expectFail(env.store.approveProposal(p.id), "CORE_MEMORY_CONFLICT");
    expectFail(env.store.rejectProposal(p.id), "CORE_MEMORY_CONFLICT");
    expectFail(env.store.withdrawProposal(p.id), "CORE_MEMORY_CONFLICT");
    expectFail(env.store.retireOwnerEntry(p.id), "CORE_MEMORY_CONFLICT");
    expect(env.store.get(p.id)).toEqual(withdrawn);
    expectFail(env.store.withdrawProposal("cm_missing"), "CORE_MEMORY_NOT_FOUND");
  });

  it("P6: withdraw requires the proposing Companion, while owner approval works for a proposal from a previous Companion id", () => {
    const env = makeEnv();
    const p = propose(env.store, "由第一个 companion id 提出的待审条目");
    expect(p.proposedBy).toBe(COMPANION);
    const otherClock = makeClock();
    const otherCompanion = new CompanionCoreMemoryStore(env.db, {
      ownerId: OWNER, companionId: "cmp_other_model", now: otherClock.now, newId: env.nextId,
    });
    expectFail(otherCompanion.withdrawProposal(p.id), "CORE_MEMORY_CONFLICT");
    expect(env.store.get(p.id)).toEqual(p);
    expectFail(otherCompanion.createOwnerEntry({ text: "不能用错误 companionId 变更 owner 审批结果", category: "owner", supersedesId: "cm_none" }), "CORE_MEMORY_NOT_FOUND");
    const approved = expectOk(otherCompanion.approveProposal(p.id));
    expect(approved).toMatchObject({ status: "active", approvedBy: OWNER, proposedBy: COMPANION, version: 2 });
  });

  it("P7: proposals reject duplicates of active/pending text and enforce the 16-pending quota", () => {
    const env = makeEnv();
    const active = create(env.store, "已生效的内容", "owner");
    const dupActive = env.store.proposeFromCompanion({ text: "已生效的内容", category: "owner" });
    expectFail(dupActive, "CORE_MEMORY_CONFLICT");
    if (!dupActive.ok) expect(dupActive.detail).toMatchObject({ existingId: active.id, existingStatus: "active" });

    const pending: CompanionCoreMemoryEntry[] = [];
    const first = propose(env.store, "待审内容 1");
    pending.push(first);
    expectFail(env.store.proposeFromCompanion({ text: "待审内容 1", category: "owner" }), "CORE_MEMORY_CONFLICT");
    for (let i = 2; i <= LIMITS.maxPendingProposals; i += 1) {
      pending.push(propose(env.store, `待审内容 ${i}`));
    }
    expect(env.store.listPending()).toHaveLength(16);
    const over = env.store.proposeFromCompanion({ text: "待审内容 17", category: "preference" });
    expectFail(over, "CORE_MEMORY_QUOTA_EXCEEDED");
    if (!over.ok) expect(over.detail).toMatchObject({ quota: "pendingProposals", limit: 16, current: 16 });

    expectOk(env.store.rejectProposal(pending[0]!.id));
    expect(propose(env.store, "待审内容 17").status).toBe("proposed");
    expect(env.store.listPending()).toHaveLength(16);

    // Retiring an active entry removes it from the duplicate set, so the same text may be proposed.
    expectOk(env.store.retireOwnerEntry(active.id));
    expectOk(env.store.rejectProposal(env.store.listPending()[0]!.id));
    const reproposed = propose(env.store, "已生效的内容");
    expect(reproposed.status).toBe("proposed");
  });
});

// ── Authority forging, validation, normalization ─────────────────────────────────────────────

describe("authority, validation and canonicalization", () => {
  it("G1: caller-supplied authority/status/identity fields are rejected as FORBIDDEN and never change state", () => {
    const env = makeEnv();
    const a = create(env.store, "已生效的条目");
    const p = propose(env.store, "待审条目");
    const forged = { kind: "companion_model", id: COMPANION };
    expectFail(env.store.createOwnerEntry({ text: "伪造一", category: "owner", actor: { kind: "owner", id: OWNER } } as never), "CORE_MEMORY_FORBIDDEN");
    expectFail(env.store.createOwnerEntry({ text: "伪造二", category: "owner", approvedBy: OWNER } as never), "CORE_MEMORY_FORBIDDEN");
    expectFail(env.store.createOwnerEntry({ text: "伪造三", category: "owner", authorKind: "companion_model" } as never), "CORE_MEMORY_FORBIDDEN");
    expectFail(env.store.createOwnerEntry({ text: "伪造四", category: "owner", status: "proposed" } as never), "CORE_MEMORY_FORBIDDEN");
    expectFail(env.store.createOwnerEntry({ text: "伪造五", category: "owner", ownerId: "other" } as never), "CORE_MEMORY_FORBIDDEN");
    expectFail(env.store.proposeFromCompanion({ text: "伪造六", category: "owner", actor: forged } as never), "CORE_MEMORY_FORBIDDEN");
    expectFail(env.store.proposeFromCompanion({ text: "伪造七", category: "owner", authorKind: "owner" } as never), "CORE_MEMORY_FORBIDDEN");
    expectFail(env.store.proposeFromCompanion({ text: "伪造八", category: "owner", approvedBy: OWNER } as never), "CORE_MEMORY_FORBIDDEN");
    expectFail(env.store.proposeFromCompanion({ text: "伪造九", category: "owner", status: "active" } as never), "CORE_MEMORY_FORBIDDEN");
    expectFail(env.store.proposeFromCompanion({ text: "伪造十", category: "owner", proposedBy: OWNER } as never), "CORE_MEMORY_FORBIDDEN");
    expectFail(env.store.approveProposal(p.id, { approvedBy: OWNER } as never), "CORE_MEMORY_FORBIDDEN");
    expectFail(env.store.approveProposal(p.id, { actor: forged } as never), "CORE_MEMORY_FORBIDDEN");
    expectFail(env.store.rejectProposal(p.id, { actor: { kind: "owner", id: OWNER } } as never), "CORE_MEMORY_FORBIDDEN");
    expectFail(env.store.retireOwnerEntry(a.id, { approvedBy: OWNER } as never), "CORE_MEMORY_FORBIDDEN");
    expectFail(env.store.withdrawProposal(p.id, { actor: forged } as never), "CORE_MEMORY_FORBIDDEN");
    expectFail(env.store.createOwnerEntry({ text: "未知字段", category: "owner", extra: true } as never), "CORE_MEMORY_INVALID");
    expect(env.store.listActive()).toEqual([a]);
    expect(env.store.listPending()).toEqual([p]);
    expect(countRows(env.db, "1=1")).toBe(2);
  });

  it("G2: wrong-owner stores cannot open and raw SQL cannot assign another owner or an unbound approver", () => {
    const env = makeEnv();
    const a = create(env.store, "只属于已绑定主人的条目");
    expect(() => new CompanionCoreMemoryStore(env.db, { ownerId: "another_owner" })).toThrow(CompanionCoreMemoryError);
    expect(env.db.prepare("SELECT owner_id FROM sf_companion_core_memory_binding WHERE singleton=1").get()?.owner_id).toBe(OWNER);
    expect(() => env.db.prepare(
      "INSERT INTO sf_companion_core_memory(id, owner_id, category, text, source_refs_json, author_kind, proposed_by, approved_by, status, version, created_at, updated_at, activated_at) "
      + "VALUES ('cm_other_owner', 'another_owner', 'owner', '别人的条目', '[]', 'owner', 'another_owner', 'another_owner', 'active', 1, ?, ?, ?)",
    ).run(T0, T0, T0)).toThrow();
    expect(() => env.db.prepare(
      "INSERT INTO sf_companion_core_memory(id, owner_id, category, text, source_refs_json, author_kind, proposed_by, approved_by, status, version, created_at, updated_at, activated_at) "
      + "VALUES ('cm_wrong_approver', ?, 'owner', '伪造审批', '[]', 'owner', ?, 'another_owner', 'active', 1, ?, ?, ?)",
    ).run(OWNER, OWNER, T0, T0, T0)).toThrow();
    expect(() => env.db.prepare(
      "INSERT INTO sf_companion_core_memory(id, owner_id, category, text, source_refs_json, author_kind, proposed_by, approved_by, status, version, created_at, updated_at) "
      + "VALUES ('cm_preapproved', ?, 'preference', '预审批提案', '[]', 'companion_model', ?, ?, 'proposed', 1, ?, ?)",
    ).run(OWNER, COMPANION, OWNER, T0, T0)).toThrow();
    expect(env.store.get(a.id)).toEqual(a);
    expect(countRows(env.db, "1=1")).toBe(1);
  });

  it("V1: invalid text (empty, controls, NUL, bidi, zero-width, lone surrogate, >500 code points) is rejected", () => {
    const env = makeEnv();
    const bad: unknown[] = [
      "", "   \u00A0\u3000  ", "a".repeat(501), 123, null,
      "a\u0000b", "a\nb", "a\tb", "a\rb", "a\u001Fb", "a\u007Fb", "a\u0085b",
      "a\u061Cb", "a\u202Eb", "a\u202Ab", "a\u2066b", "a\u2069b", "a\u200Bb", "a\u200Db", "a\uFEFFb",
      "a\u2028b", "a\u2029b", "\uD800",
    ];
    for (const text of bad) {
      expectFail(env.store.createOwnerEntry({ text, category: "owner" } as never), "CORE_MEMORY_INVALID");
      expectFail(env.store.proposeFromCompanion({ text, category: "owner" } as never), "CORE_MEMORY_INVALID");
    }
    expect(countRows(env.db, "1=1")).toBe(0);
  });

  it("V2: text is canonicalized (NFC + whitespace) and limits count Unicode code points, not UTF-16 units", () => {
    const env = makeEnv();
    const normalized = create(env.store, "  主人   喜欢\u00A0\u3000简洁、\u2009直接  ", "preference");
    expect(normalized.text).toBe("主人 喜欢 简洁、 直接");
    const nfc = create(env.store, "Cafe\u0301 约定", "agreement");
    expect(nfc.text).toBe("Café 约定");

    const emoji = "😀".repeat(500);
    expect(emoji.length).toBe(1000);
    const astral = create(env.store, emoji, "owner");
    expect(Array.from(astral.text)).toHaveLength(500);
    expect(astral.text).toBe(emoji);
    expectFail(env.store.createOwnerEntry({ text: "😀".repeat(501), category: "owner" }), "CORE_MEMORY_INVALID");
    expectFail(env.store.proposeFromCompanion({ text: "😀".repeat(501), category: "owner" }), "CORE_MEMORY_INVALID");
    const context = env.store.effectiveForContext();
    expect(context.totalChars).toBe(Array.from(normalized.text).length + Array.from(nfc.text).length + 500);
    expect(env.store.get(astral.id)?.text).toBe(emoji);
  });

  it("V3: unknown categories and malformed/oversized sourceRefs are rejected while 8 bounded strings round-trip", () => {
    const env = makeEnv();
    for (const category of ["facts", "Owner", "", null, 7]) {
      expectFail(env.store.createOwnerEntry({ text: "有效文本", category } as never), "CORE_MEMORY_INVALID");
      expectFail(env.store.proposeFromCompanion({ text: "有效文本", category } as never), "CORE_MEMORY_INVALID");
    }
    const badRefs: unknown[] = [
      "not-an-array", null, [1], [{ id: "records:1" }], [""], [" 前导空格"], ["尾随空格 "],
      ["双  空格"], ["a\u0000b"], ["a\u202Eb"], ["x".repeat(161)],
      Array.from({ length: 9 }, (_, i) => `ref_${i}`),
    ];
    for (const sourceRefs of badRefs) {
      expectFail(env.store.createOwnerEntry({ text: "有效文本", category: "owner", sourceRefs } as never), "CORE_MEMORY_INVALID");
      expectFail(env.store.proposeFromCompanion({ text: "有效文本", category: "owner", sourceRefs } as never), "CORE_MEMORY_INVALID");
    }
    expect(countRows(env.db, "1=1")).toBe(0);
    const refs = ["records:cr_1", "self:self_1", "att:att_1", "k".repeat(160), "中文来源", "source:6", "source:7", "source:8"];
    const ok = create(env.store, "带八个来源引用的条目", "owner", { sourceRefs: refs });
    expect(ok.sourceRefs).toEqual(refs);
    const p = propose(env.store, "带一个超长合法引用的提案", "preference", { sourceRefs: ["😀".repeat(160)] });
    expect(p.sourceRefs).toEqual(["😀".repeat(160)]);
    expect(create(env.store, "未提供来源", "owner").sourceRefs).toEqual([]);
  });
});

// ── Hard quotas and real multi-connection races ──────────────────────────────────────────────

describe("hard quotas and concurrency", () => {
  it("Q1: at most 32 active entries are allowed; retiring one frees exactly one slot", () => {
    const env = makeEnv();
    const entries: CompanionCoreMemoryEntry[] = [];
    for (let i = 0; i < LIMITS.maxActiveEntries; i += 1) {
      entries.push(create(env.store, `核心规则 ${i + 1}`, "owner"));
    }
    expect(env.store.listActive()).toHaveLength(32);
    const over = env.store.createOwnerEntry({ text: "第 33 条", category: "owner" });
    expectFail(over, "CORE_MEMORY_QUOTA_EXCEEDED");
    if (!over.ok) expect(over.detail).toMatchObject({ quota: "activeEntries", limit: 32, current: 32 });
    expect(countRows(env.db, "1=1")).toBe(32);
    expectOk(env.store.retireOwnerEntry(entries[0]!.id));
    const next = create(env.store, "第 33 条", "owner");
    expect(next.status).toBe("active");
    expect(env.store.listActive()).toHaveLength(32);
  });

  it("Q2: at most 6000 active text code points are allowed; exact boundary passes and retirement frees room", () => {
    const env = makeEnv();
    for (let i = 0; i < 11; i += 1) create(env.store, "字".repeat(495) + `B${String(i).padStart(4, "0")}`, "owner");
    const twelfth = create(env.store, "字".repeat(495) + "B0011", "owner");
    expect(env.store.effectiveForContext().totalChars).toBe(6000);
    const over = env.store.createOwnerEntry({ text: "多", category: "owner" });
    expectFail(over, "CORE_MEMORY_QUOTA_EXCEEDED");
    if (!over.ok) expect(over.detail).toMatchObject({ quota: "activeChars", limit: 6000, current: 6000, incoming: 1 });
    expect(countRows(env.db, "1=1")).toBe(12);
    expectOk(env.store.retireOwnerEntry(twelfth.id));
    expect(env.store.effectiveForContext().totalChars).toBe(5500);
    create(env.store, "字".repeat(495) + "B0012", "owner");
    expect(env.store.effectiveForContext().totalChars).toBe(6000);
  });

  it("C1: two real connections racing the 32nd entry allow exactly one insert, the other gets quota exceeded", async () => {
    const dir = tempDir("sf-core-race-entry-");
    const file = join(dir, "control.sqlite");
    const setup = openDb(file);
    const store = new CompanionCoreMemoryStore(setup, {
      ownerId: OWNER, companionId: COMPANION, newId: (() => { let n = 0; return () => `cm_setup_${++n}`; })(),
    });
    for (let i = 0; i < 31; i += 1) create(store, `已有规则 ${i + 1}`, "owner");
    setup.close();

    const results = await runRace(file, [
      { type: "createOwnerEntry", input: { text: "并发新规则 A", category: "agreement" } },
      { type: "createOwnerEntry", input: { text: "并发新规则 B", category: "agreement" } },
    ], "race_entry");
    expect(results.every((r) => r.code !== "WORKER_ERROR")).toBe(true);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => r.code === "CORE_MEMORY_QUOTA_EXCEEDED")).toHaveLength(1);

    const db = openDb(file);
    expect(countRows(db, "status='active'")).toBe(32);
    expect(countRows(db, "owner_id=? AND status='active' AND text IN ('并发新规则 A','并发新规则 B')", OWNER)).toBe(1);
  });

  it("C2: two connections racing approveProposal produce exactly one winner; no double approval or version fork", async () => {
    const dir = tempDir("sf-core-race-approve-");
    const file = join(dir, "control.sqlite");
    const setup = openDb(file);
    const store = new CompanionCoreMemoryStore(setup, {
      ownerId: OWNER, companionId: COMPANION, newId: (() => { let n = 0; return () => `cm_setup_${++n}`; })(),
    });
    const p = propose(store, "并发批准的提案");
    setup.close();

    const results = await runRace(file, [
      { type: "approveProposal", id: p.id, options: { expectedVersion: 1 } },
      { type: "approveProposal", id: p.id, options: { expectedVersion: 1 } },
    ], "race_approve");
    expect(results.every((r) => r.code !== "WORKER_ERROR")).toBe(true);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => r.code === "CORE_MEMORY_CONFLICT")).toHaveLength(1);
    const winner = results.find((r) => r.ok)!;
    expect(winner).toMatchObject({ id: p.id, status: "active", version: 2 });

    const db = openDb(file);
    expect(countRows(db, "status='active'")).toBe(1);
    const row = db.prepare("SELECT status, version, approved_by, activated_at FROM sf_companion_core_memory WHERE id=?").get(p.id);
    expect(row).toMatchObject({ status: "active", version: 2, approved_by: OWNER });
    expect(row?.activated_at).toBeTruthy();
  });

  it("C3: two proposals racing to supersede the same active row let only one win; the other stays proposed", async () => {
    const dir = tempDir("sf-core-race-supersede-");
    const file = join(dir, "control.sqlite");
    const setup = openDb(file);
    const store = new CompanionCoreMemoryStore(setup, {
      ownerId: OWNER, companionId: COMPANION, newId: (() => { let n = 0; return () => `cm_setup_${++n}`; })(),
    });
    const old = create(store, "将被替换的旧条目", "agreement");
    const p1 = propose(store, "替换提案一", "agreement");
    const p2 = propose(store, "替换提案二", "agreement");
    setup.close();

    const results = await runRace(file, [
      { type: "approveProposal", id: p1.id, options: { expectedVersion: 1, supersedesId: old.id } },
      { type: "approveProposal", id: p2.id, options: { expectedVersion: 1, supersedesId: old.id } },
    ], "race_supersede");
    expect(results.every((r) => r.code !== "WORKER_ERROR")).toBe(true);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => r.code === "CORE_MEMORY_CONFLICT")).toHaveLength(1);
    const winner = results.find((r) => r.ok)!;
    expect([p1.id, p2.id]).toContain(winner.id);

    const db = openDb(file);
    expect(db.prepare("SELECT status, version FROM sf_companion_core_memory WHERE id=?").get(old.id)).toMatchObject({ status: "retired", version: 2 });
    expect(countRows(db, "status='active'")).toBe(1);
    expect(countRows(db, "status='proposed'")).toBe(1);
    expect(countRows(db, "id=? AND supersedes_id=? AND status='active'", winner.id, old.id)).toBe(1);
  });

  it("C4: two connections racing the 6000-char boundary allow exactly one insert; triggers bound the final total", async () => {
    const dir = tempDir("sf-core-race-chars-");
    const file = join(dir, "control.sqlite");
    const setup = openDb(file);
    const store = new CompanionCoreMemoryStore(setup, {
      ownerId: OWNER, companionId: COMPANION, newId: (() => { let n = 0; return () => `cm_setup_${++n}`; })(),
    });
    for (let i = 0; i < 11; i += 1) create(store, "甲".repeat(495) + `C${String(i).padStart(4, "0")}`, "owner");
    create(store, "乙".repeat(400), "owner");
    expect(store.effectiveForContext().totalChars).toBe(5900);
    setup.close();

    const results = await runRace(file, [
      { type: "createOwnerEntry", input: { text: "丙".repeat(79) + "甲", category: "owner" } },
      { type: "createOwnerEntry", input: { text: "丙".repeat(79) + "乙", category: "owner" } },
    ], "race_chars");
    expect(results.every((r) => r.code !== "WORKER_ERROR")).toBe(true);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => r.code === "CORE_MEMORY_QUOTA_EXCEEDED")).toHaveLength(1);

    const db = openDb(file);
    expect(Number(db.prepare("SELECT COALESCE(sum(length(text)),0) AS n FROM sf_companion_core_memory WHERE owner_id=? AND status='active'").get(OWNER)?.n)).toBe(5980);
    expect(countRows(db, "status='active'")).toBe(13);
  });
});

// ── Direct SQL database invariants ───────────────────────────────────────────────────────────

describe("database-level invariants (direct SQL)", () => {
  it("D1: raw INSERT cannot bypass binding, initial state, version, text, category or sourceRefs guards", () => {
    const env = makeEnv();
    create(env.store, "合法生效条目");
    propose(env.store, "合法待审提案");
    const insert = (overrides: Record<string, unknown> = {}) => {
      const base: Record<string, unknown> = {
        id: "cm_raw", owner_id: OWNER, category: "owner", text: "原始插入文本", source_refs_json: "[]",
        author_kind: "owner", proposed_by: OWNER, approved_by: OWNER, status: "active", version: 1,
        supersedes_id: null, decision_note: null, created_at: T0, updated_at: T0, activated_at: T0, retired_at: null,
        ...overrides,
      };
      const cols = Object.keys(base);
      return env.db.prepare(
        `INSERT INTO sf_companion_core_memory(${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
      ).run(...cols.map((col) => base[col]));
    };
    expect(() => insert({ id: "cm_raw_owner_mismatch", owner_id: "other" })).toThrow();
    expect(() => insert({ id: "cm_raw_unapproved", approved_by: null })).toThrow();
    expect(() => insert({ id: "cm_raw_bad_approver", approved_by: "intruder" })).toThrow();
    expect(() => insert({ id: "cm_raw_bad_category", category: "facts" })).toThrow();
    expect(() => insert({ id: "cm_raw_v2", version: 2 })).toThrow();
    expect(() => insert({ id: "cm_raw_note", decision_note: "初始不应带备注" })).toThrow();
    expect(() => insert({ id: "cm_raw_proposed_active", author_kind: "companion_model", proposed_by: COMPANION, approved_by: OWNER, status: "proposed" })).toThrow();
    expect(() => insert({ id: "cm_raw_active_model", author_kind: "companion_model", proposed_by: COMPANION })).toThrow();
    expect(() => insert({ id: "cm_raw_overlong", text: "长".repeat(501) })).toThrow();
    expect(() => insert({ id: "cm_raw_newline", text: "两行\n文本" })).toThrow();
    expect(() => insert({ id: "cm_raw_bidi", text: "反向\u202E文本" })).toThrow();
    expect(() => insert({ id: "cm_raw_refs_obj", source_refs_json: "{}" })).toThrow();
    expect(() => insert({ id: "cm_raw_refs_num", source_refs_json: "[1]" })).toThrow();
    expect(() => insert({ id: "cm_raw_refs_nine", source_refs_json: JSON.stringify(Array.from({ length: 9 }, (_, i) => `r${i}`)) })).toThrow();
    expect(() => insert({ id: "cm_raw_refs_long", source_refs_json: JSON.stringify(["x".repeat(161)]) })).toThrow();
    expect(countRows(env.db, "1=1")).toBe(2);
  });

  it("D2: direct UPDATE/DELETE cannot rewrite content, skip a legal edge, revive terminal rows, or delete history", () => {
    const env = makeEnv();
    const active = create(env.store, "合法生效条目", "owner", { sourceRefs: ["records:1"] });
    const pending = propose(env.store, "合法待审提案");
    const activeBefore = env.store.get(active.id);
    const pendingBefore = env.store.get(pending.id);

    const trySql = (sql: string, ...params: unknown[]) => {
      expect(() => env.db.prepare(sql).run(...params)).toThrow();
    };
    trySql("UPDATE sf_companion_core_memory SET text='篡改' WHERE id=?", active.id);
    trySql("UPDATE sf_companion_core_memory SET category='boundary' WHERE id=?", active.id);
    trySql("UPDATE sf_companion_core_memory SET source_refs_json='[\"evil\"]' WHERE id=?", active.id);
    trySql("UPDATE sf_companion_core_memory SET author_kind='companion_model', proposed_by=? WHERE id=?", COMPANION, active.id);
    trySql("UPDATE sf_companion_core_memory SET created_at=? WHERE id=?", T2, active.id);
    trySql("UPDATE sf_companion_core_memory SET text='篡改提案' WHERE id=?", pending.id);
    trySql("UPDATE sf_companion_core_memory SET status='retired', retired_at=? WHERE id=?", T1, pending.id);
    trySql("UPDATE sf_companion_core_memory SET status='proposed' WHERE id=?", active.id);
    trySql("UPDATE sf_companion_core_memory SET status='active', approved_by=?, activated_at=? WHERE id=?", OWNER, T1, pending.id);
    trySql("UPDATE sf_companion_core_memory SET status='active', approved_by='intruder', activated_at=?, updated_at=?, version=version+1 WHERE id=?", T1, T1, pending.id);
    trySql("UPDATE sf_companion_core_memory SET status='retired', updated_at=? WHERE id=?", T1, active.id);
    trySql("DELETE FROM sf_companion_core_memory WHERE id=?", active.id);
    trySql("DELETE FROM sf_companion_core_memory WHERE id=?", pending.id);
    trySql("DELETE FROM sf_companion_core_memory_binding");
    trySql("UPDATE sf_companion_core_memory_binding SET owner_id='intruder' WHERE singleton=1");
    expect(env.store.get(active.id)).toEqual(activeBefore);
    expect(env.store.get(pending.id)).toEqual(pendingBefore);

    // Terminal rows: retired, rejected, withdrawn are immutable (no revive, no edit, no delete).
    const rejected = expectOk(env.store.rejectProposal(pending.id, { reason: "不采纳" }));
    trySql("UPDATE sf_companion_core_memory SET status='active', approved_by=?, activated_at=?, updated_at=?, version=version+1 WHERE id=?", OWNER, T2, T2, rejected.id);
    trySql("UPDATE sf_companion_core_memory SET decision_note='改写历史' WHERE id=?", rejected.id);
    trySql("DELETE FROM sf_companion_core_memory WHERE id=?", rejected.id);
    expect(env.store.get(rejected.id)).toEqual(rejected);

    const toWithdraw = propose(env.store, "待撤回的原始提案");
    const withdrawn = expectOk(env.store.withdrawProposal(toWithdraw.id));
    trySql("UPDATE sf_companion_core_memory SET status='proposed', updated_at=?, version=version+1 WHERE id=?", T2, withdrawn.id);
    trySql("DELETE FROM sf_companion_core_memory WHERE id=?", withdrawn.id);
    expect(env.store.get(withdrawn.id)).toEqual(withdrawn);

    env.clock.advance();
    const retired = expectOk(env.store.retireOwnerEntry(active.id, { reason: "主人决定退役" }));
    trySql("UPDATE sf_companion_core_memory SET status='active', retired_at=NULL, updated_at=?, version=version+1 WHERE id=?", T2, retired.id);
    trySql("UPDATE sf_companion_core_memory SET decision_note='改写退役理由' WHERE id=?", retired.id);
    trySql("UPDATE sf_companion_core_memory SET supersedes_id=? WHERE id=?", toWithdraw.id, retired.id);
    trySql("DELETE FROM sf_companion_core_memory WHERE id=?", retired.id);
    expect(env.store.get(retired.id)).toEqual(retired);
    expect(countRows(env.db, "1=1")).toBe(3);
  });
});

// ── Context read model and read API validation ───────────────────────────────────────────────

describe("effectiveForContext and read validation", () => {
  it("E1: effectiveForContext exposes only active rows with the exact context item shape and bounded claims", () => {
    const env = makeEnv();
    expect(env.store.effectiveForContext()).toEqual({ items: [], totalChars: 0 });
    const a = create(env.store, "常驻核心一", "owner", { sourceRefs: ["records:1"] });
    const b = create(env.store, "常驻核心二 😀", "boundary");
    env.clock.advance();
    const p = propose(env.store, "待审不算常驻");
    const r = propose(env.store, "待驳回");
    const w = propose(env.store, "待撤回");
    expectOk(env.store.rejectProposal(r.id, { reason: "不合适" }));
    expectOk(env.store.withdrawProposal(w.id));
    expectOk(env.store.retireOwnerEntry(b.id, { reason: "不再适用" }));
    expect(env.store.get(p.id)?.status).toBe("proposed");

    const context = env.store.effectiveForContext();
    expect(context.items.map((item) => item.id)).toEqual([a.id]);
    expect(context.totalChars).toBe(Array.from(a.text).length);
    expect(Object.keys(context.items[0]!).sort()).toEqual([
      "activatedAt", "approvedBy", "category", "id", "sourceRefs", "text", "version",
    ]);
    expect(context.items[0]).toEqual({
      id: a.id, version: 1, category: "owner", text: a.text, sourceRefs: ["records:1"],
      approvedBy: OWNER, activatedAt: a.activatedAt,
    });
    expect(JSON.stringify(context)).not.toContain(r.text);
    expect(JSON.stringify(context)).not.toContain(p.text);
    expect(JSON.stringify(context)).not.toContain(b.text);
  });

  it("E2: get/listActive/listHistory validate ids, categories and pagination and return null/[] for absent rows", () => {
    const env = makeEnv();
    expect(env.store.get("cm_missing")).toBeNull();
    expectStoreError(() => env.store.get(""), "CORE_MEMORY_INVALID");
    expectStoreError(() => env.store.get("has space"), "CORE_MEMORY_INVALID");
    expectStoreError(() => env.store.get(7 as never), "CORE_MEMORY_INVALID");
    expectStoreError(() => env.store.listActive({ category: "unknown" as never }), "CORE_MEMORY_INVALID");
    expectStoreError(() => env.store.listActive(null as never), "CORE_MEMORY_INVALID");
    expectStoreError(() => env.store.listActive({ category: "owner", extra: true } as never), "CORE_MEMORY_INVALID");
    expect(env.store.listHistory()).toEqual([]);
    expectStoreError(() => env.store.listHistory({ limit: 0 }), "CORE_MEMORY_INVALID");
    expectStoreError(() => env.store.listHistory({ limit: LIMITS.maxPageSize + 1 }), "CORE_MEMORY_INVALID");
    expectStoreError(() => env.store.listHistory({ offset: -1 }), "CORE_MEMORY_INVALID");
    expectStoreError(() => env.store.listHistory({ category: "unknown" as never }), "CORE_MEMORY_INVALID");
    expectStoreError(() => env.store.listHistory({ limit: 1.5 }), "CORE_MEMORY_INVALID");
    expect(env.store.listActive()).toEqual([]);
    expect(env.store.listPending()).toEqual([]);
  });
});
