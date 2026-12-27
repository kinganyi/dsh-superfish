/**
 * W4 复审欠账清账 · O03 + O04：回执 sessionUid 越权 / 分页游标丢条与撕裂批次。
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import type { DomainResult } from "../src/domain/types.ts";
import { W3InjectionReceiptService } from "../src/app/bots/w3-injection-receipt-service.ts";
import { W3PartnerError } from "../src/app/bots/w3-project-personal-memory-service.ts";
import { SessionNotesService } from "../src/app/sidebar-rail/session-notes-service.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function okData<T>(result: DomainResult<T>, label: string): T {
  if (!result.ok) throw new Error(`${label}: ${result.code} ${result.message}`);
  return result.data;
}

function rig() {
  const dir = mkdtempSync(join(tmpdir(), "sf-w4-o0304-"));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  const engine = new SuperfishEngine(storage);
  cleanups.push(() => {
    try { storage.close(); } catch { /* best effort */ }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best effort */ }
  });
  const a = okData(engine.createBot({ name: "O0304 甲伙伴", promptContent: "负责 O0304 甲" }, "owner"), "bot A");
  const b = okData(engine.createBot({ name: "O0304 乙伙伴", promptContent: "负责 O0304 乙" }, "owner"), "bot B");
  const p1 = okData(engine.createProject({ name: "O0304 项目", key: "w4o0304-p1", type: "code" }, "owner"), "p1");
  const sessionA = okData(engine.upsertSession({ host: "dsh", sessionId: "w4o0304-sa", botId: a.botId, projectId: p1.projectId, title: "甲会话", status: "active" }), "session A");
  const sessionB = okData(engine.upsertSession({ host: "dsh", sessionId: "w4o0304-sb", botId: b.botId, projectId: p1.projectId, title: "乙会话", status: "active" }), "session B");
  const svc = new W3InjectionReceiptService(engine, storage.memoryDb, storage.controlDb);
  return { dir, storage, engine, svc, a, b, p1, sessionA, sessionB };
}

function addAccess(
  storage: SqliteStorage,
  botId: string,
  traceId: string,
  ts: string,
  accessId: string,
  entryId = `mem_${traceId}_${accessId}`,
): void {
  storage.memoryDb.prepare(
    `INSERT INTO mem_access (access_id, entry_id, actor_kind, actor_id, session_uid, action, ts, trace_id, context_json)
     VALUES (?, ?, 'bot', ?, NULL, 'inject', ?, ?, '{}')`,
  ).run(accessId, entryId, botId, ts, traceId);
}

describe("W4 复审欠账 · O03 回执 sessionUid 必须属于该 BOT", () => {
  it("O03: 传入其它 BOT 的 sessionUid → SESSION_NOT_BOUND_TO_BOT 403，不再泄露别家共享便签", async () => {
    const { storage, svc, a, sessionA, sessionB } = rig();
    const notes = new SessionNotesService({ db: storage.controlDb });
    await notes.createNote({ sessionUid: sessionB.sessionUid, title: "O03 乙的共享便签", body: "O03 乙的便签正文绝对不可泄露", shareWithBot: true, syncToLibrary: false });

    let caught: unknown = null;
    try {
      await svc.getReceipt(a.botId, { sessionUid: sessionB.sessionUid });
    } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(W3PartnerError);
    expect((caught as W3PartnerError).code).toBe("SESSION_NOT_BOUND_TO_BOT");
    expect((caught as W3PartnerError).status).toBe(403);

    // 自己的会话仍可正常读取，且文案明确是「该会话的共享便签」而不是「只发给该伙伴」。
    const ok = await svc.getReceipt(a.botId, { sessionUid: sessionA.sessionUid });
    const shared = ok.configured.sources.find((s) => s.key === "shared_notes")!;
    expect(shared.label).toContain("该会话的共享便签");
    expect(shared.detail).toContain("该会话");
  });

  it("O03: 不存在的 sessionUid 同样 403；不带 sessionUid 的整页回执不受影响", async () => {
    const { svc, a } = rig();
    await expect(svc.getReceipt(a.botId, { sessionUid: "no-such-session" })).rejects.toMatchObject({
      code: "SESSION_NOT_BOUND_TO_BOT",
      status: 403,
    });
    const all = await svc.getReceipt(a.botId);
    expect(all.ledger.totalRows).toBe(0);
  });
});

