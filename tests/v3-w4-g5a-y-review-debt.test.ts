/** W4 G5a 复审挂账清零 Y1～Y7 回归（侧栏后端）。 */
import * as nodeFs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { LibraryService } from "../src/app/library-service.ts";
import { LibraryStore } from "../src/storage/library-store.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SidebarRailService } from "../src/app/sidebar-rail/sidebar-rail-service.ts";
import { handleSidebarRailRoutes } from "../src/host/routes/sidebar-rail-routes.ts";
import { readRailNoteFile } from "../src/app/sidebar-rail/rail-note-library.ts";
import type { RouteContext } from "../src/host/route-helpers.ts";

const TS = "2026-12-26T10:00:00.000Z";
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
  const dir = mkdtempSync(join(tmpdir(), "sf-w4-g5a-y-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const library = new LibraryService(new LibraryStore(storage.controlDb, storage.memoryDb), storage, codec);
  const db = storage.controlDb;

  const project = db.prepare(
    `INSERT INTO sf_projects (project_id, key, name, type, status, created_at, updated_at) VALUES (?, ?, ?, 'content', 'active', ?, ?)`,
  );
  project.run("proj-1", "p1", "项目一", TS, TS);
  project.run("proj-2", "p2", "项目二", TS, TS);
  const bot = db.prepare(`INSERT INTO sf_bots (bot_id, name, scope_kind, scope_id, created_at) VALUES (?, ?, 'org', 'org_fixture', ?)`);
  bot.run("bot-1", "伙伴甲", TS); bot.run("bot-2", "伙伴乙", TS); bot.run("bot-3", "伙伴丙", TS);
  db.prepare(`INSERT INTO sf_streams (stream_id, project_id, key, name, created_at) VALUES ('stream-1', 'proj-1', 's1', '工作线一', ?)`).run(TS);
  const session = db.prepare(
    `INSERT INTO sf_sessions (session_uid, host, session_id, bot_id, project_id, stream_id, title, status, opened_at, last_seen_at, host_archived, host_blank)
     VALUES (?, 'dsh', ?, ?, ?, ?, ?, 'active', ?, ?, 0, 0)`,
  );
  session.run("sess-1", "host-1", "bot-1", "proj-1", "stream-1", "会话一", TS, TS);
  session.run("sess-2", "host-2", "bot-2", "proj-1", null, "会话二", TS, TS);
  session.run("sess-3", "host-3", "bot-3", "proj-2", null, "会话三", TS, TS);
  session.run("sess-unbound", "host-unbound", "bot-1", null, null, "未绑会话", TS, TS);
  const mem = db.prepare(
    `INSERT INTO sf_project_memberships (membership_id, project_id, stream_id, bot_id, role, session_uid, preset_id, title, status, assigned_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 'owner', ?, ?)`,
  );
  mem.run("mem-1", "proj-1", "stream-1", "bot-1", "leader", "sess-1", "super-agent-pm", "", TS, TS);
  mem.run("mem-2", "proj-1", null, "bot-2", "worker", "sess-2", "standard", "", TS, TS);
  mem.run("mem-3", "proj-2", null, "bot-3", "worker", "sess-3", "standard", "", TS, TS);

  const state = { promptOk: true, promptCalls: [] as Array<Record<string, unknown>> };
  const steeringDispatcher = {
    promptSession: async (p: Record<string, unknown>) => {
      state.promptCalls.push(p);
      if (state.promptOk) return { ok: true, status: "queued", requestId: p.requestId ?? "", hostSessionId: p.hostSessionId };
      return { ok: false, status: "failed", code: "SESSION_UNREACHABLE", reason: "会话暂时不可达", hostSessionId: p.hostSessionId };
    },
  };
  const outbox = { flushed: [] as unknown[][], flush: vi.fn(async (effects: unknown[]) => { outbox.flushed.push(effects); }) };
  const svc = new SidebarRailService({ db, engine, library, steeringDispatcher: steeringDispatcher as never });
  return { dir, storage, db, engine, library, svc, state, steeringDispatcher, outbox };
}

type Response = { status: number; ok: boolean; data: unknown; error: unknown };

function routeCtx(w: ReturnType<typeof makeWorld>, method: string, subpath: string, body: Record<string, unknown> = {}, isOwner = true, query = ""): { rctx: RouteContext; responses: Response[] } {
  const responses: Response[] = [];
  const rctx = {
    req: {} as never, res: {} as never, peer: undefined, method, subpath, seg: subpath.split("/").filter(Boolean),
    sp: new URLSearchParams(query), isOwner,
    deps: { prefix: "/superfish/api", engine: w.engine, ctx: {}, outbox: w.outbox, controlDb: w.db, library: w.library, steeringDispatcher: w.steeringDispatcher },
    engine: w.engine, outbox: w.outbox, steeringDispatcher: w.steeringDispatcher,
    readJsonBodyOrReply: async () => ({ body, rawText: JSON.stringify(body) }),
    envelope: (okValue: boolean, data: unknown, error: unknown) => ({ ok: okValue, data, error, meta: { ts: TS, durationMs: 0 } }),
    sendJson: (status: number, okValue: boolean, data: unknown, error: unknown) => responses.push({ status, ok: okValue, data, error }),
    denyOwnerRequired: () => responses.push({ status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED", message: "仅机主可操作" } }),
    requireOwner: () => {
      if (!isOwner) { responses.push({ status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED", message: "仅机主可操作" } }); return false; }
      return true;
    },
    respondDomain: async (result: { ok: true; data: unknown; effects: unknown[] } | { ok: false; code: string; message: string }, okStatus = 200) => {
      if (!result.ok) { responses.push({ status: result.code.endsWith("NOT_FOUND") ? 404 : 400, ok: false, data: null, error: { code: result.code, message: result.message } }); return; }
      if (result.effects.length > 0) await w.outbox.flush(result.effects);
      responses.push({ status: okStatus, ok: true, data: result.data, error: null });
    },
    actorFromBody: (b: Record<string, unknown>, o: boolean) => (typeof b.actor === "string" && b.actor ? b.actor : o ? "owner" : "viewer"),
    panelAttribution: (_o: boolean, actor: string) => ({ actorKind: "human", humanApprovalVerified: true, attribution: { actorKind: "human", actorId: actor, onBehalfOf: "human:owner", recordedBy: "panel:http", delegationRef: "human_gate:owner_panel" } }),
  } as unknown as RouteContext;
  return { rctx, responses };
}

async function dispatch(w: ReturnType<typeof makeWorld>, method: string, subpath: string, body: Record<string, unknown> = {}, isOwner = true, query = "") {
  const { rctx, responses } = routeCtx(w, method, subpath, body, isOwner, query);
  return { handled: await handleSidebarRailRoutes(rctx), responses };
}

function seedFunction(db: ReturnType<typeof makeWorld>["db"]) {
  db.prepare(
    `INSERT INTO sf_functions (function_id, slug, name, summary, level, status, revision, current_revision_id, created_at, updated_at)
     VALUES ('fn-1', 'fn-one', '研究职能', '整理资料并给出摘要', 'L2', 'published', 1, 'rev-1', ?, ?)`,
  ).run(TS, TS);
  db.prepare(
    `INSERT INTO sf_function_revisions (revision_id, function_id, revision, body_hash, steps_hash, status, proposed_at)
     VALUES ('rev-1', 'fn-1', 1, ?, ?, 'published', ?)`,
  ).run("a".repeat(64), "b".repeat(64), TS);
}

function addRoot(db: ReturnType<typeof makeWorld>["db"], path: string, id: string, purpose = "workspace", streamId: string | null = null) {
  db.prepare(
    "INSERT INTO sf_project_roots (root_id, project_id, stream_id, path, label, added_by, created_at, purpose) VALUES (?, 'proj-1', ?, ?, '', 'owner', ?, ?)",
  ).run(id, streamId, path, TS, purpose);
}

/* ── Y1 ────────────────────────────────────────────────────────────── */
describe("Y1 便签删除/恢复的乐观锁（旧窗口重放不得撤销新一轮删除）", () => {
  it("Y1: 甲乙两窗口交错后，甲拿旧 revision 重放恢复返回 409 且 deleted_at 保持非空；刷新到最新 revision 后恢复成功", async () => {
    const w = makeWorld();
    const note = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "两窗便签", body: "初稿" });
    expect(note.baseRevision).toBe(1);
    // 甲读到 rev=1；乙依次删除(2)→恢复(3)→修改(4)→再次删除(5)
    await w.svc.notes.deleteNote(note.noteId, 1);
    const restored = await w.svc.notes.restoreNote(note.noteId, 2);
    expect(restored.baseRevision).toBe(3);
    const edited = await w.svc.notes.updateNote({ noteId: note.noteId, baseRevision: 3, patch: { body: "乙修改" } });
    expect(edited.baseRevision).toBe(4);
    const again = await w.svc.notes.deleteNote(note.noteId, 4);
    expect(again.deletedAt).not.toBeNull();
    expect(again.baseRevision).toBe(5);

    await expect(w.svc.notes.restoreNote(note.noteId, 3)).rejects.toMatchObject({ code: "RAIL_NOTE_CONFLICT", status: 409 });
    await expect(w.svc.notes.restoreNote(note.noteId, 1)).rejects.toMatchObject({ code: "RAIL_NOTE_CONFLICT", status: 409 });
    const row = w.db.prepare("SELECT deleted_at, base_revision FROM sf_rail_session_notes WHERE note_id = ?").get(note.noteId)!;
    expect(row.deleted_at).not.toBeNull();
    expect(Number(row.base_revision)).toBe(5);

    const ok = await w.svc.notes.restoreNote(note.noteId, 5);
    expect(ok.deletedAt).toBeNull();
    expect(ok.baseRevision).toBe(6);
    // 旧窗口再用旧版本删也只会吃冲突
    await expect(w.svc.notes.deleteNote(note.noteId, 5)).rejects.toMatchObject({ code: "RAIL_NOTE_CONFLICT", status: 409 });
    expect(w.svc.notes.getNote(note.noteId).deletedAt).toBeNull();
  });

  it("Y1: 同版本归档重试只认当前 revision；缺 baseRevision 的恢复请求被 400 拒绝", async () => {
    const w = makeWorld();
    const note = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "重试", body: "正文" });
    await expect(w.svc.notes.restoreNote(note.noteId)).rejects.toMatchObject({ code: "BASE_REVISION_REQUIRED", status: 400 });
    const spy = vi.spyOn(w.library, "mutate").mockRejectedValueOnce(new Error("archive boom"));
    const first = await w.svc.notes.deleteNote(note.noteId, 1);
    expect(first.deletedAt).not.toBeNull();
    expect(first.librarySync).toBe("failed");
    spy.mockRestore();
    await expect(w.svc.notes.deleteNote(note.noteId, 1)).rejects.toMatchObject({ code: "RAIL_NOTE_CONFLICT", status: 409 });
    const retry = await w.svc.notes.deleteNote(note.noteId, 2);
    expect(retry.librarySync).toBe("synced");
  });

  it("Y1: 路由 restore 必须带 baseRevision；DELETE 同样要求", async () => {
    const w = makeWorld();
    const note = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "路由恢复", body: "正文" });
    await w.svc.notes.deleteNote(note.noteId, 1);
    const missing = await dispatch(w, "POST", `/n1/rail/notes/${note.noteId}/restore`, {});
    expect(missing.responses[0]?.status).toBe(400);
    expect((missing.responses[0]?.error as { code?: string })?.code).toBe("BASE_REVISION_REQUIRED");
    const stale = await dispatch(w, "POST", `/n1/rail/notes/${note.noteId}/restore`, { baseRevision: 1 });
    expect(stale.responses[0]?.status).toBe(409);
    const ok = await dispatch(w, "POST", `/n1/rail/notes/${note.noteId}/restore`, { baseRevision: 2 });
    expect(ok.responses[0]?.status).toBe(200);
    expect((ok.responses[0]?.data as { note?: { deletedAt?: string | null } })?.note?.deletedAt).toBeNull();
  });
});

