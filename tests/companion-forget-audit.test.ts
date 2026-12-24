/**
 * Phase II P2 S1 — sf_companion_forget_audit (control migration 0040 / v55).
 *
 * Covers T01–T16 (the S1-only acceptance set) against a real temporary SQLite control DB:
 * schema/migration, append-only + no text, success/partial/failed outcomes, fail-open audit
 * sink, validation of fixed codes and the owner-only read route.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMPANION_FORGET_AUDIT_WARNING,
  CompanionForgetService,
  type CompanionForgetReport,
} from "../src/app/companion-forget-service.ts";
import { HomeService } from "../src/app/home-service.ts";
import type { DomainResult } from "../src/domain/types.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
} from "../src/host/panel-routes.ts";
import type { WebServerPeerLike } from "../src/host/route-helpers.ts";
import { CompanionCoreMemoryStore } from "../src/storage/companion-core-memory-store.ts";
import {
  CompanionForgetAuditStore,
  type CompanionForgetAuditEntry,
} from "../src/storage/companion-forget-audit-store.ts";
import { CompanionSelfStore } from "../src/storage/companion-self-store.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { CompanionThreadSummaryStore } from "../src/storage/companion-thread-summary-store.ts";
import { ensureMigrations, loadMigrations } from "../src/storage/migrator.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

import { readdirSync } from "node:fs";
const CONTROL_SQL_FILES = readdirSync(new URL("../src/storage/migrations/control", import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name));
const CONTROL_MIGRATION_COUNT = CONTROL_SQL_FILES.length;
const CONTROL_MAX_VERSION = Math.max(...CONTROL_SQL_FILES.map((name) => Number.parseInt(name, 10)));
const controlMigrationsAfter = (version: number): number => CONTROL_SQL_FILES.filter((name) => Number.parseInt(name, 10) > version).length;

const T0 = "2026-12-22T10:00:00.000Z";
const MIGRATION_NAME = "0040_v55_companion_forget_audit.sql";
const AUDIT_COLUMNS = [
  "seq", "audit_id", "at", "record_id", "record_kind", "outcome", "error_code", "stage",
  "rolled_back", "deleted", "partial", "retired_core_memory_ids_json",
  "rejected_core_memory_proposal_ids_json", "forgotten_message_ids_json",
  "tainted_self_revision_ids_json", "invalidated_threads_json",
  "invalidated_summary_candidate_count", "invalidated_self_suggestion_count", "warnings_json",
];

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-forget-audit-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function makeClock(start = T0) {
  let current = Date.parse(start);
  return {
    now: () => new Date(current).toISOString(),
    advance(ms: number): string { current += ms; return new Date(current).toISOString(); },
  };
}

function expectOk<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  expect(result.effects).toEqual([]);
  return result.data;
}

let auditSeq = 0;
let turnSeq = 0;

interface Env {
  readonly dir: string;
  readonly storage: SqliteStorage;
  readonly db: SqlDatabase;
  readonly clock: ReturnType<typeof makeClock>;
  readonly companion: CompanionStore;
  readonly core: CompanionCoreMemoryStore;
  readonly summary: CompanionThreadSummaryStore;
  readonly self: CompanionSelfStore;
  readonly audit: CompanionForgetAuditStore;
  readonly service: CompanionForgetService;
}

function openEnv(options: { readonly withAudit?: boolean } = {}): Env {
  const dir = tempDir("env");
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => { try { storage.close(); } catch { /* already closed */ } });
  const clock = makeClock();
  const companion = new CompanionStore(storage.controlDb, clock.now);
  companion.configure({ modelRef: "test/one", allowContext: true, quiet: false });
  const core = new CompanionCoreMemoryStore(storage.controlDb, {
    ownerId: "owner", companionId: companion.profile().id, now: clock.now,
  });
  const summary = new CompanionThreadSummaryStore(storage.controlDb, { ownerId: "owner", now: clock.now });
  const self = new CompanionSelfStore(storage.controlDb, { ownerId: "owner", now: clock.now });
  const audit = new CompanionForgetAuditStore(storage.controlDb, {
    now: clock.now,
    newId: () => `cfa_${String(++auditSeq).padStart(26, "0")}`,
  });
  const service = new CompanionForgetService({
    recordStore: companion, coreMemoryStore: core, threadSummaryStore: summary,
    selfRevisionStore: self, ...(options.withAudit === false ? {} : { auditStore: audit }),
  });
  return { dir, storage, db: storage.controlDb, clock, companion, core, summary, self, audit, service };
}

