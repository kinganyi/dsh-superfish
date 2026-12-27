/**
 * W4 复审欠账清账 · O01 + O02：先写库再抛错的跨库副作用 / 去重偷换原记忆归属。
 *
 * 修复前红证据：同内容长期记忆已存在时 addPersonalMemory 直接成功并把旧条目挂到项目桶
 * （长期列表随即排除它）；其它项目桶同内容时先走 engine.writeMemory（去重又落 sf_audit 行）
 * 再抛 W3_PERSONAL_MEMORY_ALREADY_BUCKETED；同桶重复提交也会平白多一条 sf_audit。
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import type { DomainResult } from "../src/domain/types.ts";
import { W3PartnerError, W3ProjectPersonalMemoryService } from "../src/app/bots/w3-project-personal-memory-service.ts";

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
  const dir = mkdtempSync(join(tmpdir(), "sf-w4-o0102-"));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  const engine = new SuperfishEngine(storage);
  cleanups.push(() => {
    try { storage.close(); } catch { /* best effort */ }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best effort */ }
  });
  const a = okData(engine.createBot({ name: "O0102 伙伴", promptContent: "负责 O0102 验证" }, "owner"), "bot");
  const p1 = okData(engine.createProject({ name: "O0102 项目一", key: "w4o0102-p1", type: "code" }, "owner"), "p1");
  const p2 = okData(engine.createProject({ name: "O0102 项目二", key: "w4o0102-p2", type: "code" }, "owner"), "p2");
  storage.assignProjectRole({ projectKey: p1.key, botId: a.botId, role: "worker", assignedBy: "owner" });
  storage.assignProjectRole({ projectKey: p2.key, botId: a.botId, role: "worker", assignedBy: "owner" });
  const svc = new W3ProjectPersonalMemoryService(engine, storage.memoryDb, storage.controlDb);
  return { dir, storage, engine, svc, a, p1, p2 };
}

function counts(storage: SqliteStorage) {
  const n = (sql: string) => Number(storage.memoryDb.prepare(sql).get()?.n ?? 0);
  const c = (sql: string) => Number(storage.controlDb.prepare(sql).get()?.n ?? 0);
  return {
    entries: n("SELECT COUNT(*) AS n FROM mem_entries"),
    bucketLinks: n("SELECT COUNT(*) AS n FROM sf_bot_project_personal_memory"),
    audits: c("SELECT COUNT(*) AS n FROM sf_audit WHERE action = 'memory.written'"),
    events: c("SELECT COUNT(*) AS n FROM sf_events WHERE type = 'memory.written'"),
  };
}

function expectConflict(error: unknown): W3PartnerError {
  expect(error).toBeInstanceOf(W3PartnerError);
  const err = error as W3PartnerError;
  expect(err.code).toBe("W3_PERSONAL_MEMORY_DEDUP_CONFLICT");
  expect(err.status).toBe(409);
  return err;
}

describe("W4 复审欠账 · O01+O02 个人项目记忆写前预检", () => {
  it("O02: 未分桶的自身长期记忆同内容 → 写前 409，不偷换归属、零新审计/事件", () => {
    const { storage, engine, svc, a, p1 } = rig();
    const own = okData(engine.writeMemory({
      scopeKind: "bot", scopeId: a.botId, kind: "fact",
      title: "O02 同文长期记忆", body: "O02 同一份正文",
      createdByKind: "human", createdById: "human:owner",
    }), "own").entry.entryId;
    const before = counts(storage);

    let caught: unknown = null;
    try {
      svc.addPersonalMemory({ botId: a.botId, projectId: p1.projectId, title: "O02 同文长期记忆", body: "O02 同一份正文" }, "owner");
    } catch (error) { caught = error; }
    expectConflict(caught);

    expect(counts(storage)).toEqual(before);
    expect(storage.memoryDb.prepare("SELECT COUNT(*) AS n FROM sf_bot_project_personal_memory WHERE memory_id = ?").get(own)?.n).toBe(0);
    expect(svc.listBuckets(a.botId).longTerm.map((i) => i.entryId)).toContain(own);
  });

  it("O01/O02: 其它项目个人桶已有同内容 → 写前 409（不是旧 409），零副作用不改原桶", () => {
    const { storage, svc, a, p1, p2 } = rig();
    const first = svc.addPersonalMemory({ botId: a.botId, projectId: p2.projectId, title: "O02 其它桶同文", body: "O02 其它桶正文" }, "owner");
    const before = counts(storage);

    let caught: unknown = null;
    try {
      svc.addPersonalMemory({ botId: a.botId, projectId: p1.projectId, title: "O02 其它桶同文", body: "O02 其它桶正文" }, "owner");
    } catch (error) { caught = error; }
    expectConflict(caught);

    expect(counts(storage)).toEqual(before);
    const link = storage.memoryDb.prepare("SELECT bot_id, project_id FROM sf_bot_project_personal_memory WHERE memory_id = ?").get(first.entryId) as Record<string, unknown>;
    expect(link.project_id).toBe(p2.projectId);
    expect(svc.listBuckets(a.botId).projects.find((p) => p.projectId === p1.projectId)!.personal).toEqual([]);
  });

  it("O02: 当前桶已有同内容 → 幂等返回同一条目，不调 writeMemory、不增审计/事件", () => {
    const { storage, svc, a, p1 } = rig();
    const first = svc.addPersonalMemory({ botId: a.botId, projectId: p1.projectId, title: "O02 幂等同文", body: "O02 幂等正文" }, "owner");
    const before = counts(storage);
    const again = svc.addPersonalMemory({ botId: a.botId, projectId: p1.projectId, title: "O02 幂等同文", body: "O02 幂等正文" }, "owner");
    expect(again.entryId).toBe(first.entryId);
    expect(counts(storage)).toEqual(before);
  });

  it("O02: 预检复用同一脱敏口径——原文含凭据时以脱敏后哈希命中去重，不得改归项目", () => {
    const { engine, svc, a, p1 } = rig();
    const title = "O02 脱敏标题 token=Abcd1234Efgh";
    const body = "password: abc123 与 密码是 hunter2";
    const own = okData(engine.writeMemory({
      scopeKind: "bot", scopeId: a.botId, kind: "fact", title, body,
      createdByKind: "human", createdById: "human:owner",
    }), "own").entry.entryId;
    let caught: unknown = null;
    try {
      svc.addPersonalMemory({ botId: a.botId, projectId: p1.projectId, title, body }, "owner");
    } catch (error) { caught = error; }
    expectConflict(caught);
    expect(svc.listBuckets(a.botId).longTerm.map((i) => i.entryId)).toContain(own);
  });
});