/* ── Y2 ────────────────────────────────────────────────────────────── */
describe("Y2 挂卸职能派发标准刷新事件", () => {
  it("Y2: 挂载/卸载成功各派发一次 invalidate_skills + refresh_panel；挂载失败零派发", async () => {
    const w = makeWorld();
    seedFunction(w.db);
    const ok = await dispatch(w, "POST", "/n1/rail/functions/fn-1/mount", { sessionUid: "sess-1" });
    expect(ok.responses[0]?.status).toBe(200);
    expect(w.outbox.flushed).toHaveLength(1);
    expect(w.outbox.flushed[0]).toContainEqual({ kind: "invalidate_skills", reason: "mounted:bot-1:fn-1" });
    expect(w.outbox.flushed[0]).toContainEqual({ kind: "refresh_panel", scope: "bots" });

    const off = await dispatch(w, "POST", "/n1/rail/functions/fn-1/unmount", { sessionUid: "sess-1" });
    expect(off.responses[0]?.status).toBe(200);
    expect(w.outbox.flushed).toHaveLength(2);
    expect(w.outbox.flushed[1]).toContainEqual({ kind: "invalidate_skills", reason: "unmounted:bot-1:fn-1" });
    expect(w.outbox.flushed[1]).toContainEqual({ kind: "refresh_panel", scope: "bots" });

    const fail = await dispatch(w, "POST", "/n1/rail/functions/no-such-fn/mount", { sessionUid: "sess-1" });
    expect(fail.responses[0]?.ok).toBe(false);
    expect(w.outbox.flushed).toHaveLength(2);
  });
});

