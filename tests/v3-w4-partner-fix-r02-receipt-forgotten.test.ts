/**
 * W4 复审欠账清账 · R02：永久遗忘后注入回执仍显示标题与 200 字正文摘要。
 */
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
  const dir = mkdtempSync(join(tmpdir(), "sf-w4-r02-"));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  const engine = new SuperfishEngine(storage);
  cleanups.push(() => {
    try { storage.close(); } catch { /* best effort */ }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best effort */ }
  });
  const bot = okData(engine.createBot({ name: "R02 回执伙伴", promptContent: "负责 R02 回执验证" }, "owner"), "bot");
  const svc = new W3InjectionReceiptService(engine, storage.memoryDb, storage.controlDb);
  return { dir, storage, engine, bot, svc };
}

describe("W4 复审欠账 · R02 永久遗忘后的注入回执脱敏", () => {
  it("R02: 同一批次内既有存活又有已遗忘记忆——存活正常显示，已遗忘不留原 title 与正文片段", async () => {
    const { engine, bot, svc } = rig();
    const secret = okData(engine.writeMemory({
      scopeKind: "bot", scopeId: bot.botId, kind: "fact",
      title: "R02 绝密标题甲", body: "R02 绝密正文甲 r02secretalpha 不得泄露",
      createdByKind: "human", createdById: "human:owner",
    }), "secret").entry.entryId;
    const alive = okData(engine.writeMemory({
      scopeKind: "bot", scopeId: bot.botId, kind: "fact",
      title: "R02 存活标题乙", body: "R02 存活正文乙",
      createdByKind: "human", createdById: "human:owner",
    }), "alive").entry.entryId;

    const bundle = okData(engine.assembleInjectContext({ botId: bot.botId, maxMemories: 5 }), "assemble");
    expect(bundle.injectedMemoryIds).toContain(secret);
    expect(bundle.injectedMemoryIds).toContain(alive);

    const forgotten = okData(engine.forgetMemory(secret, "R02 测试永久遗忘", "owner", { actorKind: "human", humanApprovalVerified: true }), "forget");

    const receipt = await svc.getReceipt(bot.botId);
    expect(receipt.ledger.totalRows).toBe(2);
    const entries = receipt.ledger.batches.flatMap((batch) => batch.entries);
    const gone = entries.find((entry) => entry.entryId === secret)!;
    expect(gone.title).toBe("（记忆已遗忘或不可用）");
    expect(gone.excerpt).toBe("");
    expect(gone.kind).toBe("");
    const kept = entries.find((entry) => entry.entryId === alive)!;
    expect(kept.title).toBe("R02 存活标题乙");
    expect(kept.excerpt).toContain("R02 存活正文乙");
    expect(JSON.stringify(receipt)).not.toContain("R02 绝密标题甲");
    expect(JSON.stringify(receipt)).not.toContain("r02secretalpha");
  });

  it("R02: deprecated 态同样不泄露；按 trace_id 分页遍历时同一混合批次仍完整不撕裂", async () => {
    const { engine, storage, bot, svc } = rig();
    const m1 = okData(engine.writeMemory({
      scopeKind: "bot", scopeId: bot.botId, kind: "fact", title: "R02 分页绝密一", body: "r02page secret one",
      createdByKind: "human", createdById: "human:owner",
    }), "m1").entry.entryId;
    const m2 = okData(engine.writeMemory({
      scopeKind: "bot", scopeId: bot.botId, kind: "fact", title: "R02 分页存活二", body: "r02page alive two",
      createdByKind: "human", createdById: "human:owner",
    }), "m2").entry.entryId;
    const m3 = okData(engine.writeMemory({
      scopeKind: "bot", scopeId: bot.botId, kind: "fact", title: "R02 分页已废弃三", body: "r02page deprecated three",
      createdByKind: "human", createdById: "human:owner",
    }), "m3").entry.entryId;

    okData(engine.assembleInjectContext({ botId: bot.botId, maxMemories: 5 }), "assemble 1");
    okData(engine.assembleInjectContext({ botId: bot.botId, maxMemories: 5 }), "assemble 2");
    okData(engine.forgetMemory(m1, "R02 分页遗忘", "owner", { actorKind: "human", humanApprovalVerified: true }), "forget m1");
    storage.memoryDb.prepare("UPDATE mem_entries SET status = 'deprecated' WHERE entry_id = ?").run(m3);

    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page += 1) {
      const receipt = await svc.getReceipt(bot.botId, { limit: 1, cursor });
      for (const batch of receipt.ledger.batches) {
        seen.push(batch.traceId);
        for (const e of batch.entries) {
          if (e.entryId === m1) {
            expect(e.title).toBe("（记忆已遗忘或不可用）");
            expect(e.excerpt).toBe("");
          }
          if (e.entryId === m2) expect(e.title).toBe("R02 分页存活二");
          if (e.entryId === m3) {
            expect(e.title).toBe("（记忆已遗忘或不可用）");
            expect(e.excerpt).toBe("");
          }
        }
      }
      cursor = receipt.ledger.nextCursor;
      if (!cursor) break;
    }
    expect(new Set(seen).size).toBe(2);
    expect(JSON.stringify(seen)).not.toContain("r02page secret");
  });
});
