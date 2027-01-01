// @vitest-environment node
/**
 * m6x p1-library: backend contract for proposing, accepting and ignoring project materials.
 * All fixtures are isolated under the OS temp directory; no formal profile/database is touched.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LibraryError, LibraryService, type LibraryErrorCode } from "../src/app/library-service.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { LibraryStore } from "../src/storage/library-store.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

const TS = "2026-12-31T00:00:00.000Z";
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

const codec = {
  supported: () => true,
  seal: async (_scope: string, _id: string, plaintext: string) => `sealed:${Buffer.from(plaintext, "utf8").toString("base64")}`,
  open: async (_scope: string, _id: string, sealed: string) => Buffer.from(sealed.slice(7), "base64").toString("utf8"),
};

function makeWorld() {
  const dir = mkdtempSync(join(tmpdir(), "sf-m6x-lib-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const store = new LibraryStore(storage.controlDb, storage.memoryDb);
  const library = new LibraryService(store, storage, codec);
  const db = storage.controlDb;

  db.prepare(`INSERT INTO sf_projects (project_id, key, name, type, status, created_at, updated_at)
    VALUES (?, ?, ?, 'content', 'active', ?, ?)`).run("proj-1", "p1", "项目一", TS, TS);
  db.prepare(`INSERT INTO sf_projects (project_id, key, name, type, status, created_at, updated_at)
    VALUES (?, ?, ?, 'content', 'active', ?, ?)`).run("proj-2", "p2", "项目二", TS, TS);
  const bot = db.prepare(`INSERT INTO sf_bots (bot_id, name, scope_kind, scope_id, created_at) VALUES (?, ?, 'org', 'org_fixture', ?)`);
  bot.run("bot-1", "伙伴甲", TS);
  bot.run("bot-2", "伙伴乙", TS);
  bot.run("bot-3", "伙伴丙", TS);
  bot.run("bot-4", "伙伴丁", TS);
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
  return { storage, engine, store, library, db };
}

type World = ReturnType<typeof makeWorld>;

async function pendingDoc(w: World, title: string, location: string): Promise<string> {
  const out = await w.library.propose("host-1", { kind: "document", title, location, note: "资料说明" }, false);
  expect(out.status).toBe("pending");
  expect(out.id).toBeTruthy();
  return out.id!;
}

function snapItem(w: World, id: string, projectId = "proj-1") {
  return w.library.snapshot(projectId).items.find(item => item.id === id);
}

function actions(w: World, id: string): string[] {
  return (w.db.prepare("SELECT action FROM sf_library_events WHERE item_id=? ORDER BY rowid").all(id) as { action: string }[])
    .map(row => row.action);
}

function versionRows(w: World, id: string): number {
  const row = w.db.prepare("SELECT COUNT(*) AS n FROM sf_library_versions WHERE item_id=?").get(id) as { n: number };
  return Number(row.n);
}

async function expectFailure(
  promise: Promise<unknown>,
  expected: { code: LibraryErrorCode; status: number; message: string },
): Promise<LibraryError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(LibraryError);
    const failure = error as LibraryError;
    expect(failure.code).toBe(expected.code);
    expect(failure.status).toBe(expected.status);
    expect(failure.message).toContain(expected.message);
    return failure;
  }
  throw new Error("expected LibraryError, but the operation resolved");
}

function expectSyncFailure(
  run: () => unknown,
  expected: { code: LibraryErrorCode; status: number; message: string },
): LibraryError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(LibraryError);
    const failure = error as LibraryError;
    expect(failure.code).toBe(expected.code);
    expect(failure.status).toBe(expected.status);
    expect(failure.message).toContain(expected.message);
    return failure;
  }
  throw new Error("expected LibraryError, but the call returned");
}

describe("m6x library intake service", () => {
  it("首次收录成功：pending→active 只写一次版本与事件；忽略可用", async () => {
    const w = makeWorld();
    const id = await pendingDoc(w, "方案甲", "C:/docs/alpha.md");
    let item = snapItem(w, id)!;
    expect(item.state).toBe("pending");
    expect(item.version).toBe(1);
    expect(item.links.map(link => link.projectId)).toEqual(["proj-1"]);

    const accepted = await w.library.mutate({ action: "accept", projectId: "proj-1", id, version: 1 });
    expect(accepted).toEqual({ saved: true, id, state: "active", idempotent: false });
    item = snapItem(w, id)!;
    expect(item.state).toBe("active");
    expect(item.version).toBe(2);
    expect(actions(w, id)).toEqual(["propose", "accept"]);
    expect(versionRows(w, id)).toBe(2);

    const ignoreId = await pendingDoc(w, "方案乙", "C:/docs/beta.md");
    const ignored = await w.library.mutate({ action: "ignore", projectId: "proj-1", id: ignoreId, version: 1 });
    expect(ignored).toEqual({ saved: true, id: ignoreId, state: "ignored", idempotent: false });
    const ignoredItem = snapItem(w, ignoreId)!;
    expect(ignoredItem.state).toBe("ignored");
    expect(ignoredItem.version).toBe(2);
    expect(actions(w, ignoreId)).toEqual(["propose", "ignore"]);
  });

  it("重复收录/忽略幂等：旧版本重放不追加版本或事件，不改 updatedAt", async () => {
    const w = makeWorld();
    const id = await pendingDoc(w, "幂等资料", "C:/docs/idempotent.md");
    await w.library.mutate({ action: "accept", projectId: "proj-1", id, version: 1 });
    const settled = snapItem(w, id)!;
    const settledEvents = actions(w, id);
    const settledVersions = versionRows(w, id);

    for (const version of [1, settled.version]) {
      const replay = await w.library.mutate({ action: "accept", projectId: "proj-1", id, version });
      expect(replay).toEqual({ saved: true, id, state: "active", idempotent: true });
    }
    const afterReplay = snapItem(w, id)!;
    expect(afterReplay.version).toBe(settled.version);
    expect(afterReplay.updatedAt).toBe(settled.updatedAt);
    expect(afterReplay.state).toBe("active");
    expect(actions(w, id)).toEqual(settledEvents);
    expect(versionRows(w, id)).toBe(settledVersions);

    const ignoreId = await pendingDoc(w, "幂等忽略", "C:/docs/idempotent-ignore.md");
    await w.library.mutate({ action: "ignore", projectId: "proj-1", id: ignoreId, version: 1 });
    const ignoredSettled = snapItem(w, ignoreId)!;
    const replayIgnore = await w.library.mutate({ action: "ignore", projectId: "proj-1", id: ignoreId, version: 1 });
    expect(replayIgnore).toEqual({ saved: true, id: ignoreId, state: "ignored", idempotent: true });
    expect(snapItem(w, ignoreId)).toMatchObject({ state: "ignored", version: ignoredSettled.version, updatedAt: ignoredSettled.updatedAt });
    expect(actions(w, ignoreId)).toEqual(["propose", "ignore"]);
    expect(versionRows(w, ignoreId)).toBe(2);
  });

  it("已处理与版本过期分层：反向操作、已归档、旧版本均不写库", async () => {
    const w = makeWorld();
    const first = await pendingDoc(w, "状态资料一", "C:/docs/state-one.md");
    await expectFailure(w.library.mutate({ action: "accept", projectId: "proj-1", id: first, version: 999 }), {
      code: "LIBRARY_STALE", status: 409, message: "资料已更新，请刷新后重试。",
    });
    expect(snapItem(w, first)).toMatchObject({ state: "pending", version: 1 });
    expect(actions(w, first)).toEqual(["propose"]);
    expect(versionRows(w, first)).toBe(1);

    await w.library.mutate({ action: "accept", projectId: "proj-1", id: first, version: 1 });
    await expectFailure(w.library.mutate({ action: "ignore", projectId: "proj-1", id: first, version: 2 }), {
      code: "LIBRARY_STATE_CONFLICT", status: 409, message: "该资料已收录，不能直接忽略。",
    });
    expect(snapItem(w, first)).toMatchObject({ state: "active", version: 2 });
    expect(actions(w, first)).toEqual(["propose", "accept"]);

    const second = await pendingDoc(w, "状态资料二", "C:/docs/state-two.md");
    await w.library.mutate({ action: "ignore", projectId: "proj-1", id: second, version: 1 });
    await expectFailure(w.library.mutate({ action: "accept", projectId: "proj-1", id: second, version: 2 }), {
      code: "LIBRARY_STATE_CONFLICT", status: 409, message: "该资料已忽略，如需重新收录请先在资料管理中移回待确认。",
    });
    expect(snapItem(w, second)).toMatchObject({ state: "ignored", version: 2 });
    expect(actions(w, second)).toEqual(["propose", "ignore"]);

    const third = await pendingDoc(w, "状态资料三", "C:/docs/state-three.md");
    await w.library.mutate({ action: "accept", projectId: "proj-1", id: third, version: 1 });
    await w.library.mutate({ action: "archive", projectId: "proj-1", id: third, version: 2 });
    for (const action of ["accept", "ignore"] as const) {
      await expectFailure(w.library.mutate({ action, projectId: "proj-1", id: third, version: 3 }), {
        code: "LIBRARY_STATE_CONFLICT", status: 409, message: "该资料已归档，不能直接收录或忽略。",
      });
    }
    expect(snapItem(w, third)).toMatchObject({ state: "archived", version: 3 });
    expect(actions(w, third)).toEqual(["propose", "accept", "archive"]);
  });

  it("缺项目、跨项目权限、失效记录分别报错且不泄露资料字段、不假成功", async () => {
    const w = makeWorld();
    const id = await pendingDoc(w, "方案甲", "C:/docs/alpha.md");
    await expectFailure(w.library.mutate({ action: "accept", id, version: 1 }), {
      code: "LIBRARY_PROJECT_REQUIRED", status: 400, message: "缺少当前项目，请刷新项目资料后重试。",
    });
    await expectFailure(w.library.mutate({ action: "ignore", id, version: 1, projectId: "" }), {
      code: "LIBRARY_PROJECT_REQUIRED", status: 400, message: "缺少当前项目，请刷新项目资料后重试。",
    });
    expect(snapItem(w, id)).toMatchObject({ state: "pending", version: 1 });
    expect(actions(w, id)).toEqual(["propose"]);

    const forbidden = await expectFailure(w.library.mutate({ action: "accept", projectId: "proj-2", id, version: 1 }), {
      code: "LIBRARY_PROJECT_FORBIDDEN", status: 403, message: "这份资料不在当前项目，当前项目无权处理它。",
    });
    expect(forbidden.message).not.toContain("方案甲");
    expect(forbidden.message).not.toContain("C:/docs/alpha.md");
    expect(forbidden.message).not.toContain("资料说明");
    await expectFailure(w.library.mutate({ action: "ignore", projectId: "proj-2", id, version: 1 }), {
      code: "LIBRARY_PROJECT_FORBIDDEN", status: 403, message: "这份资料不在当前项目，当前项目无权处理它。",
    });
    expect(snapItem(w, id)).toMatchObject({ state: "pending", version: 1 });
    expect(snapItem(w, "proj-2")).toBeUndefined();
    expect(actions(w, id)).toEqual(["propose"]);

    await expectFailure(w.library.mutate({ action: "accept", projectId: "proj-404", id, version: 1 }), {
      code: "LIBRARY_INVALID", status: 400, message: "找不到该项目。",
    });
    const missing = await expectFailure(w.library.mutate({ action: "accept", projectId: "proj-1", id: "missing-id", version: 1 }), {
      code: "LIBRARY_NOT_FOUND", status: 404, message: "这份资料已不存在或已被删除，请刷新资料列表。",
    });
    expect(missing.message).not.toContain("资料已更新");
    expect(missing.message).not.toContain("无权操作");

    // 已收录记录仍先校验项目上下文/权限，不能借幂等分支绕过跨项目校验。
    await w.library.mutate({ action: "accept", projectId: "proj-1", id, version: 1 });
    await expectFailure(w.library.mutate({ action: "accept", id, version: 2 }), {
      code: "LIBRARY_PROJECT_REQUIRED", status: 400, message: "缺少当前项目，请刷新项目资料后重试。",
    });
    await expectFailure(w.library.mutate({ action: "accept", projectId: "proj-2", id, version: 2 }), {
      code: "LIBRARY_PROJECT_FORBIDDEN", status: 403, message: "这份资料不在当前项目，当前项目无权处理它。",
    });
    expect(snapItem(w, id)).toMatchObject({ state: "active", version: 2 });
    expect(actions(w, id)).toEqual(["propose", "accept"]);

    // 项目移除后的资料是“已不存在”，不是版本过期或权限不足。
    const acceptsBeforeRemoval = actions(w, id).filter(action => action === "accept").length;
    LibraryStore.detachProject(w.storage.controlDb, "proj-1");
    expect(snapItem(w, id)).toBeUndefined();
    await expectFailure(w.library.mutate({ action: "accept", projectId: "proj-1", id, version: 2 }), {
      code: "LIBRARY_NOT_FOUND", status: 404, message: "这份资料已不存在或已被删除，请刷新资料列表。",
    });
    expect(actions(w, id).filter(action => action === "accept")).toHaveLength(acceptsBeforeRemoval);
  });

  it("来源失效：引用缺失单独报 LIBRARY_SOURCE_INVALID，不与条目不存在/无权限混淆，收录语义保持", async () => {
    const w = makeWorld();
    w.db.prepare("UPDATE sf_projects SET root_path=? WHERE project_id='proj-1'").run("C:/work/proj-1");
    const proposed = await w.library.propose("host-1", { kind: "workspace", title: "项目工作区", location: "C:/work/proj-1" }, false);
    expect(proposed.status).toBe("pending");
    const id = proposed.id!;
    let item = snapItem(w, id)!;
    expect(item.ref).toEqual({ kind: "workspace", id: "cwd:C:/work/proj-1" });
    expect(item.refState).toBe("current");

    w.db.prepare("UPDATE sf_projects SET root_path=NULL WHERE project_id='proj-1'").run();
    item = snapItem(w, id)!;
    expect(item).toMatchObject({ state: "pending", version: 1, refState: "missing" });
    expect(item.currentLocation).toBeUndefined();
    const readFailure = expectSyncFailure(() => w.library.sourceText(id), {
      code: "LIBRARY_SOURCE_INVALID", status: 409, message: "来源已移除，请刷新资料。",
    });
    expect(readFailure.message).not.toContain("无权操作");

    // 沿用现有模型：收录本身成功，active 记录如实呈现 refState=missing，不伪装成 current。
    const accepted = await w.library.mutate({ action: "accept", projectId: "proj-1", id, version: 1 });
    expect(accepted).toEqual({ saved: true, id, state: "active", idempotent: false });
    expect(snapItem(w, id)).toMatchObject({ state: "active", version: 2, refState: "missing" });
    expect(snapItem(w, id)!.currentLocation).toBeUndefined();

    await expectFailure(w.library.mutate({
      action: "save", projectId: "proj-1", id, version: 2,
      input: { kind: "workspace", title: "项目工作区", location: "C:/work/proj-1", ref: { kind: "workspace", id: "cwd:C:/work/proj-1" } },
    }), { code: "LIBRARY_SOURCE_INVALID", status: 409, message: "来源不存在，请刷新或归档该引用。" });
    expect(snapItem(w, id)).toMatchObject({ state: "active", version: 2, refState: "missing" });
    expect(actions(w, id)).toEqual(["propose", "accept"]);
    expect(versionRows(w, id)).toBe(2);
  });

  it("凭据：无 projectId 的收录/忽略保持可用，跨项目拒绝，错误与快照不泄露凭据", async () => {
    const w = makeWorld();
    const base = await w.library.mutate({
      action: "save", projectId: "proj-1", shared: true,
      input: { kind: "credential", title: "部署凭据", account: "ops", location: "ops.example.internal", note: "生产环境用", secret: "fixture-secret-value-123" },
    });
    expect(base.saved).toBe(true);
    // 与在用凭据同身份的新值只能作为冲突候选，不能直接收录成第二条 active 凭据。
    const candidate = await w.library.propose("host-1", {
      kind: "credential", title: "部署凭据", account: "ops", location: "ops.example.internal", note: "生产环境用", secret: "fixture-secret-value-456",
    }, true);
    expect(candidate.status).toBe("pending");
    const candidateId = candidate.id!;
    const candidateItem = snapItem(w, candidateId)!;
    expect(candidateItem).toMatchObject({ kind: "credential", state: "pending", version: 1 });
    expect(candidateItem.conflict).toMatchObject({ id: base.id, version: 1 });
    expect(candidateItem).not.toHaveProperty("sealed");
    expect(candidateItem).not.toHaveProperty("secret");
    const duplicate = await expectFailure(w.library.mutate({ action: "accept", id: candidateId, version: 1 }), {
      code: "LIBRARY_DUPLICATE", status: 409, message: "已有相同位置、账号和环境的资料，请编辑原记录或更换环境。",
    });
    expect(duplicate.message).not.toContain("fixture-secret-value-456");
    expect(snapItem(w, candidateId)).toMatchObject({ state: "pending", version: 1 });
    expect(actions(w, candidateId)).toEqual(["propose"]);
    expect(versionRows(w, candidateId)).toBe(1);

    const rotated = await w.library.mutate({ action: "rotate", id: candidateId, targetId: base.id, version: 1, targetVersion: 1 });
    expect(rotated).toEqual({ saved: true, id: base.id });
    expect(snapItem(w, base.id)).toMatchObject({ state: "active", version: 2 });
    expect(snapItem(w, candidateId)).toBeUndefined();
    expect(actions(w, base.id)).toContain("rotate");
    expect(JSON.stringify(w.library.snapshot("proj-1"))).not.toContain("fixture-secret-value-");

    // 独立新凭据（无同身份 active 冲突）可走 pending→active。
    const proposed = await w.library.propose("host-1", {
      kind: "credential", title: "本地令牌", secret: "fixture-secret-value-456",
    }, true);
    expect(proposed.status).toBe("pending");
    const id = proposed.id!;
    expect(snapItem(w, id)).toMatchObject({ kind: "credential", state: "pending", version: 1 });
    expect(snapItem(w, id)).not.toHaveProperty("sealed");
    expect(snapItem(w, id)).not.toHaveProperty("secret");

    // 凭据是全局资源：不带 projectId 可完成 pending→active。
    const accepted = await w.library.mutate({ action: "accept", id, version: 1 });
    expect(accepted).toEqual({ saved: true, id, state: "active", idempotent: false });
    expect(snapItem(w, id)).toMatchObject({ state: "active", version: 2 });
    const replay = await w.library.mutate({ action: "accept", id, version: 1 });
    expect(replay).toEqual({ saved: true, id, state: "active", idempotent: true });
    expect(actions(w, id)).toEqual(["propose", "accept"]);
    expect(versionRows(w, id)).toBe(2);

    const conflict = await expectFailure(w.library.mutate({ action: "ignore", id, version: 2 }), {
      code: "LIBRARY_STATE_CONFLICT", status: 409, message: "该资料已收录，不能直接忽略。",
    });
    expect(conflict.message).not.toContain("fixture-secret-value-456");
    const forbidden = await expectFailure(w.library.mutate({ action: "ignore", projectId: "proj-2", id, version: 2 }), {
      code: "LIBRARY_PROJECT_FORBIDDEN", status: 403, message: "这份资料不在当前项目，当前项目无权处理它。",
    });
    for (const hidden of ["本地令牌", "fixture-secret-value-456"]) {
      expect(forbidden.message).not.toContain(hidden);
    }
    expect(snapItem(w, id)).toMatchObject({ state: "active", version: 2 });
    expect(actions(w, id)).toEqual(["propose", "accept"]);
    const snapshotJson = JSON.stringify(w.library.snapshot("proj-1"));
    expect(snapshotJson).not.toContain("fixture-secret-value-123");
    expect(snapshotJson).not.toContain("fixture-secret-value-456");
    expect(snapshotJson).not.toContain("sealed:");

    // 凭据忽略路径 + 幂等。
    const next = await w.library.propose("host-1", { kind: "credential", title: "备份令牌", secret: "fixture-secret-value-789" }, true);
    expect(next.status).toBe("pending");
    const ignoredId = next.id!;
    const ignored = await w.library.mutate({ action: "ignore", id: ignoredId, version: 1 });
    expect(ignored).toEqual({ saved: true, id: ignoredId, state: "ignored", idempotent: false });
    expect(await w.library.mutate({ action: "ignore", id: ignoredId, version: 1 }))
      .toEqual({ saved: true, id: ignoredId, state: "ignored", idempotent: true });
    expect(snapItem(w, ignoredId)).toMatchObject({ state: "ignored", version: 2 });
    expect(actions(w, ignoredId)).toEqual(["propose", "ignore"]);

    // 解除引用并删除后的凭据：缺失是 NOT_FOUND，不是状态冲突或版本过期。
    const unlinked = await w.library.mutate({ action: "unlink", projectId: "proj-1", id: ignoredId, version: 2 });
    expect(unlinked).toEqual({ saved: true, id: ignoredId });
    const deleted = await w.library.mutate({ action: "delete", id: ignoredId, version: 3 });
    expect(deleted).toEqual({ saved: true, id: ignoredId });
    expect(snapItem(w, ignoredId)).toBeUndefined();
    await expectFailure(w.library.mutate({ action: "accept", id: ignoredId, version: 3 }), {
      code: "LIBRARY_NOT_FOUND", status: 404, message: "这份资料已不存在或已被删除，请刷新资料列表。",
    });
    expect(actions(w, ignoredId)).not.toContain("accept");
  });

  it("并发：两次收录只产生一次迁移，收录与忽略竞争只允许一个胜出", async () => {
    const w = makeWorld();
    const id = await pendingDoc(w, "并发资料甲", "C:/docs/concurrent-a.md");
    const both = await Promise.allSettled([
      w.library.mutate({ action: "accept", projectId: "proj-1", id, version: 1 }),
      w.library.mutate({ action: "accept", projectId: "proj-1", id, version: 1 }),
    ]);
    expect(both.map(result => result.status)).toEqual(["fulfilled", "fulfilled"]);
    const values = both.map(result => (result as PromiseFulfilledResult<{ saved: boolean; id: string; state: string; idempotent: boolean }>).value);
    expect(values.every(value => value.saved && value.id === id && value.state === "active")).toBe(true);
    expect(values.filter(value => value.idempotent === false)).toHaveLength(1);
    expect(values.filter(value => value.idempotent === true)).toHaveLength(1);
    expect(snapItem(w, id)).toMatchObject({ state: "active", version: 2 });
    expect(actions(w, id)).toEqual(["propose", "accept"]);
    expect(versionRows(w, id)).toBe(2);

    const raceId = await pendingDoc(w, "并发资料乙", "C:/docs/concurrent-b.md");
    const race = await Promise.allSettled([
      w.library.mutate({ action: "accept", projectId: "proj-1", id: raceId, version: 1 }),
      w.library.mutate({ action: "ignore", projectId: "proj-1", id: raceId, version: 1 }),
    ]);
    const fulfilled = race.filter(result => result.status === "fulfilled") as PromiseFulfilledResult<{ saved: boolean; id: string; state: string; idempotent: boolean }>[];
    const rejected = race.filter(result => result.status === "rejected") as PromiseRejectedResult[];
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(LibraryError);
    expect((rejected[0]!.reason as LibraryError).code).toBe("LIBRARY_STATE_CONFLICT");
    expect(fulfilled[0]!.value.idempotent).toBe(false);
    const finalItem = snapItem(w, raceId)!;
    expect(finalItem.version).toBe(2);
    expect(finalItem.state).toBe(fulfilled[0]!.value.state);
    expect(actions(w, raceId)).toEqual(["propose", finalItem.state === "active" ? "accept" : "ignore"]);
    expect(versionRows(w, raceId)).toBe(2);
  });

  it("非法输入与未知操作给出具体错误，不产生写入", async () => {
    const w = makeWorld();
    const id = await pendingDoc(w, "参数资料", "C:/docs/params.md");
    await expectFailure(w.library.mutate(null as never), {
      code: "LIBRARY_INVALID", status: 400, message: "资料操作参数无效，请刷新后重试。",
    });
    await expectFailure(w.library.mutate({ action: "accept", projectId: "proj-1", version: 1 } as never), {
      code: "LIBRARY_INVALID", status: 400, message: "缺少资料标识，请刷新后重试。",
    });
    await expectFailure(w.library.mutate({ action: "accept", id, version: 1, projectId: 7 as never }), {
      code: "LIBRARY_PROJECT_REQUIRED", status: 400, message: "缺少当前项目，请刷新项目资料后重试。",
    });
    await expectFailure(w.library.mutate({ action: "accept", projectId: "proj-1", id, version: "1" as never }), {
      code: "LIBRARY_STALE", status: 409, message: "资料已更新，请刷新后重试。",
    });
    await expectFailure(w.library.mutate({ action: "unknown" as never, projectId: "proj-1", id, version: 1 }), {
      code: "LIBRARY_INVALID", status: 400, message: "未知资料操作。",
    });
    expect(snapItem(w, id)).toMatchObject({ state: "pending", version: 1 });
    expect(actions(w, id)).toEqual(["propose"]);
    expect(versionRows(w, id)).toBe(1);
  });
});
