/**
 * Phase II P2 — opt-in Companion auto-summary policy (migration/store/scheduler/routes/host).
 *
 * Real temporary SQLite stores + injected fake summary service / fake LLM only. No production
 * config, GUI, network or real model is used. Every test asserts that the default path performs
 * zero model calls and writes no policy row until the owner explicitly configures it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  COMPANION_SUMMARY_AUTO_POLICY_DEFAULTS,
  COMPANION_SUMMARY_AUTO_POLICY_LIMITS,
  CompanionSummaryAutoPolicyError,
} from "../src/domain/companion-summary-auto-policy.ts";
import type { DomainResult } from "../src/domain/types.ts";
import {
  CompanionSummaryAutoScheduler,
  type CompanionSummaryAutoSchedulerOptions,
  type CompanionSummaryAutoTickResult,
} from "../src/app/companion-summary-auto-scheduler.ts";
import {
  CompanionThreadSummaryService,
  type CompanionThreadSummaryRunResult,
} from "../src/app/companion-thread-summary-service.ts";
import {
  CompanionSummaryAutoPolicyStore,
} from "../src/storage/companion-summary-auto-policy-store.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import {
  CompanionThreadSummaryStore,
  type CompanionThreadSummaryThreadState,
} from "../src/storage/companion-thread-summary-store.ts";
import { ensureMigrations, loadMigrations } from "../src/storage/migrator.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
} from "../src/host/panel-routes.ts";
import type { WebServerPeerLike } from "../src/host/route-helpers.ts";
import {
  applyForTest,
  COMPANION_SUMMARY_AUTO_POLL_INTERVAL_MS,
  type SuperfishRuntimeHandle,
} from "../src/host/index.ts";

import { readdirSync } from "node:fs";
const CONTROL_SQL_FILES = readdirSync(new URL("../src/storage/migrations/control", import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name));
const CONTROL_MIGRATION_COUNT = CONTROL_SQL_FILES.length;
const CONTROL_MAX_VERSION = Math.max(...CONTROL_SQL_FILES.map((name) => Number.parseInt(name, 10)));
const controlMigrationsAfter = (version: number): number => CONTROL_SQL_FILES.filter((name) => Number.parseInt(name, 10) > version).length;
const ALL_MIGRATION_COUNT = ["control", "memory", "corpus"].reduce((total, kind) => total + readdirSync(new URL(`../src/storage/migrations/${kind}`, import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name)).length, 0);

const OWNER = "owner";
const T0 = "2026-12-22T10:00:00.000Z";
const POLICY_TABLE = "sf_companion_summary_auto_policy";
const MIGRATION_NAME = "0035_v50_companion_summary_auto_policy.sql";
const AUTO_PATH = `${DEFAULT_PANEL_API_PREFIX}/companion/thread-summary/auto-policy`;
const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };
const PET_PEER: WebServerPeerLike = { id: "pet-peer-1", principal: { kind: "pet", id: "pet-1" } };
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

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-auto-summary-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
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

function freshDb(tag = "store"): SqlDatabase {
  return openDb(join(tempDir(tag), "control.sqlite"));
}

function makeClock(start = T0, stepMs = 1000) {
  let current = Date.parse(start);
  return {
    now: () => {
      const value = new Date(current).toISOString();
      current += stepMs;
      return value;
    },
    advance(ms: number) {
      current += ms;
      return new Date(current).toISOString();
    },
  };
}

function countPolicyRows(db: SqlDatabase): number {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${POLICY_TABLE}`).get()?.n ?? 0);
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

function makeFakeSummary(version = 1, text = "SUMMARY_SECRET_TEXT") {
  return {
    id: `cts_fake_v${version}`,
    ownerId: OWNER,
    threadId: "ct_fake",
    version,
    coveredStartSeq: 1,
    coveredEndSeq: 2,
    sourceMessageIds: ["cm_fake_1", "cm_fake_2"],
    text,
    status: "active",
    generationKind: "trusted_model_summary",
    modelRunId: null,
    createdAt: T0,
    activatedAt: T0,
    retiredAt: null,
    staleReason: null,
  } as never;
}

function fakeRunResult(
  version = 1,
  generated = true,
  options: { readonly text?: string; readonly reason?: "up_to_date" } = {},
): DomainResult<CompanionThreadSummaryRunResult> {
  const summary = makeFakeSummary(version, options.text ?? "SUMMARY_SECRET_TEXT");
  if (!generated) {
    return {
      ok: true,
      data: { summary, generated: false, ...(options.reason ? { reason: options.reason } : {}) },
      effects: [],
    };
  }
  return { ok: true, data: { summary, generated: true }, effects: [] };
}

// ── Migration & manifest ────────────────────────────────────────────────────────────────────

describe("migration 0035 — auto-summary policy schema (control v36 after 0036)", () => {
  it("M1: control v36 manifest is additive (36 control + 9 memory + 4 corpus = 49 SQL files), fresh DB applies v36 with NO seeded policy row", () => {
    const control = loadMigrations("control");
    expect(control).toHaveLength(CONTROL_MIGRATION_COUNT);
    expect(control[33]!.name).toBe("0034_v49_companion_proposal_dismissals.sql");
    expect(control[33]!.version).toBe(34);
    expect(control[34]!.name).toBe(MIGRATION_NAME);
    expect(control[34]!.version).toBe(35);
    expect(control[35]!.name).toBe("0036_v51_companion_forgotten_messages.sql");
    expect(control[36]!.name).toBe("0037_v52_companion_self_taints.sql");
    expect(control[37]!.name).toBe("0038_v53_companion_summary_candidates.sql");
    expect(control[37]!.name).toBe("0038_v53_companion_summary_candidates.sql");
    expect(control[35]!.version).toBe(36);
    expect(control[36]!.version).toBe(37);
    expect(control[37]!.version).toBe(38);
    expect(control[37]!.version).toBe(38);
    expect(loadMigrations("memory")).toHaveLength(11);
    expect(loadMigrations("corpus")).toHaveLength(4);
    expect(control.length + 11 + 4).toBe(ALL_MIGRATION_COUNT);

    const db = freshDb("manifest");
    expect(ensureMigrations(db, "control")).toEqual({ applied: CONTROL_MIGRATION_COUNT, version: CONTROL_MAX_VERSION });
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").all(POLICY_TABLE);
    expect(tables).toHaveLength(1);
    const triggers = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name=? ORDER BY name",
    ).all(POLICY_TABLE).map((r) => String(r.name));
    expect(triggers).toEqual(expect.arrayContaining([
      "trg_sf_companion_summary_auto_policy_no_delete",
      "trg_sf_companion_summary_auto_policy_update_guard",
    ]));
    expect(countPolicyRows(db)).toBe(0);
    expect(ensureMigrations(db, "control")).toEqual({ applied: 0, version: CONTROL_MAX_VERSION });
  });

  it("M2: a real v34 database upgrades to v35 losslessly; legacy companion rows stay identical and no policy row is seeded", () => {
    const file = join(tempDir("upgrade"), "control.sqlite");
    const raw = openSqlite(file, { busyTimeoutMs: 5000 });
    const all = loadMigrations("control");
    for (const migration of all.filter((m) => m.version <= 34)) {
      raw.exec(migration.sql);
      raw.prepare("INSERT INTO sf_migrations(version,name,checksum,applied_at) VALUES (?,?,?,?)")
        .run(migration.version, migration.name, migration.checksum, T0);
      raw.exec(`PRAGMA user_version = ${migration.version}`);
    }
    raw.prepare("INSERT INTO sf_companion_threads(id,title,created_at,updated_at) VALUES ('ct_legacy','旧对话',?,?)")
      .run(T0, T0);
    raw.prepare(
      "INSERT INTO sf_companion_messages(seq,id,thread_id,request_id,request_hash,role,text,created_at,details) VALUES (1,'cm_legacy','ct_legacy','req_legacy',NULL,'user','旧消息',?,NULL)",
    ).run(T0);
    const beforeThreads = raw.prepare("SELECT * FROM sf_companion_threads ORDER BY id").all();
    const beforeMessages = raw.prepare("SELECT * FROM sf_companion_messages ORDER BY seq").all();
    expect(Number(raw.prepare("PRAGMA user_version").get()?.user_version)).toBe(34);
    raw.close();

    const db = openDb(file);
    expect(ensureMigrations(db, "control")).toEqual({ applied: controlMigrationsAfter(34), version: CONTROL_MAX_VERSION });
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    expect(db.prepare("SELECT * FROM sf_companion_threads ORDER BY id").all()).toEqual(beforeThreads);
    expect(db.prepare("SELECT * FROM sf_companion_messages ORDER BY seq").all()).toEqual(beforeMessages);
    expect(db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=35").get())
      .toEqual({ name: MIGRATION_NAME, checksum: all[34]!.checksum });
    expect(countPolicyRows(db)).toBe(0);
    expect(ensureMigrations(db, "control")).toEqual({ applied: 0, version: CONTROL_MAX_VERSION });
  });

  it("M3: SQL guards reject DELETE, non-advancing update, forged updated_by and out-of-range values", () => {
    const db = freshDb("guards");
    ensureMigrations(db, "control");
    db.prepare(`
      INSERT INTO ${POLICY_TABLE}(owner_id,enabled,min_new_messages,cooldown_seconds,version,updated_at,updated_by)
      VALUES ('owner',0,8,300,1,?,'owner')
    `).run(T0);
    expect(() => db.prepare(`DELETE FROM ${POLICY_TABLE}`).run()).toThrow(/cannot be deleted/i);
    expect(() => db.prepare(`UPDATE ${POLICY_TABLE} SET enabled=1, version=1, updated_at=? WHERE owner_id='owner'`).run(T0))
      .toThrow(/invalid companion summary auto policy update/i);
    expect(() => db.prepare(
      `UPDATE ${POLICY_TABLE} SET version=2, updated_by='model', updated_at=? WHERE owner_id='owner'`,
    ).run(T0)).toThrow();
    expect(() => db.prepare(
      `INSERT INTO ${POLICY_TABLE}(owner_id,enabled,min_new_messages,cooldown_seconds,version,updated_at,updated_by)
       VALUES ('other',2,8,300,1,?,'owner')`,
    ).run(T0)).toThrow();
    expect(() => db.prepare(
      `INSERT INTO ${POLICY_TABLE}(owner_id,enabled,min_new_messages,cooldown_seconds,version,updated_at,updated_by)
       VALUES ('other',0,0,300,1,?,'owner')`,
    ).run(T0)).toThrow();
    expect(countPolicyRows(db)).toBe(1);
  });
});

// ── Policy store ────────────────────────────────────────────────────────────────────────────

describe("CompanionSummaryAutoPolicyStore — default off, strict CAS, validation", () => {
  it("P1: get() on a fresh DB returns disabled defaults v0 and never creates a row or binding", () => {
    const db = freshDb("defaults");
    const store = new CompanionSummaryAutoPolicyStore(db, { ownerId: OWNER });
    expect(store.get()).toEqual({
      enabled: false, minNewMessages: 8, cooldownSeconds: 300, version: 0,
    });
    expect("updatedAt" in store.get()).toBe(false);
    expect(store.get().enabled).toBe(false);
    expect(countPolicyRows(db)).toBe(0);
    expect(Number(db.prepare("SELECT COUNT(*) AS n FROM sf_companion_thread_summary_binding").get()?.n)).toBe(0);
    expect(COMPANION_SUMMARY_AUTO_POLICY_DEFAULTS).toMatchObject({ enabled: false, version: 0 });
    expect(COMPANION_SUMMARY_AUTO_POLICY_LIMITS.minNewMessages.max).toBe(50);
    expect(COMPANION_SUMMARY_AUTO_POLICY_LIMITS.cooldownSeconds.max).toBe(86_400);
  });

  it("P2: configure creates version 1 (expectedVersion 0 or absent) with defaults/explicit values and updatedBy owner", () => {
    const db = freshDb("create");
    const clock = makeClock();
    const store = new CompanionSummaryAutoPolicyStore(db, { ownerId: OWNER, now: clock.now });
    const first = expectOk(store.configure({ enabled: true, expectedVersion: 0 }));
    expect(first).toEqual({
      enabled: true, minNewMessages: 8, cooldownSeconds: 300, version: 1, updatedAt: T0,
    });
    const row = db.prepare(`SELECT * FROM ${POLICY_TABLE}`).get();
    expect(row).toMatchObject({
      owner_id: "owner", enabled: 1, min_new_messages: 8, cooldown_seconds: 300, version: 1, updated_by: "owner",
    });
    expect(store.get()).toEqual(first);

    const db2 = freshDb("create-no-expected");
    const store2 = new CompanionSummaryAutoPolicyStore(db2, { ownerId: OWNER, now: () => T0 });
    const created = expectOk(store2.configure({ enabled: false, minNewMessages: 50, cooldownSeconds: 86_400 }));
    expect(created).toEqual({
      enabled: false, minNewMessages: 50, cooldownSeconds: 86_400, version: 1, updatedAt: T0,
    });
  });

  it("P3: updates increment version/time/CAS and preserve omitted thresholds; disable keeps the row", () => {
    const db = freshDb("update");
    const clock = makeClock();
    const store = new CompanionSummaryAutoPolicyStore(db, { ownerId: OWNER, now: clock.now });
    expect(expectOk(store.configure({ enabled: true, minNewMessages: 10, cooldownSeconds: 60, expectedVersion: 0 })).version).toBe(1);
    const updated = expectOk(store.configure({ enabled: true, expectedVersion: 1 }));
    expect(updated).toMatchObject({ enabled: true, minNewMessages: 10, cooldownSeconds: 60, version: 2 });
    expect(updated.updatedAt).not.toBe(T0);
    const disabled = expectOk(store.configure({ enabled: false, expectedVersion: 2 }));
    expect(disabled).toMatchObject({ enabled: false, minNewMessages: 10, cooldownSeconds: 60, version: 3 });
    expect(countPolicyRows(db)).toBe(1);
    expect(store.get()).toEqual(disabled);
    expect(Object.keys(disabled).sort()).toEqual(["cooldownSeconds", "enabled", "minNewMessages", "updatedAt", "version"]);
  });

  it("P4: CAS conflicts return POLICY_CONFLICT with fixed copy and never mutate or create a row", () => {
    const db = freshDb("cas");
    const clock = makeClock();
    const store = new CompanionSummaryAutoPolicyStore(db, { ownerId: OWNER, now: clock.now });
    expectFail(store.configure({ enabled: true, expectedVersion: 2 }), "POLICY_CONFLICT");
    expect(countPolicyRows(db)).toBe(0);

    expect(expectOk(store.configure({ enabled: true, expectedVersion: 0 })).version).toBe(1);
    const missing = store.configure({ enabled: false });
    expectFail(missing, "POLICY_CONFLICT");
    expect(!missing.ok && missing.message).toBe("自动摘要策略已变化，请刷新后重试。");
    expectFail(store.configure({ enabled: false, expectedVersion: 0 }), "POLICY_CONFLICT");
    expectFail(store.configure({ enabled: false, expectedVersion: 2 }), "POLICY_CONFLICT");
    expect(store.get()).toMatchObject({ enabled: true, version: 1 });
  });

  it("P5: invalid types and out-of-range numeric fields are rejected with POLICY_INVALID and zero writes", () => {
    const db = freshDb("invalid");
    const store = new CompanionSummaryAutoPolicyStore(db, { ownerId: OWNER, now: () => T0 });
    const invalidInputs: unknown[] = [
      null, [], "enabled", 42,
      {}, { enabled: "true" }, { enabled: 1 }, { enabled: false, minNewMessages: 0 },
      { enabled: false, minNewMessages: 51 }, { enabled: false, minNewMessages: 1.5 },
      { enabled: false, minNewMessages: Number.NaN }, { enabled: false, minNewMessages: "8" },
      { enabled: false, cooldownSeconds: 29 }, { enabled: false, cooldownSeconds: 86_401 },
      { enabled: false, cooldownSeconds: 30.5 }, { enabled: false, cooldownSeconds: "300" },
      { enabled: false, expectedVersion: -1 }, { enabled: false, expectedVersion: 1.2 },
      { enabled: false, expectedVersion: "0" }, { enabled: false, expectedVersion: Number.POSITIVE_INFINITY },
    ];
    for (const input of invalidInputs) {
      const result = store.configure(input);
      expectFail(result, "POLICY_INVALID");
      expect(!result.ok && result.message).toBe("自动摘要策略无效。");
    }
    expect(countPolicyRows(db)).toBe(0);
    expect(store.get().version).toBe(0);
  });

  it("P6: unknown/forged authority fields (actor, ownerId, approvedBy, text, secret) are rejected without echoing values", () => {
    const db = freshDb("forged");
    const store = new CompanionSummaryAutoPolicyStore(db, { ownerId: OWNER, now: () => T0 });
    const marker = "CONVERSATION_SECRET_MARKER_9182";
    for (const key of ["actor", "ownerId", "owner_id", "approvedBy", "role", "text", "modelRunId", "extra", "note"]) {
      const result = store.configure({ enabled: true, expectedVersion: 0, [key]: marker });
      expectFail(result, "POLICY_INVALID");
      expect(!result.ok && JSON.stringify(result)).not.toContain(marker);
    }
    expect(countPolicyRows(db)).toBe(0);
  });

  it("P7: constructor verifies existing owner bindings and refuses a mismatched owner without writing", () => {
    const db = freshDb("binding");
    new CompanionThreadSummaryStore(db, { ownerId: OWNER, now: () => T0 });
    let thrown: unknown;
    try {
      new CompanionSummaryAutoPolicyStore(db, { ownerId: "other-owner", now: () => T0 });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CompanionSummaryAutoPolicyError);
    expect((thrown as CompanionSummaryAutoPolicyError).code).toBe("POLICY_CONFLICT");
    expect(countPolicyRows(db)).toBe(0);
    expect(() => new CompanionSummaryAutoPolicyStore(db, { ownerId: " " })).toThrow(CompanionSummaryAutoPolicyError);
    expect(new CompanionSummaryAutoPolicyStore(db, { ownerId: OWNER }).get().enabled).toBe(false);
  });
});

// ── Scheduler ───────────────────────────────────────────────────────────────────────────────

interface SchedulerFixture {
  readonly db: SqlDatabase;
  readonly companion: CompanionStore;
  readonly summaryStore: CompanionThreadSummaryStore;
  readonly policyStore: CompanionSummaryAutoPolicyStore;
  readonly addTurn: (threadId?: string, user?: string, assistant?: string) => { threadId: string; userId: string; assistantId: string };
}

function schedulerFixture(tag: string): SchedulerFixture {
  const db = freshDb(tag);
  ensureMigrations(db, "control");
  const companion = new CompanionStore(db);
  companion.configure({ modelRef: "", allowContext: true, quiet: false });
  const summaryStore = new CompanionThreadSummaryStore(db, { ownerId: OWNER, now: () => T0 });
  const policyStore = new CompanionSummaryAutoPolicyStore(db, { ownerId: OWNER, now: () => T0 });
  let counter = 0;
  const addTurn = (threadId?: string, user = "问题", assistant = "答复") => {
    counter += 1;
    const history = threadId ? companion.messagesWithSeq(threadId) : [];
    const turn = companion.commitTurn({
      requestId: `auto-int-${counter}`,
      text: user,
      reply: { text: assistant, model: "test/one", sources: [] },
      ...(threadId ? { threadId, previousId: history.at(-1)!.id } : {}),
    });
    return { threadId: turn.thread.id, userId: turn.user.id, assistantId: turn.assistant.id };
  };
  return { db, companion, summaryStore, policyStore, addTurn };
}

function testingScheduler(
  overrides: Partial<CompanionSummaryAutoSchedulerOptions> & Pick<CompanionSummaryAutoSchedulerOptions, "policyStore" | "threadSummaryStore" | "listThreads">,
): CompanionSummaryAutoScheduler {
  // Existing behavioural fixtures model the owner's explicit context opt-in; the privacy-gate
  // tests below override `profile` explicitly (or omit it to prove fail-closed behaviour).
  return new CompanionSummaryAutoScheduler({
    profile: () => ({ allowContext: true, quiet: false }),
    ...overrides,
  });
}

describe("CompanionSummaryAutoScheduler — default off, single-flight, thresholds, cooldown", () => {
  it("S1: default disabled policy (no row) returns disabled with 0 modelCalls; listThreads/generator/summaryService all untouched", async () => {
    const f = schedulerFixture("disabled");
    const listThreads = vi.fn(() => []);
    const summarizeThread = vi.fn(async () => fakeRunResult());
    const generate = vi.fn(async () => fakeRunResult());
    const scheduler = testingScheduler({
      policyStore: f.policyStore,
      threadSummaryStore: f.summaryStore,
      listThreads,
      summaryService: { summarizeThread } as never,
      generate,
      now: () => 1_000_000,
    });
    const result = await scheduler.tick();
    expect(result).toEqual({ modelCalls: 0, skipped: "disabled" });
    expect(listThreads).not.toHaveBeenCalled();
    expect(summarizeThread).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(countPolicyRows(f.db)).toBe(0);
  });

  it("S2: enabled policy with no threads / only empty threads returns no_candidate and makes no model call", async () => {
    const f = schedulerFixture("empty");
    expectOk(f.policyStore.configure({ enabled: true, minNewMessages: 1, cooldownSeconds: 30, expectedVersion: 0 }));
    const summarizeThread = vi.fn(async () => fakeRunResult());
    let states: CompanionThreadSummaryThreadState[] = [];
    const scheduler = testingScheduler({
      policyStore: f.policyStore,
      threadSummaryStore: { readThreadState: () => states[0]! } as never,
      listThreads: () => [],
      summaryService: { summarizeThread } as never,
      now: () => 1_000_000,
    });
    expect(await scheduler.tick()).toEqual({ modelCalls: 0, skipped: "no_candidate" });
    expect(summarizeThread).not.toHaveBeenCalled();
    states = [{ threadId: "ct_empty", latestSeq: 0, activeVersion: null, activeCoveredEndSeq: null, previousCoveredEndSeq: null }];
    const scheduler2 = testingScheduler({
      policyStore: f.policyStore,
      threadSummaryStore: { readThreadState: () => states[0]! } as never,
      listThreads: () => [{ id: "ct_empty" }],
      summaryService: { summarizeThread } as never,
      now: () => 1_000_000,
    });
    expect(await scheduler2.tick()).toEqual({ modelCalls: 0, skipped: "no_candidate" });
    expect(summarizeThread).not.toHaveBeenCalled();
  });

  it("S3: enabled policy + real thread reaching threshold generates once via summaryService.summarizeThread(threadId,{force:false})", async () => {
    const f = schedulerFixture("generate");
    expectOk(f.policyStore.configure({ enabled: true, minNewMessages: 2, cooldownSeconds: 30, expectedVersion: 0 }));
    const turn = f.addTurn(undefined, "用户提问正文 MARKER_USER", "助手答复正文 MARKER_ASSISTANT");
    const calls: Array<{ threadId: string; options: unknown }> = [];
    const summaryService = {
      async summarizeThread(threadId: string, options?: { readonly force?: boolean }) {
        calls.push({ threadId, options });
        return fakeRunResult(1, true, { text: "SUMMARY_SECRET_TEXT_MARKER" });
      },
    };
    const scheduler = testingScheduler({
      policyStore: f.policyStore,
      threadSummaryStore: f.summaryStore,
      listThreads: () => f.companion.threads({ limit: 100 }),
      summaryService: summaryService as never,
      now: () => 2_000_000,
    });
    const result = await scheduler.tick();
    expect(result).toEqual({
      modelCalls: 1,
      skipped: null,
      generated: { threadId: turn.threadId, version: 1 },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.threadId).toBe(turn.threadId);
    expect(calls[0]!.options).toMatchObject({ force: false });
    expect(calls[0]!.options).toHaveProperty("signal");
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("MARKER_USER");
    expect(serialized).not.toContain("MARKER_ASSISTANT");
    expect(serialized).not.toContain("SUMMARY_SECRET_TEXT_MARKER");
  });

  it("S4: below threshold makes no service/model call; real 2 messages with minNewMessages 8 is skipped", async () => {
    const f = schedulerFixture("below");
    expectOk(f.policyStore.configure({ enabled: true, minNewMessages: 8, cooldownSeconds: 30, expectedVersion: 0 }));
    f.addTurn(undefined, "只有一轮", "一共两条消息");
    const summarizeThread = vi.fn(async () => fakeRunResult());
    const scheduler = testingScheduler({
      policyStore: f.policyStore,
      threadSummaryStore: f.summaryStore,
      listThreads: () => f.companion.threads({ limit: 100 }),
      summaryService: { summarizeThread } as never,
      now: () => 2_000_000,
    });
    expect(await scheduler.tick()).toEqual({ modelCalls: 0, skipped: "no_candidate" });
    expect(summarizeThread).not.toHaveBeenCalled();
  });

  it("S5: a fresh usable active summary covering latest seq skips even when threshold is 1", async () => {
    const f = schedulerFixture("fresh");
    expectOk(f.policyStore.configure({ enabled: true, minNewMessages: 1, cooldownSeconds: 30, expectedVersion: 0 }));
    const turn = f.addTurn();
    const pointers = f.companion.messagesWithSeq(turn.threadId);
    expect(expectOk(f.summaryStore.recordGenerated({
      threadId: turn.threadId,
      text: "当前有效摘要",
      sourceMessageIds: pointers.map((p) => p.id),
      coveredStartSeq: 1,
      coveredEndSeq: 2,
      now: T0,
    })).version).toBe(1);
    const summarizeThread = vi.fn(async () => fakeRunResult());
    const scheduler = testingScheduler({
      policyStore: f.policyStore,
      threadSummaryStore: f.summaryStore,
      listThreads: () => f.companion.threads({ limit: 100 }),
      summaryService: { summarizeThread } as never,
      now: () => 2_000_000,
    });
    expect(await scheduler.tick()).toEqual({ modelCalls: 0, skipped: "no_candidate" });
    expect(summarizeThread).not.toHaveBeenCalled();
  });

  it("S6: stale active summary counts new messages from its raw coveredEndSeq (delta, not total seq)", async () => {
    const f = schedulerFixture("delta");
    expectOk(f.policyStore.configure({ enabled: true, minNewMessages: 3, cooldownSeconds: 30, expectedVersion: 0 }));
    const first = f.addTurn(undefined, "旧问题", "旧答复");
    const original = f.companion.messagesWithSeq(first.threadId);
    expectOk(f.summaryStore.recordGenerated({
      threadId: first.threadId, text: "旧摘要", sourceMessageIds: original.map((p) => p.id),
      coveredStartSeq: 1, coveredEndSeq: 2, now: T0,
    }));
    f.addTurn(first.threadId, "新问题一", "新答复一"); // total 4 messages, delta 2 < 3
    const summarizeThread = vi.fn(async () => fakeRunResult(2, true));
    const scheduler = testingScheduler({
      policyStore: f.policyStore,
      threadSummaryStore: f.summaryStore,
      listThreads: () => f.companion.threads({ limit: 100 }),
      summaryService: { summarizeThread } as never,
      now: () => 2_000_000,
    });
    expect(await scheduler.tick()).toEqual({ modelCalls: 0, skipped: "no_candidate" });
    expect(summarizeThread).not.toHaveBeenCalled();

    f.addTurn(first.threadId, "新问题二", "新答复二"); // total 6, delta 4 >= 3
    const generated = await scheduler.tick();
    expect(generated).toEqual({
      modelCalls: 1, skipped: null, generated: { threadId: first.threadId, version: 2 },
    });
    expect(summarizeThread).toHaveBeenCalledTimes(1);
  });

  it("S7: per-thread cooldown blocks repeated ticks until elapsed, then allows exactly one again", async () => {
    const f = schedulerFixture("cooldown");
    expectOk(f.policyStore.configure({ enabled: true, minNewMessages: 2, cooldownSeconds: 30, expectedVersion: 0 }));
    const turn = f.addTurn();
    const summarizeThread = vi.fn(async () => fakeRunResult(1, true));
    let nowMs = 5_000_000;
    const scheduler = testingScheduler({
      policyStore: f.policyStore,
      threadSummaryStore: f.summaryStore,
      listThreads: () => f.companion.threads({ limit: 100 }),
      summaryService: { summarizeThread } as never,
      now: () => nowMs,
    });
    expect((await scheduler.tick()).modelCalls).toBe(1);
    nowMs += 29_000;
    const cooling = await scheduler.tick();
    expect(cooling).toEqual({ modelCalls: 0, skipped: "cooldown" });
    expect(summarizeThread).toHaveBeenCalledTimes(1);
    nowMs += 1_000;
    const again = await scheduler.tick();
    expect(again).toEqual({
      modelCalls: 1, skipped: null, generated: { threadId: turn.threadId, version: 1 },
    });
    expect(summarizeThread).toHaveBeenCalledTimes(2);
  });

  it("S8: a throwing generation still records cooldown, returns safe counts/codes only, and retries only after cooldown", async () => {
    const f = schedulerFixture("error-cooldown");
    expectOk(f.policyStore.configure({ enabled: true, minNewMessages: 2, cooldownSeconds: 30, expectedVersion: 0 }));
    const turn = f.addTurn(undefined, "USER_SECRET_MARKER_123", "ASSISTANT_SECRET_MARKER_456");
    const secret = "PROVIDER_RAW_EXCEPTION_SECRET_789";
    const summarizeThread = vi.fn(async (_threadId: string) => {
      throw new Error(`${secret} ${"USER_SECRET_MARKER_123"}`);
    });
    let nowMs = 10_000_000;
    const scheduler = testingScheduler({
      policyStore: f.policyStore,
      threadSummaryStore: f.summaryStore,
      listThreads: () => f.companion.threads({ limit: 100 }),
      summaryService: { summarizeThread } as never,
      now: () => nowMs,
    });
    const failed = await scheduler.tick();
    expect(failed).toEqual({ modelCalls: 1, skipped: "failed", errors: 1 });
    const txt = JSON.stringify(failed);
    expect(txt).not.toContain(secret);
    expect(txt).not.toContain("USER_SECRET_MARKER_123");
    expect(txt).not.toContain("ASSISTANT_SECRET_MARKER_456");
    expect(turn.threadId.length).toBeGreaterThan(0);
    expect(summarizeThread).toHaveBeenCalledTimes(1);

    nowMs += 5_000;
    expect(await scheduler.tick()).toEqual({ modelCalls: 0, skipped: "cooldown" });
    expect(summarizeThread).toHaveBeenCalledTimes(1);

    nowMs += 25_000;
    summarizeThread.mockImplementation(async () => fakeRunResult(1, true));
    expect((await scheduler.tick()).modelCalls).toBe(1);
    expect(summarizeThread).toHaveBeenCalledTimes(2);
  });

  it("S9: overlapping ticks are rejected as busy; only one generation runs concurrently", async () => {
    const f = schedulerFixture("busy");
    expectOk(f.policyStore.configure({ enabled: true, minNewMessages: 2, cooldownSeconds: 30, expectedVersion: 0 }));
    const turn = f.addTurn();
    let release!: (value: DomainResult<CompanionThreadSummaryRunResult>) => void;
    const pending = new Promise<DomainResult<CompanionThreadSummaryRunResult>>((resolve) => { release = resolve; });
    const summarizeThread = vi.fn(() => pending);
    const scheduler = testingScheduler({
      policyStore: f.policyStore,
      threadSummaryStore: f.summaryStore,
      listThreads: () => f.companion.threads({ limit: 100 }),
      summaryService: { summarizeThread } as never,
      now: () => 20_000_000,
    });
    const first = scheduler.tick();
    expect(summarizeThread).toHaveBeenCalledTimes(1);
    const second = await scheduler.tick();
    expect(second).toEqual({ modelCalls: 0, skipped: "busy" });
    expect(summarizeThread).toHaveBeenCalledTimes(1);
    release(fakeRunResult(1, true));
    const firstResult = await first;
    expect(firstResult).toEqual({
      modelCalls: 1, skipped: null, generated: { threadId: turn.threadId, version: 1 },
    });
  });

  it("S10: at most one generation per tick even with two eligible threads; next tick fairly picks the other", async () => {
    const f = schedulerFixture("max-one");
    expectOk(f.policyStore.configure({ enabled: true, minNewMessages: 2, cooldownSeconds: 30, expectedVersion: 0 }));
    const a = f.addTurn(undefined, "A问", "A答");
    const b = f.addTurn(undefined, "B问", "B答");
    f.db.prepare("UPDATE sf_companion_threads SET updated_at=? WHERE id=?").run("2026-12-22T10:00:00.000Z", a.threadId);
    f.db.prepare("UPDATE sf_companion_threads SET updated_at=? WHERE id=?").run("2026-12-22T10:01:00.000Z", b.threadId);
    const called: string[] = [];
    const summarizeThread = vi.fn(async (threadId: string) => {
      called.push(threadId);
      return fakeRunResult(1, true);
    });
    let nowMs = 30_000_000;
    const scheduler = testingScheduler({
      policyStore: f.policyStore,
      threadSummaryStore: f.summaryStore,
      listThreads: () => f.companion.threads({ limit: 100 }),
      summaryService: { summarizeThread } as never,
      now: () => nowMs,
    });
    const first = await scheduler.tick();
    expect(first.modelCalls).toBe(1);
    expect(called).toHaveLength(1);
    expect(called[0]).toBe(a.threadId);
    nowMs += 1_000;
    const second = await scheduler.tick();
    expect(second.modelCalls).toBe(1);
    expect(called).toHaveLength(2);
    expect(called[1]).toBe(b.threadId);
    expect(new Set(called).size).toBe(2);
  });

  it("S11: disabling policy before tick returns disabled with zero listThreads/model calls; policy read failure is safe failed", async () => {
    const f = schedulerFixture("disable");
    const enabled = expectOk(f.policyStore.configure({ enabled: true, expectedVersion: 0 }));
    expect(enabled.version).toBe(1);
    const disabled = expectOk(f.policyStore.configure({ enabled: false, expectedVersion: 1 }));
    expect(disabled).toMatchObject({ enabled: false, version: 2 });
    f.addTurn();
    const listThreads = vi.fn(() => f.companion.threads({ limit: 100 }));
    const summarizeThread = vi.fn(async () => fakeRunResult());
    const scheduler = testingScheduler({
      policyStore: f.policyStore, threadSummaryStore: f.summaryStore, listThreads,
      summaryService: { summarizeThread } as never, now: () => 40_000_000,
    });
    expect(await scheduler.tick()).toEqual({ modelCalls: 0, skipped: "disabled" });
    expect(listThreads).not.toHaveBeenCalled();
    expect(summarizeThread).not.toHaveBeenCalled();

    const broken = testingScheduler({
      policyStore: { get: () => { throw new Error("DB_SECRET_READ_FAILURE"); } } as never,
      threadSummaryStore: f.summaryStore, listThreads,
      summaryService: { summarizeThread } as never,
    });
    const failed = await broken.tick();
    expect(failed).toEqual({ modelCalls: 0, skipped: "failed", errors: 1 });
    expect(JSON.stringify(failed)).not.toContain("DB_SECRET_READ_FAILURE");
    expect(listThreads).not.toHaveBeenCalled();
  });

  it("S12: generate seam overrides summaryService; up_to_date yields modelCalls 0 and records cooldown", async () => {
    const f = schedulerFixture("seam");
    expectOk(f.policyStore.configure({ enabled: true, minNewMessages: 2, cooldownSeconds: 30, expectedVersion: 0 }));
    f.addTurn();
    const generate = vi.fn(async () => fakeRunResult(1, false, { reason: "up_to_date" }));
    const summarizeThread = vi.fn(async () => fakeRunResult());
    const scheduler = testingScheduler({
      policyStore: f.policyStore, threadSummaryStore: f.summaryStore,
      listThreads: () => f.companion.threads({ limit: 100 }),
      summaryService: { summarizeThread } as never, generate, now: () => 50_000_000,
    });
    expect(await scheduler.tick()).toEqual({ modelCalls: 0, skipped: "up_to_date" });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(summarizeThread).not.toHaveBeenCalled();
    expect(await scheduler.tick()).toEqual({ modelCalls: 0, skipped: "cooldown" });
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("S13: per-thread read failure is isolated; another valid thread still generates and errors counts safely", async () => {
    const states: Record<string, CompanionThreadSummaryThreadState | "throw"> = {
      ct_broken: "throw",
      ct_ok: { threadId: "ct_ok", latestSeq: 8, activeVersion: null, activeCoveredEndSeq: null, previousCoveredEndSeq: null },
    };
    const generate = vi.fn(async () => fakeRunResult(3, true));
    const scheduler = testingScheduler({
      policyStore: { get: () => ({ enabled: true, minNewMessages: 8, cooldownSeconds: 300, version: 1 }) },
      threadSummaryStore: {
        readThreadState(id: string) {
          const state = states[id];
          if (state === "throw" || !state) throw new Error("RAW_STATE_ERROR");
          return state;
        },
      },
      listThreads: () => [{ id: "ct_broken" }, { id: "ct_ok" }],
      generate,
      now: () => 60_000_000,
    });
    const result = await scheduler.tick();
    expect(result).toEqual({
      modelCalls: 1, skipped: null, generated: { threadId: "ct_ok", version: 3 }, errors: 1,
    });
    expect(JSON.stringify(result)).not.toContain("RAW_STATE_ERROR");
  });
});

// ── Routes ──────────────────────────────────────────────────────────────────────────────────

interface PanelResponse {
  status: number;
  headers: Record<string, string>;
  body: any;
  text: string;
}

async function invokePanel(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  url: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<PanelResponse> {
  const result: PanelResponse = { status: 0, headers: {}, body: null, text: "" };
  const req = { method, url, headers: { ...extraHeaders }, ...(body !== undefined ? { body } : {}) } as never;
  const res: any = {
    destroyed: false,
    writableEnded: false,
    writeHead(status: number, headers: Record<string, string> = {}) {
      result.status = status;
      result.headers = Object.fromEntries(
        Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]),
      );
      return this;
    },
    setHeader(key: string, value: unknown) {
      result.headers[key.toLowerCase()] = String(value);
    },
    end(payload: unknown) {
      result.text = typeof payload === "string" ? payload : String(payload ?? "");
      result.writableEnded = true;
      try { result.body = JSON.parse(result.text); } catch { result.body = null; }
      return this;
    },
    on() { return this; },
    once() { return this; },
    off() { return this; },
  };
  await handler(req, res, peer);
  return result;
}

function routePanel(options: {
  readonly policyStore?: CompanionSummaryAutoPolicyStore | null;
  readonly service?: unknown;
  readonly onChanged?: () => void;
} = {}): PanelRequestHandler {
  return createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine: {} as never,
    outbox: {} as never,
    ...(options.policyStore ? { companionSummaryAutoPolicy: options.policyStore } : {}),
    ...(options.service ? { companionThreadSummaryService: options.service as never } : {}),
    ...(options.onChanged ? { onCompanionSummaryAutoPolicyChanged: options.onChanged } : {}),
    allowUnauthenticatedLocalOwner: false,
  } as never);
}

function routeFixture(tag: string) {
  const db = freshDb(tag);
  const clock = makeClock();
  const policyStore = new CompanionSummaryAutoPolicyStore(db, { ownerId: OWNER, now: clock.now });
  const onChanged = vi.fn();
  const summarizeThread = vi.fn(async () => fakeRunResult());
  const service = { summarizeThread };
  const handler = routePanel({ policyStore, service, onChanged });
  return { db, policyStore, onChanged, summarizeThread, service, handler };
}

describe("Owner auto-policy routes — strict, owner-only, no model calls", () => {
  it("R1: owner GET returns disabled defaults with no row, security headers and no ownerId/internal fields", async () => {
    const f = routeFixture("route-get");
    const res = await invokePanel(f.handler, OWNER_PEER, "GET", AUTO_PATH);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data).toEqual({
      enabled: false, minNewMessages: 8, cooldownSeconds: 300, version: 0,
    });
    expect(res.headers["cache-control"]).toContain("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.text).not.toContain("ownerId");
    expect(res.text).not.toContain("owner_id");
    expect(countPolicyRows(f.db)).toBe(0);
    expect(f.onChanged).not.toHaveBeenCalled();
    expect(f.summarizeThread).not.toHaveBeenCalled();
  });

  it("R2: owner POST enables with CAS and disables next; callback runs only after successful save and no model/summary call occurs", async () => {
    const f = routeFixture("route-post");
    const enabled = await invokePanel(f.handler, OWNER_PEER, "POST", AUTO_PATH, {
      enabled: true, minNewMessages: 12, cooldownSeconds: 90, expectedVersion: 0,
    });
    expect(enabled.status).toBe(200);
    expect(enabled.body.data).toMatchObject({
      enabled: true, minNewMessages: 12, cooldownSeconds: 90, version: 1,
    });
    expect(typeof enabled.body.data.updatedAt).toBe("string");
    expect(enabled.headers["cache-control"]).toContain("no-store");
    expect(enabled.headers["x-content-type-options"]).toBe("nosniff");
    expect(f.onChanged).toHaveBeenCalledTimes(1);
    expect(f.summarizeThread).not.toHaveBeenCalled();
    expect(countPolicyRows(f.db)).toBe(1);

    const read = await invokePanel(f.handler, OWNER_PEER, "GET", AUTO_PATH);
    expect(read.body.data).toEqual(enabled.body.data);

    const disabled = await invokePanel(f.handler, OWNER_PEER, "POST", AUTO_PATH, {
      enabled: false, expectedVersion: 1,
    });
    expect(disabled.status).toBe(200);
    expect(disabled.body.data).toMatchObject({
      enabled: false, minNewMessages: 12, cooldownSeconds: 90, version: 2,
    });
    expect(f.onChanged).toHaveBeenCalledTimes(2);
    expect(f.summarizeThread).not.toHaveBeenCalled();
    expect(countPolicyRows(f.db)).toBe(1);
  });

  it("R3: POST rejects unknown/forged keys (actor/ownerId/approvedBy/extra) 400 POLICY_INVALID with fixed copy and zero write/callback", async () => {
    const f = routeFixture("route-forged");
    const marker = "FORGED_INPUT_SECRET_MARKER";
    for (const key of ["actor", "ownerId", "owner_id", "approvedBy", "role", "note", "extra"]) {
      const res = await invokePanel(f.handler, OWNER_PEER, "POST", AUTO_PATH, {
        enabled: true, expectedVersion: 0, [key]: marker,
      });
      expect(res.status, key).toBe(400);
      expect(res.body.ok).toBe(false);
      expect(res.body.error).toEqual({ code: "POLICY_INVALID", message: "自动摘要策略无效。" });
      expect(res.text).not.toContain(marker);
      expect(res.headers["cache-control"]).toContain("no-store");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
    }
    expect(countPolicyRows(f.db)).toBe(0);
    expect(f.onChanged).not.toHaveBeenCalled();
    expect(f.summarizeThread).not.toHaveBeenCalled();
  });

  it("R4: POST rejects missing/wrong enabled, invalid ranges/types and non-object JSON with 400 POLICY_INVALID; no write", async () => {
    const f = routeFixture("route-invalid");
    const bodies: unknown[] = [
      {}, { enabled: "true" }, { enabled: 1 },
      { enabled: false, minNewMessages: 0 }, { enabled: false, minNewMessages: 51 },
      { enabled: false, minNewMessages: 2.5 }, { enabled: false, cooldownSeconds: 29 },
      { enabled: false, cooldownSeconds: 86_401 }, { enabled: false, expectedVersion: -1 },
      { enabled: false, expectedVersion: 1.5 },
    ];
    for (const body of bodies) {
      const res = await invokePanel(f.handler, OWNER_PEER, "POST", AUTO_PATH, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe("POLICY_INVALID");
      expect(res.body.error.message).toBe("自动摘要策略无效。");
    }
    // Non-object JSON is already rejected by the shared strict JSON reader.
    for (const badJsonBody of [null, [], "x"]) {
      const res = await invokePanel(f.handler, OWNER_PEER, "POST", AUTO_PATH, badJsonBody);
      expect(res.status).toBe(400);
      expect(res.body.ok).toBe(false);
    }
    // A missing request body is rejected by the shared JSON reader before the handler.
    const noBody = await invokePanel(f.handler, OWNER_PEER, "POST", AUTO_PATH);
    expect(noBody.status).toBe(400);
    expect(noBody.body.ok).toBe(false);
    expect(typeof noBody.body.error.code).toBe("string");
    expect(noBody.text).not.toContain("CONVERSATION");
    expect(countPolicyRows(f.db)).toBe(0);
    expect(f.onChanged).not.toHaveBeenCalled();
  });

  it("R5: CAS conflict returns 409 POLICY_CONFLICT fixed copy, keeps stored policy and skips callback/model", async () => {
    const f = routeFixture("route-conflict");
    expect((await invokePanel(f.handler, OWNER_PEER, "POST", AUTO_PATH, { enabled: false, expectedVersion: 0 })).status).toBe(200);
    f.onChanged.mockClear();
    const conflict = await invokePanel(f.handler, OWNER_PEER, "POST", AUTO_PATH, {
      enabled: true, expectedVersion: 0,
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error).toEqual({ code: "POLICY_CONFLICT", message: "自动摘要策略已变化，请刷新后重试。" });
    expect(conflict.headers["cache-control"]).toContain("no-store");
    expect(f.onChanged).not.toHaveBeenCalled();
    expect(f.summarizeThread).not.toHaveBeenCalled();
    const read = await invokePanel(f.handler, OWNER_PEER, "GET", AUTO_PATH);
    expect(read.body.data).toMatchObject({ enabled: false, version: 1 });
  });

  it("R6: pet/guest/missing peer and pairing-style bearer tokens are denied 403 before any read/write/callback", async () => {
    const f = routeFixture("route-auth");
    const requests: Array<{ peer?: WebServerPeerLike; method: string; body?: unknown; headers?: Record<string, string> }> = [
      { peer: PET_PEER, method: "GET" },
      { peer: PET_PEER, method: "POST", body: { enabled: true, expectedVersion: 0 } },
      { peer: undefined, method: "GET", headers: { authorization: "Bearer sf_pairing_or_pet_long_lived_token" } },
      { peer: undefined, method: "POST", body: { enabled: true, expectedVersion: 0 }, headers: { authorization: "Bearer sf_pending_pairing_token" } },
      { peer: { id: "guest", principal: { kind: "guest", id: "guest-1" } }, method: "POST", body: { enabled: true, expectedVersion: 0 } },
      { peer: undefined, method: "GET", headers: { cookie: "sf_owner=forged-cookie-token" } },
    ];
    for (const request of requests) {
      const res = await invokePanel(
        f.handler, request.peer, request.method, AUTO_PATH, request.body, request.headers ?? {},
      );
      expect(res.status, `${request.method} ${JSON.stringify(request.headers ?? {})}`).toBe(403);
      expect(res.body.ok).toBe(false);
      expect(res.text).not.toContain("sf_pairing_or_pet");
      expect(res.text).not.toContain("forged-cookie-token");
    }
    expect(countPolicyRows(f.db)).toBe(0);
    expect(f.onChanged).not.toHaveBeenCalled();
    expect(f.summarizeThread).not.toHaveBeenCalled();
  });

  it("R7: without a policy store (disabled runtime or service-only deps) owner GET/POST get 404 fixed code; pet stays 403", async () => {
    const db = freshDb("route-disabled");
    const noStore = routePanel({});
    for (const method of ["GET", "POST"]) {
      const res = method === "GET"
        ? await invokePanel(noStore, OWNER_PEER, "GET", AUTO_PATH)
        : await invokePanel(noStore, OWNER_PEER, "POST", AUTO_PATH, { enabled: true, expectedVersion: 0 });
      expect(res.status).toBe(404);
      expect(res.body.error).toEqual({
        code: "COMPANION_SUMMARY_AUTO_POLICY_DISABLED", message: "自动摘要策略功能未启用。",
      });
    }
    const pet = await invokePanel(noStore, PET_PEER, "GET", AUTO_PATH);
    expect(pet.status).toBe(403);
    const store = new CompanionSummaryAutoPolicyStore(db, { ownerId: OWNER });
    const serviceOnly = routePanel({ service: { summarizeThread: vi.fn() } });
    expect((await invokePanel(serviceOnly, OWNER_PEER, "GET", AUTO_PATH)).status).toBe(404);
    expect(store.get().enabled).toBe(false);
    expect(countPolicyRows(db)).toBe(0);
  });

  it("R8: GET auto-policy rejects any query parameter and malformed GET is never a write", async () => {
    const f = routeFixture("route-query");
    const res = await invokePanel(f.handler, OWNER_PEER, "GET", `${AUTO_PATH}?enabled=true`);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("POLICY_INVALID");
    expect(countPolicyRows(f.db)).toBe(0);
    expect(f.summarizeThread).not.toHaveBeenCalled();
  });
});

// ── Host wiring ─────────────────────────────────────────────────────────────────────────────

function fakeLlm(text = "旧路径回复。") {
  const calls: unknown[] = [];
  return {
    calls,
    llm: {
      async *stream(args: unknown) {
        calls.push(args);
        yield { type: "text-delta", delta: text };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    },
  };
}

function hostContext(llm: unknown) {
  return {
    on(): () => void { return () => {}; },
    get(): unknown { return undefined; },
    logger: { info() {}, warn() {}, error() {} },
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: "test", model: "one" }) },
  };
}

function enabledHostConfig(): Record<string, unknown> {
  return {
    enabled: true,
    context: {
      inputWindowTokens: 14_848,
      outputReserveTokens: 1_024,
      safetyMarginTokens: 512,
      toolSchemaReserveTokens: 0,
      stream: false,
      windowSource: "auto-summary-test-window",
    },
    attempt: false,
  };
}

describe("Host wiring — opt-in auto policy only with explicit V2 config, default production path untouched", () => {
  it("H1: default config (no companion-v2.json) creates no policy store/scheduler, no row; route 404 and zero model calls", async () => {
    const dir = tempDir("host-off");
    const fake = fakeLlm();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(hostContext(fake.llm) as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionSummaryAutoPolicy).toBeUndefined();
      expect(handle.companionSummaryAutoScheduler).toBeUndefined();
      expect(handle.companionThreadSummaryService).toBeUndefined();
      const res = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", AUTO_PATH);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe("COMPANION_SUMMARY_AUTO_POLICY_DISABLED");
      expect(fake.calls).toHaveLength(0);
      await handle.disposeAsync();
      handle = undefined;
      const raw = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        expect(Number(raw.prepare("SELECT COUNT(*) AS n FROM sf_migrations WHERE version=35").get()?.n ?? 0)).toBe(1);
        expect(Number(raw.prepare(`SELECT COUNT(*) AS n FROM ${POLICY_TABLE}`).get()?.n ?? 0)).toBe(0);
      } finally {
        raw.close();
      }
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  });

  it("H2: enabled V2 Host creates store/scheduler in the temp dir, still defaults disabled with no row and ticks zero model calls", async () => {
    const dir = tempDir("host-on");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig()), "utf8");
    const fake = fakeLlm();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(hostContext(fake.llm) as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionSummaryAutoPolicy).toBeDefined();
      expect(handle.companionSummaryAutoScheduler).toBeDefined();
      expect(handle.companionSummaryAutoPolicy!.get()).toEqual({
        enabled: false, minNewMessages: 8, cooldownSeconds: 300, version: 0,
      });
      const get = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", AUTO_PATH);
      expect(get.status).toBe(200);
      expect(get.body.data).toEqual({ enabled: false, minNewMessages: 8, cooldownSeconds: 300, version: 0 });
      const tick: CompanionSummaryAutoTickResult = await handle.companionSummaryAutoScheduler!.tick();
      expect(tick).toEqual({ modelCalls: 0, skipped: "disabled" });
      expect(fake.calls).toHaveLength(0);
      await handle.disposeAsync();
      handle = undefined;
      const raw = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        expect(Number(raw.prepare(`SELECT COUNT(*) AS n FROM ${POLICY_TABLE}`).get()?.n ?? 0)).toBe(0);
      } finally {
        raw.close();
      }
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  });

  it("H3: owner POST enable creates the unref'ed 60s timer (no immediate model call); disable clears it; dispose is safe", async () => {
    const dir = tempDir("host-timer");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig()), "utf8");
    const fake = fakeLlm();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(hostContext(fake.llm) as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
      const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
      const enabled = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", AUTO_PATH, {
        enabled: true, minNewMessages: 2, cooldownSeconds: 30, expectedVersion: 0,
      });
      expect(enabled.status).toBe(200);
      expect(enabled.body.data).toMatchObject({ enabled: true, version: 1 });
      const timerCall = setIntervalSpy.mock.calls.find((call) => call[1] === COMPANION_SUMMARY_AUTO_POLL_INTERVAL_MS);
      expect(timerCall, "60s auto-summary timer should be created only after enabled save").toBeDefined();
      expect(COMPANION_SUMMARY_AUTO_POLL_INTERVAL_MS).toBe(60_000);
      const createdTimer = setIntervalSpy.mock.results[setIntervalSpy.mock.calls.indexOf(timerCall!)]?.value;
      expect(typeof createdTimer?.unref).toBe("function");
      expect(fake.calls).toHaveLength(0);

      const disabled = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", AUTO_PATH, {
        enabled: false, expectedVersion: 1,
      });
      expect(disabled.status).toBe(200);
      expect(disabled.body.data).toMatchObject({ enabled: false, version: 2 });
      expect(clearIntervalSpy).toHaveBeenCalledWith(createdTimer);
      expect(fake.calls).toHaveLength(0);
      await handle.disposeAsync();
      handle = undefined;
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  });
});

describe("F1-1 — auto summary respects the live owner privacy switches (allowContext / quiet)", () => {
  it("G1: enabled policy + profile.allowContext=false → skipped context_disabled, 0 model calls, no listThreads/generator", async () => {
    const f = schedulerFixture("gate-context");
    expectOk(f.policyStore.configure({ enabled: true, minNewMessages: 1, cooldownSeconds: 30, expectedVersion: 0 }));
    f.addTurn(undefined, "PRIVATE-USER", "PRIVATE-ASSISTANT");
    const listThreads = vi.fn(() => f.companion.threads({ limit: 100 }));
    const generate = vi.fn(async () => fakeRunResult());
    const scheduler = testingScheduler({
      policyStore: f.policyStore,
      threadSummaryStore: f.summaryStore,
      listThreads,
      generate,
      profile: () => ({ allowContext: false, quiet: false }),
      now: () => 1_000_000,
    });
    expect(await scheduler.tick()).toEqual({ modelCalls: 0, skipped: "context_disabled" });
    expect(listThreads).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(f.policyStore.get()).toMatchObject({ enabled: true, version: 1 });
    expect(f.summaryStore.listHistory(f.companion.threads()[0]!.id)).toEqual([]);
  });

  it("G2: enabled policy + profile.quiet=true → skipped quiet, 0 model calls, no listThreads/generator", async () => {
    const f = schedulerFixture("gate-quiet");
    expectOk(f.policyStore.configure({ enabled: true, minNewMessages: 1, cooldownSeconds: 30, expectedVersion: 0 }));
    f.addTurn(undefined, "QUIET-USER", "QUIET-ASSISTANT");
    const listThreads = vi.fn(() => f.companion.threads({ limit: 100 }));
    const generate = vi.fn(async () => fakeRunResult());
    const scheduler = testingScheduler({
      policyStore: f.policyStore, threadSummaryStore: f.summaryStore, listThreads, generate,
      profile: () => ({ allowContext: true, quiet: true }), now: () => 1_000_000,
    });
    expect(await scheduler.tick()).toEqual({ modelCalls: 0, skipped: "quiet" });
    expect(listThreads).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it("G3: a throwing profile provider fails closed with a safe failure and zero thread/model access", async () => {
    const f = schedulerFixture("gate-throw");
    expectOk(f.policyStore.configure({ enabled: true, minNewMessages: 1, cooldownSeconds: 30, expectedVersion: 0 }));
    f.addTurn();
    const listThreads = vi.fn(() => f.companion.threads({ limit: 100 }));
    const generate = vi.fn(async () => fakeRunResult());
    const scheduler = testingScheduler({
      policyStore: f.policyStore, threadSummaryStore: f.summaryStore, listThreads, generate,
      profile: () => { throw new Error("profile read secret detail"); }, now: () => 1_000_000,
    });
    expect(await scheduler.tick()).toEqual({ modelCalls: 0, skipped: "failed", errors: 1 });
    expect(listThreads).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it("G4: missing or non-object profile fails closed before listing; malformed values are never treated as allowed", async () => {
    const f = schedulerFixture("gate-malformed");
    expectOk(f.policyStore.configure({ enabled: true, minNewMessages: 1, cooldownSeconds: 30, expectedVersion: 0 }));
    f.addTurn();
    const listThreads = vi.fn(() => f.companion.threads({ limit: 100 }));
    const generate = vi.fn(async () => fakeRunResult());
    const base = {
      policyStore: f.policyStore, threadSummaryStore: f.summaryStore, listThreads, generate, now: () => 1_000_000,
    };
    const noProvider = new CompanionSummaryAutoScheduler(base);
    expect(await noProvider.tick()).toEqual({ modelCalls: 0, skipped: "context_disabled" });
    const nullProfile = testingScheduler({ ...base, profile: () => null });
    expect(await nullProfile.tick()).toEqual({ modelCalls: 0, skipped: "failed", errors: 1 });
    const stringAllow = testingScheduler({ ...base, profile: () => ({ allowContext: "true", quiet: false }) });
    expect(await stringAllow.tick()).toEqual({ modelCalls: 0, skipped: "context_disabled" });
    expect(listThreads).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it("G5: switches are re-read on every tick — a live allowContext=false or quiet=true blocks the next automatic summary immediately", async () => {
    const f = schedulerFixture("gate-live");
    expectOk(f.policyStore.configure({ enabled: true, minNewMessages: 1, cooldownSeconds: 30, expectedVersion: 0 }));
    const first = f.addTurn(undefined, "LIVE-USER-1", "LIVE-ASSISTANT-1");
    const seen: string[] = [];
    const service = new CompanionThreadSummaryService({
      summaryStore: f.summaryStore, companionStore: f.companion,
      generate: async (input) => { seen.push(input.threadId); return { text: "LIVE-SAFE-SUMMARY" }; },
    });
    const scheduler = testingScheduler({
      policyStore: f.policyStore, threadSummaryStore: f.summaryStore, summaryService: service,
      listThreads: () => f.companion.threads({ limit: 100 }),
      profile: () => f.companion.profile(), now: () => 1_000_000,
    });
    expect(await scheduler.tick()).toMatchObject({ modelCalls: 1, skipped: null, generated: { threadId: first.threadId, version: 1 } });
    expect(seen).toHaveLength(1);
    f.addTurn(first.threadId, "LIVE-USER-2", "LIVE-ASSISTANT-2");
    f.companion.configure({ allowContext: false, quiet: false });
    expect(await scheduler.tick(1_000_000 + 31_000)).toEqual({ modelCalls: 0, skipped: "context_disabled" });
    expect(seen).toHaveLength(1);
    f.companion.configure({ allowContext: true, quiet: true });
    expect(await scheduler.tick(1_000_000 + 62_000)).toEqual({ modelCalls: 0, skipped: "quiet" });
    expect(seen).toHaveLength(1);
    f.companion.configure({ allowContext: true, quiet: false });
    expect(await scheduler.tick(1_000_000 + 93_000)).toMatchObject({ modelCalls: 1, skipped: null, generated: { threadId: first.threadId, version: 2 } });
    expect(seen).toHaveLength(2);
  });
});
