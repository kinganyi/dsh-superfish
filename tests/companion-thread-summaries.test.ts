import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMPANION_THREAD_SUMMARY_GENERATION_KIND,
  COMPANION_THREAD_SUMMARY_LIMITS,
  CompanionThreadSummaryError,
  type CompanionThreadSummary,
} from "../src/domain/companion-thread-summary.ts";
import type { DomainResult } from "../src/domain/types.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { CompanionSelfStore } from "../src/storage/companion-self-store.ts";
import { CompanionThreadSummaryStore } from "../src/storage/companion-thread-summary-store.ts";
import { ensureMigrations, loadMigrations } from "../src/storage/migrator.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

import { readdirSync } from "node:fs";
const CONTROL_SQL_FILES = readdirSync(new URL("../src/storage/migrations/control", import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name));
const CONTROL_MIGRATION_COUNT = CONTROL_SQL_FILES.length;
const CONTROL_MAX_VERSION = Math.max(...CONTROL_SQL_FILES.map((name) => Number.parseInt(name, 10)));
const controlMigrationsAfter = (version: number): number => CONTROL_SQL_FILES.filter((name) => Number.parseInt(name, 10) > version).length;
const ALL_MIGRATION_COUNT = ["control", "memory", "corpus"].reduce((total, kind) => total + readdirSync(new URL(`../src/storage/migrations/${kind}`, import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name)).length, 0);

const OWNER = "owner";
const T0 = "2026-12-21T10:00:00.000Z";
const MIGRATION_NAME = "0029_v44_companion_thread_summaries.sql";
const LIMITS = COMPANION_THREAD_SUMMARY_LIMITS;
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