interface Seed {
  readonly threadId: string;
  readonly assistantId: string;
  readonly recordId: string;
  readonly activeId: string;
  readonly pendingId: string;
  readonly summaryId: string;
}

function seed(env: Env, label = "t"): Seed {
  const turn = env.companion.commitTurn({
    requestId: `audit-req-${++turnSeq}-${label}`,
    text: `AUDITUSER-${label} 用户消息`,
    reply: { text: `AUDITREPLY-${label} 助手回复`, model: null, sources: [] },
  });
  const messages = env.companion.messagesWithSeq(turn.thread.id);
  const record = env.companion.saveRecord({
    kind: "memory", text: `AUDITSECRET-${label} 目标记录正文`, messageId: turn.assistant.id,
  });
  const active = expectOk(env.core.createOwnerEntry({
    text: `AUDITCORE-${label} 核心记忆`, category: "owner", sourceRefs: [record.id],
  }));
  const pending = expectOk(env.core.proposeFromCompanion({
    text: `AUDITPENDING-${label} 待审提案`, category: "preference", sourceRefs: [record.id],
  }));
  const summaryRow = expectOk(env.summary.recordGenerated({
    threadId: turn.thread.id,
    text: `AUDITSUMMARY-${label} 摘要正文`,
    sourceMessageIds: messages.map((message) => message.id),
    coveredStartSeq: messages[0]!.seq,
    coveredEndSeq: messages[messages.length - 1]!.seq,
  }));
  return {
    threadId: turn.thread.id, assistantId: turn.assistant.id, recordId: record.id,
    activeId: active.id, pendingId: pending.id, summaryId: summaryRow.id,
  };
}

function allAuditRows(env: Env): Array<Record<string, unknown>> {
  return env.db.prepare("SELECT * FROM sf_companion_forget_audit ORDER BY seq ASC").all()
    .map((row) => ({ ...row }));
}

function auditCount(env: Env): number {
  return Number((env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_forget_audit").get() as { n: number }).n);
}

function validEntry(overrides: Partial<CompanionForgetAuditEntry> = {}): CompanionForgetAuditEntry {
  return {
    recordId: "cr_manual_1", recordKind: "memory", outcome: "ok", errorCode: null, stage: null,
    rolledBack: false, deleted: true, partial: false, ...overrides,
  };
}

function insertRawAudit(env: Env, overrides: Record<string, unknown> = {}): void {
  const row: Record<string, unknown> = {
    audit_id: `cfa_raw_${Math.random().toString(36).slice(2)}`, at: T0, record_id: "cr_raw_1",
    record_kind: "memory", outcome: "ok", error_code: null, stage: null,
    rolled_back: 0, deleted: 1, partial: 0,
    retired_core_memory_ids_json: "[]", rejected_core_memory_proposal_ids_json: "[]",
    forgotten_message_ids_json: "[]", tainted_self_revision_ids_json: "[]",
    invalidated_threads_json: "[]", invalidated_summary_candidate_count: 0,
    invalidated_self_suggestion_count: 0, warnings_json: "[]",
    ...overrides,
  };
  const cols = Object.keys(row);
  env.db.prepare(`INSERT INTO sf_companion_forget_audit(${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`)
    .run(...Object.values(row));
}

const OWNER_PEER: WebServerPeerLike = { id: "audit-owner", principal: { kind: "owner", id: "human-1" } };

function panelFor(env: Env): PanelRequestHandler {
  return createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine: {} as never,
    outbox: {} as never,
    home: new HomeService(env.companion, {} as never),
    companionForgetService: env.service,
    companionForgetAuditStore: env.audit,
    allowUnauthenticatedLocalOwner: false,
  } as never);
}

