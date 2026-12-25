/**
 * Phase II P2 modelrun-ledger — sf_companion_model_call_audit store/schema (control v56).
 *
 * T01–T11 against a real temporary SQLite control DB: migration, exact column whitelist,
 * CHECK constraints, append-only, owner isolation, retention cap and survival without FKs.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompanionModelCallAuditEntry } from "../src/domain/companion-model-call-audit.ts";
import { CompanionModelCallAuditStore } from "../src/storage/companion-model-call-audit-store.ts";
import { ensureMigrations, loadMigrations } from "../src/storage/migrator.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";

import { readdirSync } from "node:fs";
const CONTROL_SQL_FILES = readdirSync(new URL("../src/storage/migrations/control", import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name));
const CONTROL_MIGRATION_COUNT = CONTROL_SQL_FILES.length;
const CONTROL_MAX_VERSION = Math.max(...CONTROL_SQL_FILES.map((name) => Number.parseInt(name, 10)));
const controlMigrationsAfter = (version: number): number => CONTROL_SQL_FILES.filter((name) => Number.parseInt(name, 10) > version).length;

const T0 = "2026-12-22T10:00:00.000Z";
const T1 = "2026-12-22T10:00:01.000Z";
const MIGRATION_NAME = "0041_v56_companion_model_call_audit.sql";
const AUDIT_COLUMNS = [
  "seq", "call_id", "owner_id", "source_kind", "source_id", "thread_id", "provider", "model",
  "started_at", "finished_at", "outcome", "finish_kind", "error_code",
  "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "reasoning_tokens",
  "duration_ms", "job_id", "recorded_at",
];

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

let rawSeq = 0;

function freshDb(): SqlDatabase {
  const db = openSqlite(":memory:");
  cleanups.push(() => { try { db.close(); } catch { /* best effort */ } });
  const res = ensureMigrations(db, "control");
  expect(res.version).toBe(CONTROL_MAX_VERSION);
  return db;
}

function makeStore(db: SqlDatabase, overrides: Partial<ConstructorParameters<typeof CompanionModelCallAuditStore>[1]> = {}) {
  let n = 0;
  return new CompanionModelCallAuditStore(db, {
    ownerId: "owner-a",
    now: () => T0,
    newId: () => `mca_test_${String(++n).padStart(20, "0")}`,
    ...overrides,
  });
}

function validEntry(overrides: Partial<CompanionModelCallAuditEntry> = {}): CompanionModelCallAuditEntry {
  return {
    sourceKind: "summary_manual",
    sourceId: null,
    threadId: "ct_thread_1",
    provider: "route-a",
    model: "model-a",
    startedAt: T0,
    finishedAt: T1,
    outcome: "ok",
    finishKind: "stop",
    errorCode: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    durationMs: 1000,
    jobId: null,
    ...overrides,
  };
}

function rawRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    call_id: `mca_raw_${++rawSeq}`,
    owner_id: "owner-a",
    source_kind: "summary_manual",
    source_id: null,
    thread_id: "ct_thread_1",
    provider: "route-a",
    model: "model-a",
    started_at: T0,
    finished_at: T1,
    outcome: "ok",
    finish_kind: "stop",
    error_code: null,
    input_tokens: null,
    output_tokens: null,
    cache_read_tokens: null,
    cache_write_tokens: null,
    reasoning_tokens: null,
    duration_ms: 1000,
    job_id: null,
    recorded_at: T0,
    ...overrides,
  };
}

