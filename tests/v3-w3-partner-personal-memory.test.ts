import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import type { DomainResult } from "../src/domain/types.ts";
import {
  W3ProjectPersonalMemoryService,
  W3PartnerError,
} from "../src/app/bots/w3-project-personal-memory-service.ts";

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
  const dir = mkdtempSync(join(tmpdir(), "sf-w3-partner-pm-"));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  const engine = new SuperfishEngine(storage);
  cleanups.push(() => {
    try { storage.close(); } catch { /* best effort */ }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best effort */ }
  });
  const a = okData(engine.createBot({ name: "甲伙伴", promptContent: "负责甲线工作" }, "owner"), "bot A");
  const b = okData(engine.createBot({ name: "乙伙伴", promptContent: "负责乙线工作" }, "owner"), "bot B");
  const p1 = okData(engine.createProject({ name: "项目一", key: "w3pm-p1", type: "code" }, "owner"), "p1");
  const p2 = okData(engine.createProject({ name: "项目二", key: "w3pm-p2", type: "code" }, "owner"), "p2");
  storage.assignProjectRole({ projectKey: p1.key, botId: a.botId, role: "worker", assignedBy: "owner" });
  storage.assignProjectRole({ projectKey: p2.key, botId: a.botId, role: "worker", assignedBy: "owner" });
  storage.assignProjectRole({ projectKey: p1.key, botId: b.botId, role: "worker", assignedBy: "owner" });
  const svc = new W3ProjectPersonalMemoryService(engine, storage.memoryDb, storage.controlDb);
  return { dir, storage, engine, svc, a, b, p1, p2 };
}

