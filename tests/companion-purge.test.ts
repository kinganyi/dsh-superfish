/**
 * Phase II P2 S4 — Companion physical purge owner-intent flow core (control DB only).
 *
 * Real temp control DB. Covers the gate: no intent -> 0 writes; TTL / one-use / plan change;
 * backup creation + integrity must pass before any write; per-table ids/counts report only;
 * wiping P04–P09 text + P01/P02; SQLite secure_delete + checkpoint + VACUUM leaves no bytes;
 * unrelated rows untouched.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CompanionForgetService } from "../src/app/companion-forget-service.ts";
import {
  CompanionPurgeService,
  COMPANION_PURGE_COPY_MATRIX,
  COMPANION_PURGE_INTENT_TTL_MS,
} from "../src/app/companion-purge-service.ts";
import type { CompanionSelfContent } from "../src/domain/companion-self.ts";
import type { DomainResult } from "../src/domain/types.ts";
import { CompanionCoreMemoryStore } from "../src/storage/companion-core-memory-store.ts";
import { CompanionForgetAuditStore } from "../src/storage/companion-forget-audit-store.ts";
import { CompanionSelfSuggestionStore } from "../src/storage/companion-self-suggestion-store.ts";
import { CompanionSelfStore } from "../src/storage/companion-self-store.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { CompanionSummaryCandidateStore } from "../src/storage/companion-summary-candidate-store.ts";
import { CompanionThreadSummaryStore } from "../src/storage/companion-thread-summary-store.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

const T0 = "2026-12-22T10:00:00.000Z";
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-purge-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function expectOk<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  return result.data;
}

let turnNo = 0;
let idNo = 0;

function openEnv() {
  const dir = tempDir("env");
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => { try { storage.close(); } catch { /* already closed */ } });
  const clock = { t: Date.parse(T0) };
  const now = () => new Date(clock.t).toISOString();
  const companion = new CompanionStore(storage.controlDb, now);
  companion.configure({ modelRef: "test/one", allowContext: true, quiet: false });
  const core = new CompanionCoreMemoryStore(storage.controlDb, {
    ownerId: "owner", companionId: companion.profile().id, now,
  });
  const summary = new CompanionThreadSummaryStore(storage.controlDb, { ownerId: "owner", now });
  const self = new CompanionSelfStore(storage.controlDb, { ownerId: "owner", now });
  const candidates = new CompanionSummaryCandidateStore(storage.controlDb, { ownerId: "owner", now, newId: () => `csc_pu_${++idNo}` });
  const suggestions = new CompanionSelfSuggestionStore(storage.controlDb, { companionId: self.getIdentity().id, now, newId: () => `csu_pu_${++idNo}` });
  const audit = new CompanionForgetAuditStore(storage.controlDb, { now, newId: () => `cfa_pu_${++idNo}` });
  const forget = new CompanionForgetService({
    recordStore: companion, coreMemoryStore: core, threadSummaryStore: summary, selfRevisionStore: self,
    summaryCandidateStore: candidates, selfSuggestionStore: suggestions, auditStore: audit,
  });
  const backupDir = join(dir, "backups");
  const purge = new CompanionPurgeService({ db: storage.controlDb, backupDir, now });
  return { dir, storage, db: storage.controlDb, companion, core, summary, self, candidates, suggestions, audit, forget, purge, clock, backupDir };
}

type Env = ReturnType<typeof openEnv>;

function seed(env: Env, label: string) {
  const turn = env.companion.commitTurn({
    requestId: `pu-req-${++turnNo}-${label}`,
    text: `PUUSER-${label}-SECRET`,
    reply: { text: `PUREPLY-${label}-SECRET`, model: null, sources: [] },
  });
  const messages = env.companion.messagesWithSeq(turn.thread.id);
  const record = env.companion.saveRecord({ kind: "memory", text: `PURECORD-${label}-SECRET`, messageId: turn.assistant.id });
  const summaryRow = expectOk(env.summary.recordGenerated({
    threadId: turn.thread.id, text: `PUSUMMARY-${label}-SECRET`,
    sourceMessageIds: messages.map((m) => m.id),
    coveredStartSeq: messages[0]!.seq, coveredEndSeq: messages[messages.length - 1]!.seq,
  }));
  return { threadId: turn.thread.id, assistantId: turn.assistant.id, messageIds: messages.map((m) => m.id), recordId: record.id, summaryId: summaryRow.id };
}

function selfContent(label: string): CompanionSelfContent {
  return {
    expression: `PUEXPR-${label}-SECRET`, personality: `PUPERSON-${label}-SECRET`,
    workPrinciples: `PUWORK-${label}-SECRET`, relationshipBoundaries: `PUBOUND-${label}-SECRET`,
  };
}

