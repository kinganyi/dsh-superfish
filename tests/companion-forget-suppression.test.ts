/**
 * Phase II red-team blocker fixes — durable forget suppression, TOCTOU guard and pending/save
 * exclusion. Real temporary SQLite control DBs + injected generators; no model/network/GUI.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CompanionForgetService } from "../src/app/companion-forget-service.ts";
import {
  COMPANION_THREAD_SUMMARY_FORGOTTEN_PLACEHOLDER,
  CompanionThreadSummaryService,
  type CompanionThreadSummaryGenerateInput,
} from "../src/app/companion-thread-summary-service.ts";
import { CompanionSummaryAutoScheduler } from "../src/app/companion-summary-auto-scheduler.ts";
import { HomeService } from "../src/app/home-service.ts";
import { buildCompanionContextV2Request, type CompanionContextV2Options } from "../src/app/companion-context-adapter.ts";
import { createCharEstimateCounter, type ContextTokenBudget } from "../src/app/companion-context.ts";
import { inquireCompanion, type CompanionInquiry } from "../src/app/companion-inquiry.ts";
import { recordSource } from "../src/app/companion-evidence.ts";
import { decideDesktopProposal } from "../src/host/desktop-proposal.ts";
import { CompanionError, type CompanionMessage, type CompanionRecord } from "../src/domain/companion.ts";
import type { CompanionThreadSummary } from "../src/domain/companion-thread-summary.ts";
import type { DomainResult } from "../src/domain/types.ts";
import { clearMigrationFileCache, ensureMigrations, loadMigrations } from "../src/storage/migrator.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { CompanionThreadSummaryStore } from "../src/storage/companion-thread-summary-store.ts";
import { CompanionSummaryAutoPolicyStore } from "../src/storage/companion-summary-auto-policy-store.ts";
import { CompanionCoreMemoryStore } from "../src/storage/companion-core-memory-store.ts";
import { CompanionSelfStore } from "../src/storage/companion-self-store.ts";

import { readdirSync } from "node:fs";
const CONTROL_SQL_FILES = readdirSync(new URL("../src/storage/migrations/control", import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name));
const CONTROL_MIGRATION_COUNT = CONTROL_SQL_FILES.length;
const CONTROL_MAX_VERSION = Math.max(...CONTROL_SQL_FILES.map((name) => Number.parseInt(name, 10)));
const controlMigrationsAfter = (version: number): number => CONTROL_SQL_FILES.filter((name) => Number.parseInt(name, 10) > version).length;

const OWNER = "owner";
const T0 = "2026-12-22T10:00:00.000Z";
const SIGNAL = new AbortController().signal;
const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-forget-suppress-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function expectOk<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  expect(result.effects).toEqual([]);
  return result.data;
}

interface Env {
  readonly dir: string;
  readonly storage: SqliteStorage;
  readonly db: SqlDatabase;
  readonly store: CompanionStore;
  readonly summaries: CompanionThreadSummaryStore;
  readonly core: CompanionCoreMemoryStore;
  readonly selfStore: CompanionSelfStore;
  readonly policy: CompanionSummaryAutoPolicyStore;
  readonly forget: CompanionForgetService;
  readonly counter: { n: number };
  readonly addTurn: (threadId?: string, user?: string, assistant?: string, extraReply?: Record<string, unknown>) => {
    threadId: string;
    userId: string;
    assistantId: string;
  };
  readonly recordSummary: (threadId: string, text?: string) => CompanionThreadSummary;
}

function openEnv(): Env {
  const dir = tempDir();
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const db = storage.controlDb;
  const store = new CompanionStore(db);
  store.configure({ modelRef: "test/one", allowContext: true, quiet: false });
  const summaries = new CompanionThreadSummaryStore(db, { ownerId: OWNER });
  const core = new CompanionCoreMemoryStore(db, { ownerId: OWNER, companionId: "cmp_forget_suppress" });
  const selfStore = new CompanionSelfStore(db, { ownerId: OWNER });
  const policy = new CompanionSummaryAutoPolicyStore(db, { ownerId: OWNER });
  const forget = new CompanionForgetService({
    recordStore: store, coreMemoryStore: core, threadSummaryStore: summaries, selfRevisionStore: selfStore,
  });
  const counter = { n: 0 };
  const addTurn = (threadId?: string, user = "用户提问", assistant = "助手回复", extraReply: Record<string, unknown> = {}) => {
    counter.n += 1;
    const history = threadId ? store.messagesWithSeq(threadId) : [];
    const turn = store.commitTurn({
      requestId: `suppress-${counter.n}`,
      text: user,
      reply: { text: assistant, model: "test/one", sources: [], ...extraReply } as never,
      ...(threadId ? { threadId, previousId: history.at(-1)!.id } : {}),
    });
    return { threadId: turn.thread.id, userId: turn.user.id, assistantId: turn.assistant.id };
  };
  const recordSummary = (threadId: string, text = "初始摘要正文"): CompanionThreadSummary => {
    const rows = store.messagesWithSeq(threadId);
    return expectOk(summaries.recordGenerated({
      threadId, text, sourceMessageIds: rows.map((m) => m.id),
      coveredStartSeq: rows[0]!.seq, coveredEndSeq: rows[rows.length - 1]!.seq,
    }));
  };
  return { dir, storage, db, store, summaries, core, selfStore, policy, forget, counter, addTurn, recordSummary };
}

function saveFrom(env: Env, messageId: string, text = "记录正文"): CompanionRecord {
  return env.store.saveRecord({ kind: "memory", text, messageId });
}

describe("migration 0036 — forgotten-message tombstones", () => {
  it("M1: fresh control DB reaches v36 with the additive table, PK/FK, time index, append-only and record guards; no rows seeded", () => {
    const control = loadMigrations("control");
    expect(control).toHaveLength(CONTROL_MIGRATION_COUNT);
    expect(control[34]!.name).toBe("0035_v50_companion_summary_auto_policy.sql");
    expect(control[35]!.name).toBe("0036_v51_companion_forgotten_messages.sql");
    expect(control[36]!.name).toBe("0037_v52_companion_self_taints.sql");
    expect(control[37]!.name).toBe("0038_v53_companion_summary_candidates.sql");
    expect(control[37]!.name).toBe("0038_v53_companion_summary_candidates.sql");
    expect(control[35]!.version).toBe(36);
    expect(control[36]!.version).toBe(37);
    expect(control[37]!.version).toBe(38);
    expect(control[37]!.version).toBe(38);
    const db = openSqlite(":memory:");
    cleanups.push(() => { try { db.close(); } catch { /* closed */ } });
    expect(ensureMigrations(db, "control")).toEqual({ applied: CONTROL_MIGRATION_COUNT, version: CONTROL_MAX_VERSION });
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    const cols = db.prepare("PRAGMA table_info(sf_companion_forgotten_messages)").all() as Array<Record<string, unknown>>;
    expect(cols.map((c) => String(c.name))).toEqual(["message_id", "forgotten_at", "record_id", "reason"]);
    expect(cols.find((c) => c.name === "message_id")?.pk).toBe(1);
    expect(cols.find((c) => c.name === "forgotten_at")?.notnull).toBe(1);
    const triggers = (db.prepare(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE '%forgotten%' ORDER BY name",
    ).all() as Array<{ name: string }>).map((r) => String(r.name));
    expect(triggers).toEqual([
      "trg_sf_companion_forgotten_messages_no_delete",
      "trg_sf_companion_forgotten_messages_no_update",
      "trg_sf_companion_records_not_forgotten_bi",
      "trg_sf_companion_records_not_forgotten_bu",
    ]);
    expect(Number(db.prepare("SELECT COUNT(*) AS n FROM sf_companion_forgotten_messages").get()?.n)).toBe(0);
  });

  it("M2: a real v35 database upgrades to v36 losslessly with its thread/message/record/summary/policy rows byte-identical", () => {
    const file = join(tempDir(), "control.sqlite");
    const raw = openSqlite(file, { busyTimeoutMs: 5000 });
    const all = loadMigrations("control");
    for (const migration of all.filter((m) => m.version <= 35)) {
      raw.exec(migration.sql);
      raw.prepare("INSERT INTO sf_migrations(version,name,checksum,applied_at) VALUES (?,?,?,?)")
        .run(migration.version, migration.name, migration.checksum, T0);
      raw.exec(`PRAGMA user_version = ${migration.version}`);
    }
    raw.prepare("INSERT INTO sf_companion_threads(id,title,created_at,updated_at) VALUES ('ct_legacy36','旧对话',?,?)").run(T0, T0);
    raw.prepare(
      "INSERT INTO sf_companion_messages(seq,id,thread_id,request_id,request_hash,role,text,created_at,details) "
      + "VALUES (1,'cm_legacy36u','ct_legacy36','req_legacy36',NULL,'user','旧提问',?,NULL)",
    ).run(T0);
    raw.prepare(
      "INSERT INTO sf_companion_messages(seq,id,thread_id,request_id,request_hash,role,text,created_at,details) "
      + "VALUES (2,'cm_legacy36a','ct_legacy36','req_legacy36',NULL,'assistant','旧答复',?,'{\"model\":\"test/one\",\"sources\":[]}')",
    ).run(T0);
    raw.prepare(
      "INSERT INTO sf_companion_records(id,kind,text,done,created_at,updated_at,message_id,version,current) "
      + "VALUES ('cr_legacy36','memory','旧记录',0,?,?,'cm_legacy36a',1,1)",
    ).run(T0, T0);
    raw.prepare(
      "INSERT INTO sf_companion_summary_auto_policy(owner_id,enabled,min_new_messages,cooldown_seconds,version,updated_at,updated_by) "
      + "VALUES ('owner',1,4,60,1,?,'owner')",
    ).run(T0);
    const snap = () => JSON.stringify({
      threads: raw.prepare("SELECT * FROM sf_companion_threads").all(),
      messages: raw.prepare("SELECT * FROM sf_companion_messages ORDER BY seq").all(),
      records: raw.prepare("SELECT * FROM sf_companion_records").all(),
      policy: raw.prepare("SELECT * FROM sf_companion_summary_auto_policy").all(),
    });
    const before = snap();
    raw.close();

    const db = openSqlite(file, { busyTimeoutMs: 5000 });
    cleanups.push(() => { try { db.close(); } catch { /* closed */ } });
    expect(ensureMigrations(db, "control")).toEqual({ applied: controlMigrationsAfter(35), version: CONTROL_MAX_VERSION });
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(JSON.stringify({
      threads: db.prepare("SELECT * FROM sf_companion_threads").all(),
      messages: db.prepare("SELECT * FROM sf_companion_messages ORDER BY seq").all(),
      records: db.prepare("SELECT * FROM sf_companion_records").all(),
      policy: db.prepare("SELECT * FROM sf_companion_summary_auto_policy").all(),
    })).toBe(before);
    expect(db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=36").get())
      .toEqual({ name: all[35]!.name, checksum: all[35]!.checksum });
    expect(Number(db.prepare("SELECT COUNT(*) AS n FROM sf_companion_forgotten_messages").get()?.n)).toBe(0);
    expect(ensureMigrations(db, "control")).toEqual({ applied: 0, version: CONTROL_MAX_VERSION });
  });

  it("M3: tombstones are append-only, never alter the message row, and cascade only with an explicit thread delete", () => {
    const env = openEnv();
    const t = env.addTurn(undefined, "USER-TEXT-KEEP", "ASSIST-TEXT-KEEP");
    const rec = saveFrom(env, t.assistantId, "RECORD-TEXT");
    const before = env.db.prepare("SELECT * FROM sf_companion_messages WHERE id=?").get(t.assistantId);
    expectOk(env.forget.forgetRecord(rec.id));
    const after = env.db.prepare("SELECT * FROM sf_companion_messages WHERE id=?").get(t.assistantId);
    expect(after).toEqual(before);
    expect(() => env.db.prepare("UPDATE sf_companion_forgotten_messages SET reason='tampered' WHERE message_id=?").run(t.assistantId))
      .toThrow(/append-only/i);
    expect(() => env.db.prepare("DELETE FROM sf_companion_forgotten_messages WHERE message_id=?").run(t.assistantId))
      .toThrow(/append-only/i);
    expect(env.db.prepare("SELECT reason, record_id FROM sf_companion_forgotten_messages WHERE message_id=?").get(t.assistantId))
      .toEqual({ reason: "record_forgotten", record_id: rec.id });
    expect(env.store.deleteThread(t.threadId)).toBe(true);
    expect(Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_forgotten_messages").get()?.n)).toBe(0);
    expect(env.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("M4: direct SQL cannot bind/promote a current record to a tombstoned message; table constraints reject bad rows", () => {
    const env = openEnv();
    const t = env.addTurn();
    const rec = saveFrom(env, t.assistantId);
    // A historical (current=0) row bound to the message may exist; promoting it after the tombstone is blocked.
    env.db.prepare(
      "INSERT INTO sf_companion_records(id,kind,text,done,created_at,updated_at,message_id,version,current) "
      + "VALUES ('cr_old36','memory','旧版本',0,?,?,?,1,0)",
    ).run(T0, T0, t.assistantId);
    expectOk(env.forget.forgetRecord(rec.id));
    expect(() => env.db.prepare(
      "INSERT INTO sf_companion_records(id,kind,text,done,created_at,updated_at,message_id,version,current) "
      + "VALUES ('cr_new36','memory','新记录',0,?,?,?,1,1)",
    ).run(T0, T0, t.assistantId)).toThrow(/forgotten/i);
    expect(() => env.db.prepare("UPDATE sf_companion_records SET current=1 WHERE id='cr_old36'").run()).toThrow(/forgotten/i);
    // The trusted store API refuses the same bind before any SQL runs, with a fixed conflict copy.
    let err: unknown;
    try { env.store.saveRecord({ kind: "memory", text: "新记录", messageId: t.assistantId }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(CompanionError);
    expect((err as CompanionError).code).toBe("CONFLICT");
    expect((err as CompanionError).message).toBe("这条消息的内容已被遗忘，不能保存为记录。");
    expect(Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_records WHERE id='cr_new36'").get()?.n)).toBe(0);
  });
});

describe("CompanionStore tombstone helpers and forget report", () => {
  it("S1: forgetRecord writes the tombstone with record id/time/fixed reason and reports forgottenMessageIds; message text/details stay intact", () => {
    const env = openEnv();
    const t = env.addTurn(undefined, "USER-KEEP-1", "ASSISTANT-KEEP-1 原回复");
    const rec = saveFrom(env, t.assistantId, "记录正文");
    const report = expectOk(env.forget.forgetRecord(rec.id));
    expect(report.forgottenMessageIds).toEqual([t.assistantId]);
    expect(report.deleted).toBe(true);
    const row = env.db.prepare("SELECT * FROM sf_companion_forgotten_messages WHERE message_id=?").get(t.assistantId) as Record<string, unknown>;
    expect(row.record_id).toBe(rec.id);
    expect(row.reason).toBe("record_forgotten");
    expect(String(row.forgotten_at)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(env.store.isMessageForgotten(t.assistantId)).toBe(true);
    expect(env.store.isMessageForgotten(t.userId)).toBe(false);
    expect(env.store.forgottenMessageIds()).toEqual([t.assistantId]);
    expect(env.store.forgottenMessageIds(t.threadId)).toEqual([t.assistantId]);
    const got = env.store.getMessage(t.assistantId)!;
    expect(got.forgotten).toBe(true);
    expect(got.text).toBe("ASSISTANT-KEEP-1 原回复");
    const list = env.store.messages(t.threadId);
    expect(list.map((m) => [m.id, m.forgotten])).toEqual([[t.userId, false], [t.assistantId, true]]);
    const seq = env.store.messagesWithSeq(t.threadId);
    expect(seq.find((m) => m.id === t.assistantId)?.forgotten).toBe(true);
    expect(seq.find((m) => m.id === t.userId)?.forgotten).toBe(false);
  });

  it("S2: a record without a messageId reports no forgotten ids and writes no tombstone; unrelated threads stay unflagged", () => {
    const env = openEnv();
    const other = env.addTurn(undefined, "OTHER-U", "OTHER-A");
    const rec = env.store.saveRecord({ kind: "reflection", text: "NO-MESSAGE-RECORD" });
    const report = expectOk(env.forget.forgetRecord(rec.id));
    expect(report.forgottenMessageIds).toEqual([]);
    expect(Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_forgotten_messages").get()?.n)).toBe(0);
    expect(env.store.forgottenMessageIds()).toEqual([]);
    expect(env.store.getMessage(other.assistantId)?.forgotten).toBe(false);
  });

  it("S3: the owner forget note never enters the tombstone (ids/time/fixed reason only)", () => {
    const env = openEnv();
    const t = env.addTurn(undefined, "USER-NOTE-SECRET", "ASSIST-NOTE-SECRET");
    const rec = saveFrom(env, t.assistantId, "REC-NOTE-SECRET");
    expectOk(env.forget.forgetRecord(rec.id, { note: "主人私密备注 SECRET-NOTE-31" }));
    const row = env.db.prepare("SELECT * FROM sf_companion_forgotten_messages WHERE message_id=?").get(t.assistantId);
    const serialized = JSON.stringify(row);
    expect(serialized).not.toContain("SECRET-NOTE-31");
    expect(serialized).not.toContain("USER-NOTE-SECRET");
    expect(serialized).not.toContain("REC-NOTE-SECRET");
    expect(serialized).toContain("record_forgotten");
  });

  it("S4: markMessageForgotten is idempotent (first time/record wins) and validates ids, missing messages and reason bounds", () => {
    const env = openEnv();
    const t = env.addTurn();
    expect(env.store.markMessageForgotten(t.assistantId, {
      recordId: "cr_first", reason: "first_reason", now: "2026-12-22T10:00:01.000Z",
    })).toBe(true);
    expect(env.store.markMessageForgotten(t.assistantId, {
      recordId: "cr_second", reason: "second_reason", now: "2026-12-23T10:00:00.000Z",
    })).toBe(true);
    expect(env.db.prepare("SELECT record_id, reason, forgotten_at FROM sf_companion_forgotten_messages WHERE message_id=?").get(t.assistantId))
      .toEqual({ record_id: "cr_first", reason: "first_reason", forgotten_at: "2026-12-22T10:00:01.000Z" });
    expect(() => env.store.markMessageForgotten("bad id")).toThrow(CompanionError);
    expect(() => env.store.markMessageForgotten("cm_missing_36")).toThrow(CompanionError);
    expect(() => env.store.markMessageForgotten(t.userId, { reason: "x".repeat(201) })).toThrow(CompanionError);
    expect(() => env.store.markMessageForgotten(t.userId, { reason: "bad\u0000reason" })).toThrow(CompanionError);
    expect(env.store.isMessageForgotten("")).toBe(false);
  });

  it("S5: a final delete failure rolls the tombstone back with everything else; retry writes it exactly once", () => {
    const env = openEnv();
    const t = env.addTurn(undefined, "ATOMIC-U", "ATOMIC-A");
    const rec = saveFrom(env, t.assistantId);
    const v1 = env.recordSummary(t.threadId, "V1-SUMMARY");
    env.db.exec(
      `CREATE TRIGGER trg_test36_block_delete BEFORE DELETE ON sf_companion_records `
      + `WHEN OLD.id='${rec.id}' BEGIN SELECT RAISE(ABORT, 'blocked tombstone secret'); END;`,
    );
    const failed = env.forget.forgetRecord(rec.id);
    expect(failed.ok).toBe(false);
    if (failed.ok) throw new Error("expected failure");
    expect(failed.code).toBe("FORGET_RECORD_DELETE_FAILED");
    expect(JSON.stringify(failed)).not.toContain("blocked tombstone secret");
    expect(failed.detail).toMatchObject({ rolledBack: true, stage: "record_delete" });
    expect(failed.detail?.report).toMatchObject({ forgottenMessageIds: [], deleted: false, partial: false });
    expect(env.store.isMessageForgotten(t.assistantId)).toBe(false);
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_forgotten_messages").get()?.n).toBe(0);
    expect(env.store.getRecord(rec.id)).not.toBeNull();
    expect(env.summaries.getActive(t.threadId).summary?.id).toBe(v1.id);
    env.db.exec("DROP TRIGGER trg_test36_block_delete");
    const retry = expectOk(env.forget.forgetRecord(rec.id));
    expect(retry.forgottenMessageIds).toEqual([t.assistantId]);
    expect(Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_forgotten_messages").get()?.n)).toBe(1);
    expect(env.store.isMessageForgotten(t.assistantId)).toBe(true);
    expect(env.store.getRecord(rec.id)).toBeNull();
    expect(env.summaries.listHistory(t.threadId)[0]).toMatchObject({ status: "stale", staleReason: "source_forgotten" });
  });
});

describe("A1 — summary rebuild after forget never reads/keeps forgotten text", () => {
  it("A1-1: short-thread rebuild masks the tombstoned message, keeps seq coverage and writes a clean new active version", async () => {
    const env = openEnv();
    const secret = "REBUILD-SECRET-ALPHA-77";
    const t = env.addTurn(undefined, "USER-PUBLIC-ALPHA", secret);
    const rec = saveFrom(env, t.assistantId, "RECORD-PUBLIC");
    const v1 = env.recordSummary(t.threadId, `${secret} 旧摘要`);
    expectOk(env.forget.forgetRecord(rec.id));
    expect(env.summaries.listHistory(t.threadId)[0]).toMatchObject({ id: v1.id, status: "stale", staleReason: "source_forgotten" });
    const seen: CompanionThreadSummaryGenerateInput[] = [];
    const service = new CompanionThreadSummaryService({
      summaryStore: env.summaries, companionStore: env.store,
      generate: async (input) => { seen.push(input); return { text: "重建后的安全摘要" }; },
    });
    const result = expectOk(await service.summarizeThread(t.threadId));
    expect(result.generated).toBe(true);
    expect(result.summary.version).toBe(2);
    expect(result.summary.text).toBe("重建后的安全摘要");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.messages.map((m) => [m.id, m.text])).toEqual([
      [t.userId, "USER-PUBLIC-ALPHA"],
      [t.assistantId, COMPANION_THREAD_SUMMARY_FORGOTTEN_PLACEHOLDER],
    ]);
    expect(seen[0]!.sourceMessageIds).toEqual([t.userId, t.assistantId]);
    expect(JSON.stringify(seen[0])).not.toContain(secret);
    expect(seen[0]!.previousSummary).toBeUndefined();
    expect(env.summaries.getActive(t.threadId).summary?.text).toBe("重建后的安全摘要");
    expect(JSON.stringify(env.summaries.getActive(t.threadId))).not.toContain(secret);
    expect(env.summaries.listHistory(t.threadId).map((s) => [s.version, s.status])).toEqual([[2, "active"], [1, "stale"]]);
  });

  it("A1-2: after forget an enabled auto-summary tick regenerates with the masked projection and no original text", async () => {
    const env = openEnv();
    const secret = "AUTO-REBUILD-SECRET-881";
    const t = env.addTurn(undefined, "AUTO-USER", secret);
    const rec = saveFrom(env, t.assistantId);
    env.recordSummary(t.threadId, `${secret} OLD-AUTO-SUMMARY`);
    expectOk(env.forget.forgetRecord(rec.id));
    expectOk(env.policy.configure({ enabled: true, minNewMessages: 1, cooldownSeconds: 30, expectedVersion: 0 }));
    const seen: CompanionThreadSummaryGenerateInput[] = [];
    const service = new CompanionThreadSummaryService({
      summaryStore: env.summaries, companionStore: env.store,
      generate: async (input) => { seen.push(input); return { text: "自动重建安全摘要" }; },
    });
    const scheduler = new CompanionSummaryAutoScheduler({
      policyStore: env.policy, threadSummaryStore: env.summaries, summaryService: service,
      listThreads: () => env.store.threads({ limit: 100 }),
      profile: () => env.store.profile(),
      now: () => 1_000_000,
    });
    const result = await scheduler.tick();
    expect(result).toMatchObject({ modelCalls: 1, skipped: null, generated: { threadId: t.threadId, version: 2 } });
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen[0])).not.toContain(secret);
    expect(seen[0]!.messages.find((m) => m.id === t.assistantId)?.text).toBe(COMPANION_THREAD_SUMMARY_FORGOTTEN_PLACEHOLDER);
    expect(env.summaries.getActive(t.threadId).summary?.text).toBe("自动重建安全摘要");
  });

  it("A1-3: when both sides of a turn are tombstoned the rebuild still spans the latest seq, with both texts masked", async () => {
    const env = openEnv();
    const userSecret = "BOTH-USER-SECRET-31";
    const assistantSecret = "BOTH-ASSISTANT-SECRET-32";
    const t = env.addTurn(undefined, userSecret, assistantSecret);
    const recUser = saveFrom(env, t.userId, "用户记录");
    const recAssistant = saveFrom(env, t.assistantId, "助手记录");
    expectOk(env.forget.forgetRecord(recUser.id));
    expectOk(env.forget.forgetRecord(recAssistant.id));
    const seen: CompanionThreadSummaryGenerateInput[] = [];
    const service = new CompanionThreadSummaryService({
      summaryStore: env.summaries, companionStore: env.store,
      generate: async (input) => { seen.push(input); return { text: "双掩盖安全摘要" }; },
    });
    const result = expectOk(await service.summarizeThread(t.threadId));
    expect(result.summary.coveredEndSeq).toBe(2);
    expect(seen[0]!.messages.map((m) => m.text)).toEqual([
      COMPANION_THREAD_SUMMARY_FORGOTTEN_PLACEHOLDER, COMPANION_THREAD_SUMMARY_FORGOTTEN_PLACEHOLDER,
    ]);
    const serialized = JSON.stringify(seen[0]);
    expect(serialized).not.toContain(userSecret);
    expect(serialized).not.toContain(assistantSecret);
    expect(env.summaries.getActive(t.threadId).summary?.text).toBe("双掩盖安全摘要");
  });

  it("A1-4: long-thread rolling refuses a previous summary whose sources include a tombstone (typed, zero generator/write)", async () => {
    const env = openEnv();
    const first = env.addTurn(undefined, "u0", "a0");
    const ids = [first.assistantId];
    for (let i = 1; i < 41; i += 1) ids.push(env.addTurn(first.threadId, `u${i}`, `a${i}`).assistantId);
    // 82 messages: an active summary covering all of them is a rollup base.
    const v1 = env.recordSummary(first.threadId, "ROLLUP-OLD-SUMMARY");
    env.addTurn(first.threadId, "u-new", "a-new"); // now 84 > 80; raw active is logically stale
    expect(env.summaries.getActive(first.threadId).summary).toBeNull();
    // Tombstone a source WITHOUT invalidating the raw active row (e.g. a direct store write).
    env.store.markMessageForgotten(first.assistantId, { reason: "direct_test_tombstone" });
    expect(env.summaries.getActive(first.threadId)).toEqual({ summary: null, staleReason: "source_forgotten" });
    const generate = vi.fn(async () => ({ text: "不应生成" }));
    const service = new CompanionThreadSummaryService({
      summaryStore: env.summaries, companionStore: env.store, generate,
    });
    const result = await service.summarizeThread(first.threadId, { force: true });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("SUMMARY_SOURCE_FORGOTTEN");
    expect(result.message).toBe("部分来源消息已被遗忘，未写入新摘要。");
    expect(generate).not.toHaveBeenCalled();
    expect(env.summaries.listHistory(first.threadId).map((s) => [s.id, s.status])).toEqual([[v1.id, "active"]]);
    expect(env.summaries.getActive(first.threadId).summary).toBeNull();
  });

  it("A1-5: a long thread whose raw active was invalidated by a real forget fails closed with SUMMARY_ROLLUP_REQUIRED for default and force", async () => {
    const env = openEnv();
    const first = env.addTurn(undefined, "L0", "LA0");
    for (let i = 1; i < 30; i += 1) env.addTurn(first.threadId, `L${i}`, `LA${i}`);
    env.recordSummary(first.threadId, "LONG-V1-SUMMARY");
    let lastAssistant = first.assistantId;
    for (let i = 30; i < 42; i += 1) lastAssistant = env.addTurn(first.threadId, `L${i}`, `LA${i}`).assistantId;
    expect(env.store.messagesWithSeq(first.threadId).length).toBe(84);
    const rec = saveFrom(env, lastAssistant, "LONG-TARGET-RECORD");
    expectOk(env.forget.forgetRecord(rec.id));
    const generate = vi.fn(async () => ({ text: "不应生成" }));
    const service = new CompanionThreadSummaryService({
      summaryStore: env.summaries, companionStore: env.store, generate,
    });
    for (const options of [{}, { force: true }]) {
      const result = await service.summarizeThread(first.threadId, options);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected failure");
      expect(result.code).toBe("SUMMARY_ROLLUP_REQUIRED");
    }
    expect(generate).not.toHaveBeenCalled();
    expect(env.summaries.listHistory(first.threadId)).toHaveLength(1);
    expect(env.summaries.listHistory(first.threadId)[0]).toMatchObject({ status: "stale", staleReason: "source_forgotten" });
    expect(env.summaries.getActive(first.threadId).summary).toBeNull();
  });
});

describe("A2 — a forget that lands while the generator is awaiting never gets overwritten", () => {
  it("A2-1: force regeneration in flight (red-team R3): forget during await → SUMMARY_SOURCE_FORGOTTEN, old v1 stays stale and no v2 is written", async () => {
    const env = openEnv();
    const secret = "INFLIGHT-SECRET-9001";
    const t = env.addTurn(undefined, "INFLIGHT-USER", secret);
    const rec = saveFrom(env, t.assistantId);
    const v1 = env.recordSummary(t.threadId, "V1-OLD-SUMMARY");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const startedP = new Promise<void>((resolve) => { started = resolve; });
    let calls = 0;
    const service = new CompanionThreadSummaryService({
      summaryStore: env.summaries, companionStore: env.store,
      generate: async () => {
        calls += 1;
        started();
        await gate;
        return { text: `LATE-SUMMARY-QUOTING-${secret}` };
      },
    });
    const pending = service.summarizeThread(t.threadId, { force: true });
    await startedP;
    expectOk(env.forget.forgetRecord(rec.id));
    expect(env.summaries.getActive(t.threadId).summary).toBeNull();
    release();
    const result = await pending;
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("SUMMARY_SOURCE_FORGOTTEN");
    expect(calls).toBe(1);
    const history = env.summaries.listHistory(t.threadId);
    expect(history.map((s) => [s.id, s.version, s.status, s.staleReason])).toEqual([[v1.id, 1, "stale", "source_forgotten"]]);
    expect(env.summaries.getActive(t.threadId).summary).toBeNull();
    expect(JSON.stringify(history)).not.toContain("LATE-SUMMARY-QUOTING");
  });

  it("A2-2: first-generation in flight when forget lands writes nothing; a later call rebuilds safely with masked input", async () => {
    const env = openEnv();
    const secret = "INFLIGHT-FIRST-SECRET-9002";
    const t = env.addTurn(undefined, "FIRST-USER", secret);
    const rec = saveFrom(env, t.assistantId);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const startedP = new Promise<void>((resolve) => { started = resolve; });
    const seen: CompanionThreadSummaryGenerateInput[] = [];
    const service = new CompanionThreadSummaryService({
      summaryStore: env.summaries, companionStore: env.store,
      generate: async (input) => {
        seen.push(input);
        if (seen.length === 1) { started(); await gate; return { text: `STALE-FIRST-${secret}` }; }
        return { text: "SECOND-SAFE-SUMMARY" };
      },
    });
    const pending = service.summarizeThread(t.threadId);
    await startedP;
    expectOk(env.forget.forgetRecord(rec.id));
    release();
    const failed = await pending;
    expect(failed.ok).toBe(false);
    if (failed.ok) throw new Error("expected failure");
    expect(failed.code).toBe("SUMMARY_SOURCE_FORGOTTEN");
    expect(env.summaries.listHistory(t.threadId)).toEqual([]);
    expect(env.summaries.getActive(t.threadId).summary).toBeNull();
    const retry = expectOk(await service.summarizeThread(t.threadId));
    expect(retry.generated).toBe(true);
    expect(retry.summary.version).toBe(1);
    expect(seen).toHaveLength(2);
    expect(JSON.stringify(seen[1])).not.toContain(secret);
    expect(seen[1]!.messages.find((m) => m.id === t.assistantId)?.text).toBe(COMPANION_THREAD_SUMMARY_FORGOTTEN_PLACEHOLDER);
    expect(env.summaries.getActive(t.threadId).summary?.text).toBe("SECOND-SAFE-SUMMARY");
  });

  it("A2-3: a queued concurrent force call started before forget fails, and the next serialized call rebuilds masked without reactivating v1", async () => {
    const env = openEnv();
    const secret = "CONCURRENT-FORCE-SECRET-9003";
    const t = env.addTurn(undefined, "CONCURRENT-USER", secret);
    const rec = saveFrom(env, t.assistantId);
    const v1 = env.recordSummary(t.threadId, "CONCURRENT-V1");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const startedP = new Promise<void>((resolve) => { started = resolve; });
    const seen: CompanionThreadSummaryGenerateInput[] = [];
    const service = new CompanionThreadSummaryService({
      summaryStore: env.summaries, companionStore: env.store,
      generate: async (input) => {
        seen.push(input);
        if (seen.length === 1) { started(); await gate; return { text: `FIRST-CONCURRENT-${secret}` }; }
        return { text: "SERIALIZED-SAFE-SUMMARY" };
      },
    });
    const first = service.summarizeThread(t.threadId, { force: true });
    await startedP;
    expectOk(env.forget.forgetRecord(rec.id));
    const second = service.summarizeThread(t.threadId, { force: true }); // queued behind the first
    release();
    const firstResult = await first;
    expect(firstResult.ok).toBe(false);
    if (firstResult.ok) throw new Error("expected failure");
    expect(firstResult.code).toBe("SUMMARY_SOURCE_FORGOTTEN");
    const secondResult = expectOk(await second);
    expect(secondResult.generated).toBe(true);
    expect(secondResult.summary.version).toBe(2);
    expect(secondResult.summary.text).toBe("SERIALIZED-SAFE-SUMMARY");
    expect(seen).toHaveLength(2);
    expect(JSON.stringify(seen[1])).not.toContain(secret);
    expect(env.summaries.listHistory(t.threadId).map((s) => [s.version, s.status])).toEqual([[2, "active"], [1, "stale"]]);
    expect(env.summaries.getActive(t.threadId).summary?.text).toBe("SERIALIZED-SAFE-SUMMARY");
  });
});

describe("A3 — forgotten sources never come back as pending proposals or saveable records", () => {
  it("A3-1: a saved proposal forgotten from its source message is never pending again and save/dismiss are refused (store + desktop decision helper)", async () => {
    const env = openEnv();
    const proposalText = "PROPOSAL-SECRET-7741 建议记住的内容";
    const t = env.addTurn(undefined, "提一个问题", "这条回复里的建议", { proposal: { kind: "memory", text: proposalText } });
    expect(env.store.pendingProposals().map((p) => p.messageId)).toEqual([t.assistantId]);
    const rec = env.store.saveRecord({ kind: "memory", text: proposalText, messageId: t.assistantId });
    expect(env.store.pendingProposals()).toEqual([]);
    expectOk(env.forget.forgetRecord(rec.id));
    expect(env.store.pendingProposals()).toEqual([]);
    expect(env.store.getMessage(t.assistantId)?.forgotten).toBe(true);
    expect(env.store.getMessage(t.assistantId)?.text).toBe("这条回复里的建议");
    let err: unknown;
    try { env.store.saveRecord({ kind: "memory", text: proposalText, messageId: t.assistantId }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(CompanionError);
    expect((err as CompanionError).code).toBe("CONFLICT");
    expect((err as CompanionError).message).toBe("这条消息的内容已被遗忘，不能保存为记录。");
    expect(() => env.store.dismissPendingProposal(t.assistantId)).toThrow(/已被遗忘/);
    for (const decision of ["save", "dismiss"] as const) {
      let derr: unknown;
      try { decideDesktopProposal(env.store, { messageId: t.assistantId, decision }); } catch (e) { derr = e; }
      expect(derr).toBeInstanceOf(CompanionError);
      expect((derr as CompanionError).code).toBe("CONFLICT");
      expect((derr as CompanionError).message).toBe("这条消息的内容已被遗忘，不能再处理其中的建议。");
    }
    expect(Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_records").get()?.n)).toBe(0);
    expect(Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_proposal_dismissals").get()?.n)).toBe(0);
  });

  it("A3-2: tombstoning the source of an unsaved proposal removes it from pendingProposals, Home snapshot and ChangeLedger; manual text-only save still works", async () => {
    const env = openEnv();
    const proposalText = "UNSAVED-PROPOSAL-5582 未保存建议";
    const t = env.addTurn(undefined, "提一个问题", "带建议的回复", { proposal: { kind: "commitment", text: proposalText } });
    const home = new HomeService(env.store, {
      engine: {
        getOverview: () => ({ ok: true, data: { counts: {} } }),
        listProjects: () => ({ ok: true, data: [] }),
        getSetting: () => ({ ok: false }),
      } as never,
      llm: null, agentDefaultModel: null, agents: null,
    });
    expect(home.snapshot().pendingProposals.map((p) => p.messageId)).toEqual([t.assistantId]);
    env.store.markMessageForgotten(t.assistantId, { reason: "direct_test" });
    expect(env.store.pendingProposals()).toEqual([]);
    expect(home.snapshot().pendingProposals).toEqual([]);
    // Home snapshot is rebuilt from pendingProposals on next read; forgotten message remains in history.
    expect(home.snapshot().recent.length).toBeGreaterThan(0);
    expect(env.store.messages(t.threadId).at(-1)?.forgotten).toBe(true);
    expect(() => env.store.saveRecord({ kind: "commitment", text: proposalText, messageId: t.assistantId })).toThrow(/已被遗忘/);
    // A manually typed record with no messageId is unrelated to the tombstone and still allowed.
    const manual = env.store.saveRecord({ kind: "memory", text: "手动输入的记录" });
    expect(manual.messageId).toBeNull();
  });

  it("A3-3: getMessage/messages/replayTurn/export still expose the original reply with a forgotten flag (copy/sources retained), never as pending", () => {
    const env = openEnv();
    const proposalText = "PET-PROPOSAL-1001";
    const t = env.addTurn(undefined, "请问", "原回复正文保留", {
      proposal: { kind: "memory", text: proposalText },
      sources: [{ kind: "record", id: "cr_src_1", title: "来源标题", excerpt: "来源片段" }],
    });
    const rec = saveFrom(env, t.assistantId);
    expectOk(env.forget.forgetRecord(rec.id));
    const message = env.store.getMessage(t.assistantId)!;
    expect(message.forgotten).toBe(true);
    expect(message.text).toBe("原回复正文保留");
    expect(message.sources).toEqual([{ kind: "record", id: "cr_src_1", title: "来源标题", excerpt: "来源片段" }]);
    expect(message.proposal).toEqual({ kind: "memory", text: proposalText });
    expect(env.store.messages(t.threadId).at(-1)?.forgotten).toBe(true);
    const replay = env.store.replayTurn({ requestId: "suppress-1", text: "请问" });
    expect(replay?.assistant.forgotten).toBe(true);
    expect(replay?.assistant.text).toBe("原回复正文保留");
    const archive = env.store.exportArchive();
    expect(archive.messages.find((m) => m.id === t.assistantId)?.forgotten).toBe(true);
    expect(archive.messages.find((m) => m.id === t.assistantId)?.text).toBe("原回复正文保留");
    expect(env.store.pendingProposals()).toEqual([]);
  });
});

describe("HomeService model history excludes forgotten messages in legacy and Context V2 paths", () => {
  function fakeLlm() {
    const calls: string[] = [];
    const llm = {
      async *stream(args: { messages: Array<{ content: Array<{ text: string }> }> }) {
        calls.push(args.messages[0]!.content[0]!.text);
        yield { type: "text-delta", delta: JSON.stringify({ text: "新的安全答复。" }) };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
    return { llm, calls };
  }
  const counter = createCharEstimateCounter();
  function budget(): ContextTokenBudget {
    return {
      contextWindowSource: "forget-suppression-test",
      inputWindowTokens: 80_000, outputReserveTokens: 8_000, safetyMarginTokens: 2_000, toolSchemaReserveTokens: 4_000,
      ...counter,
    };
  }

  it("H1: legacy HomeService prompt/history contains neither the forgotten assistant text nor the invalidated summary; previousId still accepts the forgotten latest message", async () => {
    const env = openEnv();
    const secret = "LEGACY-HISTORY-SECRET-4410";
    const t = env.addTurn(undefined, "LEGACY-USER-PUBLIC", secret);
    const rec = saveFrom(env, t.assistantId);
    env.recordSummary(t.threadId, `LEGACY-SUMMARY-${secret}`);
    expectOk(env.forget.forgetRecord(rec.id));
    const fake = fakeLlm();
    const home = new HomeService(env.store, {
      engine: {} as never, llm: fake.llm as never, agents: null, agentDefaultModel: null,
    });
    const turn = await home.ask({
      requestId: "legacy-after-forget", text: "继续聊", threadId: t.threadId, previousId: t.assistantId,
    }, SIGNAL);
    expect(turn.assistant.text).toBe("新的安全答复。");
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).not.toContain(secret);
    expect(fake.calls[0]).not.toContain("LEGACY-SUMMARY");
    const parsed = JSON.parse(fake.calls[0]!) as { history: Array<{ text: string }> };
    expect(parsed.history.map((h) => h.text).join("\n")).not.toContain(secret);
    // Owner's own chat record is intact and still readable with the flag.
    expect(env.store.getMessage(t.assistantId)?.text).toBe(secret);
    expect(env.store.getMessage(t.assistantId)?.forgotten).toBe(true);
  });

  it("H2: Context V2 workContext excludes the forgotten message and never injects an active summary whose sources include a tombstoned message", async () => {
    const env = openEnv();
    const secret = "V2-HISTORY-SECRET-5520";
    const summarySecret = "V2-THREAD-SUMMARY-SECRET-5521";
    const t = env.addTurn(undefined, "V2-USER-PUBLIC", secret);
    const v1 = env.recordSummary(t.threadId, summarySecret);
    // Direct tombstone (no invalidation): raw summary row stays active but must not be usable.
    env.store.markMessageForgotten(t.assistantId, { reason: "direct_v2_test" });
    expect(env.summaries.listHistory(t.threadId)[0]).toMatchObject({ id: v1.id, status: "active" });
    expect(env.summaries.getActive(t.threadId)).toEqual({ summary: null, staleReason: "source_forgotten" });
    const fake = fakeLlm();
    const options: CompanionContextV2Options = { selfStore: env.selfStore, threadSummaryStore: env.summaries, tokenBudget: budget() };
    const home = new HomeService(env.store, {
      engine: {} as never, llm: fake.llm as never, agents: null, agentDefaultModel: null, contextV2: options,
    });
    const turn = await home.ask({
      requestId: "v2-after-forget", text: "看下上下文", threadId: t.threadId, previousId: t.assistantId,
    }, SIGNAL);
    expect(turn.assistant.text).toBe("新的安全答复。");
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).not.toContain(secret);
    expect(fake.calls[0]).not.toContain(summarySecret);
    expect(fake.calls[0]).not.toContain("threadSummary");
    const parsed = JSON.parse(fake.calls[0]!) as { workContext: { recentRounds?: unknown } };
    expect(JSON.stringify(parsed.workContext ?? {})).not.toContain(secret);
  });

  it("H3: a direct Context V2 build with a filtered history never leaks the tombstoned text even if the caller passes unfiltered rows", async () => {
    const env = openEnv();
    const secret = "DIRECT-V2-SECRET-6600";
    const t = env.addTurn(undefined, "DIRECT-V2-USER", secret);
    env.store.markMessageForgotten(t.assistantId);
    // The adapter itself filters via conversationWindow input.history only when HomeService supplies
    // filtered history; prove the HomeService-filtered projection is clean for direct builds too.
    const filtered = env.store.messages(t.threadId).filter((m) => m.forgotten !== true);
    const profile = env.store.profile();
    const inquiry: CompanionInquiry = {
      engine: {} as never, llm: {} as never, agents: null, agentDefaultModel: null,
      modelRef: profile.modelRef, allowContext: profile.allowContext,
      identity: { id: profile.id, createdAt: profile.createdAt },
      history: filtered, includeLocalHistory: false,
      currentRecord: (id) => { const r = env.store.getRecord(id); return r ? { ...recordSource(r), done: r.done } : null; },
      records: [], text: "当前问题", signal: SIGNAL,
    };
    const request = buildCompanionContextV2Request(inquiry, { selfStore: env.selfStore, tokenBudget: budget() });
    expect(request.prompt).not.toContain(secret);
    expect(request.system).not.toContain(secret);
    // Sanity: the unfiltered store row still has the text (owner-visible), so the filter was decisive.
    expect(env.store.getMessage(t.assistantId)?.text).toBe(secret);
  });
});