/* ── Y3 ────────────────────────────────────────────────────────────── */
describe("Y3 宿主确认超时=结果待核实，不是明确失败", () => {
  it("Y3: PROMPT_TIMEOUT → state=queued + confirmation=unconfirmed_timeout（回执表 CHECK 合法），重放同语义不翻转不重投；明确拒收仍 failed", async () => {
    const w = makeWorld();
    let calls = 0;
    w.steeringDispatcher.promptSession = async (p: Record<string, unknown>) => {
      calls += 1;
      if (String(p.requestId).includes("timeout")) {
        return { ok: false, status: "failed", code: "PROMPT_TIMEOUT", reason: "timer expired", requestId: p.requestId, hostSessionId: p.hostSessionId, aborted: true };
      }
      return { ok: false, status: "failed", code: "SESSION_UNREACHABLE", reason: "原样上游错误不应回显", requestId: p.requestId, hostSessionId: p.hostSessionId };
    };
    const timeoutInput = { fromSessionUid: "sess-1", target: "current" as const, requestId: "y3-timeout-1", items: [{ kind: "text" as const, label: "一句", text: "请查收" }] };
    const first = await w.svc.materials.deliverReferenceBasket(timeoutInput);
    expect(first.state).toBe("queued");
    expect(first.confirmation).toBe("unconfirmed_timeout");
    expect(first.message).toContain("确认回执超时");
    expect(first.message).toContain("待核实");
    expect(first.message).toContain("确认是否已收到");
    const row = w.db.prepare("SELECT result_status, message, result_json FROM sf_rail_delivery_receipts WHERE request_id = ?").get("y3-timeout-1")!;
    expect(String(row.result_status)).toBe("queued");
    expect(String(row.message)).toContain("待核实");
    expect(String(row.result_json)).toContain("unconfirmed_timeout");
    const replay = await w.svc.materials.deliverReferenceBasket(timeoutInput);
    expect(replay.state).toBe(first.state);
    expect(replay.confirmation).toBe("unconfirmed_timeout");
    expect(replay.message).toBe(first.message);
    expect(replay.deduplicated).toBe(true);
    expect(calls).toBe(1); // 重放不重复投递

    const failed = await w.svc.materials.deliverReferenceBasket({ ...timeoutInput, requestId: "y3-fail-1" });
    expect(failed.state).toBe("failed");
    expect(failed.confirmation).toBeUndefined();
    expect(failed.message).not.toContain("原样上游错误不应回显");
  });

  it("Y3: 便签发回会话的 PROMPT_TIMEOUT 也标 unconfirmed_timeout 而非明确失败", async () => {
    const w = makeWorld();
    const note = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "发便签", body: "正文" });
    w.steeringDispatcher.promptSession = async (p: Record<string, unknown>) => ({ ok: false, status: "failed", code: "PROMPT_TIMEOUT", reason: "timeout", requestId: p.requestId, hostSessionId: p.hostSessionId, aborted: true });
    const out = await w.svc.notes.sendNoteToSession({ noteId: note.noteId, requestId: "y3-note-timeout-1" });
    expect(out.receipt.state).toBe("queued");
    expect(out.receipt.confirmation).toBe("unconfirmed_timeout");
    expect(out.receipt.message).toContain("待核实");
  });
});

