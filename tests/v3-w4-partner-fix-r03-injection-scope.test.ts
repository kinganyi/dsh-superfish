/**
 * W4 复审欠账清账 · R03 + configuredSources 口径。
 *
 * 修复前红证据：
 *  - 项目个人记忆存 mem_entries(scope_kind='bot')，被 `bot` 桶 whereSql 当成通用自身长期记忆，
 *    在其它项目/无项目/bot-only 的上下文里也注入；
 *  - `configuredSources.self_memory` 把它计进「自身长期记忆」。
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import type { DomainResult } from "../src/domain/types.ts";
import { W3ProjectPersonalMemoryService } from "../src/app/bots/w3-project-personal-memory-service.ts";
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
  const dir = mkdtempSync(join(tmpdir(), "sf-w4-r03-"));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  const engine = new SuperfishEngine(storage);
  cleanups.push(() => {
    try { storage.close(); } catch { /* best effort */ }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best effort */ }
  });
  const a = okData(engine.createBot({ name: "R03 甲伙伴", promptContent: "负责 R03 甲线" }, "owner"), "bot A");
  const b = okData(engine.createBot({ name: "R03 乙伙伴", promptContent: "负责 R03 乙线" }, "owner"), "bot B");
  const p1 = okData(engine.createProject({ name: "R03 项目一", key: "w4r03-p1", type: "code" }, "owner"), "p1");
  const p2 = okData(engine.createProject({ name: "R03 项目二", key: "w4r03-p2", type: "code" }, "owner"), "p2");
  storage.assignProjectRole({ projectKey: p1.key, botId: a.botId, role: "worker", assignedBy: "owner" });
  storage.assignProjectRole({ projectKey: p2.key, botId: a.botId, role: "worker", assignedBy: "owner" });
  storage.assignProjectRole({ projectKey: p1.key, botId: b.botId, role: "worker", assignedBy: "owner" });
  const svc = new W3ProjectPersonalMemoryService(engine, storage.memoryDb, storage.controlDb);
  return { dir, storage, engine, svc, a, b, p1, p2 };
}