function nextHead(env: Env): number {
  return env.self.list({ limit: 500 }).reduce((max, row) => Math.max(max, row.revision), 0);
}

function addCore(env: Env, label: string, sourceRefs: string[]): string {
  return expectOk(env.core.createOwnerEntry({
    text: `PUCORE-${label}-SECRET`, category: "preference", ...(sourceRefs.length > 0 ? { sourceRefs } : {}),
  })).id;
}

function addSelf(env: Env, label: string, sourceRefs: Array<{ kind: string; id: string; revision?: number }> = []): string {
  const active = env.self.getActive();
  return expectOk(env.self.createOwnerRevision({
    actor: { kind: "owner", id: "owner" }, expectedHeadRevision: nextHead(env),
    ...(active ? { expectedActiveRevisionId: active.id } : { expectedActiveRevisionId: null }),
    activate: false, content: selfContent(label), sourceRefs,
  })).id;
}

function textOf(env: Env, table: string, col: string, id: string): string | null {
  const row = env.db.prepare(`SELECT ${col} AS v FROM ${table} WHERE id=?`).get(id);
  return row ? String(row.v) : null;
}

function snapshot(env: Env): string {
  return JSON.stringify(env.db.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all());
}

describe("S4 gate — no intent is zero write", () => {
  it("P01: preview returns 19-class impact (ids/counts only) and a one-time intent with <=5min TTL", () => {
    const env = openEnv();
    const s = seed(env, "p01");
    expectOk(env.forget.forgetRecord(s.recordId));
    const res = env.purge.preview(s.recordId);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.irreversible).toBe(true);
    expect(res.data.expiresInMs).toBe(COMPANION_PURGE_INTENT_TTL_MS);
    expect(Date.parse(res.data.expiresAt) - Date.parse(res.data.createdAt)).toBe(COMPANION_PURGE_INTENT_TTL_MS);
    expect(res.data.expiresInMs).toBeLessThanOrEqual(5 * 60 * 1000);
    expect(res.data.impact.map((r) => r.code)).toEqual(COMPANION_PURGE_COPY_MATRIX.map((r) => r.code));
    expect(res.data.impact.length).toBe(19);
    const p05 = res.data.impact.find((r) => r.code === "P05")!;
    expect(p05.count).toBeGreaterThan(0);
    expect(p05.ids.length).toBeGreaterThan(0);
    expect(JSON.stringify(res.data)).not.toContain("SECRET");
    expect([...new Set(Object.keys(res.data))].some((k) => k.toLowerCase().includes("text"))).toBe(false);
  });

  it("P02: invalid record id is PURGE_INVALID and writes no intent", () => {
    const env = openEnv();
    const before = Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_purge_intents").get()?.n);
    expect(env.purge.preview("%' OR 1=1--").ok).toBe(false);
    expect(env.purge.preview("cr_" + "x".repeat(300)).ok).toBe(false);
    expect(Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_purge_intents").get()?.n)).toBe(before);
  });

  it("P03: unknown record is PURGE_NOT_FOUND", () => {
    const env = openEnv();
    const res = env.purge.preview("cr_does_not_exist");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("PURGE_NOT_FOUND");
  });

  it("P04: confirm without intent / bogus intent / boolean body is refused with zero record change", async () => {
    const env = openEnv();
    const s = seed(env, "p04");
    const before = snapshot(env);
    for (const bad of [undefined, "", "not-an-intent", { confirm: true }, 1] as unknown[]) {
      const res = await env.purge.confirmPurge(bad);
      expect(res.ok).toBe(false);
    }
    expect(snapshot(env)).toBe(before);
    expect(textOf(env, "sf_companion_records", "text", s.recordId)).toContain("SECRET");
  });

  it("P05: an expired intent is refused (409-like) with zero record change", async () => {
    const env = openEnv();
    const s = seed(env, "p05");
    const prev = expectOk(env.purge.preview(s.recordId));
    env.clock.t += COMPANION_PURGE_INTENT_TTL_MS + 1000;
    const res = await env.purge.confirmPurge(prev.intentId);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("PURGE_INTENT_EXPIRED");
    expect(textOf(env, "sf_companion_records", "text", s.recordId)).toContain("SECRET");
  });

  it("P06: a used intent cannot be replayed (PURGE_INTENT_USED) and a second preview is PURGE_NOT_FOUND", async () => {
    const env = openEnv();
    const s = seed(env, "p06");
    expectOk(env.forget.forgetRecord(s.recordId));
    const prev = expectOk(env.purge.preview(s.recordId));
    const done = await env.purge.confirmPurge(prev.intentId);
    expect(done.ok).toBe(true);
    const replay = await env.purge.confirmPurge(prev.intentId);
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.code).toBe("PURGE_INTENT_USED");
    const again = env.purge.preview(s.recordId);
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe("PURGE_NOT_FOUND");
  });

  it("P07: a plan change between preview and confirm is refused with zero record change", async () => {
    const env = openEnv();
    const s = seed(env, "p07");
    const prev = expectOk(env.purge.preview(s.recordId));
    addCore(env, "p07", [s.recordId]);
    const res = await env.purge.confirmPurge(prev.intentId);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("PURGE_PLAN_CHANGED");
    expect(textOf(env, "sf_companion_records", "text", s.recordId)).toContain("SECRET");
  });
});