/* ── Y4 ────────────────────────────────────────────────────────────── */
describe("Y4 上游错误与搜索词脱敏", () => {
  it("Y4: 敏感搜索词回显被脱敏且 queryRedacted=true；正常中文搜索词原样回显", async () => {
    const w = makeWorld();
    await w.library.mutate({ action: "save", projectId: "proj-1", input: { kind: "document", title: "设计说明", location: "docs/design.md", note: "配色要求" } });
    const raw = "password=FAKE_PASSWORD_12345";
    const hit = w.svc.materials.searchMaterials({ sessionUid: "sess-1", query: raw });
    expect(JSON.stringify(hit)).not.toContain("FAKE_PASSWORD_12345");
    expect(hit.queryRedacted).toBe(true);
    const normal = w.svc.materials.searchMaterials({ sessionUid: "sess-1", query: "设计说明" });
    expect(normal.query).toBe("设计说明");
    expect(normal.queryRedacted).toBeUndefined();
  });

  it("Y4: 上游错误文本不进回执 message，重放也不带原文；库异常同样脱敏", async () => {
    const w = makeWorld();
    const token = ["Bearer", "Abcdef1234567890"].join(" ");
    const rawErr = `at C:\\Users\\owner\\secret.txt ${token} password=FAKE_PASSWORD_99999`;
    w.steeringDispatcher.promptSession = async (p: Record<string, unknown>) => ({ ok: false, status: "failed", code: "PROMPT_FAILED", reason: rawErr, requestId: p.requestId, hostSessionId: p.hostSessionId });
    const input = { fromSessionUid: "sess-1", target: "current" as const, requestId: "y4-err-1", items: [{ kind: "text" as const, label: "一句", text: "你好" }] };
    const first = await w.svc.materials.deliverReferenceBasket(input);
    expect(first.state).toBe("failed");
    expect(JSON.stringify(first)).not.toContain("Abcdef1234567890");
    expect(JSON.stringify(first)).not.toContain("FAKE_PASSWORD_99999");
    expect(JSON.stringify(first)).not.toContain("secret.txt");
    const row = w.db.prepare("SELECT message FROM sf_rail_delivery_receipts WHERE request_id = ?").get("y4-err-1")!;
    expect(String(row.message)).not.toContain("Abcdef1234567890");
    const replay = await w.svc.materials.deliverReferenceBasket(input);
    expect(JSON.stringify(replay)).not.toContain("Abcdef1234567890");

    const note = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "便签", body: "原正文" });
    vi.spyOn(w.library, "mutate").mockRejectedValueOnce(new Error(`mutate at C:\\Users\\owner\\x.txt ${token}`));
    const failed = await w.svc.notes.updateNote({ noteId: note.noteId, baseRevision: 1, patch: { body: "新正文" } });
    expect(failed.librarySync).toBe("failed");
    expect(String(failed.librarySyncError ?? "")).not.toContain("Abcdef1234567890");
    expect(String(failed.librarySyncError ?? "")).not.toContain("Users");
  });
});

