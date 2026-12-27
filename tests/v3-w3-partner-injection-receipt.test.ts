import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import type { DomainResult } from "../src/domain/types.ts";
import { W3InjectionReceiptService } from "../src/app/bots/w3-injection-receipt-service.ts";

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
  const dir = mkdtempSync(join(tmpdir(), "sf-w3-partner-ir-"));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  const engine = new SuperfishEngine(storage);
  cleanups.push(() => {
    try { storage.close(); } catch { /* best effort */ }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best effort */ }
  });
  const bot = okData(engine.createBot({ name: "回执伙伴", promptContent: "负责回执验证" }, "owner"), "bot");
  const project = okData(engine.createProject({ name: "回执项目", key: "w3ir-p1", type: "code" }, "owner"), "project");
  const session = okData(engine.upsertSession({ host: "dsh", sessionId: "host-ir-1", botId: bot.botId, projectId: project.projectId, title: "回执会话", status: "active" }), "session");
  const svc = new W3InjectionReceiptService(engine, storage.memoryDb, storage.controlDb);
  return { dir, storage, engine, bot, project, session, svc };
}

describe("W3 伙伴页 · 「本轮实际注入回执」分层不造假", () => {
  it("没有注入时 ledger.totalRows=0 如实空，configured 仍可读且明确标 current_configured_sources（非上一轮快照）", async () => {
    const { svc, bot } = rig();
    const receipt = await svc.getReceipt(bot.botId);
    expect(receipt.ledger.totalRows).toBe(0);
    expect(receipt.ledger.batches).toEqual([]);
    expect(receipt.configured.basis).toBe("current_configured_sources");
    expect(receipt.configured.label).toBe("当前生效注入配置（实时读取，非上一轮实测快照）");
    expect(receipt.configured.note).toContain("不是上一轮实际注入");
    expect(receipt.ledger.note).toContain("mem_access");
  });

  it("assembleInjectContext 真实写 mem_access(action='inject') 后：ledger 有 batch，含时间/会话/记忆条目；按会话可筛", async () => {
    const { svc, engine, bot, project, session } = rig();
    okData(engine.writeMemory({ scopeKind: "bot", scopeId: bot.botId, kind: "fact", title: "回执自身记忆", body: "回执正文", createdByKind: "human", createdById: "human:owner" }), "mem");
    okData(engine.writeMemory({ scopeKind: "project", scopeId: project.projectId, kind: "lesson", title: "回执项目记忆", body: "项目正文", createdByKind: "human", createdById: "human:owner" }), "project mem");
    const bundle = okData(engine.assembleInjectContext({ botId: bot.botId, projectId: project.projectId, sessionUid: session.sessionUid, maxMemories: 5 }), "assemble");
    expect(bundle.injectedMemoryIds.length).toBeGreaterThan(0);
    const receipt = await svc.getReceipt(bot.botId);
    expect(receipt.ledger.totalRows).toBe(bundle.injectedMemoryIds.length);
    expect(receipt.ledger.totalBatches).toBe(1);
    const batch = receipt.ledger.batches[0]!;
    expect(batch.sessionUid).toBe(session.sessionUid);
    expect(batch.entries.map((e) => e.entryId).sort()).toEqual([...bundle.injectedMemoryIds].sort());
    expect(batch.entries.map((e) => e.title)).toContain("回执自身记忆");
    expect(typeof batch.ts).toBe("string");
    expect(batch.traceId.length).toBeGreaterThan(0);
    const bySession = await svc.getReceipt(bot.botId, { sessionUid: session.sessionUid });
    expect(bySession.ledger.totalRows).toBe(receipt.ledger.totalRows);
    const session2 = okData(engine.upsertSession({ host: "dsh", sessionId: "host-ir-2", botId: bot.botId, projectId: project.projectId, title: "回执会话二", status: "active" }), "session2");
    const otherSession = await svc.getReceipt(bot.botId, { sessionUid: session2.sessionUid });
    expect(otherSession.ledger.totalRows).toBe(0);
    // W4 O03 收紧：不属于该 BOT 的 sessionUid 不再返回空回执，而是 403 拒绝。
    await expect(svc.getReceipt(bot.botId, { sessionUid: "no-such-session" })).rejects.toMatchObject({
      code: "SESSION_NOT_BOUND_TO_BOT",
      status: 403,
    });
  });

  it("configured 分块：自身记忆条数与预览、bio/人设来源、挂载职能、共享便签来源都存在", async () => {
    const { svc, bot } = rig();
    const receipt = await svc.getReceipt(bot.botId);
    const keys = receipt.configured.sources.map((s) => s.key);
    expect(keys).toEqual(expect.arrayContaining(["self_memory", "persona", "functions", "shared_notes"]));
    const self = receipt.configured.sources.find((s) => s.key === "self_memory")!;
    expect(self.label).toContain("自身长期记忆");
    expect(self.detail).toContain("可注入");
    const persona = receipt.configured.sources.find((s) => s.key === "persona")!;
    expect(persona.label).toContain("人设");
    const functions = receipt.configured.sources.find((s) => s.key === "functions")!;
    expect(functions.label).toContain("挂载职能");
    expect(functions.detail).toContain("等级");
    expect(functions.detail).toContain("修订");
    expect(receipt.configured.notes.some((n) => n.includes("sharedMemoryInjection"))).toBe(true);
    expect(receipt.sessions.some((s) => s.sessionUid && s.title === "回执会话")).toBe(true);
  });

  it("未知 BOT 抛 W3PartnerError；limit 限制 batches 并给 nextCursor", async () => {
    const { svc, engine, bot } = rig();
    await expect(svc.getReceipt("no-such-bot")).rejects.toThrow();
    okData(engine.writeMemory({ scopeKind: "bot", scopeId: bot.botId, kind: "fact", title: "多条", body: "正文", createdByKind: "human", createdById: "human:owner" }), "m");
    for (let i = 0; i < 3; i += 1) {
      engine.assembleInjectContext({ botId: bot.botId, maxMemories: 1 });
    }
    const receipt = await svc.getReceipt(bot.botId, { limit: 1 });
    expect(receipt.ledger.batches.length).toBe(1);
    expect(receipt.ledger.truncated).toBe(true);
    expect(receipt.ledger.nextCursor).toBeTruthy();
  });
});