describe("W4 复审欠账 · R03 项目个人记忆跨项目串库注入", () => {
  it("R03: 项目个人记忆只在所属项目上下文注入；其它项目/无项目/bot-only/FTS 均不得命中", () => {
    const { engine, svc, a, b, p1, p2 } = rig();
    const personal = svc.addPersonalMemory({
      botId: a.botId,
      projectId: p1.projectId,
      title: "R03 甲在项目一的个人记忆",
      body: "r03uniqueterm 这是只属于项目一的私房内容",
    }, "owner");
    const ownLongTerm = okData(engine.writeMemory({
      scopeKind: "bot", scopeId: a.botId, kind: "fact", title: "R03 通用长期记忆", body: "通用长期正文",
      createdByKind: "human", createdById: "human:owner",
    }), "long-term").entry.entryId;

    const p1b = okData(engine.assembleInjectContext({ botId: a.botId, projectId: p1.projectId, maxMemories: 5, recordAccess: false }), "p1");
    expect(p1b.injectedMemoryIds).toContain(personal.entryId);
    expect(p1b.injectedMemoryIds).toContain(ownLongTerm);
    const p1ByKey = okData(engine.assembleInjectContext({ botId: a.botId, projectId: p1.key, maxMemories: 5, recordAccess: false }), "p1 by key");
    expect(p1ByKey.injectedMemoryIds).toContain(personal.entryId);

    const p2b = okData(engine.assembleInjectContext({ botId: a.botId, projectId: p2.projectId, maxMemories: 5, recordAccess: false }), "p2");
    expect(p2b.injectedMemoryIds).not.toContain(personal.entryId);
    expect(p2b.injectedMemoryIds).toContain(ownLongTerm);

    const noProject = okData(engine.assembleInjectContext({ botId: a.botId, maxMemories: 5, recordAccess: false }), "no-project");
    expect(noProject.injectedMemoryIds).not.toContain(personal.entryId);

    const botOnly = okData(engine.assembleInjectContext({ botId: a.botId, projectId: p1.projectId, mode: "bot-only", maxMemories: 5, recordAccess: false }), "bot-only");
    expect(botOnly.injectedMemoryIds).not.toContain(personal.entryId);

    // FTS 关键词搜索命中也不得越界放行（项目二 / 无项目），项目一可以正常命中。
    const p2q = okData(engine.assembleInjectContext({ botId: a.botId, projectId: p2.projectId, query: "r03uniqueterm", maxMemories: 5, recordAccess: false }), "p2 query");
    expect(p2q.injectedMemoryIds).not.toContain(personal.entryId);
    const noPq = okData(engine.assembleInjectContext({ botId: a.botId, query: "r03uniqueterm", maxMemories: 5, recordAccess: false }), "no-project query");
    expect(noPq.injectedMemoryIds).not.toContain(personal.entryId);
    const p1q = okData(engine.assembleInjectContext({ botId: a.botId, projectId: p1.projectId, query: "r03uniqueterm", maxMemories: 5, recordAccess: false }), "p1 query");
    expect(p1q.injectedMemoryIds).toContain(personal.entryId);

    // 另一个 BOT 在自己的项目上下文也看不到 A 的个人项目记忆。
    const bP1 = okData(engine.assembleInjectContext({ botId: b.botId, projectId: p1.projectId, maxMemories: 5, recordAccess: false }), "b p1");
    expect(bP1.injectedMemoryIds).not.toContain(personal.entryId);
  });

  it("R03: 个人项目记忆计入 project 桶且带明确标签；ai_visible=0 不注入", () => {
    const { engine, storage, svc, a, p1 } = rig();
    const personal = svc.addPersonalMemory({
      botId: a.botId, projectId: p1.projectId,
      title: "R03 标签可见性记忆", body: "r03labelcheck 正文",
    }, "owner");

    const b = okData(engine.assembleInjectContext({ botId: a.botId, projectId: p1.projectId, maxMemories: 5, recordAccess: false }), "p1");
    expect(b.injectedMemoryIds).toContain(personal.entryId);
    expect(b.dynamicContext).toContain("项目个人记忆");

    svc.setMemoryAiVisible({ botId: a.botId, memoryId: personal.entryId, aiVisible: false }, "owner");
    const after = okData(engine.assembleInjectContext({ botId: a.botId, projectId: p1.projectId, maxMemories: 5, recordAccess: false }), "p1 hidden");
    expect(after.injectedMemoryIds).not.toContain(personal.entryId);

    // status != active 同样不注入。
    svc.setMemoryAiVisible({ botId: a.botId, memoryId: personal.entryId, aiVisible: true }, "owner");
    storage.memoryDb.prepare("UPDATE mem_entries SET status = 'deprecated' WHERE entry_id = ?").run(personal.entryId);
    const inactive = okData(engine.assembleInjectContext({ botId: a.botId, projectId: p1.projectId, maxMemories: 5, recordAccess: false }), "p1 inactive");
    expect(inactive.injectedMemoryIds).not.toContain(personal.entryId);
  });

  it("configuredSources：self_memory 不再把项目个人记忆算进自身长期；新增 project_personal_memory 概览", async () => {
    const { engine, storage, svc, a, p1 } = rig();
    const personal = svc.addPersonalMemory({
      botId: a.botId, projectId: p1.projectId,
      title: "R03 配置口径个人记忆", body: "配置口径个人正文",
    }, "owner");
    okData(engine.writeMemory({
      scopeKind: "bot", scopeId: a.botId, kind: "fact", title: "R03 配置口径长期记忆", body: "长期正文",
      createdByKind: "human", createdById: "human:owner",
    }), "long-term");

    const receipt = await new W3InjectionReceiptService(engine, storage.memoryDb, storage.controlDb).getReceipt(a.botId);
    const self = receipt.configured.sources.find((s) => s.key === "self_memory")!;
    expect(self.count).toBe(1);
    expect(self.items).toEqual(["R03 配置口径长期记忆"]);
    expect(self.items).not.toContain("R03 配置口径个人记忆");

    const ppm = receipt.configured.sources.find((s) => s.key === "project_personal_memory");
    expect(ppm).toBeTruthy();
    expect(ppm!.count).toBe(1);
    expect(ppm!.label).toContain("项目个人记忆");
    expect(JSON.stringify(ppm)).toContain("项目一");
    expect(JSON.stringify(ppm)).not.toContain("R03 配置口径个人记忆");
    void personal;
  });
});