function insertRaw(db: SqlDatabase, overrides: Record<string, unknown> = {}): void {
  const row = rawRow(overrides);
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO sf_companion_model_call_audit(${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`)
    .run(...Object.values(row));
}

function countOf(db: SqlDatabase): number {
  return Number((db.prepare("SELECT COUNT(*) AS n FROM sf_companion_model_call_audit").get() as { n: number }).n);
}

describe("T01–T11 — sf_companion_model_call_audit schema and store", () => {
  it("T01: fresh control DB reaches v56; old v55-shaped DB upgrades additively; ledger checksum recorded", () => {
    const all = loadMigrations("control");
    expect(all).toHaveLength(CONTROL_MIGRATION_COUNT);
    expect(all[40]!.name).toBe(MIGRATION_NAME);
    expect(all[40]!.version).toBe(41);
    const db = freshDb();
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sf_companion_model_call_audit'").get()).toBeDefined();
    expect(countOf(db)).toBe(0);
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    const ledger = db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=41").get() as { name: string; checksum: string };
    expect(ledger.name).toBe(MIGRATION_NAME);
    expect(ledger.checksum).toBe(all[40]!.checksum);

    // A real v55 database (all 40 earlier migrations + one data row) upgrades by one additive step.
    const old = openSqlite(":memory:");
    cleanups.push(() => { try { old.close(); } catch { /* best effort */ } });
    for (const m of all.filter((x) => x.version <= 40)) {
      old.exec(m.sql);
      old.prepare("INSERT INTO sf_migrations(version,name,checksum,applied_at) VALUES (?,?,?,?)")
        .run(m.version, m.name, m.checksum, T0);
      old.exec(`PRAGMA user_version = ${m.version}`);
    }
    old.prepare("INSERT INTO sf_companion_threads(id,title,created_at,updated_at) VALUES ('ct_v55_old','旧线程',?,?)").run(T0, T0);
    const before = old.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => String(r.name));
    const up = ensureMigrations(old, "control");
    expect(up).toEqual({ applied: controlMigrationsAfter(40), version: CONTROL_MAX_VERSION });
    expect(Number(old.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    expect(old.prepare("SELECT id FROM sf_companion_threads WHERE id='ct_v55_old'").get()).toBeDefined();
    for (const name of before) expect(old.prepare("SELECT name FROM sqlite_master WHERE name=?").get(name)).toBeDefined();
    expect(ensureMigrations(old, "control")).toEqual({ applied: 0, version: CONTROL_MAX_VERSION });
  });

  it("T02: PRAGMA table_info is exactly the ids/enums/counts/time whitelist — no prompt/text/reasoning columns", () => {
    const db = freshDb();
    const cols = db.prepare("PRAGMA table_info('sf_companion_model_call_audit')").all().map((r) => String(r.name));
    expect(cols).toEqual(AUDIT_COLUMNS);
    const forbidden = ["prompt", "system", "messages", "text", "response", "reasoning", "tool_args",
      "error_message", "raw_error", "stack", "input_digest", "api_key"];
    expect(cols.filter((c) => forbidden.includes(c))).toEqual([]);
    expect(cols.filter((c) => /prompt|text|message|response|error_message|stack|digest|api_key/i.test(c) && c !== "error_code")).toEqual([]);
  });

  it("T03: all four source_kind values insert; unknown/empty source_kind rejected by CHECK", () => {
    const db = freshDb();
    for (const sourceKind of ["summary_manual", "summary_auto", "candidate_extract", "self_suggest"]) {
      insertRaw(db, { source_kind: sourceKind });
    }
    expect(countOf(db)).toBe(4);
    expect(() => insertRaw(db, { source_kind: "summary_auto2" })).toThrow();
    expect(() => insertRaw(db, { source_kind: "chat" })).toThrow();
    expect(() => insertRaw(db, { source_kind: null })).toThrow();
    expect(countOf(db)).toBe(4);
  });

  it("T04: outcome CHECK allows four outcomes and enforces error_code nullability plus finish_kind enum", () => {
    const db = freshDb();
    insertRaw(db, { outcome: "ok", error_code: null });
    for (const outcome of ["error", "aborted", "timeout"]) insertRaw(db, { outcome, error_code: "unknown_error" });
    expect(() => insertRaw(db, { outcome: "success" })).toThrow();
    expect(() => insertRaw(db, { outcome: "ok", error_code: "unknown_error" })).toThrow();
    expect(() => insertRaw(db, { outcome: "error", error_code: null })).toThrow();
    expect(() => insertRaw(db, { error_code: "not_a_code", outcome: "error" })).toThrow();
    expect(() => insertRaw(db, { finish_kind: "weird" })).toThrow();
    expect(countOf(db)).toBe(4);
  });

  it("T05: five token columns allow NULL and 0 but reject negative/fractional; NULL and 0 differ when read back", () => {
    const db = freshDb();
    insertRaw(db, { input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null, reasoning_tokens: null });
    insertRaw(db, { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0 });
    const rows = db.prepare("SELECT input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens FROM sf_companion_model_call_audit ORDER BY seq").all();
    expect(rows[0]).toEqual({ input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null, reasoning_tokens: null });
    expect(rows[1]).toEqual({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0 });
    for (const col of ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "reasoning_tokens"]) {
      expect(() => insertRaw(db, { [col]: -1 })).toThrow();
      expect(() => insertRaw(db, { [col]: 1.5 })).toThrow();
      const store = makeStore(db);
      const r = store.record(validEntry({ [col]: "1" as never }));
      expect(r.ok).toBe(false);
    }
    expect(countOf(db)).toBe(2);
  });

  it("T06: started_at/finished_at/recorded_at must be 24-char UTC; finished<started and duration<0 rejected", () => {
    const db = freshDb();
    expect(() => insertRaw(db, { started_at: "2026-12-22 10:00:00" })).toThrow();
    expect(() => insertRaw(db, { started_at: "2026-12-22T10:00:00Z" })).toThrow();
    expect(() => insertRaw(db, { finished_at: "2026-13-01T00:00:00.000Z" })).toThrow();
    expect(() => insertRaw(db, { finished_at: "2026-12-22T09:59:59.000Z" })).toThrow();
    expect(() => insertRaw(db, { duration_ms: -1 })).toThrow();
    expect(() => insertRaw(db, { recorded_at: "not-a-time" })).toThrow();
    insertRaw(db, { duration_ms: 0, started_at: T0, finished_at: T0 });
    expect(countOf(db)).toBe(1);
  });

  it("T07: call_id canonical/unique; record returns mca_<ULID>; newId injection controlled; seq monotonic", () => {
    const db = freshDb();
    const store = makeStore(db, { newId: () => "mca_custom_1" });
    const first = store.record(validEntry());
    const again = store.record(validEntry());
    expect(first.ok).toBe(true);
    expect(again).toMatchObject({ ok: false, code: "COMPANION_MODEL_CALL_AUDIT_FAILED" });
    if (first.ok) expect(first.data.callId).toBe("mca_custom_1");
    expect(countOf(db)).toBe(1);

    for (const bad of ["", " ", "x".repeat(129), " mca_space"]) {
      const badStore = makeStore(db, { newId: () => bad });
      expect(badStore.record(validEntry())).toMatchObject({
        ok: false, code: "COMPANION_MODEL_CALL_AUDIT_INVALID", message: "invalid callId",
      });
    }
    expect(() => insertRaw(db, { call_id: "mca_custom_1" })).toThrow(/UNIQUE constraint failed: sf_companion_model_call_audit\.call_id\b/);
    expect(() => insertRaw(db, { call_id: "  " })).toThrow(/CHECK constraint failed:[\s\S]*\bcall_id = trim\(call_id\)/);
    expect(countOf(db)).toBe(1);

    const auto = new CompanionModelCallAuditStore(db, { ownerId: "owner-a" });
    const r1 = auto.record(validEntry({ threadId: "ct_t7_a" }));
    const r2 = auto.record(validEntry({ threadId: "ct_t7_b" }));
    expect(r1.ok && r2.ok).toBe(true);
    if (r1.ok) expect(r1.data.callId).toMatch(/^mca_[0-9A-Z]{26}$/);
    if (r1.ok && r2.ok) expect(r2.data.seq).toBeGreaterThan(r1.data.seq);
  });

  it("T08: UPDATE any column and direct DELETE are aborted (append-only)", () => {
    const db = freshDb();
    insertRaw(db);
    expect(() => db.exec("UPDATE sf_companion_model_call_audit SET outcome='error' WHERE seq=1")).toThrow(/append-only/);
    expect(() => db.exec("DELETE FROM sf_companion_model_call_audit WHERE seq=1")).toThrow(/append-only/);
    expect(countOf(db)).toBe(1);
    expect(db.prepare("SELECT outcome FROM sf_companion_model_call_audit WHERE seq=1").get()?.outcome).toBe("ok");
  });

  it("T09: record validates unknown fields/types as DomainResult err (no throw, no write); owner isolation is strict", () => {
    const db = freshDb();
    const a = makeStore(db, { ownerId: "owner-a" });
    const b = makeStore(db, { ownerId: "owner-b" });
    expect(a.record(validEntry()).ok).toBe(true);
    expect(a.record(validEntry()).ok).toBe(true);
    expect(b.list()).toHaveLength(0);
    expect(b.count()).toBe(0);
    expect(b.count({ ownerId: "owner-a" } as never)).toBe(0);
    expect(b.list({ ownerId: "owner-a" } as never)).toHaveLength(0);
    const bad = a.record({ ...validEntry(), prompt: "secret" } as never);
    expect(bad.ok).toBe(false);
    expect(a.record({ ...validEntry(), outcome: "bogus" } as never).ok).toBe(false);
    expect(a.record({ ...validEntry(), inputTokens: -1 } as never).ok).toBe(false);
    expect(a.record(null as never).ok).toBe(false);
    expect(a.count()).toBe(2);
    expect(() => new CompanionModelCallAuditStore(db, { ownerId: " " })).toThrow();
  });

  it("T10: per-owner cap keeps exactly the newest 10000 rows, leaves another owner alone, exposes no delete API", () => {
    const db = freshDb();
    const a = makeStore(db, { ownerId: "owner-a" });
    const b = makeStore(db, { ownerId: "owner-b" });
    const insert = db.prepare(`INSERT INTO sf_companion_model_call_audit(
      call_id, owner_id, source_kind, source_id, thread_id, provider, model, started_at, finished_at,
      outcome, finish_kind, error_code, input_tokens, output_tokens, cache_read_tokens,
      cache_write_tokens, reasoning_tokens, duration_ms, job_id, recorded_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    db.exec("BEGIN IMMEDIATE");
    for (let i = 1; i <= 10000; i += 1) {
      insert.run(`mca_bulk_${i}`, "owner-a", "summary_manual", null, "ct_cap", "p", "m",
        T0, T1, "ok", "stop", null, null, null, null, null, null, 1, null, T0);
    }
    for (let i = 1; i <= 5; i += 1) {
      insert.run(`mca_other_${i}`, "owner-b", "summary_manual", null, "ct_cap", "p", "m",
        T0, T1, "ok", "stop", null, null, null, null, null, null, 1, null, T0);
    }
    db.exec("COMMIT");
    expect(a.count()).toBe(10000);
    const added = a.record(validEntry({ threadId: "ct_cap_new" }));
    expect(added.ok).toBe(true);
    expect(a.count()).toBe(10000);
    expect(b.count()).toBe(5);
    expect(a.list({ limit: 200 }).some((r) => r.callId === "mca_bulk_1")).toBe(false);
    expect(Number((db.prepare("SELECT COUNT(*) AS n FROM sf_companion_model_call_audit WHERE call_id='mca_bulk_2'").get() as { n: number }).n)).toBe(1);
    expect(b.list({ limit: 200 }).some((r) => r.callId === "mca_other_1")).toBe(true);
    expect((a as unknown as Record<string, unknown>).delete).toBeUndefined();
    expect((a as unknown as Record<string, unknown>).remove).toBeUndefined();
  });

  it("T11: no foreign key; audit rows survive thread/summary deletion and remain readable", () => {
    const db = freshDb();
    expect(db.prepare("PRAGMA foreign_key_list('sf_companion_model_call_audit')").all()).toEqual([]);
    db.prepare("INSERT INTO sf_companion_threads(id,title,created_at,updated_at) VALUES ('ct_survive','旧线程',?,?)").run(T0, T0);
    const store = makeStore(db);
    const rec = store.record(validEntry({ threadId: "ct_survive" }));
    expect(rec.ok).toBe(true);
    db.exec("DELETE FROM sf_companion_threads WHERE id='ct_survive'");
    expect(store.count()).toBe(1);
    expect(store.list()[0]!.threadId).toBe("ct_survive");
  });
});