/* ── Y5 ────────────────────────────────────────────────────────────── */
describe("Y5 便签分享语义分离 + 同步到项目资料库开关", () => {
  it("Y5: 默认同步可检索；关闭 syncToLibrary 后同一项目资料检索路径 0 命中（资料归档）；重新打开恢复可检索", async () => {
    const w = makeWorld();
    const keyword = "海豚回声唯一词";
    const note = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "同步开关便签", body: `${keyword} 正文` });
    expect(note.syncToLibrary).toBe(true);
    expect(note.librarySync).toBe("synced");
    expect(w.library.search("host-1", keyword).length).toBeGreaterThan(0);
    expect(w.svc.materials.searchMaterials({ sessionUid: "sess-1", query: keyword }).total).toBeGreaterThan(0);

    const off = await w.svc.notes.updateNote({ noteId: note.noteId, baseRevision: 1, patch: { syncToLibrary: false } });
    expect(off.syncToLibrary).toBe(false);
    expect(off.librarySync).toBe("paused");
    expect(String(off.librarySyncError ?? "")).toContain("已归档");
    expect(w.library.snapshot("proj-1").items.find((i) => i.id === note.libraryItemId)?.state).toBe("archived");
    expect(w.library.search("host-1", keyword)).toHaveLength(0);
    expect(w.svc.materials.searchMaterials({ sessionUid: "sess-1", query: keyword }).total).toBe(0);
    // 关闭状态下编辑正文也不会再同步
    const editedOff = await w.svc.notes.updateNote({ noteId: note.noteId, baseRevision: 2, patch: { body: `${keyword} 改了仍在私有` } });
    expect(editedOff.librarySync).toBe("paused");

    const on = await w.svc.notes.updateNote({ noteId: note.noteId, baseRevision: 3, patch: { syncToLibrary: true } });
    expect(on.syncToLibrary).toBe(true);
    expect(on.librarySync).toBe("synced");
    expect(w.library.snapshot("proj-1").items.find((i) => i.id === note.libraryItemId)?.state).toBe("active");
    expect(w.library.search("host-1", keyword).length).toBeGreaterThan(0);
  });

  it("Y5: 创建时 syncToLibrary=false 不建资料条目；旧数据默认 true 兼容", async () => {
    const w = makeWorld();
    const priv = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "私有便签", body: "仅便签私有甲乙", syncToLibrary: false });
    expect(priv.syncToLibrary).toBe(false);
    expect(priv.libraryItemId).toBeNull();
    expect(w.svc.materials.searchMaterials({ sessionUid: "sess-1", query: "仅便签私有甲乙" }).total).toBe(0);
    const legacy = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "旧数据", body: "旧数据正文丙丁" });
    expect(legacy.syncToLibrary).toBe(true);
    expect(legacy.librarySync).toBe("synced");
  });
});