interface PanelResponse { status: number; body: any; text: string }

async function invokePanel(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<PanelResponse> {
  const result: PanelResponse = { status: 0, body: null, text: "" };
  const req = { method, url, headers: { ...headers }, ...(body !== undefined ? { body } : {}) } as never;
  const res: any = {
    destroyed: false, writableEnded: false,
    writeHead(status: number, hdrs: Record<string, string> = {}) { result.status = status; return this; },
    setHeader() { return this; },
    end(payload: unknown) {
      result.text = typeof payload === "string" ? payload : String(payload ?? "");
      try { result.body = JSON.parse(result.text); } catch { result.body = null; }
      return this;
    },
    on() { return this; }, once() { return this; }, off() { return this; },
  };
  await handler(req, res, peer);
  return result;
}

describe("T01–T05 — migration 0040, schema guards, append-only", () => {
  it("T01: fresh control DB reaches v55; sf_companion_forget_audit has exactly the designed columns; integrity ok; ledger adds one", () => {
    const all = loadMigrations("control");
    expect(all).toHaveLength(CONTROL_MIGRATION_COUNT);
    expect(all[39]!.name).toBe(MIGRATION_NAME);
    expect(all[39]!.version).toBe(40);
    const env = openEnv();
    const cols = env.db.prepare("PRAGMA table_info('sf_companion_forget_audit')").all().map((r) => String(r.name));
    expect(cols).toEqual(AUDIT_COLUMNS);
    expect(cols.filter((c) => /note|stack|path|error_message/i.test(c))).toEqual([]);
    expect(env.db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect((env.db.prepare("SELECT COUNT(*) AS n FROM sf_migrations").get() as { n: number }).n).toBe(CONTROL_MAX_VERSION);
    expect(env.db.prepare("SELECT name FROM sf_migrations WHERE version=40").get()?.name).toBe(MIGRATION_NAME);
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_migrations WHERE version > 42").get()?.n).toBe(controlMigrationsAfter(42));
  });

  it("T02: a real v54 database with data upgrades in one additive step; old rows/triggers untouched, audit starts empty", () => {
    const dir = tempDir("v54");
    const file = join(dir, "control.sqlite");
    const before = loadMigrations("control").filter((m) => m.version <= 39);
    const old = openSqlite(file);
    for (const m of before) {
      old.exec(m.sql);
      old.prepare("INSERT INTO sf_migrations(version,name,checksum,applied_at) VALUES (?,?,?,?)")
        .run(m.version, m.name, m.checksum, T0);
      old.exec(`PRAGMA user_version = ${m.version}`);
    }
    old.prepare("INSERT INTO sf_companion_threads(id,title,created_at,updated_at) VALUES ('ct_audit_v54','旧线程',?,?)")
      .run(T0, T0);
    const namesBefore = old.prepare("SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name").all().map((r) => String(r.name));
    const tablesBefore = old.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => String(r.name));
    old.close();
    const db = openSqlite(file);
    cleanups.push(() => db.close());
    expect(ensureMigrations(db, "control")).toEqual({ applied: controlMigrationsAfter(39), version: CONTROL_MAX_VERSION });
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    expect((db.prepare("SELECT COUNT(*) AS n FROM sf_companion_forget_audit").get() as { n: number }).n).toBe(0);
    expect(db.prepare("SELECT id FROM sf_companion_threads WHERE id='ct_audit_v54'").get()).toBeDefined();
    for (const name of namesBefore) expect(db.prepare("SELECT name FROM sqlite_master WHERE name=?").get(name)).toBeDefined();
    for (const name of tablesBefore) expect(db.prepare("SELECT name FROM sqlite_master WHERE name=?").get(name)).toBeDefined();
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(ensureMigrations(db, "control")).toEqual({ applied: 0, version: CONTROL_MAX_VERSION });
  });

  it("T03: no foreign key to sf_companion_records; the audit row survives the deleted record and a reopen", () => {
    const env = openEnv();
    expect(env.db.prepare("PRAGMA foreign_key_list('sf_companion_forget_audit')").all()).toEqual([]);
    const s = seed(env, "t03");
    expectOk(env.service.forgetRecord(s.recordId));
    expect(env.companion.getRecord(s.recordId)).toBeNull();
    expect(auditCount(env)).toBe(1);
    env.storage.close();
    const again = SqliteStorage.open({ dataDir: env.dir, lock: false, memoryAccessRetention: false });
    cleanups.push(() => { try { again.close(); } catch { /* best effort */ } });
    expect(Number((again.controlDb.prepare("SELECT COUNT(*) AS n FROM sf_companion_forget_audit").get() as { n: number }).n)).toBe(1);
    expect(Number((again.controlDb.prepare("SELECT COUNT(*) AS n FROM sf_companion_records WHERE id=?").get(s.recordId) as { n: number }).n)).toBe(0);
  });

  it("T04: audit_id unique + format, bad outcome/stage/oversize arrays and non-text json_each elements rejected", () => {
    const env = openEnv();
    insertRawAudit(env);
    expect(() => insertRawAudit(env, { audit_id: allAuditRows(env)[0]!.audit_id })).toThrow();
    expect(() => insertRawAudit(env, { audit_id: " cfa_padded" })).toThrow();
    expect(() => insertRawAudit(env, { audit_id: "" })).toThrow();
    expect(() => insertRawAudit(env, { outcome: "bogus" })).toThrow();
    expect(() => insertRawAudit(env, { stage: "bogus" })).toThrow();
    expect(() => insertRawAudit(env, { retired_core_memory_ids_json: JSON.stringify(Array.from({ length: 65 }, (_, i) => `x${i}`)) })).toThrow();
    expect(() => insertRawAudit(env, { retired_core_memory_ids_json: "[1]" })).toThrow();
    expect(() => insertRawAudit(env, { invalidated_threads_json: JSON.stringify([{ threadId: "t1", extra: 1 }]) })).toThrow();
    expect(() => insertRawAudit(env, { warnings_json: JSON.stringify(["UNKNOWN"]) })).toThrow();
    expect(auditCount(env)).toBe(1);
  });

  it("T05: UPDATE and DELETE are aborted; two appends have increasing seq", () => {
    const env = openEnv();
    const first = expectOk(env.audit.append(validEntry()));
    const second = expectOk(env.audit.append(validEntry({ recordId: "cr_manual_2" })));
    const third = expectOk(env.audit.append(validEntry({ recordId: "cr_manual_3" })));
    expect(first.auditId).toBeTruthy();
    expect(second.seq).toBeGreaterThan(first.seq);
    expect(third.seq).toBeGreaterThan(second.seq);
    const rows = allAuditRows(env);
    expect(rows.map((r) => Number(r.seq))).toEqual([...rows.map((r) => Number(r.seq))].sort((a, b) => a - b));
    expect(() => env.db.exec("UPDATE sf_companion_forget_audit SET outcome='failed'")).toThrow(/append-only/);
    expect(() => env.db.exec("DELETE FROM sf_companion_forget_audit")).toThrow(/append-only/);
    expect(auditCount(env)).toBe(3);
  });
});

describe("T06–T08, T16 — success row, no text, audit failure is swallowed, fixed codes", () => {
  it("T06: one successful forget writes exactly one audit row whose ids/counts/warnings equal the report", () => {
    const env = openEnv();
    const s = seed(env, "t06");
    const report = expectOk(env.service.forgetRecord(s.recordId));
    expect(report.deleted).toBe(true);
    expect(report.auditId).toBeTruthy();
    const rows = allAuditRows(env);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.audit_id).toBe(report.auditId);
    expect(row.outcome).toBe("ok");
    expect(row.deleted).toBe(1);
    expect(row.partial).toBe(0);
    expect(row.rolled_back).toBe(0);
    expect(row.error_code).toBeNull();
    expect(row.stage).toBeNull();
    expect(row.record_id).toBe(s.recordId);
    expect(row.record_kind).toBe("memory");
    expect(JSON.parse(String(row.retired_core_memory_ids_json))).toEqual(report.retiredCoreMemoryIds);
    expect(JSON.parse(String(row.rejected_core_memory_proposal_ids_json))).toEqual(report.rejectedCoreMemoryProposalIds);
    expect(JSON.parse(String(row.forgotten_message_ids_json))).toEqual(report.forgottenMessageIds);
    expect(JSON.parse(String(row.tainted_self_revision_ids_json))).toEqual(report.taintedSelfRevisionIds);
    expect(JSON.parse(String(row.invalidated_threads_json))).toEqual(report.invalidatedThreads);
    expect(JSON.parse(String(row.warnings_json))).toEqual(report.warnings);
    expect(report.retiredCoreMemoryIds).toEqual([s.activeId]);
    expect(report.rejectedCoreMemoryProposalIds).toEqual([s.pendingId]);
    expect(report.forgottenMessageIds).toEqual([s.assistantId]);
    expect(report.invalidatedThreads).toHaveLength(1);
    expect(Number(row.invalidated_summary_candidate_count)).toBe(0);
    expect(Number(row.invalidated_self_suggestion_count)).toBe(0);
  });

  it("T07: the audit row contains no record text, summary text or note (instr=0 across all columns)", () => {
    const env = openEnv();
    const s = seed(env, "t07");
    const note = "AUDITNOTE-T07 这个备注不应进入审计";
    expectOk(env.service.forgetRecord(s.recordId, { note }));
    const raw = JSON.stringify(allAuditRows(env));
    for (const secret of ["AUDITSECRET-t07", "AUDITSUMMARY-t07", "AUDITCORE-t07", "AUDITPENDING-t07", note]) {
      expect(raw.includes(secret)).toBe(false);
    }
    const names = env.db.prepare("PRAGMA table_info('sf_companion_forget_audit')").all().map((r) => String(r.name));
    expect(names.some((n) => n === "note" || n === "stack" || n === "path" || n === "error_message")).toBe(false);
  });

  it("T08: an audit insert failure is swallowed — forget stays ok/deleted, partial stays false, auditId null + FORGET_AUDIT_NOT_RECORDED", () => {
    const env = openEnv();
    const s = seed(env, "t08");
    env.db.exec("CREATE TRIGGER trg_test_block_audit BEFORE INSERT ON sf_companion_forget_audit BEGIN SELECT RAISE(ABORT, 'AUDITBLOCKSECRET'); END;");
    const res = env.service.forgetRecord(s.recordId);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("unreachable");
    expect(res.data.deleted).toBe(true);
    expect(res.data.partial).toBe(false);
    expect(res.data.auditId).toBeNull();
    expect(res.data.warnings).toEqual([COMPANION_FORGET_AUDIT_WARNING]);
    expect(JSON.stringify(res)).not.toContain("AUDITBLOCKSECRET");
    expect(env.companion.getRecord(s.recordId)).toBeNull();
    expect(auditCount(env)).toBe(0);
    env.db.exec("DROP TRIGGER trg_test_block_audit");
    const next = env.companion.saveRecord({ kind: "memory", text: "AUDITNEXT-T08 下一条" });
    expectOk(env.service.forgetRecord(next.id));
    expect(auditCount(env)).toBe(1);
  });

  it("T16: stage/error_code are fixed enums (never exception text); a note is never in the audit", () => {
    const env = openEnv();
    const s = seed(env, "t16");
    env.db.exec(`CREATE TRIGGER trg_test_audit_err BEFORE DELETE ON sf_companion_records WHEN OLD.id='${s.recordId}' BEGIN SELECT RAISE(ABORT, 'FORGOTERRORMESSAGESECRET'); END;`);
    const note = "AUDITNOTE-T16 不应进审计";
    const res = env.service.forgetRecord(s.recordId, { note });
    expect(res.ok).toBe(false);
    const row = allAuditRows(env)[0]!;
    expect(row.outcome).toBe("failed");
    expect(row.error_code).toBe("FORGET_RECORD_DELETE_FAILED");
    expect(row.stage).toBe("record_delete");
    expect(row.rolled_back).toBe(1);
    expect(JSON.stringify(row)).not.toContain("FORGOTERRORMESSAGESECRET");
    expect(JSON.stringify(row)).not.toContain(note);
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_records WHERE id=?").get(s.recordId)?.n).toBe(1);
  });
});