describe("W3 伙伴页 · 第 ③ 类「TA 在该项目中的个人项目记忆」真实存储", () => {
  it("addPersonalMemory 走 engine.writeMemory 真实建 mem_entries（scopeKind=bot/scopeId=botId）+ 0011 归属表，同一事务", () => {
    const { storage, engine, svc, a, p1, p2 } = rig();
    okData(engine.writeMemory({
      scopeKind: "project", scopeId: p1.projectId, kind: "lesson", title: "项目一共享记忆", body: "共享正文",
      createdByKind: "human", createdById: "human:owner",
    }), "shared p1");
    const item = svc.addPersonalMemory({ botId: a.botId, projectId: p1.projectId, title: "甲在项目一的个人记忆", body: "个人正文", tags: ["草稿"] }, "owner");
    expect(item.entryId).toMatch(/^mem_/);
    const row = storage.memoryDb.prepare("SELECT scope_kind, scope_id, status, title, body, ai_visible, tags_json FROM mem_entries WHERE entry_id = ?").get(item.entryId) as Record<string, unknown>;
    expect(row).toMatchObject({ scope_kind: "bot", scope_id: a.botId, status: "active", title: "甲在项目一的个人记忆", body: "个人正文", ai_visible: 1 });
    expect(JSON.parse(String(row.tags_json))).toEqual(["草稿"]);
    const link = storage.memoryDb.prepare("SELECT bot_id, project_id, memory_id FROM sf_bot_project_personal_memory WHERE memory_id = ?").get(item.entryId) as Record<string, unknown>;
    expect(link).toMatchObject({ bot_id: a.botId, project_id: p1.projectId, memory_id: item.entryId });

    const buckets = svc.listBuckets(a.botId);
    const p1Bucket = buckets.projects.find((p) => p.projectId === p1.projectId)!;
    expect(p1Bucket.personal.map((i) => i.entryId)).toContain(item.entryId);
    expect(p1Bucket.shared.map((i) => i.title)).toEqual(["项目一共享记忆"]);
    expect(buckets.longTerm.map((i) => i.entryId)).not.toContain(item.entryId);
    expect(buckets.projects.find((p) => p.projectId === p2.projectId)!.personal).toEqual([]);
  });

  it("隔离性铁案：只在 A 的 P1 桶出现，不出现在 B 的同项目桶，也不出现在 A 的另一项目桶", () => {
    const { svc, engine, a, b, p1, p2 } = rig();
    okData(engine.writeMemory({
      scopeKind: "project", scopeId: p1.projectId, kind: "lesson", title: "P1 共享", body: "P1 共享正文",
      createdByKind: "human", createdById: "human:owner",
    }), "P1 shared");
    const item = svc.addPersonalMemory({ botId: a.botId, projectId: p1.projectId, title: "只属于 A 在 P1 的个人记忆", body: "隔离正文" }, "owner");

    const aBuckets = svc.listBuckets(a.botId);
    const bBuckets = svc.listBuckets(b.botId);
    const aP1 = aBuckets.projects.find((p) => p.projectId === p1.projectId)!;
    const aP2 = aBuckets.projects.find((p) => p.projectId === p2.projectId)!;
    const bP1 = bBuckets.projects.find((p) => p.projectId === p1.projectId)!;
    expect(aP1.personal.map((i) => i.entryId)).toEqual([item.entryId]);
    expect(aP1.shared.every((i) => i.entryId !== item.entryId)).toBe(true);
    expect(aP2.personal).toEqual([]);
    expect(bP1.personal).toEqual([]);
    expect(JSON.stringify(bBuckets)).not.toContain("只属于 A 在 P1 的个人记忆");
    expect(JSON.stringify(aP2)).not.toContain("只属于 A 在 P1 的个人记忆");
    expect(bBuckets.longTerm.every((i) => i.entryId !== item.entryId)).toBe(true);
    expect(aBuckets.longTerm.every((i) => i.entryId !== item.entryId)).toBe(true);
  });

  it("计数对账：totalCount = 自身长期 + 项目共享 + 项目个人，且与三类桶实际条目一致", () => {
    const { svc, engine, storage, a } = rig();
    okData(engine.writeMemory({ scopeKind: "bot", scopeId: a.botId, kind: "preference", title: "自身偏好", body: "正文", createdByKind: "human", createdById: "human:owner" }), "own");
    okData(engine.writeMemory({ scopeKind: "project", scopeId: "p-not-member", kind: "fact", title: "别的项目记忆", body: "不该出现", createdByKind: "human", createdById: "human:owner" }), "other");
    const buckets = svc.listBuckets(a.botId);
    expect(buckets.longTermCount).toBe(buckets.longTerm.length);
    expect(buckets.totalCount).toBe(
      buckets.longTermCount + buckets.projects.reduce((n, p) => n + p.sharedCount + p.personalCount, 0),
    );
    expect(JSON.stringify(buckets)).not.toContain("别的项目记忆");
    const counts = svc.listMemoryCounts().find((c) => c.botId === a.botId)!;
    expect(counts.totalCount).toBe(buckets.totalCount);
    const sum = buckets.longTerm.length + buckets.projects.flatMap((p) => [...p.shared, ...p.personal]).length;
    expect(sum).toBe(buckets.totalCount);
    expect(storage.memoryDb.prepare("SELECT COUNT(*) AS n FROM mem_entries WHERE status = 'active'").get()?.n).toBeGreaterThan(0);
  });

  it("AI 可见性走 engine.setMemoryAiVisible 正式接口；remove 只解除桶归属不删记忆", () => {
    const { svc, engine, storage, a, p1 } = rig();
    const item = svc.addPersonalMemory({ botId: a.botId, projectId: p1.projectId, title: "可见性记忆", body: "正文" }, "owner");
    const off = svc.setMemoryAiVisible({ botId: a.botId, memoryId: item.entryId, aiVisible: false }, "owner");
    expect(off.aiVisible).toBe(false);
    expect(okData(engine.getMemoryDetail(item.entryId), "detail").aiVisible).toBe(false);
    expect(svc.listBuckets(a.botId).projects.find((p) => p.projectId === p1.projectId)!.personal[0]!.aiVisible).toBe(false);
    svc.setMemoryAiVisible({ botId: a.botId, memoryId: item.entryId, aiVisible: true }, "owner");
    expect(okData(engine.getMemoryDetail(item.entryId), "detail").aiVisible).toBe(true);

    const removed = svc.removePersonalMemory({ botId: a.botId, projectId: p1.projectId, memoryId: item.entryId });
    expect(removed.removed).toBe(true);
    const after = svc.listBuckets(a.botId);
    expect(after.projects.find((p) => p.projectId === p1.projectId)!.personal).toEqual([]);
    expect(after.longTerm.map((i) => i.entryId)).toContain(item.entryId);
    const row = storage.memoryDb.prepare("SELECT status FROM mem_entries WHERE entry_id = ?").get(item.entryId) as Record<string, unknown>;
    expect(row.status).toBe("active");
    expect(storage.memoryDb.prepare("SELECT COUNT(*) AS n FROM sf_bot_project_personal_memory WHERE memory_id = ?").get(item.entryId)?.n).toBe(0);
  });

  it("未参与项目不能新增个人记忆；非 bot 归属记忆不能切 AI 可见性；空标题拒绝", () => {
    const { svc, engine, a, b, p1, p2 } = rig();
    expect(() => svc.addPersonalMemory({ botId: a.botId, projectId: p2.projectId, title: "x", body: "y" }, "owner")).not.toThrow();
    // b 不参与 p2
    try {
      svc.addPersonalMemory({ botId: b.botId, projectId: p2.projectId, title: "未参与", body: "正文" }, "owner");
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(W3PartnerError);
      expect((error as W3PartnerError).code).toBe("W3_PROJECT_NOT_PARTICIPATED");
    }
    expect(() => svc.addPersonalMemory({ botId: a.botId, projectId: p1.projectId, title: "  ", body: "正文" }, "owner")).toThrow(/请填写记忆标题/);
    const sharedWritten = okData(engine.writeMemory({ scopeKind: "project", scopeId: p1.projectId, kind: "fact", title: "共享", body: "正文", createdByKind: "human", createdById: "human:owner" }), "shared");
    expect(() => svc.setMemoryAiVisible({ botId: a.botId, memoryId: sharedWritten.entry.entryId, aiVisible: false }, "owner")).toThrow(/只能切换/);
  });

  it("两跳出处：getMemoryProvenance 返回 root 与 hop 结构", () => {
    const { svc, a, p1 } = rig();
    const item = svc.addPersonalMemory({ botId: a.botId, projectId: p1.projectId, title: "出处记忆", body: "正文" }, "owner");
    const graph = svc.getMemoryProvenance(item.entryId);
    expect(graph.entryId).toBe(item.entryId);
    expect(graph.root.id).toBe(item.entryId);
    expect(Array.isArray(graph.hop1)).toBe(true);
    expect(Array.isArray(graph.hop2)).toBe(true);
  });
});