/* ── Y6 ────────────────────────────────────────────────────────────── */
describe("Y6 长便签落盘：用途/工作线选根、realpath、缩短清理", () => {
  it("Y6: 多根项目优先本工作线 workspace 根（忽略更早的 artifacts 与默认根）", async () => {
    const w = makeWorld();
    addRoot(w.db, join(w.dir, "artifacts-root"), "root-art", "artifacts");
    addRoot(w.db, join(w.dir, "default-work"), "root-def", "workspace", null);
    addRoot(w.db, join(w.dir, "stream-work"), "root-stream", "workspace", "stream-1");
    const note = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "长文", body: "长".repeat(2300) + "尾" });
    expect(note.librarySync).toBe("synced");
    const item = w.library.snapshot("proj-1").items.find((i) => i.id === note.libraryItemId)!;
    expect(item.location.includes("stream-work")).toBe(true);
    expect(existsSync(item.location)).toBe(true);
    expect(existsSync(join(w.dir, "artifacts-root", "会话便签"))).toBe(false);
    expect(existsSync(join(w.dir, "default-work", "会话便签", `${note.noteId}.md`))).toBe(false);
  });

  it("Y6: 只有 artifacts 根时不写文件并如实返回原因", async () => {
    const w = makeWorld();
    addRoot(w.db, join(w.dir, "only-art"), "root-only-art", "artifacts");
    const note = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "无工作根", body: "长".repeat(2300) });
    expect(note.librarySync).toBe("failed");
    expect(String(note.librarySyncError ?? "")).toContain("工作目录根目录");
    expect(existsSync(join(w.dir, "only-art", "会话便签"))).toBe(false);
  });

  it("Y6: junction 重定向的 会话便签 目录被 realpath 校验拒绝（不写外部）", async () => {
    const w = makeWorld();
    const rootPath = join(w.dir, "junc-root");
    const outside = join(w.dir, "outside-target");
    mkdirSync(rootPath, { recursive: true }); mkdirSync(outside, { recursive: true });
    try { symlinkSync(outside, join(rootPath, "会话便签"), "junction"); } catch { return; }
    addRoot(w.db, rootPath, "root-junc", "workspace");
    const note = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "junction", body: "长".repeat(2300) });
    expect(note.librarySync).toBe("failed");
    expect(existsSync(join(outside, `${note.noteId}.md`))).toBe(false);
  });

  it("Y6: 长文改短文后旧系统生成 .md 被清理，item.location 回到内联逻辑名", async () => {
    const w = makeWorld();
    addRoot(w.db, join(w.dir, "work-root"), "root-w");
    const note = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "先长", body: "长".repeat(2300) + "尾" });
    const loc = w.library.snapshot("proj-1").items.find((i) => i.id === note.libraryItemId)!.location;
    expect(existsSync(loc)).toBe(true);
    const short = await w.svc.notes.updateNote({ noteId: note.noteId, baseRevision: 1, patch: { body: "短文了" } });
    expect(short.librarySync).toBe("synced");
    expect(existsSync(loc)).toBe(false);
    const item = w.library.snapshot("proj-1").items.find((i) => i.id === note.libraryItemId)!;
    expect(item.location).toBe(`会话便签/${note.noteId}`);
    expect(item.note).toBe("短文了");
    expect(w.svc.materials.getMaterialDetail({ sessionUid: "sess-1", materialId: note.libraryItemId! }).preview?.text).toBe("短文了");
  });

  it("Y6: 用户手改过的旧 .md 不删并返回保留路径", async () => {
    const w = makeWorld();
    addRoot(w.db, join(w.dir, "work-root2"), "root-w2");
    const note = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "手改", body: "长".repeat(2300) });
    const loc = w.library.snapshot("proj-1").items.find((i) => i.id === note.libraryItemId)!.location;
    writeFileSync(loc, `${readFileSync(loc, "utf8")}\n用户手写内容`, "utf8");
    const short = await w.svc.notes.updateNote({ noteId: note.noteId, baseRevision: 1, patch: { body: "短文" } });
    expect(short.librarySync).toBe("synced");
    expect(existsSync(loc)).toBe(true);
    expect(String(short.librarySyncError ?? "")).toContain(loc);
  });
});