function tempDir(prefix = "sf-thread-summary-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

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

function expectThrows(fn: () => unknown, pattern?: RegExp): void {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(Error);
  if (pattern) expect(String((thrown as Error).message)).toMatch(pattern);
}

function expectStoreError(fn: () => unknown, code: string): void {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(CompanionThreadSummaryError);
  expect((thrown as CompanionThreadSummaryError).code).toBe(code);
}

interface Pointer {
  readonly seq: number;
  readonly id: string;
}

interface Env {
  readonly dir: string;
  readonly file: string;
  readonly storage: SqliteStorage;
  readonly db: SqlDatabase;
  readonly companion: CompanionStore;
  readonly store: CompanionThreadSummaryStore;
  readonly clock: ReturnType<typeof makeClock>;
  readonly closeStorage: () => void;
}

function makeEnv(options: { readonly withStore?: boolean; readonly prefix?: string } = {}): Env {
  const dir = tempDir(options.prefix ?? "sf-thread-summary-");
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
  const companion = new CompanionStore(storage.controlDb);
  companion.configure({ modelRef: "test/one", allowContext: true, quiet: false });
  const clock = makeClock();
  let seq = 0;
  const store = new CompanionThreadSummaryStore(storage.controlDb, {
    ownerId: OWNER,
    now: clock.now,
    newId: () => `cts_${String(++seq).padStart(4, "0")}`,
  });
  return {
    dir, file: join(dir, "control.sqlite"), storage, db: storage.controlDb,
    companion, store, clock, closeStorage,
  };
}

let reqSeq = 0;

function addTurn(env: Env, threadId?: string): { threadId: string; messageIds: string[] } {
  reqSeq += 1;
  const history = threadId ? env.companion.messages(threadId, { limit: 100 }) : [];
  const n = reqSeq;
  const turn = env.companion.commitTurn({
    requestId: `req-summary-${n}`,
    text: `问题 ${n}`,
    reply: { text: `答复 ${n}`, model: "test/one", sources: [] },
    ...(threadId ? { threadId, previousId: history.at(-1)!.id } : {}),
  });
  return { threadId: turn.thread.id, messageIds: [turn.user.id, turn.assistant.id] };
}

function pointers(env: Env, threadId: string): Pointer[] {
  return env.db.prepare("SELECT seq, id FROM sf_companion_messages WHERE thread_id=? ORDER BY seq ASC")
    .all(threadId).map((row) => ({ seq: Number(row.seq), id: String(row.id) }));
}

function recordAll(env: Env, threadId: string, extra: Record<string, unknown> = {}): DomainResult<CompanionThreadSummary> {
  const all = pointers(env, threadId);
  return env.store.recordGenerated({
    threadId,
    text: "摘要正文",
    sourceMessageIds: all.map((p) => p.id),
    coveredStartSeq: all[0]!.seq,
    coveredEndSeq: all[all.length - 1]!.seq,
    ...extra,
  } as Parameters<CompanionThreadSummaryStore["recordGenerated"]>[0]);
}

function summaryCount(env: Env, threadId?: string): number {
  const row = threadId
    ? env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_thread_summaries WHERE thread_id=?").get(threadId)
    : env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_thread_summaries").get();
  return Number(row?.n ?? 0);
}

function insertRaw(env: Env, patch: Record<string, unknown>, overrides: Record<string, unknown> = {}): void {
  const threadId = String(patch.thread_id ?? "");
  const all = pointers(env, threadId);
  const now = env.clock.now();
  const row: Record<string, unknown> = {
    id: "cts_direct",
    owner_id: OWNER,
    thread_id: threadId,
    version: summaryCount(env, threadId) + 1,
    covered_start_seq: all[0]?.seq ?? 1,
    covered_end_seq: all[all.length - 1]?.seq ?? 1,
    source_message_ids_json: JSON.stringify(all.map((p) => p.id)),
    text: "直接写入",
    status: "active",
    generation_kind: COMPANION_THREAD_SUMMARY_GENERATION_KIND,
    model_run_id: null,
    created_at: now,
    activated_at: now,
    retired_at: null,
    stale_reason: null,
    ...patch,
    ...overrides,
  };
  const cols = Object.keys(row);
  env.db.prepare(
    `INSERT INTO sf_companion_thread_summaries(${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
  ).run(...cols.map((c) => row[c] as never));
}

// ── Migration / manifest ─────────────────────────────────────────────────────────────────────

describe("0029 thread-summary migration and manifest", () => {
  it("M1: control manifest is v35 / 48 SQL files; additive tables, indexes and guards exist", () => {
    const control = loadMigrations("control");
    expect(control).toHaveLength(CONTROL_MIGRATION_COUNT);
    expect(control[27]!.name).toBe("0028_v43_companion_core_memory.sql");
    expect(control[27]!.version).toBe(28);
    expect(control[28]!.name).toBe(MIGRATION_NAME);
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

    const db = openSqlite(":memory:");
    cleanups.push(() => { try { db.close(); } catch { /* closed */ } });
    expect(ensureMigrations(db, "control")).toEqual({ applied: CONTROL_MIGRATION_COUNT, version: CONTROL_MAX_VERSION });
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN "
      + "('sf_companion_thread_summaries','sf_companion_thread_summary_binding') ORDER BY name",
    ).all().map((row) => String(row.name));
    expect(tables).toEqual(["sf_companion_thread_summaries", "sf_companion_thread_summary_binding"]);
    // Old 0028 tables still exist: additive only.
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sf_companion_core_memory'").get())
      .toBeDefined();

    const triggers = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name IN "
      + "('sf_companion_thread_summaries','sf_companion_thread_summary_binding')",
    ).all().map((row) => String(row.name));
    expect(triggers).toEqual(expect.arrayContaining([
      "trg_sf_companion_thread_summaries_text_guard",
      "trg_sf_companion_thread_summaries_sources_guard",
      "trg_sf_companion_thread_summaries_insert_guard",
      "trg_sf_companion_thread_summaries_transition",
      "trg_sf_companion_thread_summaries_terminal_immutable",
      "trg_sf_companion_thread_summaries_no_delete",
      "trg_sf_companion_thread_summary_binding_no_update",
      "trg_sf_companion_thread_summary_binding_no_delete",
    ]));
    const indexes = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='sf_companion_thread_summaries'",
    ).all().map((row) => String(row.name));
    expect(indexes).toContain("uq_sf_companion_thread_summaries_active");
  });

  it("M2: a real v28 database upgrades to v35 losslessly; old companion rows/schema stay identical and existing threads accept summaries", () => {
    const dir = tempDir("sf-thread-summary-upgrade-");
    const file = join(dir, "control.sqlite");
    const raw = openDb(file);
    const all = loadMigrations("control");
    for (const migration of all.filter((m) => m.version <= 28)) {
      raw.exec(migration.sql);
      raw.prepare("INSERT INTO sf_migrations(version,name,checksum,applied_at) VALUES (?,?,?,?)")
        .run(migration.version, migration.name, migration.checksum, T0);
      raw.exec(`PRAGMA user_version = ${migration.version}`);
    }
    raw.prepare(
      "INSERT INTO sf_companion_profile(singleton,schema_version,id,created_at,model_ref,quiet,allow_context) VALUES (1,1,?,?,?,?,?)",
    ).run("sf_legacy", T0, "provider/legacy-model", 1, 1);
    raw.prepare("INSERT INTO sf_companion_threads(id,title,created_at,updated_at) VALUES ('ct_old','旧线程',?,?)").run(T0, T0);
    raw.prepare(
      "INSERT INTO sf_companion_messages(seq,id,thread_id,request_id,request_hash,role,text,created_at,details) VALUES (1,'cm_old_u','ct_old','req_old',NULL,'user','旧问题',?,NULL)",
    ).run(T0);
    raw.prepare(
      "INSERT INTO sf_companion_messages(seq,id,thread_id,request_id,request_hash,role,text,created_at,details) VALUES (2,'cm_old_a','ct_old','req_old',NULL,'assistant','旧答复',?,NULL)",
    ).run(T0);
    raw.prepare(
      "INSERT INTO sf_companion_records(seq,id,kind,text,due_at,done,created_at,updated_at,message_id,version,current) VALUES (1,'cr_old','memory','旧记录',NULL,0,?,?,'cm_old_u',1,1)",
    ).run(T0, T0);
    const tables = ["sf_companion_profile", "sf_companion_threads", "sf_companion_messages", "sf_companion_records"];
    const rowsBefore = Object.fromEntries(tables.map((t) => [t, raw.prepare(`SELECT * FROM ${t}`).all()]));
    const schemaBefore = raw.prepare(
      "SELECT name, sql FROM sqlite_master WHERE name IN ('sf_companion_threads','sf_companion_messages') ORDER BY name",
    ).all();
    expect(Number(raw.prepare("PRAGMA user_version").get()?.user_version)).toBe(28);
    raw.close();

    const db = openDb(file);
    expect(ensureMigrations(db, "control")).toEqual({ applied: controlMigrationsAfter(28), version: CONTROL_MAX_VERSION });
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    for (const table of tables) {
      if (table === "sf_companion_records") {
        // v31 appends valid_until (NULL for every old row); all original columns stay identical.
        expect(db.prepare(
          "SELECT seq,id,kind,text,due_at,done,created_at,updated_at,message_id,version,current FROM sf_companion_records ORDER BY seq",
        ).all()).toEqual(rowsBefore[table]);
      } else {
        expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual(rowsBefore[table]);
      }
    }
    expect(db.prepare(
      "SELECT name, sql FROM sqlite_master WHERE name IN ('sf_companion_threads','sf_companion_messages') ORDER BY name",
    ).all()).toEqual(schemaBefore);
    const ledger = db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=29").get();
    expect(ledger?.name).toBe(MIGRATION_NAME);
    expect(ledger?.checksum).toBe(all[28]!.checksum);
    const ledger30 = db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=30").get();
    expect(ledger30?.name).toBe("0030_v45_companion_capability_registry.sql");
    expect(ledger30?.checksum).toBe(all[29]!.checksum);
    expect(summaryCount({ db } as Env)).toBe(0);
    expect(Number(db.prepare("SELECT COUNT(*) AS n FROM sf_companion_thread_summary_binding").get()?.n)).toBe(0);
    expect(ensureMigrations(db, "control")).toEqual({ applied: 0, version: CONTROL_MAX_VERSION });

    let seq = 0;
    const store = new CompanionThreadSummaryStore(db, {
      ownerId: OWNER, now: () => T0, newId: () => `cts_up_${++seq}`,
    });
    const saved = expectOk(store.recordGenerated({
      threadId: "ct_old", text: "升级后记录的摘要",
      sourceMessageIds: ["cm_old_u", "cm_old_a"], coveredStartSeq: 1, coveredEndSeq: 2,
    }));
    expect(saved.version).toBe(1);
    expect(store.getActive("ct_old").summary?.text).toBe("升级后记录的摘要");
    expect(db.prepare("SELECT text FROM sf_companion_records WHERE id='cr_old'").get()?.text).toBe("旧记录");
  });
});

// ── Store contract ───────────────────────────────────────────────────────────────────────────

describe("CompanionThreadSummaryStore — trusted record, coverage and lifecycle", () => {
  it("V1: records an immediately valid active v1 mapped to owner/thread/range/source ids; no active → null/no reason", () => {
    const env = makeEnv();
    const first = addTurn(env);
    const all = pointers(env, first.threadId);
    const now = env.clock.advance();
    const saved = expectOk(env.store.recordGenerated({
      threadId: first.threadId, text: "  第一阶段摘要  ", sourceMessageIds: all.map((p) => p.id),
      coveredStartSeq: all[0]!.seq, coveredEndSeq: all[1]!.seq, modelRunId: "mr_001", now,
    }));
    expect(saved).toMatchObject({
      ownerId: OWNER, threadId: first.threadId, version: 1,
      coveredStartSeq: all[0]!.seq, coveredEndSeq: all[1]!.seq,
      sourceMessageIds: [all[0]!.id, all[1]!.id],
      text: "第一阶段摘要", status: "active", generationKind: "trusted_model_summary",
      modelRunId: "mr_001", createdAt: now, activatedAt: now, retiredAt: null, staleReason: null,
    });
    expect("ownerId" in saved).toBe(true);
    expect(env.store.getActive(first.threadId)).toEqual({ summary: saved, staleReason: null });
    expect(env.store.getBinding()).toEqual({ ownerId: OWNER, boundAt: T0 });

    // Thread without a summary and unknown thread both return no summary, no synthesized stale reason.
    const second = addTurn(env);
    expect(env.store.getActive(second.threadId)).toEqual({ summary: null, staleReason: null });
    expect(env.store.getActive("ct_missing")).toEqual({ summary: null, staleReason: null });
    expectStoreError(() => env.store.getActive("ct bad"), "THREAD_SUMMARY_INVALID");
    expectStoreError(() => env.store.listHistory(""), "THREAD_SUMMARY_INVALID");
  });

  it("V2: source ids are canonicalised (unique, ascending by seq), gaps allowed, input not mutated, 4000 code points accepted and 4001 rejected", () => {
    const env = makeEnv();
    const first = addTurn(env);
    addTurn(env, first.threadId);
    const all = pointers(env, first.threadId); // 4 messages: seq s0..s3
    const inputIds = [all[3]!.id, all[0]!.id, all[3]!.id];
    const snapshot = [...inputIds];
    const saved = expectOk(env.store.recordGenerated({
      threadId: first.threadId, text: `第一段\n第二行\t😀`.repeat(10),
      sourceMessageIds: inputIds,
      coveredStartSeq: all[0]!.seq, coveredEndSeq: all[3]!.seq,
    }));
    expect(inputIds).toEqual(snapshot);
    expect(saved.sourceMessageIds).toEqual([all[0]!.id, all[3]!.id]);
    expect(saved.text).toContain("\n");
    expect(env.store.getActive(first.threadId).summary?.id).toBe(saved.id);

    // 4000 code points (emoji are 2 UTF-16 units each) is accepted; 4001 is rejected.
    const okText = "😀".repeat(LIMITS.textMaxChars);
    expect(okText.length).toBe(LIMITS.textMaxChars * 2);
    const ok = expectOk(env.store.recordGenerated({
      threadId: first.threadId, text: okText, sourceMessageIds: all.map((p) => p.id),
      coveredStartSeq: all[0]!.seq, coveredEndSeq: all[3]!.seq,
    }));
    expect(ok.version).toBe(2);
    const before = summaryCount(env);
    expectFail(env.store.recordGenerated({
      threadId: first.threadId, text: "😀".repeat(LIMITS.textMaxChars + 1),
      sourceMessageIds: all.map((p) => p.id), coveredStartSeq: all[0]!.seq, coveredEndSeq: all[3]!.seq,
    }), "THREAD_SUMMARY_INVALID");
    expect(summaryCount(env)).toBe(before);
  });

  it("V3: new records bump per-thread version, retire old active, and mark outdated active stale; history stays complete", () => {
    const env = makeEnv();
    const first = addTurn(env);
    const all = pointers(env, first.threadId);
    const t1 = env.clock.advance();
    const v1 = expectOk(env.store.recordGenerated({
      threadId: first.threadId, text: "版本一", sourceMessageIds: all.map((p) => p.id),
      coveredStartSeq: all[0]!.seq, coveredEndSeq: all[1]!.seq, now: t1,
    }));
    const t2 = env.clock.advance();
    const v2 = expectOk(env.store.recordGenerated({
      threadId: first.threadId, text: "版本二，重写摘要", sourceMessageIds: all.map((p) => p.id),
      coveredStartSeq: all[0]!.seq, coveredEndSeq: all[1]!.seq, now: t2,
    }));
    expect(v2.version).toBe(2);
    let history = env.store.listHistory(first.threadId);
    expect(history.map((s) => [s.version, s.status])).toEqual([[2, "active"], [1, "retired"]]);
    expect(history[1]).toMatchObject({ id: v1.id, text: "版本一", retiredAt: t2, staleReason: null, activatedAt: t1 });
    expect(env.store.getActive(first.threadId).summary?.id).toBe(v2.id);

    // A newer message makes v2 outdated (not mutated by the pure read). Next record marks it stale.
    addTurn(env, first.threadId);
    expect(env.store.getActive(first.threadId)).toEqual({ summary: null, staleReason: "thread_advanced" });
    const t3 = env.clock.advance();
    const refreshed = pointers(env, first.threadId);
    const v3 = expectOk(env.store.recordGenerated({
      threadId: first.threadId, text: "版本三，覆盖新消息", sourceMessageIds: refreshed.map((p) => p.id),
      coveredStartSeq: refreshed[0]!.seq, coveredEndSeq: refreshed[refreshed.length - 1]!.seq, now: t3,
    }));
    expect(v3.version).toBe(3);
    history = env.store.listHistory(first.threadId);
    expect(history.map((s) => [s.version, s.status])).toEqual([[3, "active"], [2, "stale"], [1, "retired"]]);
    expect(history[1]).toMatchObject({ id: v2.id, retiredAt: t3, staleReason: "thread_advanced" });
    expect(history[2]).toMatchObject({ id: v1.id, status: "retired", retiredAt: t2, staleReason: null });
    expect(env.store.getActive(first.threadId).summary?.id).toBe(v3.id);
    expect(env.store.listHistory(first.threadId, { limit: 2 }).map((s) => s.version)).toEqual([3, 2]);
    expect(env.store.listHistory(first.threadId, { offset: 2 }).map((s) => s.version)).toEqual([1]);

    // Versions are per-thread: another thread starts at version 1.
    const other = addTurn(env);
    const otherAll = pointers(env, other.threadId);
    const otherSaved = expectOk(env.store.recordGenerated({
      threadId: other.threadId, text: "另一线程", sourceMessageIds: otherAll.map((p) => p.id),
      coveredStartSeq: otherAll[0]!.seq, coveredEndSeq: otherAll[1]!.seq,
    }));
    expect(otherSaved.version).toBe(1);
  });

  it("V4: rejects missing thread, empty thread, foreign/unknown/empty sources, bad ranges/future end, bad text/controls/limits, and forged authority", () => {
    const env = makeEnv();
    const first = addTurn(env);
    const all = pointers(env, first.threadId);
    const start = all[0]!.seq;
    const end = all[1]!.seq;
    const ids = all.map((p) => p.id);
    const base = { threadId: first.threadId, text: "有效摘要", sourceMessageIds: ids, coveredStartSeq: start, coveredEndSeq: end };
    expectFail(env.store.recordGenerated({ ...base, threadId: "ct_missing" }), "THREAD_SUMMARY_NOT_FOUND");
    expectFail(env.store.recordGenerated({ ...base, sourceMessageIds: ["cm_missing"] }), "THREAD_SUMMARY_INVALID");
    expectFail(env.store.recordGenerated({ ...base, sourceMessageIds: [] }), "THREAD_SUMMARY_INVALID");
    expectFail(env.store.recordGenerated({
      ...base, sourceMessageIds: Array.from({ length: LIMITS.maxSourceMessages + 1 }, (_, i) => `cm_${i}`),
    }), "THREAD_SUMMARY_INVALID");
    expectFail(env.store.recordGenerated({ ...base, sourceMessageIds: [ids[0]!, ids[0]!] }), "THREAD_SUMMARY_INVALID");
    expectFail(env.store.recordGenerated({ ...base, text: "" }), "THREAD_SUMMARY_INVALID");
    expectFail(env.store.recordGenerated({ ...base, text: "   \n\t " }), "THREAD_SUMMARY_INVALID");
    expectFail(env.store.recordGenerated({ ...base, text: "bad\u0000text" }), "THREAD_SUMMARY_INVALID");
    expectFail(env.store.recordGenerated({ ...base, text: "bad\u0007text" }), "THREAD_SUMMARY_INVALID");
    expectFail(env.store.recordGenerated({ ...base, text: "bad\u202Eoverride" }), "THREAD_SUMMARY_INVALID");
    expectFail(env.store.recordGenerated({ ...base, coveredStartSeq: end, coveredEndSeq: start }), "THREAD_SUMMARY_INVALID");
    expectFail(env.store.recordGenerated({ ...base, coveredStartSeq: start + 50 }), "THREAD_SUMMARY_INVALID");
    expectFail(env.store.recordGenerated({ ...base, coveredEndSeq: end + 5 }), "THREAD_SUMMARY_INVALID");
    expectFail(env.store.recordGenerated({ ...base, coveredEndSeq: end - 1 }), "THREAD_SUMMARY_INVALID");
    expectFail(env.store.recordGenerated({ ...base, coveredEndSeq: end + 1 }), "THREAD_SUMMARY_INVALID");
    expectFail(env.store.recordGenerated({ ...base, modelRunId: "mr bad" }), "THREAD_SUMMARY_INVALID");
    expectFail(env.store.recordGenerated({ ...base, now: "2026-12-21 10:00:00" }), "THREAD_SUMMARY_INVALID");
    // Runtime-forged authority fields are forbidden even though TypeScript hides them.
    expectFail(env.store.recordGenerated({ ...base, status: "retired" } as never), "THREAD_SUMMARY_FORBIDDEN");
    expectFail(env.store.recordGenerated({ ...base, ownerId: "intruder" } as never), "THREAD_SUMMARY_FORBIDDEN");
    expectFail(env.store.recordGenerated({ ...base, version: 9 } as never), "THREAD_SUMMARY_FORBIDDEN");
    expectFail(env.store.recordGenerated({ ...base, extra: true } as never), "THREAD_SUMMARY_INVALID");
    expectFail(env.store.recordGenerated(null as never), "THREAD_SUMMARY_INVALID");
    expectFail(env.store.recordGenerated({ ...base, text: "有效", sourceMessageIds: "not-array" } as never), "THREAD_SUMMARY_INVALID");

    // Foreign thread message id cannot be smuggled in.
    const other = addTurn(env);
    const foreign = pointers(env, other.threadId)[0]!.id;
    expectFail(env.store.recordGenerated({ ...base, sourceMessageIds: [ids[0]!, foreign] }), "THREAD_SUMMARY_INVALID");
    // An existing thread with zero messages cannot be summarized.
    env.db.prepare("INSERT INTO sf_companion_threads(id,title,created_at,updated_at) VALUES (?,?,?,?)")
      .run("ct_empty", "空线程", T0, T0);
    expectFail(env.store.recordGenerated({ ...base, threadId: "ct_empty" }), "THREAD_SUMMARY_INVALID");

    expect(summaryCount(env)).toBe(0);
    expect(env.store.getActive(first.threadId)).toEqual({ summary: null, staleReason: null });
  });

  it("V5: invalidate marks active stale terminally, is idempotent, validates reason, and later records continue version order", () => {
    const env = makeEnv();
    const first = addTurn(env);
    const all = pointers(env, first.threadId);
    const v1 = expectOk(env.store.recordGenerated({
      threadId: first.threadId, text: "待作废", sourceMessageIds: all.map((p) => p.id),
      coveredStartSeq: all[0]!.seq, coveredEndSeq: all[1]!.seq,
    }));
    const before = summaryCount(env);
    expectFail(env.store.invalidate(first.threadId, "bad\u0007reason"), "THREAD_SUMMARY_INVALID");
    expect(env.store.getActive(first.threadId).summary?.id).toBe(v1.id);
    expect(summaryCount(env)).toBe(before);

    const at = env.clock.advance();
    const inv = expectOk(env.store.invalidate(first.threadId, "主人清空摘要", at));
    expect(inv.invalidated).toBe(true);
    expect(inv.summary).toMatchObject({
      id: v1.id, status: "stale", staleReason: "主人清空摘要", retiredAt: at, text: "待作废", version: 1,
    });
    expect(env.store.getActive(first.threadId)).toEqual({ summary: null, staleReason: null });
    expect(expectOk(env.store.invalidate(first.threadId, "again"))).toEqual({ invalidated: false, summary: null });
    expect(expectOk(env.store.invalidate("ct_never_summarized", "again"))).toEqual({ invalidated: false, summary: null });

    // Stale is terminal, but a fresh record on the same messages is allowed as version 2.
    const v2 = expectOk(env.store.recordGenerated({
      threadId: first.threadId, text: "重新生成", sourceMessageIds: all.map((p) => p.id),
      coveredStartSeq: all[0]!.seq, coveredEndSeq: all[1]!.seq,
    }));
    expect(v2.version).toBe(2);
    expect(v2.status).toBe("active");
    const history = env.store.listHistory(first.threadId);
    expect(history.map((s) => [s.version, s.status, s.staleReason])).toEqual([
      [2, "active", null], [1, "stale", "主人清空摘要"],
    ]);
  });

  it("V6: source deletion invalidates reads; a new record stales the outdated row and accepts the remaining coverage", () => {
    const env = makeEnv();
    const first = addTurn(env);
    addTurn(env, first.threadId);
    const all = pointers(env, first.threadId);
    const v1 = expectOk(env.store.recordGenerated({
      threadId: first.threadId, text: "四消息摘要", sourceMessageIds: all.map((p) => p.id),
      coveredStartSeq: all[0]!.seq, coveredEndSeq: all[3]!.seq,
    }));
    // Remove an older (non-latest) source: latest seq still matches but the explicit source set is broken.
    env.db.prepare("DELETE FROM sf_companion_messages WHERE id=?").run(all[0]!.id);
    expect(env.store.getActive(first.threadId)).toEqual({ summary: null, staleReason: "source_missing" });
    expect(summaryCount(env, first.threadId)).toBe(1);
    expect(env.store.listHistory(first.threadId)[0]!.status).toBe("active"); // read is pure, not relabelled

    const remaining = pointers(env, first.threadId);
    expect(remaining.map((p) => p.seq)).toEqual([all[1]!.seq, all[2]!.seq, all[3]!.seq]);
    const v2 = expectOk(env.store.recordGenerated({
      threadId: first.threadId, text: "剩余消息摘要",
      sourceMessageIds: remaining.map((p) => p.id),
      coveredStartSeq: remaining[0]!.seq, coveredEndSeq: remaining[remaining.length - 1]!.seq,
    }));
    expect(v2.version).toBe(2);
    const old = env.store.listHistory(first.threadId).find((s) => s.id === v1.id)!;
    expect(old).toMatchObject({ status: "stale", staleReason: "source_missing" });

    // Deleting the end/latest message also invalidates the new active summary.
    env.db.prepare("DELETE FROM sf_companion_messages WHERE id=?").run(remaining[remaining.length - 1]!.id);
    expect(env.store.getActive(first.threadId)).toEqual({ summary: null, staleReason: "source_missing" });
  });

  it("V7: DB guards enforce binding ownership, immutable content, legal transitions only, no direct delete, and valid canonical inserts", () => {
    const env = makeEnv();
    const first = addTurn(env);
    const all = pointers(env, first.threadId);
    const ids = all.map((p) => p.id);
    const range = { covered_start_seq: all[0]!.seq, covered_end_seq: all[1]!.seq };

    // Direct invalid inserts are rejected by trigger/check constraints.
    expectThrows(() => insertRaw(env, { id: "cts_bad_owner", ...range, owner_id: "intruder" }));
    expectThrows(() => insertRaw(env, { id: "cts_bad_kind", ...range, generation_kind: "model_tool" }));
    expectThrows(() => insertRaw(env, { id: "cts_bad_status", ...range, status: "retired" }));
    expectThrows(() => insertRaw(env, { id: "cts_bad_version", ...range, version: 7 }));
    expectThrows(() => insertRaw(env, { id: "cts_bad_empty_json", ...range, source_message_ids_json: "[]" }));
    expectThrows(() => insertRaw(env, { id: "cts_bad_json", ...range, source_message_ids_json: "not-json" }));
    expectThrows(() => insertRaw(env, { id: "cts_bad_dup", ...range, source_message_ids_json: JSON.stringify([ids[0], ids[0]]) }));
    expectThrows(() => insertRaw(env, { id: "cts_bad_num", ...range, source_message_ids_json: "[1,2]" }));
    expectThrows(() => insertRaw(env, { id: "cts_bad_text_ctrl", ...range, text: "bad\u0007text" }));
    expectThrows(() => insertRaw(env, { id: "cts_bad_text_len", ...range, text: "x".repeat(4001) }));
    expectThrows(() => insertRaw(env, { id: "cts_bad_text_space", ...range, text: " padded " }));
    expectThrows(() => insertRaw(env, { id: "cts_bad_range", covered_start_seq: all[1]!.seq, covered_end_seq: all[0]!.seq }));
    expectThrows(() => insertRaw(env, { id: "cts_bad_end", ...range, covered_end_seq: all[1]!.seq + 1 }));
    expectThrows(() => insertRaw(env, { id: "cts_bad_unsorted", ...range, source_message_ids_json: JSON.stringify([ids[1], ids[0]]) }));
    expect(summaryCount(env)).toBe(0);

    const v1 = expectOk(env.store.recordGenerated({
      threadId: first.threadId, text: "原始摘要", sourceMessageIds: ids,
      coveredStartSeq: all[0]!.seq, coveredEndSeq: all[1]!.seq,
    }));
    // A second direct active insert is rejected by the unique active index / insert guard.
    expectThrows(() => insertRaw(env, { id: "cts_second_active" }));
    // Content of an active row is immutable: only the active -> retired/stale transition is legal.
    expectThrows(() => env.db.prepare("UPDATE sf_companion_thread_summaries SET text='篡改' WHERE id=?").run(v1.id), /immutable|transition/);
    expectThrows(() => env.db.prepare("UPDATE sf_companion_thread_summaries SET version=9 WHERE id=?").run(v1.id), /immutable|transition/);
    expectThrows(() => env.db.prepare("UPDATE sf_companion_thread_summaries SET status='retired', retired_at=created_at, stale_reason='x' WHERE id=?").run(v1.id), /transition/);
    // Direct delete is forbidden while the owning thread exists.
    expectThrows(() => env.db.prepare("DELETE FROM sf_companion_thread_summaries WHERE id=?").run(v1.id), /retained|cannot be deleted/);
    // Binding is immutable too.
    expectThrows(() => env.db.prepare("UPDATE sf_companion_thread_summary_binding SET owner_id='other' WHERE singleton=1").run(), /immutable/);
    expectThrows(() => env.db.prepare("DELETE FROM sf_companion_thread_summary_binding WHERE singleton=1").run(), /immutable/);

    // Retire via a legitimate record; terminal row then rejects every update (including revival).
    const v2 = expectOk(env.store.recordGenerated({
      threadId: first.threadId, text: "新摘要", sourceMessageIds: ids,
      coveredStartSeq: all[0]!.seq, coveredEndSeq: all[1]!.seq,
    }));
    expect(env.store.listHistory(first.threadId).find((s) => s.id === v1.id)?.status).toBe("retired");
    expectThrows(() => env.db.prepare("UPDATE sf_companion_thread_summaries SET status='active', retired_at=NULL, stale_reason=NULL WHERE id=?").run(v1.id), /terminal|immutable/);
    expectThrows(() => env.db.prepare("UPDATE sf_companion_thread_summaries SET retired_at=? WHERE id=?").run(env.clock.advance(), v1.id), /terminal|immutable/);
    expectThrows(() => env.db.prepare("DELETE FROM sf_companion_thread_summaries WHERE id=?").run(v1.id), /retained|cannot be deleted/);

    // Deleting the owning thread follows the existing owner-delete contract and cascades summaries.
    env.db.prepare("DELETE FROM sf_companion_threads WHERE id=?").run(first.threadId);
    expect(summaryCount(env, first.threadId)).toBe(0);
    expect(Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_messages WHERE thread_id=?").get(first.threadId)?.n)).toBe(0);
    expect(env.store.getActive(first.threadId)).toEqual({ summary: null, staleReason: null });
    expect(v2.status).toBe("active");
  });

  it("V8: owner binding rejects a different owner or mismatched Companion identity without rewriting the singleton", () => {
    const env = makeEnv();
    expectStoreError(() => new CompanionThreadSummaryStore(env.db, { ownerId: "intruder" }), "THREAD_SUMMARY_CONFLICT");
    expect(env.store.getBinding().ownerId).toBe(OWNER);
    expect(Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_thread_summary_binding").get()?.n)).toBe(1);
    // Reopening with the same owner over the same DB is idempotent.
    expect(new CompanionThreadSummaryStore(env.db, { ownerId: OWNER }).getBinding().boundAt).toBe(env.store.getBinding().boundAt);

    // A fresh DB where the Companion identity is already bound to another owner: summary store must refuse.
    const dir = tempDir("sf-thread-summary-identity-");
    const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
    cleanups.push(() => storage.close());
    new CompanionStore(storage.controlDb).configure({ modelRef: "test/one", allowContext: false, quiet: false });
    new CompanionSelfStore(storage.controlDb, { ownerId: "owner-a" });
    expectStoreError(() => new CompanionThreadSummaryStore(storage.controlDb, { ownerId: "owner-b" }), "THREAD_SUMMARY_CONFLICT");
    expect(Number(storage.controlDb.prepare("SELECT COUNT(*) AS n FROM sf_companion_thread_summary_binding").get()?.n)).toBe(0);
    expect(String(storage.controlDb.prepare("SELECT owner_id FROM sf_companion_identity WHERE singleton=1").get()?.owner_id)).toBe("owner-a");
  });

  it("V9: recording writes only the new summary/binding — no records, core memory, self revisions, attempts, threads or messages side effects", () => {
    const env = makeEnv();
    const first = addTurn(env);
    const threadBefore = env.db.prepare("SELECT * FROM sf_companion_threads WHERE id=?").get(first.threadId);
    const messagesBefore = env.db.prepare("SELECT * FROM sf_companion_messages ORDER BY seq").all();
    const countTables = [
      "sf_companion_records", "sf_companion_core_memory", "sf_companion_self_revisions",
      "sf_companion_attempts", "sf_companion_model_runs", "sf_companion_action_capabilities",
    ];
    const countsBefore = Object.fromEntries(countTables.map((t) => [t, Number(env.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()?.n ?? 0)]));
    const all = pointers(env, first.threadId);
    expectOk(env.store.recordGenerated({
      threadId: first.threadId, text: "仅写摘要表", sourceMessageIds: all.map((p) => p.id),
      coveredStartSeq: all[0]!.seq, coveredEndSeq: all[1]!.seq,
    }));
    for (const table of countTables) {
      expect(Number(env.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? 0)).toBe(countsBefore[table]);
    }
    expect(env.db.prepare("SELECT * FROM sf_companion_threads WHERE id=?").get(first.threadId)).toEqual(threadBefore);
    expect(env.db.prepare("SELECT * FROM sf_companion_messages ORDER BY seq").all()).toEqual(messagesBefore);
    expect(summaryCount(env)).toBe(1);
    expect(Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_thread_summary_binding").get()?.n)).toBe(1);
  });
});