describe("T09–T15 — rollback, partial, validation, route, warnings, fallbacks", () => {
  it("T09: shared-tx core_retire failure rolls back, outcome failed, error_code/stage exact, counts all zero, rolled_back 1", () => {
    const env = openEnv();
    const s = seed(env, "t09");
    env.db.exec(`CREATE TRIGGER trg_test_audit_core BEFORE UPDATE ON sf_companion_core_memory WHEN OLD.id='${s.activeId}' BEGIN SELECT RAISE(ABORT, 'blocked core secret'); END;`);
    const res = env.service.forgetRecord(s.recordId);
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("unreachable");
    expect(res.code).toBe("FORGET_CORE_MEMORY_FAILED");
    const detail = res.detail as { rolledBack: boolean; stage: string; report: CompanionForgetReport };
    expect(detail.rolledBack).toBe(true);
    expect(detail.stage).toBe("core_retire");
    const row = allAuditRows(env)[0]!;
    expect(row.outcome).toBe("failed");
    expect(row.error_code).toBe("FORGET_CORE_MEMORY_FAILED");
    expect(row.stage).toBe("core_retire");
    expect(row.rolled_back).toBe(1);
    expect(row.deleted).toBe(0);
    expect(row.partial).toBe(0);
    for (const k of ["retired_core_memory_ids_json", "rejected_core_memory_proposal_ids_json", "forgotten_message_ids_json", "tainted_self_revision_ids_json", "invalidated_threads_json", "warnings_json"]) {
      expect(JSON.parse(String(row[k]))).toEqual([]);
    }
    expect(Number(row.invalidated_summary_candidate_count)).toBe(0);
    expect(Number(row.invalidated_self_suggestion_count)).toBe(0);
    expect(env.companion.getRecord(s.recordId)).not.toBeNull();
    expect(env.core.get(s.activeId)!.status).toBe("active");
  });

  it("T10: non-shared sequential partial → outcome partial with report's actual counts and rolled_back 0", () => {
    const env = openEnv();
    const s = seed(env, "t10");
    const recordOnly = {
      getRecord: (id: string) => env.companion.getRecord(id),
      deleteRecord: (id: string) => env.companion.deleteRecord(id),
      threadIdOfMessage: (id: string) => env.companion.threadIdOfMessage(id),
      markMessageForgotten: (id: string, options: any) => env.companion.markMessageForgotten(id, options),
    };
    const svc = new CompanionForgetService({
      recordStore: recordOnly, coreMemoryStore: env.core, threadSummaryStore: env.summary,
      selfRevisionStore: env.self, auditStore: env.audit,
    });
    env.db.exec(`CREATE TRIGGER trg_test_audit_summary BEFORE UPDATE ON sf_companion_thread_summaries WHEN OLD.id='${s.summaryId}' BEGIN SELECT RAISE(ABORT, 'blocked summary'); END;`);
    const res = svc.forgetRecord(s.recordId);
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("unreachable");
    expect(res.code).toBe("FORGET_THREAD_SUMMARY_FAILED");
    const detail = res.detail as { rolledBack: boolean; stage: string; report: CompanionForgetReport };
    expect(detail.rolledBack).toBe(false);
    expect(detail.stage).toBe("thread_summary_invalidate");
    expect(detail.report.partial).toBe(true);
    const row = allAuditRows(env)[0]!;
    expect(row.outcome).toBe("partial");
    expect(row.partial).toBe(1);
    expect(row.rolled_back).toBe(0);
    expect(row.deleted).toBe(0);
    expect(row.error_code).toBe("FORGET_THREAD_SUMMARY_FAILED");
    expect(row.stage).toBe("thread_summary_invalidate");
    expect(JSON.parse(String(row.retired_core_memory_ids_json))).toEqual(detail.report.retiredCoreMemoryIds);
    expect(JSON.parse(String(row.rejected_core_memory_proposal_ids_json))).toEqual(detail.report.rejectedCoreMemoryProposalIds);
    expect(JSON.parse(String(row.forgotten_message_ids_json))).toEqual(detail.report.forgottenMessageIds);
    expect(JSON.parse(String(row.invalidated_threads_json))).toEqual(detail.report.invalidatedThreads);
  });

  it("T11: FORGET_INVALID / FORGET_FORBIDDEN / FORGET_NOT_FOUND write zero audit rows; a repeated forget adds no row", () => {
    const env = openEnv();
    const s = seed(env, "t11");
    expect(env.service.forgetRecord("not valid").ok).toBe(false);
    expect(env.service.forgetRecord("cr_missing_audit").ok).toBe(false);
    expect((env.service.forgetRecord(s.recordId, { ownerId: "x" } as never) as { code?: string }).code).toBe("FORGET_FORBIDDEN");
    expect(auditCount(env)).toBe(0);
    expectOk(env.service.forgetRecord(s.recordId));
    expect(auditCount(env)).toBe(1);
    const again = env.service.forgetRecord(s.recordId);
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe("FORGET_NOT_FOUND");
    expect(auditCount(env)).toBe(1);
  });

  it("T12: two concurrent calls for the same record produce one audit only; no duplicate audit_id; seq strictly increases", async () => {
    const env = openEnv();
    const s = seed(env, "t12");
    const [a, b] = await Promise.all([
      Promise.resolve().then(() => env.service.forgetRecord(s.recordId)),
      Promise.resolve().then(() => env.service.forgetRecord(s.recordId)),
    ]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    expect(auditCount(env)).toBe(1);
    const s2 = seed(env, "t12b");
    expectOk(env.service.forgetRecord(s2.recordId));
    const rows = env.audit.listRecent(50);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.auditId)).size).toBe(2);
    expect(rows[0]!.seq).toBeGreaterThan(rows[1]!.seq);
    expect(rows.every((r) => r.auditId.length > 0)).toBe(true);
  });

  it("T13: owner-only GET /companion/forget/audit returns a whitelisted id/count/code view and no write path exists", async () => {
    const env = openEnv();
    const s = seed(env, "t13");
    expectOk(env.service.forgetRecord(s.recordId));
    const handler = panelFor(env);
    const okRes = await invokePanel(handler, OWNER_PEER, "GET", "/superfish/api/companion/forget/audit");
    expect(okRes.status).toBe(200);
    expect(okRes.body.ok).toBe(true);
    expect(okRes.body.data.count).toBe(1);
    expect(okRes.body.data.items).toHaveLength(1);
    expect(Object.keys(okRes.body.data.items[0]).sort()).toEqual([
      "at", "auditId", "deleted", "errorCode", "forgottenMessageIds", "invalidatedSelfSuggestionCount",
      "invalidatedSummaryCandidateCount", "invalidatedThreads", "outcome", "partial", "recordId",
      "recordKind", "rejectedCoreMemoryProposalIds", "retiredCoreMemoryIds", "rolledBack", "seq",
      "stage", "taintedSelfRevisionIds", "warnings",
    ]);
    expect(JSON.stringify(okRes.body)).not.toContain("AUDITSECRET-t13");
    for (const [peer, headers] of [
      [{ id: "pet", principal: { kind: "pet", id: "p1" } }, {}],
      [undefined, {}],
      [undefined, { authorization: "Bearer sf_pairing_token_secret" }],
    ] as Array<[WebServerPeerLike | undefined, Record<string, string>]>) {
      const denied = await invokePanel(handler, peer, "GET", "/superfish/api/companion/forget/audit", undefined, headers);
      expect(denied.status).toBe(403);
    }
    const write = await invokePanel(handler, OWNER_PEER, "POST", "/superfish/api/companion/forget/audit", {});
    expect(write.status).not.toBe(200);
    expect(auditCount(env)).toBe(1);
  });

  it("T14: warnings_json accepts only the two fixed codes; outcome/partial follow the report with no hidden CHECK coupling", () => {
    const env = openEnv();
    expect(env.audit.append(validEntry({ warnings: ["DEPENDENCY_STORE_NOT_CONFIGURED"] })).ok).toBe(true);
    expect(env.audit.append(validEntry({ warnings: ["FORGET_AUDIT_NOT_RECORDED"] })).ok).toBe(true);
    const bad = env.audit.append(validEntry({ warnings: ["UNKNOWN"] }));
    expect(bad.ok).toBe(false);
    expect(auditCount(env)).toBe(2);
    // The schema does not equate outcome='partial' with partial=1 — the report's boolean wins.
    expect(env.audit.append(validEntry({ outcome: "partial", partial: false })).ok).toBe(true);
    expect(env.audit.append(validEntry({ outcome: "failed", partial: true })).ok).toBe(true);
  });

  it("T15: no auditStore and a missing audit table both leave the old forget report semantics (warning only)", () => {
    const noSink = openEnv({ withAudit: false });
    const s1 = seed(noSink, "t15a");
    const r1 = noSink.service.forgetRecord(s1.recordId);
    expect(r1.ok).toBe(true);
    if (!r1.ok) throw new Error("unreachable");
    expect(r1.data.deleted).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(r1.data, "auditId")).toBe(false);
    expect(r1.data.warnings).toEqual([]);
    expect(auditCount(noSink)).toBe(0);

    const noTable = openEnv();
    const s2 = seed(noTable, "t15b");
    noTable.db.exec("DROP TABLE sf_companion_forget_audit");
    const r2 = noTable.service.forgetRecord(s2.recordId);
    expect(r2.ok).toBe(true);
    if (!r2.ok) throw new Error("unreachable");
    expect(r2.data.deleted).toBe(true);
    expect(r2.data.partial).toBe(false);
    expect(r2.data.auditId).toBeNull();
    expect(r2.data.warnings).toContain(COMPANION_FORGET_AUDIT_WARNING);
    expect(noTable.companion.getRecord(s2.recordId)).toBeNull();

    const thrown = openEnv();
    const s3 = seed(thrown, "t15c");
    const throwingSink = new CompanionForgetService({
      recordStore: thrown.companion, coreMemoryStore: thrown.core, threadSummaryStore: thrown.summary,
      selfRevisionStore: thrown.self, auditStore: { append() { throw new Error("sink exploded"); } },
    });
    const r3 = throwingSink.forgetRecord(s3.recordId);
    expect(r3.ok).toBe(true);
    if (r3.ok) expect(r3.data.warnings).toContain(COMPANION_FORGET_AUDIT_WARNING);
  });
});