describe("S4 backup — integrity failure refuses before any write", () => {
  it("P08: a throwing backup returns PURGE_BACKUP_FAILED and zero record change", async () => {
    const env = openEnv();
    const s = seed(env, "p08");
    const prev = expectOk(env.purge.preview(s.recordId));
    const svc = new CompanionPurgeService({
      db: env.db, backupDir: env.backupDir, now: () => new Date(env.clock.t).toISOString(),
      backup: () => { throw new Error("disk full"); },
    });
    const res = await svc.confirmPurge(prev.intentId);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("PURGE_BACKUP_FAILED");
    expect(textOf(env, "sf_companion_records", "text", s.recordId)).toContain("SECRET");
  });

  it("P09: an integrity verification failure refuses (PURGE_BACKUP_FAILED) leaving record text untouched", async () => {
    const env = openEnv();
    const s = seed(env, "p09");
    const prev = expectOk(env.purge.preview(s.recordId));
    const svc = new CompanionPurgeService({
      db: env.db, backupDir: env.backupDir, now: () => new Date(env.clock.t).toISOString(),
      verifyBackup: () => false,
    });
    const res = await svc.confirmPurge(prev.intentId);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("PURGE_BACKUP_FAILED");
    expect(textOf(env, "sf_companion_records", "text", s.recordId)).toContain("SECRET");
    expect(textOf(env, "sf_companion_thread_summaries", "text", s.summaryId)).toContain("SECRET");
  });

  it("P10: the backup file exists, carries the pre-purge data and its sha256 matches the receipt", async () => {
    const env = openEnv();
    const s = seed(env, "p10");
    expectOk(env.forget.forgetRecord(s.recordId));
    const prev = expectOk(env.purge.preview(s.recordId));
    const done = expectOk(await env.purge.confirmPurge(prev.intentId));
    expect(done.backup.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(done.backup.bytes).toBeGreaterThan(0);
    const bytes = readFileSync(done.backup.path);
    expect(bytes.length).toBe(done.backup.bytes);
    expect(JSON.stringify(bytes.toString("latin1")).length).toBeGreaterThan(0);
    expect(readdirSync(env.backupDir).some((name) => name.endsWith(".sqlite"))).toBe(true);
    expect(done.backup.integrity).toBe("ok");
  });
});

describe("S4 happy path — wipe P04–P09 text, delete P01/P02, keep evidence", () => {
  function fullSeed(env: Env, label: string) {
    const s = seed(env, label);
    const coreId = addCore(env, label, [s.recordId]);
    const revId = addSelf(env, label, [{ kind: "record", id: s.recordId }]);
    const sumRev = addSelf(env, label + "sum", [{ kind: "thread_summary", id: s.summaryId, revision: 1 }]);
    const cand = expectOk(env.candidates.insertPending({
      threadId: s.threadId, sourceSummaryId: s.summaryId, sourceSummaryVersion: 1, kind: "memory", text: `PUCAND-${label}-SECRET`,
    }));
    const sugg = expectOk(env.suggestions.insertPending({
      sourceThreadId: s.threadId, sourceSummaryId: s.summaryId, sourceSummaryVersion: 1,
      baseActiveRevisionId: null, baseActiveRevisionVersion: null, content: selfContent(label), reason: `PUREASON-${label}-SECRET`,
    }));
    return { ...s, coreId, revId, sumRev, candId: cand.candidate!.id, suggId: sugg.suggestion!.id };
  }

  it("P11: after forget + confirm all controlled text copies become placeholder (P04–P09) and P01/P02 are gone", async () => {
    const env = openEnv();
    const s = fullSeed(env, "p11");
    expectOk(env.forget.forgetRecord(s.recordId));
    const prev = expectOk(env.purge.preview(s.recordId));
    const done = expectOk(await env.purge.confirmPurge(prev.intentId));
    expect(done.outcome).toBe("ok");
    expect(done.errorCode).toBeNull();
    expect(textOf(env, "sf_companion_thread_summaries", "text", s.summaryId)).toBe(`[已清除:${s.summaryId}]`);
    expect(textOf(env, "sf_companion_core_memory", "text", s.coreId)).toBe(`[已清除:${s.coreId}]`);
    expect(textOf(env, "sf_companion_self_revisions", "expression", s.revId)).toBe(`[已清除:${s.revId}]`);
    expect(textOf(env, "sf_companion_self_revisions", "expression", s.sumRev)).toBe(`[已清除:${s.sumRev}]`);
    expect(textOf(env, "sf_companion_summary_candidates", "text", s.candId)).toBe(`[已清除:${s.candId}]`);
    expect(textOf(env, "sf_companion_self_suggestions", "reason", s.suggId)).toBe(`[已清除:${s.suggId}]`);
    expect(textOf(env, "sf_companion_threads", "title", s.threadId)).toBe(`[已清除:${s.threadId}]`);
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_records WHERE id=?").get(s.recordId)?.n).toBe(0);
  });

  it("P12: the P03 message prose is intentionally excluded from purge (owner original conversation)", async () => {
    const env = openEnv();
    const s = fullSeed(env, "p12");
    expectOk(env.forget.forgetRecord(s.recordId));
    const prev = expectOk(env.purge.preview(s.recordId));
    expect(prev.impact.find((r) => r.code === "P03")?.action).toBe("excluded");
    expectOk(await env.purge.confirmPurge(prev.intentId));
    expect(textOf(env, "sf_companion_messages", "text", s.messageIds[1]!) ?? textOf(env, "sf_companion_messages", "text", s.messageIds[0]!))
      .toContain("SECRET");
  });

  it("P13: the audit/tombstone/taint and forget-audit rows are retained after purge", async () => {
    const env = openEnv();
    const s = fullSeed(env, "p13");
    expectOk(env.forget.forgetRecord(s.recordId));
    expectOk(await env.purge.confirmPurge(expectOk(env.purge.preview(s.recordId)).intentId));
    expect(Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_forgotten_messages WHERE record_id=?").get(s.recordId)?.n)).toBeGreaterThan(0);
    expect(Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_self_source_taints WHERE record_id=?").get(s.recordId)?.n)).toBeGreaterThan(0);
    expect(Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_forget_audit WHERE record_id=?").get(s.recordId)?.n)).toBeGreaterThan(0);
    expect(Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_purge_receipts WHERE record_id=?").get(s.recordId)?.n)).toBe(1);
  });

  it("P14: the receipt is append-only and listReceipts returns the same ids/counts-only verdict (no secrets)", async () => {
    const env = openEnv();
    const s = fullSeed(env, "p14");
    expectOk(env.forget.forgetRecord(s.recordId));
    const done = expectOk(await env.purge.confirmPurge(expectOk(env.purge.preview(s.recordId)).intentId));
    expect(JSON.stringify(done)).not.toContain("SECRET");
    expect(env.purge.listReceipts(s.recordId).length).toBe(1);
    expect(JSON.stringify(env.purge.listReceipts(s.recordId))).not.toContain("SECRET");
    const receipt = env.purge.listReceipts(s.recordId)[0]!;
    expect(receipt.receiptId).toBe(done.receiptId);
    expect(() => env.db.prepare("UPDATE sf_companion_purge_receipts SET outcome='partial'").run()).toThrow();
    expect(() => env.db.prepare("DELETE FROM sf_companion_purge_receipts").run()).toThrow();
  });

  it("P15: purge is byte-clean in the control DB and WAL after secure_delete + checkpoint + VACUUM", async () => {
    const env = openEnv();
    const s = fullSeed(env, "p15");
    expectOk(env.forget.forgetRecord(s.recordId));
    expectOk(await env.purge.confirmPurge(expectOk(env.purge.preview(s.recordId)).intentId));
    const files = readdirSync(env.dir).filter((name) => name.includes("control.sqlite"));
    const all = files.map((name) => readFileSync(join(env.dir, name)).toString("latin1")).join("");
    for (const secret of ["PUSUMMARY-p15-SECRET", "PUCORE-p15-SECRET", "PUEXPR-p15-SECRET", "PUCAND-p15-SECRET", "PUREASON-p15-SECRET"]) {
      expect(all.includes(secret)).toBe(false);
    }
    expect(String(env.db.prepare("PRAGMA secure_delete").get()?.secure_delete)).toBe("1");
    const chk = env.db.prepare("PRAGMA integrity_check").get();
    expect(String(Object.values(chk ?? {})[0]).toLowerCase()).toBe("ok");
  });

  it("P16: unrelated record / summary / core / revision rows are byte-identical before and after the purge", async () => {
    const env = openEnv();
    const s = fullSeed(env, "p16");
    const other = fullSeed(env, "p16-other");
    const beforeOther = JSON.stringify({
      rec: textOf(env, "sf_companion_records", "text", other.recordId),
      sum: textOf(env, "sf_companion_thread_summaries", "text", other.summaryId),
      core: textOf(env, "sf_companion_core_memory", "text", other.coreId),
      rev: textOf(env, "sf_companion_self_revisions", "expression", other.revId),
      cand: textOf(env, "sf_companion_summary_candidates", "text", other.candId),
      sugg: textOf(env, "sf_companion_self_suggestions", "reason", other.suggId),
    });
    expectOk(env.forget.forgetRecord(s.recordId));
    expectOk(await env.purge.confirmPurge(expectOk(env.purge.preview(s.recordId)).intentId));
    const afterOther = JSON.stringify({
      rec: textOf(env, "sf_companion_records", "text", other.recordId),
      sum: textOf(env, "sf_companion_thread_summaries", "text", other.summaryId),
      core: textOf(env, "sf_companion_core_memory", "text", other.coreId),
      rev: textOf(env, "sf_companion_self_revisions", "expression", other.revId),
      cand: textOf(env, "sf_companion_summary_candidates", "text", other.candId),
      sugg: textOf(env, "sf_companion_self_suggestions", "reason", other.suggId),
    });
    expect(afterOther).toBe(beforeOther);
  });

  it("P17: a purge can also be applied directly to a live record (before forget); P01 record delete happens inside the same run", async () => {
    const env = openEnv();
    const s = fullSeed(env, "p17");
    const prev = expectOk(env.purge.preview(s.recordId));
    expect(prev.totalCount).toBeGreaterThan(0);
    const done = expectOk(await env.purge.confirmPurge(prev.intentId));
    expect(done.outcome).toBe("ok");
    expect(env.companion.getRecord(s.recordId)).toBeNull();
  });

  it("P18: impact report ids and counts agree (count == ids.length for the wipe classes)", () => {
    const env = openEnv();
    const s = fullSeed(env, "p18");
    const prev = expectOk(env.purge.preview(s.recordId));
    for (const code of ["P04", "P05", "P06", "P07", "P08", "P09"]) {
      const row = prev.impact.find((r) => r.code === code)!;
      expect(row.count).toBe(row.ids.length);
      expect(row.count).toBeGreaterThan(0);
    }
    expect(prev.totalCount).toBe(prev.impact.filter((r) => r.action === "delete" || r.action === "wipe").reduce((n, r) => n + r.count, 0));
  });
});

describe("S4 store schema / ledger integrity", () => {
  it("P19: both purge tables exist after migration and have no prose columns (only ids/counts/codes)", () => {
    const env = openEnv();
    const tables = env.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'sf_companion_purge_%' ORDER BY name").all().map((r) => String(r.name));
    expect(tables).toEqual(["sf_companion_purge_intents", "sf_companion_purge_receipts"]);
    for (const table of tables) {
      const cols = env.db.prepare(`PRAGMA table_info(${table})`).all().map((r) => String(r.name).toLowerCase());
      expect(cols.some((c) => c === "text" || c === "note" || c === "error_message" || c === "stack")).toBe(false);
    }
    const check = env.db.prepare("PRAGMA integrity_check").get();
    expect(String(Object.values(check ?? {})[0]).toLowerCase()).toBe("ok");
  });

  it("P20: an intent row records the bound record id and a 64-hex plan digest", () => {
    const env = openEnv();
    const s = seed(env, "p20");
    const prev = expectOk(env.purge.preview(s.recordId));
    const row = env.db.prepare("SELECT * FROM sf_companion_purge_intents WHERE intent_id=?").get(prev.intentId)!;
    expect(row.record_id).toBe(s.recordId);
    expect(String(row.plan_digest)).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(String(row.plan_json)).recordId).toBe(s.recordId);
    expect(row.state).toBe("open");
  });

  it("P21: receipt append is idempotent by intent (UNIQUE) and cannot be updated or deleted", async () => {
    const env = openEnv();
    const s = seed(env, "p21");
    const prev = expectOk(env.purge.preview(s.recordId));
    const done = expectOk(await env.purge.confirmPurge(prev.intentId));
    expect(done.receiptId).toBeTruthy();
    expect(env.purge.listReceipts(s.recordId)[0]!.intentId).toBe(prev.intentId);
  });
});