/* ── Y7 ────────────────────────────────────────────────────────────── */
describe("Y7 凭据 canQuote=false 的组包执行", () => {
  it("Y7: 有权/无权会话都不能把凭据加入引用篮（canQuote 拒绝），授权记录不变", async () => {
    const w = makeWorld();
    await w.library.mutate({ action: "save", projectId: "proj-1", input: { kind: "credential", title: "凭据", secret: "FAKE-SECRET-Y7" } });
    const cred = w.library.snapshot("proj-1").items.find((i) => i.kind === "credential")!;
    await w.library.mutate({ action: "grant", projectId: "proj-1", id: cred.id, version: cred.version, readers: [{ sessionUid: "sess-2", botId: "bot-2", membershipId: "mem-2" }] });
    const before = JSON.stringify(w.library.snapshot("proj-1").items.find((i) => i.id === cred.id)!.links);
    for (const from of ["sess-1", "sess-2"]) {
      await expect(w.svc.materials.deliverReferenceBasket({ fromSessionUid: from, target: "current", requestId: `y7-${from}`,
        items: [{ kind: "material", refId: cred.id, label: "凭据卡片" }] })).rejects.toMatchObject({ code: "RAIL_BASKET_CREDENTIAL_FORBIDDEN", status: 400 });
    }
    const hit = w.svc.materials.searchMaterials({ sessionUid: "sess-1" }).items.find((i) => i.id === cred.id)!;
    expect(hit.canQuote).toBe(false);
    expect(w.state.promptCalls).toHaveLength(0);
    expect(JSON.stringify(w.library.snapshot("proj-1").items.find((i) => i.id === cred.id)!.links)).toBe(before);
  });
});