describe("W4 复审欠账 · O04 回执按完整 trace_id 批次分页", () => {
  it("O04: 同毫秒两批 + 单批 14 条（超过 scanLimit 12）→ 逐页遍历无重复无遗漏，批次不撕裂", async () => {
    const { storage, svc, a } = rig();
    const ts = "2026-01-01T00:00:00.000Z";
    for (let i = 20; i < 34; i += 1) addAccess(storage, a.botId, "trace_big", ts, `acc_${String(i).padStart(6, "0")}`);
    addAccess(storage, a.botId, "trace_same_ts", ts, "acc_000001");
    addAccess(storage, a.botId, "trace_same_ts", ts, "acc_000002");
    addAccess(storage, a.botId, "trace_old", "2025-12-31T00:00:00.000Z", "acc_000000");

    const seen: string[] = [];
    const seenBatchIds: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    for (; pages < 10; pages += 1) {
      const receipt = await svc.getReceipt(a.botId, { limit: 1, cursor });
      expect(receipt.ledger.totalBatches).toBe(3);
      expect(receipt.ledger.totalRows).toBe(17);
      for (const batch of receipt.ledger.batches) {
        seenBatchIds.push(batch.traceId);
        expect(batch.entries.length).toBeGreaterThan(0);
        for (const e of batch.entries) seen.push(e.entryId);
      }
      cursor = receipt.ledger.nextCursor;
      if (!cursor) break;
    }
    expect(pages).toBeLessThan(9);
    expect(seenBatchIds).toEqual(["trace_big", "trace_same_ts", "trace_old"]);
    expect(new Set(seenBatchIds).size).toBe(3);
    expect(seen.length).toBe(17);
    expect(new Set(seen).size).toBe(17);
    // 14 条的大批次必须完整返回（修复前 scanLimit=12 只给 12 条）。
    expect(seen.filter((id) => id.startsWith("mem_trace_big_")).length).toBe(14);
    expect(cursor).toBeNull();
  });

  it("O04: 同毫秒两批各 1 条 limit=1 也能翻全，末页 truncated=false 不等于 totalRows>rows", async () => {
    const { storage, svc, a } = rig();
    const ts = "2026-02-02T00:00:00.000Z";
    addAccess(storage, a.botId, "trace_x", ts, "acc_000100");
    addAccess(storage, a.botId, "trace_y", ts, "acc_000050");

    const first = await svc.getReceipt(a.botId, { limit: 1 });
    expect(first.ledger.batches.length).toBe(1);
    expect(first.ledger.truncated).toBe(true);
    expect(first.ledger.nextCursor).toBeTruthy();
    const second = await svc.getReceipt(a.botId, { limit: 1, cursor: first.ledger.nextCursor });
    expect(second.ledger.batches.length).toBe(1);
    expect(second.ledger.batches[0]!.traceId).not.toBe(first.ledger.batches[0]!.traceId);
    expect(second.ledger.truncated).toBe(false);
    expect(second.ledger.nextCursor).toBeNull();
    expect(new Set([first.ledger.batches[0]!.traceId, second.ledger.batches[0]!.traceId]).size).toBe(2);
  });

  it("O04: 旧版纯 ISO 时间游标仍按 ts< 兼容处理，不崩", async () => {
    const { storage, svc, a } = rig();
    addAccess(storage, a.botId, "trace_new", "2026-03-03T00:00:02.000Z", "acc_000300");
    addAccess(storage, a.botId, "trace_mid", "2026-03-03T00:00:01.000Z", "acc_000200");
    addAccess(storage, a.botId, "trace_old", "2026-03-03T00:00:00.000Z", "acc_000100");
    const page = await svc.getReceipt(a.botId, { limit: 10, cursor: "2026-03-03T00:00:01.000Z" });
    expect(page.ledger.batches.map((b) => b.traceId)).toEqual(["trace_old"]);
    expect(page.ledger.nextCursor).toBeNull();
  });

  it("O04: 非法游标 400，不静默当成全量首页", async () => {
    const { svc, a } = rig();
    await expect(svc.getReceipt(a.botId, { cursor: "not-a-cursor" })).rejects.toMatchObject({
      code: "INVALID_RECEIPT_CURSOR",
      status: 400,
    });
  });
});
