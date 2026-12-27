/**
 * Phase II P2 — ordinary-memory retention ("validUntil") on real SQLite.
 * Covers migration 0031 (control v31), validation/normalization, versioned edits, recall/local
 * answer filtering, owner visibility, commitment isolation, archive shape and owner routes.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CompanionError, type CompanionProposal, type CompanionRecord } from "../src/domain/companion.ts";
import { buildMatchPlan, tokensColumn } from "../src/domain/search-provenance.ts";
import { HomeService } from "../src/app/home-service.ts";
import { decideDesktopProposal, parseDesktopProposalRequest } from "../src/host/desktop-proposal.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
  type WebServerPeerLike,
} from "../src/host/panel-routes.ts";
import { CompanionStore, normalizeValidUntil } from "../src/storage/companion-store.ts";
import { ensureMigrations, loadMigrations } from "../src/storage/migrator.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";

import { readdirSync } from "node:fs";
const CONTROL_SQL_FILES = readdirSync(new URL("../src/storage/migrations/control", import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name));
const CONTROL_MIGRATION_COUNT = CONTROL_SQL_FILES.length;
const CONTROL_MAX_VERSION = Math.max(...CONTROL_SQL_FILES.map((name) => Number.parseInt(name, 10)));
const controlMigrationsAfter = (version: number): number => CONTROL_SQL_FILES.filter((name) => Number.parseInt(name, 10) > version).length;
const ALL_MIGRATION_COUNT = ["control", "memory", "corpus"].reduce((total, kind) => total + readdirSync(new URL(`../src/storage/migrations/${kind}`, import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name)).length, 0);

const T0 = "2026-12-22T00:00:00.000Z";
const FUTURE = "2030-01-01T00:00:00.000Z";
const MIGRATION_NAME = "0031_v46_companion_record_validity.sql";
const cleanups: Array<() => unknown> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function tempDir(prefix = "sf-validity-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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

function openStore(start = T0) {
  const db = openSqlite(":memory:");
  cleanups.push(() => {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  });
  const clock = { now: start };
  const store = new CompanionStore(db, () => clock.now);
  store.configure({ modelRef: "test/one", quiet: false, allowContext: true });
  return { db, store, clock };
}

function expectCode(fn: () => unknown, code: CompanionError["code"]): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(CompanionError);
  expect((caught as CompanionError).code).toBe(code);
}

function rawRecordCount(db: SqlDatabase): number {
  return Number(db.prepare("SELECT COUNT(*) AS n FROM sf_companion_records").get()?.n);
}

function totalChanges(db: SqlDatabase): number {
  return Number(db.prepare("SELECT total_changes() AS n").get()?.n);
}

function ftsMatches(db: SqlDatabase, query: string): number[] {
  const plan = buildMatchPlan(query);
  if (!plan.ok || !plan.matchExpr) throw new Error("expected FTS plan");
  return db.prepare("SELECT rowid FROM sf_companion_recall WHERE sf_companion_recall MATCH ? ORDER BY rowid")
    .all(plan.matchExpr).map((row) => Number(row.rowid));
}

describe("migration 0031 (control v31; chain now v35) — companion record validity", () => {
  it("M1: manifest is control v35 / 48 SQL files with additive 0031 and 0032 migrations after 0030", () => {
    const control = loadMigrations("control");
    expect(control).toHaveLength(CONTROL_MIGRATION_COUNT);
    expect(control[30]!.name).toBe(MIGRATION_NAME);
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
    expect(control[29]!.name).toBe("0030_v45_companion_capability_registry.sql");
    expect(loadMigrations("memory")).toHaveLength(10);
    expect(loadMigrations("corpus")).toHaveLength(4);
    expect(control.length + 10 + 4).toBe(ALL_MIGRATION_COUNT);

    const db = openDb(":memory:");
    expect(ensureMigrations(db, "control")).toEqual({ applied: CONTROL_MIGRATION_COUNT, version: CONTROL_MAX_VERSION });
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    const columns = db.prepare("PRAGMA table_info(sf_companion_records)").all().map((row) => String(row.name));
    expect(columns).toContain("valid_until");
    const triggers = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='sf_companion_records' ORDER BY name",
    ).all().map((row) => String(row.name));
    expect(triggers).toEqual([
    "trg_sf_companion_records_not_dismissed_bi",
    "trg_sf_companion_records_not_dismissed_bu",
    "trg_sf_companion_records_not_forgotten_bi",
    "trg_sf_companion_records_not_forgotten_bu",
    "trg_sf_companion_records_validity_bi",
    "trg_sf_companion_records_validity_bu",
    ]);
    const ledger = db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=31").get();
    expect(ledger?.name).toBe(MIGRATION_NAME);
    expect(ledger?.checksum).toBe(control[30]!.checksum);
  });

  it("M2: the added column CHECK and triggers reject non-memory, malformed and kind-changing validity at the DB layer", () => {
    const db = openDb(":memory:");
    ensureMigrations(db, "control");
    const insert = (id: string, kind: string, validUntil: unknown) => db.prepare(
      "INSERT INTO sf_companion_records(id,kind,text,valid_until,done,created_at,updated_at,version,current) VALUES (?,?,?,?,0,?,?,1,1)",
    ).run(id, kind, `记录 ${id}`, validUntil, T0, T0);
    insert("cr_mem_ok", "memory", FUTURE);
    insert("cr_long", "memory", null);
    insert("cr_com_ok", "commitment", null);
    for (const kind of ["commitment", "reflection", "origin"]) {
      expect(() => insert(`cr_${kind}_bad`, kind, FUTURE)).toThrow(/valid_until|CHECK/i);
    }
    // The DB CHECK is a shape guard; calendar validity and past checks belong to the store.
    for (const bad of ["2030-01-01", "2030-01-01T00:00:00Z", "garbage", "2030-13-40T00:00:00.000Z1"]) {
      expect(() => insert("cr_bad_format", "memory", bad)).toThrow(/valid_until|CHECK/i);
    }
    expect(() => db.prepare("UPDATE sf_companion_records SET kind='commitment' WHERE id='cr_mem_ok'").run())
      .toThrow(/valid_until/);
    expect(db.prepare("SELECT kind, valid_until FROM sf_companion_records WHERE id='cr_mem_ok'").get())
      .toEqual({ kind: "memory", valid_until: FUTURE });
  });

  it("M3: a real v30 database upgrades to v35 losslessly; old records/history/FTS stay intact with validUntil=null", () => {
    const dir = tempDir();
    const file = join(dir, "control.sqlite");
    const raw = openDb(file);
    const all = loadMigrations("control");
    for (const migration of all.filter((m) => m.version <= 30)) {
      raw.exec(migration.sql);
      raw.prepare("INSERT INTO sf_migrations(version,name,checksum,applied_at) VALUES (?,?,?,?)")
        .run(migration.version, migration.name, migration.checksum, T0);
      raw.exec(`PRAGMA user_version = ${migration.version}`);
    }
    raw.prepare(
      "INSERT INTO sf_companion_profile(singleton,schema_version,id,created_at,model_ref,quiet,allow_context) VALUES (1,1,?,?,?,?,?)",
    ).run("sf_legacy", T0, "test/one", 0, 1);
    raw.prepare("INSERT INTO sf_companion_threads(id,title,created_at,updated_at) VALUES ('ct_old','旧线程',?,?)").run(T0, T0);
    raw.prepare(
      "INSERT INTO sf_companion_messages(seq,id,thread_id,request_id,request_hash,role,text,created_at,details) VALUES (1,'cm_old_u','ct_old','req_old',NULL,'user','旧问题',?,NULL)",
    ).run(T0);
    const oldRecordSql = "INSERT INTO sf_companion_records(id,kind,text,due_at,done,created_at,updated_at,message_id,version,current) VALUES (?,?,?,?,?,?,?,?,?,?)";
    raw.prepare(oldRecordSql).run("cr_old", "memory", "旧记录仍在", null, 0, T0, T0, null, 1, 0);
    const current = raw.prepare(oldRecordSql).run("cr_old", "memory", "旧记录更新后的内容", null, 0, T0, T0, null, 2, 1);
    raw.prepare("INSERT INTO sf_companion_recall(rowid,tokens) VALUES (?,?)")
      .run(current.lastInsertRowid, tokensColumn("", "旧记录更新后的内容"));
    raw.prepare(oldRecordSql).run("cr_done", "commitment", "旧承诺", "2026-12-01T00:00:00.000Z", 1, T0, T0, null, 1, 1);
    const oldCols = "id,kind,text,due_at,done,created_at,updated_at,message_id,version,current";
    const beforeRecords = raw.prepare(`SELECT ${oldCols} FROM sf_companion_records ORDER BY seq`).all();
    const beforeOther = Object.fromEntries(["sf_companion_profile", "sf_companion_threads", "sf_companion_messages"].map(
      (table) => [table, raw.prepare(`SELECT * FROM ${table}`).all()],
    ));
    const beforeFts = raw.prepare("SELECT rowid, tokens FROM sf_companion_recall ORDER BY rowid").all();
    expect(Number(raw.prepare("PRAGMA user_version").get()?.user_version)).toBe(30);

    const resumed = openDb(file);
    expect(ensureMigrations(resumed, "control")).toEqual({ applied: controlMigrationsAfter(30), version: CONTROL_MAX_VERSION });
    expect(Number(resumed.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    expect(resumed.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(resumed.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(resumed.prepare(`SELECT ${oldCols} FROM sf_companion_records ORDER BY seq`).all()).toEqual(beforeRecords);
    expect(resumed.prepare("SELECT valid_until FROM sf_companion_records ORDER BY seq").all())
      .toEqual([{ valid_until: null }, { valid_until: null }, { valid_until: null }]);
    for (const [table, rows] of Object.entries(beforeOther)) {
      expect(resumed.prepare(`SELECT * FROM ${table}`).all()).toEqual(rows);
    }
    expect(resumed.prepare("SELECT rowid, tokens FROM sf_companion_recall ORDER BY rowid").all()).toEqual(beforeFts);
    expect(ftsMatches(resumed, "旧记录")).toEqual([Number(current.lastInsertRowid)]);
    expect(ensureMigrations(resumed, "control")).toEqual({ applied: 0, version: CONTROL_MAX_VERSION });

    const store = new CompanionStore(resumed, () => T0);
    const listed = store.records();
    expect(listed).toHaveLength(2);
    const old = listed.find((r) => r.id === "cr_old")!;
    expect(old).toMatchObject({ text: "旧记录更新后的内容", validUntil: null, expired: false, version: 2 });
    expect(store.history("cr_old").map((r) => ({ version: r.version, text: r.text, validUntil: r.validUntil, expired: r.expired })))
      .toEqual([
        { version: 2, text: "旧记录更新后的内容", validUntil: null, expired: false },
        { version: 1, text: "旧记录仍在", validUntil: null, expired: false },
      ]);
    expect(store.recall("旧记录").map((r) => r.id)).toEqual(["cr_old"]);
    // The old completed commitment remains completed and untouched by validity.
    expect(store.getRecord("cr_done")).toMatchObject({ done: true, dueAt: "2026-12-01T00:00:00.000Z", validUntil: null, expired: false });
  });
});

describe("memory validity domain/store", () => {
  it("normalizes explicit ISO instants (Z or offset) and maps YYYY-MM-DD to the end of that UTC day", () => {
    expect(normalizeValidUntil("2030-01-05")).toBe("2030-01-05T23:59:59.999Z");
    expect(normalizeValidUntil("2030-01-05T08:00:00+08:00")).toBe("2030-01-05T00:00:00.000Z");
    expect(normalizeValidUntil("2030-01-05T08:00:00.5+08:00")).toBe("2030-01-05T00:00:00.500Z");
    expect(normalizeValidUntil("2030-01-05T00:00:00Z")).toBe("2030-01-05T00:00:00.000Z");
    for (const bad of [
      "", "   ", "2030-02-30", "2030-13-01", "2030-01-05T24:00:00Z", "2030-01-05T10:60:00Z",
      "2030-01-05T00:00:00", "2030-01-05 00:00:00Z", "2030-1-5", "tomorrow", "2030-01-05T00:00:00+24:00",
    ]) {
      expectCode(() => normalizeValidUntil(bad), "INVALID");
    }
    expectCode(() => normalizeValidUntil(42 as unknown as string), "INVALID");
  });

  it("saves a memory with no validUntil as long-lived (null / expired=false) and old callers keep working", () => {
    const { store } = openStore();
    const saved = store.saveRecord({ kind: "memory", text: "没有保留期限的记忆" });
    expect(saved).toMatchObject({ kind: "memory", validUntil: null, expired: false, done: false, version: 1 });
    expect(saved.dueAt).toBeNull();
    expect(store.getRecord(saved.id)).toEqual(saved);
    expect(store.records()).toEqual([saved]);
  });

  it("stores/normalizes a future validUntil on create and reads back validUntil + computed expired", () => {
    const { store } = openStore();
    const saved = store.saveRecord({ kind: "memory", text: "带保留期限的记忆", validUntil: "2030-01-05T08:00:00+08:00" });
    expect(saved).toMatchObject({ validUntil: "2030-01-05T00:00:00.000Z", expired: false, version: 1 });
    expect(store.getRecord(saved.id)).toEqual(saved);
    expect(store.records({ kind: "memory" })).toEqual([saved]);
    const day = store.saveRecord({ kind: "memory", text: "按日期保留", validUntil: "2030-01-05" });
    expect(day.validUntil).toBe("2030-01-05T23:59:59.999Z");
    expect(day.expired).toBe(false);
  });

  it("computes expiry at the exact instant boundary from the injected clock", () => {
    const { store, clock } = openStore();
    const saved = store.saveRecord({ kind: "memory", text: "边界记忆", validUntil: "2030-01-05" });
    clock.now = "2030-01-05T23:59:59.998Z";
    expect(store.getRecord(saved.id)?.expired).toBe(false);
    expect(store.records()[0]?.expired).toBe(false);
    expect(store.recall("边界记忆").map((r) => r.id)).toEqual([saved.id]);
    clock.now = "2030-01-05T23:59:59.999Z";
    expect(store.getRecord(saved.id)?.expired).toBe(true);
    expect(store.records()[0]?.expired).toBe(true);
    expect(store.recall("边界记忆")).toEqual([]);
    clock.now = "2030-01-06T00:00:00.000Z";
    expect(store.getRecord(saved.id)?.expired).toBe(true);
  });

  it("rejects past or present validUntil on new records and rejects non-memory kinds with a real expiry", () => {
    const { db, store, clock } = openStore();
    expectCode(() => store.saveRecord({ kind: "memory", text: "过去", validUntil: "2026-12-21T23:59:59.999Z" }), "INVALID");
    expectCode(() => store.saveRecord({ kind: "memory", text: "现在", validUntil: clock.now }), "INVALID");
    expectCode(() => store.saveRecord({ kind: "commitment", text: "承诺", dueAt: FUTURE, validUntil: FUTURE }), "INVALID");
    expectCode(() => store.saveRecord({ kind: "reflection", text: "反思", validUntil: "2030-01-01" }), "INVALID");
    expectCode(() => store.saveRecord({ kind: "origin", text: "背景", validUntil: FUTURE }), "INVALID");
    expectCode(() => store.saveRecord({ kind: "memory", text: "坏期限", validUntil: "not a date" }), "INVALID");
    expect(rawRecordCount(db)).toBe(0);
    // null is a harmless no-op on non-memory records (clients echo the full record back).
    const commitment = store.saveRecord({ kind: "commitment", text: "承诺", dueAt: FUTURE, validUntil: null });
    expect(commitment).toMatchObject({ kind: "commitment", validUntil: null, expired: false });
    const reflection = store.saveRecord({ kind: "reflection", text: "反思", validUntil: null });
    expect(reflection).toMatchObject({ kind: "reflection", validUntil: null, expired: false });
  });

  it("adds validity as a new version, clears with null, and keeps every old version and its old validity", () => {
    const { db, store } = openStore();
    const v1 = store.saveRecord({ kind: "memory", text: "第一版 txt 甲词", validUntil: "2030-01-01T00:00:00.000Z" });
    expect(v1).toMatchObject({ version: 1, validUntil: "2030-01-01T00:00:00.000Z" });
    const v2 = store.saveRecord({ id: v1.id, kind: "memory", text: "第一版 txt 甲词", validUntil: "2031-06-30T12:00:00.000Z", version: 1 });
    expect(v2).toMatchObject({ id: v1.id, version: 2, validUntil: "2031-06-30T12:00:00.000Z", createdAt: v1.createdAt });
    expect(v2.expired).toBe(false);
    const v3 = store.saveRecord({ id: v1.id, kind: "memory", text: "第一版 txt 甲词", validUntil: null, version: 2 });
    expect(v3).toMatchObject({ id: v1.id, version: 3, validUntil: null, expired: false });
    expect(store.records()).toHaveLength(1);
    expect(store.getRecord(v1.id)?.version).toBe(3);
    expect(store.history(v1.id).map((r) => [r.version, r.validUntil]))
      .toEqual([[3, null], [2, "2031-06-30T12:00:00.000Z"], [1, "2030-01-01T00:00:00.000Z"]]);
    expect(db.prepare("SELECT version, current, valid_until FROM sf_companion_records WHERE id=? ORDER BY version").all(v1.id))
      .toEqual([
        { version: 1, current: 0, valid_until: "2030-01-01T00:00:00.000Z" },
        { version: 2, current: 0, valid_until: "2031-06-30T12:00:00.000Z" },
        { version: 3, current: 1, valid_until: null },
      ]);
    // A stale version is rejected and writes nothing.
    expectCode(() => store.saveRecord({ id: v1.id, kind: "memory", text: "stale", validUntil: null, version: 1 }), "CONFLICT");
    expect(rawRecordCount(db)).toBe(3);
  });

  it("renews an expired memory with a new future validUntil (version+1, old history stays expired), and permits text edits while expired", () => {
    const { store, clock } = openStore();
    const saved = store.saveRecord({ kind: "memory", text: "会过期的记忆", validUntil: "2026-12-23T00:00:00.000Z" });
    clock.now = "2026-12-24T00:00:00.000Z";
    expect(store.getRecord(saved.id)).toMatchObject({ expired: true, validUntil: "2026-12-23T00:00:00.000Z" });
    expect(store.recall("过期")).toEqual([]);
    // Editing only the text without touching the stored (past) expiry is allowed and stays expired.
    const textOnly = store.saveRecord({ id: saved.id, kind: "memory", text: "改过文字但仍过期", validUntil: "2026-12-23T00:00:00.000Z", version: 1 });
    expect(textOnly).toMatchObject({ version: 2, expired: true, validUntil: "2026-12-23T00:00:00.000Z" });
    // Choosing a new past value is rejected; choosing a new future value renews the same id.
    expectCode(() => store.saveRecord({ id: saved.id, kind: "memory", text: "续错时间", validUntil: "2026-12-24T00:00:00.000Z", version: 2 }), "INVALID");
    const renewed = store.saveRecord({ id: saved.id, kind: "memory", text: "改过文字但仍过期", validUntil: "2026-12-26", version: 2 });
    expect(renewed).toMatchObject({ id: saved.id, version: 3, expired: false, validUntil: "2026-12-26T23:59:59.999Z" });
    expect(store.recall("改过文字").map((r) => r.id)).toEqual([saved.id]);
    const history = store.history(saved.id);
    expect(history.map((r) => [r.version, r.validUntil, r.expired])).toEqual([
      [3, "2026-12-26T23:59:59.999Z", false],
      [2, "2026-12-23T00:00:00.000Z", true],
      [1, "2026-12-23T00:00:00.000Z", true],
    ]);
  });

  it("keeps the source message unique and idempotent, including validity; changing validity on an already-confirmed message conflicts", () => {
    const { db, store } = openStore();
    const turn = store.commitTurn({
      requestId: "src-1", text: "请记住：潮汐航标在东岸",
      reply: { text: "好的", model: "test/one", sources: [], proposal: { kind: "memory", text: "潮汐航标在东岸" } },
    });
    const messageId = turn.assistant.id;
    const first = store.saveRecord({ kind: "memory", text: "潮汐航标在东岸", messageId, validUntil: "2030-01-01" });
    expect(first).toMatchObject({ messageId, validUntil: "2030-01-01T23:59:59.999Z", version: 1 });
    const retry = store.saveRecord({ kind: "memory", text: "潮汐航标在东岸", messageId, validUntil: "2030-01-01" });
    expect(retry).toEqual(first);
    expect(rawRecordCount(db)).toBe(1);
    expectCode(() => store.saveRecord({ kind: "memory", text: "潮汐航标在东岸", messageId, validUntil: "2031-01-01" }), "CONFLICT");
    expectCode(() => store.saveRecord({ id: first.id, kind: "memory", text: "潮汐航标在东岸", messageId: "cm_other", validUntil: "2030-01-01", version: 1 }), "INVALID");
    expect(rawRecordCount(db)).toBe(1);
    // Owner edits the confirmed record in place: the source message id is kept and a new version is written.
    const edited = store.saveRecord({ id: first.id, kind: "memory", text: "潮汐航标在西岸", messageId, validUntil: "2031-01-01", version: 1 });
    expect(edited).toMatchObject({ id: first.id, messageId, version: 2, validUntil: "2031-01-01T23:59:59.999Z" });
  });

  it("excludes expired memory from recall() and ownerRecall() (FTS, records and fallback) while the owner list still shows it", () => {
    const { db, store, clock } = openStore();
    const active = store.saveRecord({ kind: "memory", text: "潮汐航标位于东岸", validUntil: "2030-01-01T00:00:00.000Z" });
    const expiring = store.saveRecord({ kind: "memory", text: "过期潮汐航标位于西岸", validUntil: "2027-01-01T00:00:00.000Z" });
    const longLived = store.saveRecord({ kind: "memory", text: "长期潮汐航标在北岸" });
    const commitment = store.saveRecord({ kind: "commitment", text: "承诺：明天交报告", dueAt: "2026-12-30T00:00:00.000Z" });
    // recall()/ownerRecall() pad below `limit` with recent eligible records, so assert membership.
    for (const hits of [store.recall("潮汐航标", 20), store.ownerRecall("潮汐航标", 20)]) {
      expect(hits.map((r) => r.id)).toEqual(expect.arrayContaining([active.id, expiring.id, longLived.id]));
    }

    clock.now = "2027-01-01T00:00:00.000Z";
    for (const hits of [store.recall("潮汐航标", 20), store.ownerRecall("潮汐航标", 20), store.ownerRecall("过期潮汐航标", 20)]) {
      expect(hits.map((r) => r.id)).toContain(active.id);
      expect(hits.map((r) => r.id)).toContain(longLived.id);
      expect(hits.map((r) => r.id)).not.toContain(expiring.id);
    }
    // Empty-query owner recall merges the fallback list too; only the expired memory is filtered.
    const all = store.ownerRecall("", 40, true).map((r) => r.id);
    expect(all).toContain(active.id);
    expect(all).toContain(longLived.id);
    expect(all).toContain(commitment.id);
    expect(all).not.toContain(expiring.id);
    expect(store.recall("", 20).map((r) => r.id)).not.toContain(expiring.id);

    // Owner list still includes it, flagged expired, and a direct read never deletes or completes it.
    const listed = store.records();
    expect(listed.map((r) => r.id).sort()).toEqual([active.id, expiring.id, longLived.id, commitment.id].sort());
    expect(listed.find((r) => r.id === expiring.id)).toMatchObject({ expired: true, done: false });
    expect(listed.find((r) => r.id === active.id)).toMatchObject({ expired: false });
    expect(store.getRecord(expiring.id)).toMatchObject({ expired: true, validUntil: "2027-01-01T00:00:00.000Z", done: false });
    expect(store.records({ includeExpired: false }).map((r) => r.id).sort())
      .toEqual([active.id, longLived.id, commitment.id].sort());
    expect(store.records({ kind: "memory", includeExpired: false }).map((r) => r.id).sort()).toEqual([active.id, longLived.id].sort());
    expect(rawRecordCount(db)).toBe(4);
    expect(store.records({ kind: "memory" }).find((r) => r.id === expiring.id)?.done).toBe(false);
  });

  it("keeps allowContext=false behavior: recall() stays empty, ownerRecall() excludes expired memory without writing anything", () => {
    const { db, store, clock } = openStore();
    store.configure({ allowContext: false, modelRef: "test/one", quiet: false });
    const active = store.saveRecord({ kind: "memory", text: "共享关闭仍可用于本地代答", validUntil: "2030-01-01T00:00:00.000Z" });
    const expiring = store.saveRecord({ kind: "memory", text: "共享关闭但过期的本地记忆", validUntil: "2026-12-23T00:00:00.000Z" });
    expect(store.recall("本地记忆")).toEqual([]);
    expect(store.ownerRecall("本地记忆").map((r) => r.id).sort()).toEqual([expiring.id, active.id].sort());
    clock.now = "2027-01-01T00:00:00.000Z";
    expect(store.ownerRecall("本地记忆").map((r) => r.id)).toEqual([active.id]);
    expect(store.recall("本地记忆")).toEqual([]);
    expect(store.recall("", 20)).toEqual([]);
    expect(store.records().map((r) => r.id).sort()).toEqual([active.id, expiring.id].sort());
    // Read-only filtering: no row vanishes and total_changes does not grow from reads.
    const changes = totalChanges(db);
    store.recall("本地记忆");
    store.ownerRecall("本地记忆");
    store.records({ includeExpired: false });
    expect(totalChanges(db)).toBe(changes);
    expect(rawRecordCount(db)).toBe(2);
  });

  it("leaves commitment dueAt/done behavior unchanged and never lets validity leak into commitments", () => {
    const { store, clock } = openStore();
    const c = store.saveRecord({ kind: "commitment", text: "交报告", dueAt: "2026-12-23T12:00:00.000Z" });
    expect(c).toMatchObject({ kind: "commitment", dueAt: "2026-12-23T12:00:00.000Z", done: false, validUntil: null, expired: false });
    expect(store.dueCommitments()).toEqual([]);
    clock.now = "2026-12-23T12:00:00.000Z";
    expect(store.dueCommitments().map((r) => r.id)).toEqual([c.id]);
    expect(store.recall("交报告").map((r) => r.id)).toEqual([c.id]);
    const done = store.saveRecord({ id: c.id, kind: "commitment", text: "交报告", dueAt: "2026-12-23T12:00:00.000Z", done: true, version: 1, validUntil: null });
    expect(done).toMatchObject({ version: 2, done: true, dueAt: "2026-12-23T12:00:00.000Z", validUntil: null, expired: false });
    expect(store.dueCommitments()).toEqual([]);
    expect(store.records({ openOnly: true })).toEqual([]);
    expect(store.ownerRecall("交报告").map((r) => r.id)).toEqual([c.id]);
    expectCode(() => store.saveRecord({ kind: "commitment", text: "带有效期承诺", dueAt: "2026-12-25T00:00:00.000Z", validUntil: "2030-01-01" }), "INVALID");
  });

  it("replaces the FTS row on validity-only and text edits so recall uses current tokens only", () => {
    const { db, store } = openStore();
    const v1 = store.saveRecord({ kind: "memory", text: "航标旧词甲", validUntil: "2030-01-01T00:00:00.000Z" });
    const firstRow = Number(db.prepare("SELECT seq FROM sf_companion_records WHERE id=? AND current=1").get(v1.id)?.seq);
    expect(ftsMatches(db, "旧词甲")).toEqual([firstRow]);
    const v2 = store.saveRecord({ id: v1.id, kind: "memory", text: "航标旧词甲", validUntil: "2031-01-01T00:00:00.000Z", version: 1 });
    expect(v2.version).toBe(2);
    const secondRow = Number(db.prepare("SELECT seq FROM sf_companion_records WHERE id=? AND current=1").get(v1.id)?.seq);
    expect(secondRow).not.toBe(firstRow);
    expect(db.prepare("SELECT COUNT(*) AS n FROM sf_companion_recall").get()?.n).toBe(1);
    expect(ftsMatches(db, "旧词甲")).toEqual([secondRow]);
    expect(store.recall("旧词甲").map((r) => r.id)).toEqual([v1.id]);
    const v3 = store.saveRecord({ id: v1.id, kind: "memory", text: "航标新词乙", validUntil: "2031-01-01T00:00:00.000Z", version: 2 });
    expect(v3.version).toBe(3);
    expect(ftsMatches(db, "旧词甲")).toEqual([]);
    expect(ftsMatches(db, "新词乙").length).toBe(1);
    expect(store.recall("新词乙").map((r) => r.id)).toEqual([v1.id]);
    const recallIndex = db.prepare("SELECT COUNT(*) AS n FROM sf_companion_recall").get()?.n;
    expect(recallIndex).toBe(1);
  });

  it("exportArchive includes validUntil and computed expired on records and revisions, and never drops expired rows", () => {
    const { store, clock } = openStore();
    const v1 = store.saveRecord({ kind: "memory", text: "归档记忆", validUntil: "2027-01-01" });
    store.saveRecord({ id: v1.id, kind: "memory", text: "归档记忆", validUntil: "2030-01-01", version: 1 });
    const expiring = store.saveRecord({ kind: "memory", text: "会过期的归档", validUntil: "2027-01-02" });
    clock.now = "2027-01-03T00:00:00.000Z";
    const archive = store.exportArchive();
    expect(archive.format).toBe("superfish-companion/1");
    const records = archive.records as CompanionRecord[];
    expect(records.map((r) => r.id)).toContain(expiring.id);
    expect(records.find((r) => r.id === expiring.id)).toMatchObject({ validUntil: "2027-01-02T23:59:59.999Z", expired: true, done: false });
    expect(records.find((r) => r.id === v1.id)).toMatchObject({ validUntil: "2030-01-01T23:59:59.999Z", expired: false });
    const revisions = archive.revisions as CompanionRecord[];
    expect(revisions.filter((r) => r.id === v1.id)).toHaveLength(1);
    expect(revisions.find((r) => r.id === v1.id)).toMatchObject({ version: 1, validUntil: "2027-01-01T23:59:59.999Z", expired: true });
    // JSON round trip is a plain optional-compatible extension of the archive.
    expect(JSON.parse(JSON.stringify(archive)).records.find((r: CompanionRecord) => r.id === expiring.id).expired).toBe(true);
  });

  it("forget/deleteRecord still removes an expired memory and its revisions/index", () => {
    const { db, store, clock } = openStore();
    const saved = store.saveRecord({ kind: "memory", text: "将被遗忘", validUntil: "2027-01-01" });
    clock.now = "2027-02-01T00:00:00.000Z";
    expect(store.recall("将被遗忘")).toEqual([]);
    expect(store.deleteRecord(saved.id)).toBe(true);
    expect(store.getRecord(saved.id)).toBeNull();
    expect(store.history(saved.id)).toEqual([]);
    expect(rawRecordCount(db)).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM sf_companion_recall").get()?.n).toBe(0);
    expect(store.deleteRecord(saved.id)).toBe(false);
  });
});

describe("proposal/route validUntil handling (owner-auth)", () => {
  const OWNER_PEER: WebServerPeerLike = { id: "human-peer-validity", principal: { kind: "owner", id: "human-42" } };

  function seedPending(store: CompanionStore, requestId: string, proposal: CompanionProposal) {
    return store.commitTurn({ requestId, text: `请记一下：${proposal.text}`, reply: { text: `建议：${proposal.text}`, model: "test/one", sources: [], proposal } });
  }

  function fixture() {
    const opened = openStore();
    let llmCalls = 0;
    const llm = {
      async *stream() {
        llmCalls += 1;
        yield { type: "text-delta", delta: JSON.stringify({ text: "模型不应被调用" }) };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
    const home = new HomeService(opened.store, { engine: {} as never, llm: llm as never, agents: null, agentDefaultModel: null });
    const handler = createPanelRequestHandler({
      prefix: DEFAULT_PANEL_API_PREFIX, engine: {} as never, outbox: {} as never, home,
      allowUnauthenticatedLocalOwner: false,
    } as never);
    return { ...opened, handler, llmCalls: () => llmCalls };
  }

  interface PanelResponse { status: number; body: any; text: string; }
  async function invokePanel(handler: PanelRequestHandler, method: string, url: string, body?: unknown): Promise<PanelResponse> {
    const result: PanelResponse = { status: 0, body: null, text: "" };
    const req = { method, url, headers: {}, ...(body !== undefined ? { body } : {}) } as never;
    const res: any = {
      destroyed: false,
      writeHead(status: number) { result.status = status; return this; },
      setHeader() { return this; },
      end(payload: unknown) {
        result.text = typeof payload === "string" ? payload : String(payload ?? "");
        try { result.body = JSON.parse(result.text); } catch { result.body = null; }
        return this;
      },
      on() { return this; }, once() { return this; }, off() { return this; },
    };
    await handler(req, res, OWNER_PEER);
    return result;
  }

  it("parseDesktopProposalRequest accepts validUntil only on save and rejects dismiss, wrong types, blank and oversized values", () => {
    expect(parseDesktopProposalRequest({ messageId: "cm_1", decision: "save" })).toEqual({ messageId: "cm_1", decision: "save" });
    expect(parseDesktopProposalRequest({ messageId: "cm_1", decision: "save", validUntil: "2030-01-01" }))
      .toEqual({ messageId: "cm_1", decision: "save", validUntil: "2030-01-01" });
    expect(parseDesktopProposalRequest({ messageId: "cm_1", decision: "save", validUntil: null }))
      .toEqual({ messageId: "cm_1", decision: "save", validUntil: null });
    expectCode(() => parseDesktopProposalRequest({ messageId: "cm_1", decision: "dismiss", validUntil: "2030-01-01" }), "INVALID");
    expectCode(() => parseDesktopProposalRequest({ messageId: "cm_1", decision: "dismiss", validUntil: null }), "INVALID");
    for (const bad of ["", "   ", "x".repeat(41), 123, true, {}, []]) {
      expectCode(() => parseDesktopProposalRequest({ messageId: "cm_1", decision: "save", validUntil: bad }), "INVALID");
    }
  });

  it("decideDesktopProposal saves a memory with owner-chosen validUntil, keeps stored text, removes it from pending and is idempotent", () => {
    const { store } = openStore();
    const original = "  第一行：保留原文\n第二行：<b>不是标签</b>  ";
    const turn = seedPending(store, "valid-save", { kind: "memory", text: original });
    const before = store.getMessage(turn.assistant.id);
    const saved = decideDesktopProposal(store, { messageId: turn.assistant.id, decision: "save", validUntil: "2030-06-30" });
    expect(saved.decision).toBe("saved");
    if (saved.decision !== "saved") throw new Error("expected save");
    expect(saved.record).toMatchObject({
      kind: "memory", text: original, validUntil: "2030-06-30T23:59:59.999Z", expired: false, messageId: turn.assistant.id, version: 1,
    });
    expect(store.getMessage(turn.assistant.id)?.proposal).toEqual({ kind: "memory", text: original });
    expect(store.getMessage(turn.assistant.id)?.text).toBe(before?.text);
    expect(store.pendingProposals()).toEqual([]);
    expect(store.records({ includeExpired: false }).map((r) => r.id)).toEqual([saved.record.id]);
    const retry = decideDesktopProposal(store, { messageId: turn.assistant.id, decision: "save", validUntil: "2030-06-30" });
    expect(retry).toEqual(saved);
    expect(store.records()).toHaveLength(1);
  });

  it("decideDesktopProposal rejects non-null validUntil for commitment/reflection and any validUntil on dismiss without writing", () => {
    const { db, store } = openStore();
    const memory = seedPending(store, "v-memory", { kind: "memory", text: "可续期的记忆" });
    const commitment = seedPending(store, "v-commit", { kind: "commitment", text: "承诺", dueAt: "2026-12-30T00:00:00.000Z" });
    const reflection = seedPending(store, "v-reflect", { kind: "reflection", text: "反思正文" });
    const before = rawRecordCount(db);
    expectCode(() => decideDesktopProposal(store, { messageId: commitment.assistant.id, decision: "save", validUntil: "2030-01-01" }), "INVALID");
    expectCode(() => decideDesktopProposal(store, { messageId: reflection.assistant.id, decision: "save", validUntil: "2030-01-01" }), "INVALID");
    expectCode(() => decideDesktopProposal(store, { messageId: memory.assistant.id, decision: "dismiss", validUntil: "2030-01-01" }), "INVALID");
    expectCode(() => decideDesktopProposal(store, { messageId: memory.assistant.id, decision: "save", validUntil: "2020-01-01" }), "INVALID");
    expectCode(() => decideDesktopProposal(store, { messageId: memory.assistant.id, decision: "save", validUntil: "bad" }), "INVALID");
    expect(rawRecordCount(db)).toBe(before);
    expect(store.pendingProposals()).toHaveLength(3);
    // null on a commitment is a no-op (same as omitting it) and still saves the commitment.
    const ok = decideDesktopProposal(store, { messageId: commitment.assistant.id, decision: "save", validUntil: null });
    expect(ok).toMatchObject({ decision: "saved", record: { kind: "commitment", dueAt: "2026-12-30T00:00:00.000Z", validUntil: null } });
    const dismissed = decideDesktopProposal(store, { messageId: reflection.assistant.id, decision: "dismiss" });
    expect(dismissed).toMatchObject({
      decision: "dismissed", messageId: reflection.assistant.id, dismissedAt: expect.any(String),
    });
    expect(store.pendingProposals().map((p) => p.messageId)).toEqual([memory.assistant.id]);
  });

  it("owner POST /companion/proposal persists memory validUntil, normalizes dates and rejects invalid/non-memory/dismiss attempts", async () => {
    const f = fixture();
    const memory = seedPending(f.store, "route-mem", { kind: "memory", text: "路由保存的记忆" });
    const commitment = seedPending(f.store, "route-com", { kind: "commitment", text: "路由承诺", dueAt: "2026-12-30T00:00:00.000Z" });
    const reflection = seedPending(f.store, "route-ref", { kind: "reflection", text: "路由反思" });

    const badKind = await invokePanel(f.handler, "POST", "/superfish/api/companion/proposal", { messageId: commitment.assistant.id, decision: "save", validUntil: "2030-01-01" });
    expect(badKind.status).toBe(400);
    expect(badKind.body.error.code).toBe("INVALID");
    const badDismiss = await invokePanel(f.handler, "POST", "/superfish/api/companion/proposal", { messageId: reflection.assistant.id, decision: "dismiss", validUntil: "2030-01-01" });
    expect(badDismiss.status).toBe(400);
    const badDate = await invokePanel(f.handler, "POST", "/superfish/api/companion/proposal", { messageId: memory.assistant.id, decision: "save", validUntil: "2020-01-01" });
    expect(badDate.status).toBe(400);
    const badType = await invokePanel(f.handler, "POST", "/superfish/api/companion/proposal", { messageId: memory.assistant.id, decision: "save", validUntil: 123 });
    expect(badType.status).toBe(400);
    expect(f.store.records()).toHaveLength(0);
    expect(f.store.pendingProposals()).toHaveLength(3);

    const saved = await invokePanel(f.handler, "POST", "/superfish/api/companion/proposal", {
      messageId: memory.assistant.id, decision: "save", validUntil: "2030-01-05", kind: "commitment", text: "伪造正文",
    });
    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({
      decision: "saved",
      record: { kind: "memory", text: "路由保存的记忆", validUntil: "2030-01-05T23:59:59.999Z", expired: false, messageId: memory.assistant.id },
    });
    expect(f.store.pendingProposals().map((p) => p.messageId).sort()).toEqual([commitment.assistant.id, reflection.assistant.id].sort());

    const offset = await invokePanel(f.handler, "POST", "/superfish/api/companion/proposal", {
      messageId: reflection.assistant.id, decision: "save",
    });
    expect(offset.body.data.record).toMatchObject({ kind: "reflection", validUntil: null, expired: false });
    const commitSave = await invokePanel(f.handler, "POST", "/superfish/api/companion/proposal", { messageId: commitment.assistant.id, decision: "save", validUntil: null });
    expect(commitSave.status).toBe(200);
    expect(commitSave.body.data.record).toMatchObject({ kind: "commitment", dueAt: "2026-12-30T00:00:00.000Z", validUntil: null, expired: false });
    expect(f.store.pendingProposals()).toEqual([]);
    expect(f.llmCalls()).toBe(0);
  });

  it("owner POST /companion/save persists/clears validUntil on memory and rejects bad values or non-memory expiry", async () => {
    const f = fixture();
    const saved = await invokePanel(f.handler, "POST", "/superfish/api/companion/save", {
      kind: "memory", text: "通过保存入口设置有效期", validUntil: "2030-02-01",
    });
    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({ kind: "memory", validUntil: "2030-02-01T23:59:59.999Z", expired: false, version: 1 });
    const id = saved.body.data.id as string;
    const cleared = await invokePanel(f.handler, "POST", "/superfish/api/companion/save", {
      id, kind: "memory", text: "通过保存入口设置有效期", validUntil: null, version: 1,
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body.data).toMatchObject({ id, validUntil: null, expired: false, version: 2 });
    const renewed = await invokePanel(f.handler, "POST", "/superfish/api/companion/save", {
      id, kind: "memory", text: "通过保存入口设置有效期", validUntil: "2030-02-02T00:00:00Z", version: 2,
    });
    expect(renewed.body.data).toMatchObject({ version: 3, validUntil: "2030-02-02T00:00:00.000Z" });
    for (const bad of ["2020-01-01", "not-a-date", 42]) {
      const res = await invokePanel(f.handler, "POST", "/superfish/api/companion/save", { kind: "memory", text: "坏", validUntil: bad });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("INVALID");
    }
    const badCommit = await invokePanel(f.handler, "POST", "/superfish/api/companion/save", {
      kind: "commitment", text: "不该带有效期", dueAt: "2030-01-01T00:00:00.000Z", validUntil: "2030-01-01",
    });
    expect(badCommit.status).toBe(400);
    expect(badCommit.body.error.code).toBe("INVALID");
    expect(f.store.records()).toHaveLength(1);
  });
});
