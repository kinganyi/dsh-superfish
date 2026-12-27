// @vitest-environment node
/**
 * G5a remaining security items: additive reader grants, author-mark preservation and
 * bot-delivery sourceText gating. Regression suite for the remaining review debt.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { LibraryService, LibraryError } from "../src/app/library-service.ts";
import { LibraryStore } from "../src/storage/library-store.ts";

const TS = "2026-12-27T00:00:00.000Z";
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

const codec = {
  supported: () => true,
  seal: async (_s: string, _i: string, p: string) => `sealed:${Buffer.from(p, "utf8").toString("base64")}`,
  open: async (_s: string, _i: string, x: string) => Buffer.from(x.slice(7), "base64").toString("utf8"),
};

function makeWorld() {
  const dir = mkdtempSync(join(tmpdir(), "sf-rem-lib-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const library = new LibraryService(new LibraryStore(storage.controlDb, storage.memoryDb), storage, codec);
  const db = storage.controlDb;

  db.prepare(`INSERT INTO sf_projects (project_id, key, name, type, status, created_at, updated_at)
    VALUES (?, ?, ?, 'content', 'active', ?, ?)`).run("proj-1", "p1", "项目一", TS, TS);
  db.prepare(`INSERT INTO sf_projects (project_id, key, name, type, status, created_at, updated_at)
    VALUES (?, ?, ?, 'content', 'active', ?, ?)`).run("proj-2", "p2", "项目二", TS, TS);
  const bot = db.prepare(`INSERT INTO sf_bots (bot_id, name, scope_kind, scope_id, created_at) VALUES (?, ?, 'org', 'org_fixture', ?)`);
  bot.run("bot-1", "伙伴甲", TS); bot.run("bot-2", "伙伴乙", TS); bot.run("bot-3", "伙伴丙", TS); bot.run("bot-4", "伙伴丁", TS);
  const session = db.prepare(`INSERT INTO sf_sessions (session_uid, host, session_id, bot_id, project_id, stream_id, title, status, opened_at, last_seen_at, host_archived, host_blank)
    VALUES (?, 'dsh', ?, ?, ?, NULL, ?, 'active', ?, ?, 0, 0)`);
  session.run("sess-1", "host-1", "bot-1", "proj-1", "会话一", TS, TS);
  session.run("sess-2", "host-2", "bot-2", "proj-1", "会话二", TS, TS);
  session.run("sess-3", "host-3", "bot-3", "proj-1", "会话三", TS, TS);
  session.run("sess-4", "host-4", "bot-4", "proj-2", "会话四", TS, TS);
  const mem = db.prepare(`INSERT INTO sf_project_memberships (membership_id, project_id, stream_id, bot_id, role, session_uid, preset_id, title, status, assigned_by, created_at, updated_at)
    VALUES (?, ?, NULL, ?, 'worker', ?, 'standard', '', 'active', 'owner', ?, ?)`);
  mem.run("mem-1", "proj-1", "bot-1", "sess-1", TS, TS);
  mem.run("mem-2", "proj-1", "bot-2", "sess-2", TS, TS);
  mem.run("mem-3", "proj-1", "bot-3", "sess-3", TS, TS);
  mem.run("mem-4", "proj-2", "bot-4", "sess-4", TS, TS);
  return { storage, engine, library, db };
}

const member = (sessionUid: string, botId: string, membershipId: string) => ({ sessionUid, botId, membershipId });
const snapItem = (w: ReturnType<typeof makeWorld>, id: string) => w.library.snapshot("proj-1").items.find(i => i.id === id)!;

async function proposeCredential(w: ReturnType<typeof makeWorld>, secret = "initial-secret-value") {
  const out = await w.library.propose("host-1", { kind: "credential", title: "部署凭据", account: "ops", secret, note: "生产环境用" }, true);
  expect(out.status).toBe("saved");
  return snapItem(w, out.id!);
}

it("grantForSessionAdditive 只追加有效成员：保留 author、离线读者和 shared，重复调用幂等", async () => {
  const w = makeWorld();
  const item = await proposeCredential(w);
  expect(item.links[0]!.readers).toEqual([{ sessionUid: "sess-1", botId: "bot-1", membershipId: "mem-1", author: true }]);

  const r = await w.library.grantForSessionAdditive("proj-1", item.id, item.version, member("sess-2", "bot-2", "mem-2"));
  expect(r.saved).toBe(true);
  let after = snapItem(w, item.id);
  expect(after.version).toBe(item.version + 1);
  expect(after.links[0]!.readers).toHaveLength(2);
  expect(after.links[0]!.readers.find(x => x.sessionUid === "sess-1")).toMatchObject({ author: true });
  expect(after.links[0]!.readers.find(x => x.sessionUid === "sess-2")?.author).toBeUndefined();
  expect(after.links[0]!.shared).toBe(false);

  // 离线成员仍留在 readers 中。
  w.db.prepare("UPDATE sf_sessions SET status='closed' WHERE session_uid='sess-1'").run();
  await w.library.grantForSessionAdditive("proj-1", item.id, after.version, member("sess-3", "bot-3", "mem-3"));
  after = snapItem(w, item.id);
  expect(after.links[0]!.readers.map(x => x.sessionUid).sort()).toEqual(["sess-1", "sess-2", "sess-3"]);

  // 重复授权同一成员：无副作用（版本、名单都不变）。
  const v = after.version;
  await w.library.grantForSessionAdditive("proj-1", item.id, v, member("sess-2", "bot-2", "mem-2"));
  const same = snapItem(w, item.id);
  expect(same.version).toBe(v);
  expect(same.links[0]!.readers).toHaveLength(3);

  // 已投影共享的凭据：保持 shared 不变，不把共享状态清成 reader 名单。
  await w.library.mutate({ action: "share", projectId: "proj-1", id: item.id, version: v, shared: true });
  const shared = snapItem(w, item.id);
  expect(shared.links[0]!.shared).toBe(true);
  const beforeReaders = shared.links[0]!.readers.length;
  await w.library.grantForSessionAdditive("proj-1", item.id, shared.version, member("sess-2", "bot-2", "mem-2"));
  const afterShared = snapItem(w, item.id);
  expect(afterShared.links[0]!.shared).toBe(true);
  expect(afterShared.links[0]!.readers.length).toBe(beforeReaders);
  expect(afterShared.version).toBe(shared.version);
});

it("grantForSessionAdditive 拒绝过期版本、非成员和拒绝策略", async () => {
  const w = makeWorld();
  const item = await proposeCredential(w);
  await expect(w.library.grantForSessionAdditive("proj-1", item.id, item.version - 1, member("sess-2", "bot-2", "mem-2")))
    .rejects.toMatchObject({ message: expect.stringContaining("刷新") });
  await expect(w.library.grantForSessionAdditive("proj-1", item.id, item.version, member("sess-4", "bot-4", "mem-4")))
    .rejects.toBeInstanceOf(LibraryError);
  w.storage.createPolicy({ subjectKind: "bot", subjectId: "bot-2", capability: "credential.read",
    scopeKind: "project", scopeId: "proj-1", effect: "deny", grantedBy: "owner", reason: "测试拒绝" });
  await expect(w.library.grantForSessionAdditive("proj-1", item.id, item.version, member("sess-2", "bot-2", "mem-2")))
    .rejects.toBeInstanceOf(LibraryError);
  expect(snapItem(w, item.id).links[0]!.readers).toHaveLength(1);
});

it("经典 grant 只沿用服务端 author 标记，不信客户端；换密后旧作者失权、显式获权的 B 保留", async () => {
  const w = makeWorld();
  const item = await proposeCredential(w);
  const head = item.links[0]!.readers[0]!;
  await w.library.mutate({ action: "grant", projectId: "proj-1", id: item.id, version: item.version,
    readers: [{ sessionUid: head.sessionUid, botId: head.botId, membershipId: head.membershipId },
      { sessionUid: "sess-2", botId: "bot-2", membershipId: "mem-2", author: true } as never] });
  let after = snapItem(w, item.id);
  expect(after.links[0]!.readers.find(x => x.sessionUid === "sess-1")?.author).toBe(true);
  expect(after.links[0]!.readers.find(x => x.sessionUid === "sess-2")?.author).toBeUndefined();
  expect(after.links[0]!.shared).toBe(false);

  const next = await w.library.mutate({ action: "save", id: item.id, version: after.version,
    input: { kind: "credential", title: after.title, note: after.note, account: after.account,
      environment: after.environment, location: after.location, secret: "rotated-secret-value" } });
  expect(next.saved).toBe(true);
  after = snapItem(w, item.id) ?? w.library.snapshot("proj-1").items.find(i => i.id === item.id)!;
  expect(after.links[0]!.readers.some(x => x.sessionUid === "sess-1")).toBe(false);
  expect(after.links[0]!.readers.some(x => x.sessionUid === "sess-2")).toBe(true);
});

it("经典 grant 支持候选轮换后旧作者失权（rotate 走服务端标记过滤）", async () => {
  const w = makeWorld();
  const item = await proposeCredential(w, "old-secret-value");
  await w.library.mutate({ action: "grant", projectId: "proj-1", id: item.id, version: item.version,
    readers: [{ sessionUid: "sess-1", botId: "bot-1", membershipId: "mem-1" },
      { sessionUid: "sess-2", botId: "bot-2", membershipId: "mem-2" }] });
  const afterGrant = snapItem(w, item.id);
  expect(afterGrant.links[0]!.readers.find(x => x.sessionUid === "sess-1")?.author).toBe(true);
  const cand = await w.library.propose("host-2", { kind: "credential", title: "部署凭据", account: "ops", secret: "new-secret-value", note: "生产环境用" }, true);
  expect(cand.status).toBe("pending");
  await w.library.mutate({ action: "rotate", id: cand.id!, targetId: item.id, version: 1, targetVersion: afterGrant.version });
  const after = snapItem(w, item.id);
  expect(after.links[0]!.readers.some(x => x.sessionUid === "sess-1")).toBe(false);
  expect(after.links[0]!.readers.some(x => x.sessionUid === "sess-2")).toBe(true);
});

it("sourceText forBotDelivery 核验目标成员、来源可见与版本，原单参调用保持兼容", async () => {
  const w = makeWorld();
  const made = w.engine.writeMemory({ scopeKind: "project", scopeId: "proj-1", kind: "fact",
    title: "记忆源", body: "正文给伙伴看。", createdByKind: "human", createdById: "owner" });
  expect(made.ok).toBe(true);
  const entryId = made.ok ? made.data.entry.entryId : "";
  const saved = await w.library.mutate({ action: "save", projectId: "proj-1",
    input: { kind: "document", title: "说明", location: "memory://" + entryId, ref: { kind: "memory", id: entryId } } });
  expect(saved.saved).toBe(true);
  const item = snapItem(w, saved.id);

  const good = w.library.sourceText(item.id, { forBotDelivery: true, targetSessionUid: "sess-1" });
  expect(good.text).toContain("正文给伙伴看");
  expect(w.library.sourceText(item.id).text).toContain("正文给伙伴看");

  // 非本项目成员不能取正文。
  expect(() => w.library.sourceText(item.id, { forBotDelivery: true, targetSessionUid: "sess-4" })).toThrow(LibraryError);
  expect(() => w.library.sourceText(item.id, { forBotDelivery: true, targetSessionUid: "nobody" })).toThrow(LibraryError);
  expect(() => w.library.sourceText(item.id, { forBotDelivery: true })).toThrow(LibraryError);

  // 隐藏后：经典本人查看仍可读（兼容），投递必须拒绝。
  w.storage.setMemoryAiVisible(entryId, false);
  expect(w.library.sourceText(item.id).text).toContain("正文给伙伴看");
  expect(() => w.library.sourceText(item.id, { forBotDelivery: true, targetSessionUid: "sess-1" })).toThrow(LibraryError);
  w.storage.setMemoryAiVisible(entryId, true);

  // 来源版本变化后（stamp 不匹配）投递拒绝。
  w.storage.memoryDb.prepare("UPDATE mem_entries SET content_hash = ? WHERE entry_id = ?").run("a".repeat(64), entryId);
  expect(() => w.library.sourceText(item.id, { forBotDelivery: true, targetSessionUid: "sess-1" })).toThrow(LibraryError);

  // 拒绝策略始终优先。
  w.storage.createPolicy({ subjectKind: "bot", subjectId: "bot-1", capability: "library.read",
    scopeKind: "project", scopeId: "proj-1", effect: "deny", grantedBy: "owner", reason: "测试拒绝" });
  expect(() => w.library.sourceText(saved.id, { forBotDelivery: true, targetSessionUid: "sess-1" })).toThrow(LibraryError);
});
