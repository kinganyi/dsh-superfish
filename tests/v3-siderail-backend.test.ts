/** Sidebar rail R1 backend: DTO contract, services, route gate and migration-handoff fixture. */
import * as nodeFs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { LibraryService } from "../src/app/library-service.ts";
import { LibraryStore } from "../src/storage/library-store.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SidebarRailService } from "../src/app/sidebar-rail/sidebar-rail-service.ts";
import { handleSidebarRailRoutes } from "../src/host/routes/sidebar-rail-routes.ts";
import { precheckRailLibraryInput, readRailNoteFile } from "../src/app/sidebar-rail/rail-note-library.ts";
import { syncRailNoteRow } from "../src/app/sidebar-rail/rail-note-library.ts";
import { mapRailNoteRow } from "../src/app/sidebar-rail/rail-common.ts";
import type { RouteContext } from "../src/host/route-helpers.ts";

const TS = "2026-12-26T10:00:00.000Z";
const NOTE_SQL = readFileSync(new URL("../migration-handoff/sidebar-rail/session-notes.sql", import.meta.url), "utf8");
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
  const dir = mkdtempSync(join(tmpdir(), "sf-rail-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  storage.controlDb.exec(NOTE_SQL);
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
  mem.run("mem-1", "proj-1", "stream-1", "bot-1", "leader", "sess-1", "super-agent-pm", "乱写头衔", TS, TS);
  mem.run("mem-2", "proj-1", null, "bot-2", "worker", "sess-2", "standard", "", TS, TS);
  mem.run("mem-3", "proj-2", null, "bot-3", "worker", "sess-3", "standard", "", TS, TS);

  const state: { promptOk: boolean; promptCalls: Array<Record<string, unknown>> } = { promptOk: true, promptCalls: [] };
  const steeringDispatcher = {
    promptSession: async (p: Record<string, unknown>) => {
      state.promptCalls.push(p);
      if (state.promptOk) return { ok: true, status: "queued", requestId: p.requestId ?? "", hostSessionId: p.hostSessionId };
      return { ok: false, status: "failed", code: "SESSION_UNREACHABLE", reason: "会话暂时不可达", hostSessionId: p.hostSessionId };
    },
  };
  const svc = new SidebarRailService({ db, engine, library, steeringDispatcher: steeringDispatcher as never });
  return { dir, storage, db, engine, library, svc, state, steeringDispatcher };
}

type Response = { status: number; ok: boolean; data: unknown; error: unknown };

function routeCtx(w: ReturnType<typeof makeWorld>, method: string, subpath: string, body: Record<string, unknown> = {}, isOwner = true, query = ""): { rctx: RouteContext; responses: Response[] } {
  const responses: Response[] = [];
  const rctx = {
    req: {} as never, res: {} as never, peer: undefined, method, subpath, seg: subpath.split("/").filter(Boolean),
    sp: new URLSearchParams(query), isOwner,
    deps: { prefix: "/superfish/api", engine: w.engine, ctx: {}, outbox: {}, controlDb: w.db, library: w.library, steeringDispatcher: w.steeringDispatcher },
    engine: w.engine, outbox: {}, steeringDispatcher: w.steeringDispatcher,
    readJsonBodyOrReply: async () => ({ body, rawText: JSON.stringify(body) }),
    envelope: (okValue: boolean, data: unknown, error: unknown) => ({ ok: okValue, data, error, meta: { ts: TS, durationMs: 0 } }),
    sendJson: (status: number, okValue: boolean, data: unknown, error: unknown) => responses.push({ status, ok: okValue, data, error }),
    denyOwnerRequired: () => responses.push({ status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED", message: "仅机主可操作" } }),
    requireOwner: () => {
      if (!isOwner) { responses.push({ status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED", message: "仅机主可操作" } }); return false; }
      return true;
    },
    respondDomain: async () => undefined,
    actorFromBody: (b: Record<string, unknown>, o: boolean) => (typeof b.actor === "string" && b.actor ? b.actor : o ? "owner" : "viewer"),
    panelAttribution: (_o: boolean, actor: string) => ({ actorKind: "human", humanApprovalVerified: true, attribution: { actorKind: "human", actorId: actor, onBehalfOf: "human:owner", recordedBy: "panel:http", delegationRef: "human_gate:owner_panel" } }),
  } as unknown as RouteContext;
  return { rctx, responses };
}

async function dispatch(w: ReturnType<typeof makeWorld>, method: string, subpath: string, body: Record<string, unknown> = {}, isOwner = true, query = "") {
  const { rctx, responses } = routeCtx(w, method, subpath, body, isOwner, query);
  return { handled: await handleSidebarRailRoutes(rctx), responses };
}

function errCode(r: Response): string | undefined {
  return (r.error as { code?: string } | null)?.code;
}

describe("sidebar rail notes: CRUD, optimistic lock, soft delete, scope", () => {
  it("shows opt-in owner prompts across projects without crossing session, dispatch or library grants",async()=>{
    const w=makeWorld(), service=w.svc.notes;
    const other=()=>service.listNotes({sessionUid:"sess-3",scope:"project"}).items;
    const local=await service.createNote({sessionUid:"sess-1",body:"回顾测试",tags:["  复核","复核","发布"],syncToLibrary:false});
    expect(local.tags).toEqual(["复核","发布"]);expect(other()).toHaveLength(0);
    const shared=await service.updateNote({noteId:local.noteId,baseRevision:local.baseRevision,patch:{crossProject:true}});
    expect(other().map(n=>n.noteId)).toEqual([local.noteId]);
    expect(service.listNotes({sessionUid:"sess-3"}).items).toHaveLength(0);
    expect(service.listSharedNotesForBot("sess-3")).toHaveLength(0);
    expect(w.library.snapshot("proj-2").items).toHaveLength(0);
    await expect(service.sendNoteToSession({noteId:local.noteId,targetSessionUid:"sess-3"})).rejects.toMatchObject({status:403});
    await expect(service.updateNote({noteId:local.noteId,baseRevision:local.baseRevision,patch:{tags:[]}})).rejects.toMatchObject({status:409});
    await expect(service.updateNote({noteId:local.noteId,baseRevision:shared.baseRevision,patch:{tags:["x".repeat(33)]}})).rejects.toMatchObject({status:400});
    const hidden=await service.updateNote({noteId:local.noteId,baseRevision:shared.baseRevision,patch:{tags:[],crossProject:false}});
    expect(other()).toHaveLength(0);
    const restored=await service.updateNote({noteId:local.noteId,baseRevision:hidden.baseRevision,patch:{crossProject:true}});
    await service.deleteNote(local.noteId,restored.baseRevision);
    expect(other()).toHaveLength(0);
    expect(service.listNotes({sessionUid:"sess-3",scope:"project",onlyDeleted:true}).items).toHaveLength(0);
  });
  it("creates a note with a body-derived title, updates with baseRevision and rejects stale saves with 409", async () => {
    const w = makeWorld();
    const created = await w.svc.notes.createNote({ sessionUid: "sess-1", body: "第一行标题内容超过了二十四个字的情况需要截断处理呀呀呀\n第二行正文" });
    expect(created.title).toHaveLength(24);
    expect(created.baseRevision).toBe(1);
    expect(created.pinned).toBe(false);
    expect(created.librarySync).toBe("synced");
    const updated = await w.svc.notes.updateNote({ noteId: created.noteId, baseRevision: 1, patch: { body: "新的正文", pinned: true, color: "blue" } });
    expect(updated.baseRevision).toBe(2);
    expect(updated.pinned).toBe(true);
    expect(updated.color).toBe("blue");
    await expect(w.svc.notes.updateNote({ noteId: created.noteId, baseRevision: 1, patch: { body: "旧锁" } }))
      .rejects.toMatchObject({ code: "RAIL_NOTE_CONFLICT", status: 409 });
  });

  it("soft deletes and restores a note and keeps session vs project scopes distinct", async () => {
    const w = makeWorld();
    const a = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "A", body: "甲正文" });
    const b = await w.svc.notes.createNote({ sessionUid: "sess-2", title: "B", body: "乙正文" });
    expect(w.svc.notes.listNotes({ sessionUid: "sess-1" }).items.map((x) => x.noteId)).toEqual([a.noteId]);
    const project = w.svc.notes.listNotes({ sessionUid: "sess-1", scope: "project" });
    expect(project.items.map((x) => x.noteId).sort()).toEqual([a.noteId, b.noteId].sort());
    expect(project.items.find((x) => x.noteId === b.noteId)?.sourceSessionTitle).toBe("会话二");

    await w.svc.notes.deleteNote(a.noteId, 1);
    expect(w.svc.notes.listNotes({ sessionUid: "sess-1" }).items).toHaveLength(0);
    expect(w.svc.notes.listNotes({ sessionUid: "sess-1", includeDeleted: true }).items.map((x) => x.noteId)).toEqual([a.noteId]);
    expect(w.svc.notes.listNotes({ sessionUid: "sess-1", onlyDeleted: true }).items.map((x) => x.noteId)).toEqual([a.noteId]);
    const restored = await w.svc.notes.restoreNote(a.noteId, 2);
    expect(restored.deletedAt).toBeNull();
    expect(w.svc.notes.listNotes({ sessionUid: "sess-1" }).items.map((x) => x.noteId)).toEqual([a.noteId]);
  });
});

describe("W24 G5A review fixes: hidden-source basket, authorization merge, long-note precheck, outcome deliveryId", () => {
  it("R2: sourceHidden material canQuote=false and delivery skips it without leaking hidden text", async () => {
    const w = makeWorld();
    await w.library.mutate({ action: "save", projectId: "proj-1", input: { kind: "document", title: "隐藏记忆", location: "mem://x", note: "隐藏正文SECRET" } });
    const doc = w.library.snapshot("proj-1").items.find((i) => i.title === "隐藏记忆")!;
    const original = w.library.snapshot.bind(w.library);
    vi.spyOn(w.library, "snapshot").mockImplementation((pid?: string) => {
      const s = original(pid);
      return { ...s, items: s.items.map((i) => i.id === doc.id ? { ...i, ref: { kind: "memory" as const, id: "mem-x" }, refState: "current" as const, sourceHidden: true } : i) };
    });
    const hit = w.svc.materials.searchMaterials({ sessionUid: "sess-1" }).items.find((i) => i.id === doc.id)!;
    expect(hit.canQuote).toBe(false);
    const out = await w.svc.materials.deliverReferenceBasket({ fromSessionUid: "sess-1", target: "current", requestId: "hidden-1",
      items: [{ kind: "material", refId: doc.id, label: "隐藏记忆" }] });
    expect(out.state).toBe("failed");
    expect(out.skipped?.[0]?.reason).toContain("隐藏");
    expect(w.state.promptCalls).toHaveLength(0);
    expect(JSON.stringify(out)).not.toContain("隐藏正文SECRET");
  });

  it("O1: shared credential authorisation is a no-op; append keeps existing readers and author flags", async () => {
    const w = makeWorld();
    await w.library.mutate({ action: "save", projectId: "proj-1", input: { kind: "credential", title: "共享凭据", secret: "FAKE-SECRET-1" } });
    const cred = w.library.snapshot("proj-1").items.find((i) => i.kind === "credential")!;
    await w.library.mutate({ action: "share", projectId: "proj-1", id: cred.id, version: cred.version, shared: true });
    const r = await w.svc.materials.authorizeMaterial({ sessionUid: "sess-1", materialId: cred.id });
    expect(r.ok).toBe(true);
    expect(w.library.snapshot("proj-1").items.find((i) => i.id === cred.id)!.links[0]!.shared).toBe(true);

    await w.library.mutate({ action: "save", projectId: "proj-1", input: { kind: "credential", title: "追加凭据", secret: "FAKE-SECRET-2" } });
    const cred2 = w.library.snapshot("proj-1").items.find((i) => i.title === "追加凭据")!;
    await w.library.mutate({ action: "grant", projectId: "proj-1", id: cred2.id, version: cred2.version,
      readers: [{ sessionUid: "sess-2", botId: "bot-2", membershipId: "mem-2" }] });
    const spy = vi.spyOn(w.library, "grantForSessionAdditive");
    const beforeVersion = w.library.snapshot("proj-1").items.find((i) => i.id === cred2.id)!.version;
    await w.svc.materials.authorizeMaterial({ sessionUid: "sess-1", materialId: cred2.id });
    expect(spy).toHaveBeenCalledWith("proj-1", cred2.id, beforeVersion, { sessionUid: "sess-1", botId: "bot-1", membershipId: "mem-1" });
    const after = w.library.snapshot("proj-1").items.find((i) => i.id === cred2.id)!.links[0]!;
    expect(after.readers.some((x) => x.sessionUid === "sess-2")).toBe(true);
    expect(after.readers.some((x) => x.sessionUid === "sess-1")).toBe(true);
    // author flag on an existing reader must survive our append-only mapping
    const original = w.library.snapshot.bind(w.library);
    vi.spyOn(w.library, "snapshot").mockImplementation((pid?: string) => {
      const s = original(pid);
      return { ...s, items: s.items.map((i) => i.id === cred2.id ? { ...i, links: i.links.map((l) => ({ ...l, readers: l.readers.map((x) => x.sessionUid === "sess-2" ? { ...x, author: true } : x) })) } : i) };
    });
    const before = w.library.snapshot("proj-1").items.find((i) => i.id === cred2.id)!.links[0]!.readers.find((x) => x.sessionUid === "sess-2");
    expect(before?.author).toBe(true);
    await w.svc.materials.authorizeMaterial({ sessionUid: "sess-1", materialId: cred2.id });
    const afterAuthors = w.library.snapshot("proj-1").items.find((i) => i.id === cred2.id)!.links[0]!.readers;
    expect(afterAuthors.some((x) => x.sessionUid === "sess-2" && x.author === true)).toBe(true);
  });

  it("O3: a long note whose tail contains a credential pattern is rejected before the .md file is written", async () => {
    const w = makeWorld();
    addProjectRoot(w.db, join(w.dir, "root-ok"));
    const n = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "长便签", body: "甲".repeat(2100) + " password = FAKESECRETTAIL42" });
    expect(n.librarySync).toBe("failed");
    expect(n.librarySyncError ?? "").toContain("不能写入项目资料");
    expect(existsSync(join(w.dir, "root-ok", "会话便签", `${n.noteId}.md`))).toBe(false);
  });

  it("G5A-1: outcome basket uses the exact deliveryId chosen; a later v3 never replaces a v1 lock", async () => {
    const w = makeWorld();
    w.db.prepare(`INSERT INTO sf_outcome_requests (outcome_id, project_id, name, spec, original_spec, status, team_session_uids_json, created_at, updated_at)
      VALUES ('out-v', 'proj-1', '方案稿', 's', 's', 'review', '[]', ?, ?)`).run(TS, TS);
    w.db.prepare(`INSERT INTO sf_outcome_deliveries (delivery_id, outcome_id, group_id, version_label, kind, title, uri, summary, source_kind, created_at)
      VALUES ('dv-1', 'out-v', 'g', 'v1', 'text', '方案 v1', 'C:/v1.md', '第一版', 'manual', '2026-12-26T09:00:00.000Z')`).run();
    w.db.prepare(`INSERT INTO sf_outcome_deliveries (delivery_id, outcome_id, group_id, version_label, kind, title, uri, summary, source_kind, created_at)
      VALUES ('dv-3', 'out-v', 'g', 'v3', 'text', '方案 v3', 'C:/v3.md', '第三版', 'manual', '2026-12-27T09:00:00.000Z')`).run();
    const out = await w.svc.materials.deliverReferenceBasket({ fromSessionUid: "sess-1", target: "current", requestId: "out-v1-lock-1",
      items: [{ kind: "outcome", refId: "out-v", label: "方案稿", deliveryId: "dv-1" }] });
    expect(out.state).toBe("queued");
    const text = String(w.state.promptCalls[0].text);
    expect(text).toContain("方案 v1");
    expect(text).toContain("C:/v1.md");
    expect(text).not.toContain("方案 v3");
    await expect(w.svc.materials.deliverReferenceBasket({ fromSessionUid: "sess-1", target: "current", requestId: "out-v-missing-1",
      items: [{ kind: "outcome", refId: "out-v", label: "方案稿" }] })).rejects.toMatchObject({ code: "RAIL_BASKET_OUTCOME_DELIVERY_REQUIRED", status: 400 });
  });

  it("O2: client scope=session approval is rejected with a clear 400 (no note-only fake promise)", async () => {
    const w = makeWorld();
    await expect(w.svc.inbox.decideApproval({ approvalId: "ap-x", decision: "approved", scope: "session" }))
      .rejects.toMatchObject({ status: 400, message: "暂不支持会话级免批，请批准本单" });
  });

  it("O4-direct: note send accepts an explicit project-member target session and rejects outsiders", async () => {
    const w = makeWorld();
    const n = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "跨会话", body: "正文" });
    const ok = await w.svc.notes.sendNoteToSession({ noteId: n.noteId, targetSessionUid: "sess-2" });
    expect(ok.receipt.targetSessionUid).toBe("sess-2");
    expect(w.state.promptCalls[0]?.hostSessionId).toBe("host-2");
    await expect(w.svc.notes.sendNoteToSession({ noteId: n.noteId, targetSessionUid: "sess-3" }))
      .rejects.toMatchObject({ status: 403 });
  });

  it("prefers optional SafeLibraryExt methods when the integrated library-service provides them", async () => {
    const w = makeWorld();
    await w.library.mutate({ action: "save", projectId: "proj-1", input: { kind: "credential", title: "扩展凭据", secret: "FAKE-EXT-1" } });
    const cred = w.library.snapshot("proj-1").items.find((i) => i.title === "扩展凭据")!;
    const grantForSessionAdditive = vi.fn(async () => ({}));
    (w.library as unknown as { grantForSessionAdditive?: unknown }).grantForSessionAdditive = grantForSessionAdditive;
    await w.svc.materials.authorizeMaterial({ sessionUid: "sess-1", materialId: cred.id });
    expect(grantForSessionAdditive).toHaveBeenCalledWith("proj-1", cred.id, cred.version, { sessionUid: "sess-1", botId: "bot-1", membershipId: "mem-1" });

    await w.library.mutate({ action: "save", projectId: "proj-1", input: { kind: "document", title: "扩展资料", location: "docs/ext.md", note: "说明" } });
    const doc = w.library.snapshot("proj-1").items.find((i) => i.title === "扩展资料")!;
    const original = w.library.snapshot.bind(w.library);
    vi.spyOn(w.library, "snapshot").mockImplementation((pid?: string) => {
      const s = original(pid);
      return { ...s, items: s.items.map((i) => i.id === doc.id ? { ...i, ref: { kind: "memory" as const, id: "mem-x" }, refState: "current" as const, sourceHidden: false } : i) };
    });
    const sourceText = vi.fn((_id: string, _opts?: { forBotDelivery?: boolean; targetSessionUid?: string }) => ({ text: "安全来源正文" }));
    (w.library as unknown as { sourceText?: unknown }).sourceText = sourceText;
    const out = await w.svc.materials.deliverReferenceBasket({ fromSessionUid: "sess-1", target: "current", requestId: "ext-1",
      items: [{ kind: "material", refId: doc.id, label: "扩展资料" }] });
    expect(out.state).toBe("queued");
    expect(sourceText).toHaveBeenCalledWith(doc.id, { forBotDelivery: true, targetSessionUid: "sess-1" });
    expect(String(w.state.promptCalls.at(-1)?.text)).toContain("安全来源正文");
  });
});

describe("sidebar rail notes: library sync (one-to-one, active, no pending)", () => {
  it("syncs a new note into a LibraryService note item as active and updates the same item on edit", async () => {
    const w = makeWorld();
    const before = w.library.snapshot("proj-1").items.length;
    const note = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "同步便签", body: "同步正文一号" });
    expect(note.librarySync).toBe("synced");
    expect(note.libraryItemId).toBeTruthy();
    let snap = w.library.snapshot("proj-1");
    const notes = snap.items.filter((i) => i.kind === "note");
    expect(notes).toHaveLength(1);
    expect(notes[0].state).toBe("active");
    expect(notes[0].note).toContain("同步正文一号");
    expect(snap.items.filter((i) => i.state === "pending")).toHaveLength(0);
    expect(snap.items.length).toBe(before + 1);

    const edited = await w.svc.notes.updateNote({ noteId: note.noteId, baseRevision: 1, patch: { body: "同步正文二号" } });
    expect(edited.librarySync).toBe("synced");
    snap = w.library.snapshot("proj-1");
    const after = snap.items.filter((i) => i.kind === "note");
    expect(after).toHaveLength(1);
    expect(after[0].id).toBe(note.libraryItemId);
    expect(after[0].note).toContain("同步正文二号");
    expect(snap.items.filter((i) => i.state === "pending")).toHaveLength(0);
  });

  it("marks an unbound session note as unbound and can backfill after the session binds a project", async () => {
    const w = makeWorld();
    const note = await w.svc.notes.createNote({ sessionUid: "sess-unbound", body: "未绑项目便签" });
    expect(note.librarySync).toBe("unbound");
    expect(note.libraryItemId).toBeNull();
    w.db.prepare("UPDATE sf_sessions SET project_id = 'proj-1' WHERE session_uid = 'sess-unbound'").run();
    w.db.prepare(
      `INSERT INTO sf_project_memberships (membership_id, project_id, stream_id, bot_id, role, session_uid, preset_id, title, status, assigned_by, created_at, updated_at)
       VALUES ('mem-u', 'proj-1', NULL, 'bot-1', 'worker', 'sess-unbound', 'standard', '', 'active', 'owner', ?, ?)`,
    ).run(TS, TS);
    const summary = await w.svc.notes.syncSessionNotes("sess-unbound");
    expect(summary.synced).toBe(1);
    expect(summary.results[0]?.librarySync).toBe("synced");
    expect(w.library.snapshot("proj-1").items.some((i) => i.kind === "note" && i.note.includes("未绑项目便签"))).toBe(true);
  });
});

describe("sidebar rail notes: send-to-session receipt and shareWithBot", () => {
  it("queues via promptSession and records lastSentAt; a failed dispatch records no sent time", async () => {
    const w = makeWorld();
    const note = await w.svc.notes.createNote({ sessionUid: "sess-1", body: "发到会话的正文" });
    const sent = await w.svc.notes.sendNoteToSession({ noteId: note.noteId, extraText: "请参考", requestId: "send-1" });
    expect(sent.receipt.state).toBe("queued");
    expect(sent.receipt.message).toBe("已投递到会话队列");
    expect(sent.receipt.targetSessionUid).toBe("sess-1");
    expect(sent.note.lastSentAt).toBeTruthy();
    expect(sent.note.lastSentStatus).toBe("queued");
    expect(w.state.promptCalls).toHaveLength(1);
    expect(w.state.promptCalls[0].hostSessionId).toBe("host-1");
    expect(String(w.state.promptCalls[0].text)).toContain("发到会话的正文");
    expect(String(w.state.promptCalls[0].text)).toContain("请参考");

    w.state.promptOk = false;
    const other = await w.svc.notes.createNote({ sessionUid: "sess-1", body: "发失败" });
    const failed = await w.svc.notes.sendNoteToSession({ noteId: other.noteId, requestId: "send-2" });
    expect(failed.receipt.state).toBe("failed");
    expect(failed.note.lastSentAt).toBeNull();
    expect(failed.note.lastSentStatus).toBe("failed");
  });

  it("lists only shared, non-deleted notes for the bot and reacts to the shareWithBot toggle", async () => {
    const w = makeWorld();
    const shared = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "共享", body: "允许伙伴参考", shareWithBot: true });
    const secret = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "不共享", body: "只给自己看" });
    expect(w.svc.notes.listSharedNotesForBot("sess-1").map((n) => n.noteId)).toEqual([shared.noteId]);
    await w.svc.notes.updateNote({ noteId: shared.noteId, baseRevision: 1, patch: { shareWithBot: false } });
    expect(w.svc.notes.listSharedNotesForBot("sess-1")).toHaveLength(0);
    await w.svc.notes.updateNote({ noteId: secret.noteId, baseRevision: 1, patch: { shareWithBot: true } });
    expect(w.svc.notes.listSharedNotesForBot("sess-1").map((n) => n.noteId)).toEqual([secret.noteId]);
  });
});

describe("sidebar rail materials: credential red line", () => {
  it("never exposes the secret in search, detail, authorize response or the reference-basket text", async () => {
    const w = makeWorld();
    const SECRET = "sk-rail-topsecret-42-value";
    await w.library.mutate({ action: "save", projectId: "proj-1", input: { kind: "credential", title: "部署凭据", secret: SECRET, note: "生产环境用" } });
    const cred = w.library.snapshot("proj-1").items.find((i) => i.kind === "credential")!;
    const search = w.svc.materials.searchMaterials({ sessionUid: "sess-1" });
    const hit = search.items.find((i) => i.id === cred.id)!;
    expect(hit.isCredential).toBe(true);
    expect(hit.canQuote).toBe(false);
    expect(JSON.stringify(search)).not.toContain(SECRET);
    const detail = w.svc.materials.getMaterialDetail({ sessionUid: "sess-1", materialId: cred.id });
    expect(detail.preview).toBeNull();
    expect(JSON.stringify(detail)).not.toContain(SECRET);
    const auth = await w.svc.materials.authorizeMaterial({ sessionUid: "sess-1", materialId: cred.id });
    expect(auth.ok).toBe(true);
    expect(auth.credentialExposed).toBe(false);
    expect(JSON.stringify(auth)).not.toContain(SECRET);
    const link = w.library.snapshot("proj-1").items.find((i) => i.id === cred.id)!.links.find((l) => l.projectId === "proj-1")!;
    expect(link.readers.some((r) => r.sessionUid === "sess-1")).toBe(true);

    await expect(w.svc.materials.deliverReferenceBasket({ fromSessionUid: "sess-1", target: "current", requestId: "cred-basket-1",
      items: [{ kind: "material", refId: cred.id, label: "部署凭据卡片", note: "只用作提醒" }] }))
      .rejects.toMatchObject({ code: "RAIL_BASKET_CREDENTIAL_FORBIDDEN", status: 400 });
    expect(w.state.promptCalls).toHaveLength(0);
  });
});

describe("sidebar rail reference basket: authority text, idempotency, same-project seat only", () => {
  it("delivers a structured bundle with source citation and notes, and de-duplicates the same requestId", async () => {
    const w = makeWorld();
    await w.library.mutate({ action: "save", projectId: "proj-1", input: { kind: "document", title: "设计说明", location: "docs/design.md", note: "这份说明讲的是配色要求" } });
    const doc = w.library.snapshot("proj-1").items.find((i) => i.title === "设计说明")!;
    const note = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "便签甲", body: "便签正文甲乙丙" });
    const input = { fromSessionUid: "sess-1", target: "current" as const, requestId: "basket-req-1", instruction: "总体交代：先看配色",
      items: [
        { kind: "material" as const, refId: doc.id, label: "设计说明资料", note: "只看第二章" },
        { kind: "note" as const, refId: note.noteId, label: "便签甲", note: "附带看" },
        { kind: "text" as const, label: "补充要求", text: "请按第二版处理", note: "用户的备注" },
      ] };
    const first = await w.svc.materials.deliverReferenceBasket(input);
    expect(first.state).toBe("queued");
    expect(first.itemCount).toBe(3);
    expect(first.deduplicated).toBe(false);
    expect(w.state.promptCalls).toHaveLength(1);
    const text = String(w.state.promptCalls[0].text);
    expect(text).toContain("设计说明");
    expect(text).toContain("出处：");
    expect(text).toContain("这份说明讲的是配色要求");
    expect(text).toContain("只看第二章");
    expect(text).toContain("便签正文甲乙丙");
    expect(text).toContain("请按第二版处理");
    expect(text).toContain("总体交代：先看配色");

    const again = await w.svc.materials.deliverReferenceBasket(input);
    expect(again.deduplicated).toBe(true);
    expect(again.state).toBe("queued");
    expect(w.state.promptCalls).toHaveLength(1);
  });

  it("denies a seat in another project with 403 RAIL_CROSS_PROJECT_DENIED and allows a same-project seat", async () => {
    const w = makeWorld();
    await expect(w.svc.materials.deliverReferenceBasket({ fromSessionUid: "sess-1", target: "seat", targetSessionUid: "sess-3", requestId: "x-1",
      items: [{ kind: "text", label: "一句话", text: "你好" }] })).rejects.toMatchObject({ code: "RAIL_CROSS_PROJECT_DENIED", status: 403 });
    expect(w.state.promptCalls).toHaveLength(0);
    const ok = await w.svc.materials.deliverReferenceBasket({ fromSessionUid: "sess-1", target: "seat", targetSessionUid: "sess-2", requestId: "x-2",
      items: [{ kind: "text", label: "一句话", text: "你好" }] });
    expect(ok.state).toBe("queued");
    expect(ok.targetSessionUid).toBe("sess-2");
    expect(w.state.promptCalls[0].hostSessionId).toBe("host-2");
    await expect(w.svc.materials.deliverReferenceBasket({ fromSessionUid: "sess-1", target: "current", requestId: "x-3", items: [] })).rejects.toMatchObject({ code: "RAIL_BASKET_ITEMS_INVALID" });
  });
});

function seedTicket(db: ReturnType<typeof makeWorld>["db"], ticketId = "ticket-1") {
  db.prepare(
    `INSERT INTO sf_question_tickets (ticket_id, project_id, source_session_uid, source_host_session_id, source_bot_id, leader_bot_id, leader_session_uid, questions_json, status, leader_context, recommendation, created_at)
     VALUES (?, 'proj-1', 'sess-1', 'host-1', 'bot-1', 'bot-1', 'sess-1', ?, 'routed_to_leader', '背景说明', '建议方案', ?)`,
  ).run(ticketId, JSON.stringify([{ id: "q1", question: "用哪一版？", header: "选版", options: [{ label: "A版" }, { label: "B版" }], multiSelect: false }]), TS);
}

describe("sidebar rail inbox: question tickets and approvals", () => {
  it("lists an open ticket, answers it through the formal resolve path, and rejects a repeat answer with 409", async () => {
    const w = makeWorld();
    seedTicket(w.db);
    const inbox = w.svc.inbox.listInbox({ sessionUid: "sess-1", scope: "session" });
    expect(inbox.items.some((i) => i.kind === "question" && i.ticketId === "ticket-1")).toBe(true);
    expect(inbox.pendingCount).toBe(inbox.items.length);
    const answered = await w.svc.inbox.answerQuestion({ ticketId: "ticket-1", answers: [{ id: "q1", selected: ["A版"] }] });
    expect(answered.status).toBe("answered");
    const view = w.engine.getQuestionTicket("ticket-1");
    expect(view.ok && view.data.status).toBe("answered");
    expect(w.svc.inbox.listInbox({ sessionUid: "sess-1", scope: "session" }).items.some((i) => i.kind === "question")).toBe(false);
    await expect(w.svc.inbox.answerQuestion({ ticketId: "ticket-1", answers: [{ id: "q1", selected: ["A版"] }] })).rejects.toMatchObject({ code: "RAIL_TICKET_CLOSED", status: 409 });
    await expect(w.svc.inbox.answerQuestion({ ticketId: "ticket-1", answers: [] })).rejects.toMatchObject({ status: 409 });
  });

  it("sends approval decisions through decideHighRiskApproval with humanApprovalVerified and is blocked for non-owner", async () => {
    const w = makeWorld();
    w.db.prepare(
      `INSERT INTO sf_approvals (approval_id, subject_kind, subject_id, project_id, requested_by, requested_at, status, ready_state, story_card_json, note)
       VALUES ('apr-1', 'publish', 'subj-1', 'proj-1', 'bot-1', ?, 'pending', 'ready', ?, '风险提示')`,
    ).run(TS, JSON.stringify({ headline: "待批高风险审批" }));
    const inbox = w.svc.inbox.listInbox({ sessionUid: "sess-1", scope: "session" });
    expect(inbox.items.some((i) => i.kind === "approval" && i.approvalId === "apr-1")).toBe(true);

    const blocked = await dispatch(w, "POST", "/n1/rail/inbox/approvals/apr-1/decide", { decision: "approved" }, false);
    expect(blocked.handled).toBe(true);
    expect(blocked.responses[0].status).toBe(403);
    expect(String(w.db.prepare("SELECT status FROM sf_approvals WHERE approval_id = 'apr-1'").get()?.status)).toBe("pending");

    const spy = vi.spyOn(w.engine, "decideHighRiskApproval");
    const out = await w.svc.inbox.decideApproval({ approvalId: "apr-1", decision: "approved", note: "先按一次处理", scope: "once" });
    expect(out).toEqual({ approvalId: "apr-1", decision: "approved", scope: "once" });
    expect(spy).toHaveBeenCalledTimes(1);
    const params = spy.mock.calls[0][0];
    expect(params.humanApprovalVerified).toBe(true);
    expect(params.actorKind).toBe("human");
    expect(params.note).toContain("仅此一次");
    expect(String(w.db.prepare("SELECT status FROM sf_approvals WHERE approval_id = 'apr-1'").get()?.status)).toBe("approved");
  });
});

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

describe("sidebar rail context, functions, outcomes, receipt", () => {
  it("derives roleLabel from role only (never the free-text title) and mounts/unmounts functions via the engine", async () => {
    const w = makeWorld();
    seedFunction(w.db);
    const ctx = w.svc.getContext("sess-1");
    expect(ctx.role).toBe("leader");
    expect(ctx.roleLabel).toBe("工作线负责人");
    expect(ctx.roleLabel).not.toBe("乱写头衔");
    expect(ctx.sessionTitle).toBe("会话一");
    expect(ctx.hostSessionId).toBe("host-1");
    expect(ctx.projectName).toBe("项目一");
    expect(ctx.botName).toBe("伙伴甲");
    expect(ctx.streamId).toBe("stream-1");

    expect(w.svc.listAvailableFunctions().items.some((f) => f.functionId === "fn-1" && f.title === "研究职能")).toBe(true);
    const mounted = await w.svc.mountFunction({ sessionUid: "sess-1", functionId: "fn-1" }, "owner");
    expect(mounted.mountedFunctions.some((f) => f.functionId === "fn-1")).toBe(true);
    const detail = w.engine.getBotDetail("bot-1");
    expect(detail.ok && detail.data.mountedFunctions.some((f) => f.functionId === "fn-1")).toBe(true);
    const unmounted = await w.svc.unmountFunction({ sessionUid: "sess-1", functionId: "fn-1" }, "owner");
    expect(unmounted.mountedFunctions.some((f) => f.functionId === "fn-1")).toBe(false);
  });

  it("lists outcomes by review/active/done and builds an honest current-configured-sources receipt", async () => {
    const w = makeWorld();
    w.db.prepare(
      `INSERT INTO sf_outcome_requests (outcome_id, project_id, name, spec, original_spec, status, team_session_uids_json, created_at, updated_at)
       VALUES ('out-1', 'proj-1', '封面方案', '出一张封面', '出一张封面', 'review', '[]', ?, ?)`,
    ).run(TS, TS);
    w.db.prepare(
      `INSERT INTO sf_outcome_deliveries (delivery_id, outcome_id, group_id, version_label, kind, title, uri, summary, source_kind, created_at)
       VALUES ('del-1', 'out-1', 'g1', 'v1', 'image', '封面 v1', 'C:/tmp/cover.png', '第一版', 'manual', ?)`,
    ).run(TS);
    const list = w.svc.listOutcomes({ sessionUid: "sess-1", filter: "review" });
    expect(list.total).toBe(1);
    expect(list.items[0]?.versions[0]?.deliveryId).toBe("del-1");
    expect(list.items[0]?.versions[0]?.previewKind).toBe("image");
    expect(w.svc.listOutcomes({ sessionUid: "sess-1", filter: "done" }).total).toBe(0);

    await w.svc.notes.createNote({ sessionUid: "sess-1", title: "共享便签", body: "共享内容", shareWithBot: true });
    const receipt = w.svc.getContextReceipt("sess-1");
    expect(receipt.basis).toBe("current_configured_sources");
    expect(receipt.note).toContain("不是上一轮实际注入的快照");
    expect(receipt.items.some((i) => i.kind === "shared_note" && i.title === "共享便签")).toBe(true);
    expect(receipt.memorySummary.count).toBe(0);
    expect(receipt.memorySummary.titles).toEqual([]);
  });
});

describe("sidebar rail routes: owner gate, prefix, readiness and smoke", () => {
  it("returns false for a path outside /n1/rail/ without calling requireOwner", async () => {
    const w = makeWorld();
    const { rctx, responses } = routeCtx(w, "GET", "/n1/knowledge/graph");
    expect(await handleSidebarRailRoutes(rctx)).toBe(false);
    expect(responses).toHaveLength(0);
  });

  it("owner-gates every route and writes nothing when requireOwner() is false", async () => {
    const w = makeWorld();
    const before = Number(w.db.prepare("SELECT count(*) AS n FROM sf_rail_session_notes").get()?.n ?? 0);
    const probes: Array<[string, string, Record<string, unknown>, string]> = [
      ["GET", "/n1/rail/context", {}, "sessionUid=sess-1"], ["GET", "/n1/rail/context/receipt", {}, "sessionUid=sess-1"],
      ["GET", "/n1/rail/functions", {}, ""], ["POST", "/n1/rail/functions/fn-1/mount", { sessionUid: "sess-1" }, ""],
      ["POST", "/n1/rail/functions/fn-1/unmount", { sessionUid: "sess-1" }, ""], ["GET", "/n1/rail/outcomes", {}, "sessionUid=sess-1"],
      ["GET", "/n1/rail/notes", {}, "sessionUid=sess-1"], ["POST", "/n1/rail/notes", { sessionUid: "sess-1", body: "x" }, ""],
      ["PATCH", "/n1/rail/notes/n-1", { baseRevision: 1, patch: { body: "x" } }, ""], ["DELETE", "/n1/rail/notes/n-1", {}, ""],
      ["POST", "/n1/rail/notes/n-1/restore", {}, ""], ["POST", "/n1/rail/notes/n-1/send", {}, ""],
      ["GET", "/n1/rail/materials", {}, "sessionUid=sess-1"], ["GET", "/n1/rail/materials/m-1", {}, "sessionUid=sess-1"],
      ["POST", "/n1/rail/materials/m-1/authorize", { sessionUid: "sess-1" }, ""], ["POST", "/n1/rail/reference-basket/deliver", { fromSessionUid: "sess-1", requestId: "r", items: [] }, ""],
      ["GET", "/n1/rail/inbox", {}, "sessionUid=sess-1"], ["POST", "/n1/rail/inbox/questions/t/answer", { answers: [] }, ""],
      ["POST", "/n1/rail/inbox/approvals/a/decide", { decision: "approved" }, ""],
    ];
    for (const [method, path, body, query] of probes) {
      const r = await dispatch(w, method, path, body, false, query);
      expect(r.handled).toBe(true);
      expect(r.responses[0]?.status).toBe(403);
    }
    expect(Number(w.db.prepare("SELECT count(*) AS n FROM sf_rail_session_notes").get()?.n ?? 0)).toBe(before);
    expect(w.state.promptCalls).toHaveLength(0);
  });

  it("returns 503 RAIL_NOT_READY when the session-notes table is absent and serves a note create when ready", async () => {
    const w = makeWorld();
    const ok = await dispatch(w, "POST", "/n1/rail/notes", { sessionUid: "sess-1", body: "路由创建" });
    expect(ok.responses[0]?.status).toBe(200);
    expect((ok.responses[0]?.data as { note?: { noteId?: string } })?.note?.noteId).toBeTruthy();
    w.db.exec("DROP TABLE sf_rail_session_notes");
    const notReady = await dispatch(w, "GET", "/n1/rail/notes", {}, true, "sessionUid=sess-1");
    expect(notReady.responses[0]?.status).toBe(503);
    expect(errCode(notReady.responses[0]!)).toBe("RAIL_NOT_READY");
  });
});

function seedApproval(db: ReturnType<typeof makeWorld>["db"], id = "apr-1", projectId = "proj-1") {
  db.prepare(
    `INSERT INTO sf_approvals (approval_id, subject_kind, subject_id, project_id, requested_by, requested_at, status, ready_state, story_card_json, note)
     VALUES (?, 'publish', ?, ?, 'bot-1', ?, 'pending', 'ready', ?, '风险提示')`,
  ).run(id, `subj-${id}`, projectId, TS, JSON.stringify({ headline: "待批高风险审批" }));
}

function addProjectRoot(db: ReturnType<typeof makeWorld>["db"], rootPath: string, id = "root-1") {
  db.prepare("INSERT INTO sf_project_roots (root_id, project_id, path, added_by, created_at) VALUES (?, 'proj-1', ?, 'owner', ?)").run(id, rootPath, TS);
}

describe("sidebar rail review R1 round 1 fixes", () => {
  it("rejects missing or illegal approval decision with 400 INVALID_DECISION and leaves the approval pending", async () => {
    const w = makeWorld();
    seedApproval(w.db, "apr-bad");
    const bads: Array<Record<string, unknown>> = [{}, { decision: "yes" }, { decision: "" }, { decision: null }, { decision: 42 }];
    for (const payload of bads) {
      const r = await dispatch(w, "POST", "/n1/rail/inbox/approvals/apr-bad/decide", payload);
      expect(r.responses[0]?.status).toBe(400);
      expect(errCode(r.responses[0]!)).toBe("INVALID_DECISION");
    }
    expect(String(w.db.prepare("SELECT status FROM sf_approvals WHERE approval_id = 'apr-bad'").get()?.status)).toBe("pending");
  });

  it("never calls the library with a truncated long body when there is no root or the write fails", async () => {
    const w = makeWorld();
    const long = "长".repeat(2500);
    const noRoot = await w.svc.notes.createNote({ sessionUid: "sess-1", body: long });
    expect(noRoot.librarySync).toBe("failed");
    expect(noRoot.librarySyncError).toContain("根目录");
    expect(w.library.snapshot("proj-1").items.filter((i) => i.kind === "note")).toHaveLength(0);
    const short = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "旧完整", body: "短正文" });
    expect(short.librarySync).toBe("synced");
    const failedUpdate = await w.svc.notes.updateNote({ noteId: short.noteId, baseRevision: 1, patch: { body: long } });
    expect(failedUpdate.librarySync).toBe("failed");
    const kept = w.library.snapshot("proj-1").items.find((i) => i.id === short.libraryItemId)!;
    expect(kept.note).toBe("短正文");
    expect(kept.state).toBe("active");
    writeFileSync(join(w.dir, "blocker"), "not a directory");
    addProjectRoot(w.db, join(w.dir, "blocker"), "root-bad");
    const err = await w.svc.notes.createNote({ sessionUid: "sess-1", body: long });
    expect(err.librarySync).toBe("failed");
    expect(err.librarySyncError).toBeTruthy();
  });

  it("writes a long note to a real .md under the project root and only then reports synced", async () => {
    const w = makeWorld();
    addProjectRoot(w.db, join(w.dir, "root-ok"));
    const long = "长".repeat(2500);
    const note = await w.svc.notes.createNote({ sessionUid: "sess-1", body: long });
    expect(note.librarySync).toBe("synced");
    const item = w.library.snapshot("proj-1").items.find((i) => i.id === note.libraryItemId)!;
    expect(item.location).toContain("会话便签");
    expect(readFileSync(item.location, "utf8")).toContain(long);
    expect(item.note.length).toBe(2000);
    expect(item.state).toBe("active");
  });

  it("refuses an unsafe noteId when writing a long-note .md file", async () => {
    const w = makeWorld();
    addProjectRoot(w.db, join(w.dir, "root-ok"));
    w.db.prepare("INSERT INTO sf_rail_session_notes (note_id, session_uid, project_id, title, body, created_at, updated_at) VALUES (?, 'sess-1', 'proj-1', 'evil', ?, ?, ?)")
      .run("../evil", "长".repeat(2500), TS, TS);
    const summary = await w.svc.notes.syncSessionNotes("sess-1");
    expect(summary.results.find((r) => r.noteId === "../evil")?.librarySync).toBe("failed");
    expect(existsSync(join(w.dir, "root-ok", "evil.md"))).toBe(false);
  });

  it("claims requestId atomically: concurrent delivery calls promptSession once and yields one 409", async () => {
    const w = makeWorld();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const dispatcher = w.steeringDispatcher as unknown as { promptSession: (p: Record<string, unknown>) => Promise<unknown> };
    dispatcher.promptSession = async (p: Record<string, unknown>) => {
      w.state.promptCalls.push(p);
      await gate;
      return { ok: true, status: "queued", requestId: p.requestId, hostSessionId: p.hostSessionId };
    };
    const input = { fromSessionUid: "sess-1", target: "current" as const, requestId: "race-1", items: [{ kind: "text" as const, label: "一句话", text: "并发" }] };
    const first = w.svc.materials.deliverReferenceBasket(input);
    const second = w.svc.materials.deliverReferenceBasket(input);
    release();
    const settled = await Promise.allSettled([first, second]);
    expect(w.state.promptCalls).toHaveLength(1);
    const ok = settled.filter((s) => s.status === "fulfilled");
    const bad = settled.filter((s) => s.status === "rejected");
    expect(ok).toHaveLength(1);
    expect((ok[0] as PromiseFulfilledResult<{ state: string }>).value.state).toBe("queued");
    expect(bad).toHaveLength(1);
    expect((bad[0] as PromiseRejectedResult).reason).toMatchObject({ code: "DELIVERY_IN_PROGRESS", status: 409 });
    const replay = await w.svc.materials.deliverReferenceBasket(input);
    expect(replay.deduplicated).toBe(true);
    expect(w.state.promptCalls).toHaveLength(1);

    w.db.prepare(
      `INSERT INTO sf_rail_delivery_receipts (request_id, from_session_uid, target_session_uid, item_count, result_status, message, result_json, claim_token, created_at, updated_at)
       VALUES ('race-stale', 'sess-1', 'sess-1', 1, 'delivering', '', '{}', 'tok', ?, '2000-01-01T00:00:00.000Z')`,
    ).run(TS);
    const stale = await w.svc.materials.deliverReferenceBasket({ fromSessionUid: "sess-1", target: "current", requestId: "race-stale", items: [{ kind: "text", label: "s", text: "t" }] });
    expect(stale.state).toBe("failed");
    expect(stale.message).toContain("状态未知");
    expect(w.state.promptCalls).toHaveLength(1);
  });

  it("denies cross-project note/outcome ids and unbound-source cross reads in the reference basket", async () => {
    const w = makeWorld();
    const own = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "甲", body: "甲便签" });
    const other = await w.svc.notes.createNote({ sessionUid: "sess-3", title: "丙", body: "丙便签" });
    await expect(w.svc.materials.deliverReferenceBasket({ fromSessionUid: "sess-1", target: "current", requestId: "cross-1",
      items: [{ kind: "note", refId: other.noteId, label: "邻居便签" }] })).rejects.toMatchObject({ status: 403 });
    await expect(w.svc.materials.deliverReferenceBasket({ fromSessionUid: "sess-unbound", target: "current", requestId: "cross-2",
      items: [{ kind: "note", refId: own.noteId, label: "别人的便签" }] })).rejects.toMatchObject({ status: 403 });
    await expect(w.svc.materials.deliverReferenceBasket({ fromSessionUid: "sess-unbound", target: "current", requestId: "cross-3",
      items: [{ kind: "note", refId: (await w.svc.notes.createNote({ sessionUid: "sess-unbound", body: "未绑自己的便签" })).noteId, label: "自己的便签" }] }))
      .resolves.toMatchObject({ state: "queued" });
    w.db.prepare(`INSERT INTO sf_outcome_requests (outcome_id, project_id, name, spec, original_spec, status, team_session_uids_json, created_at, updated_at)
      VALUES ('out-cross', 'proj-2', '别家成果', 's', 's', 'review', '[]', ?, ?)`).run(TS, TS);
    await expect(w.svc.materials.deliverReferenceBasket({ fromSessionUid: "sess-1", target: "current", requestId: "cross-4",
      items: [{ kind: "outcome", refId: "out-cross", label: "别家成果" }] })).rejects.toMatchObject({ status: 400 });
  });

  it("composes scope x includeDeleted predicates without n.1=1 and returns 200 for scope=project&includeDeleted=true", async () => {
    const w = makeWorld();
    const a = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "A", body: "甲" });
    const b = await w.svc.notes.createNote({ sessionUid: "sess-2", title: "B", body: "乙" });
    await w.svc.notes.deleteNote(a.noteId, 1);
    expect(w.svc.notes.listNotes({ sessionUid: "sess-1", scope: "session", includeDeleted: false }).items).toHaveLength(0);
    expect(w.svc.notes.listNotes({ sessionUid: "sess-1", scope: "session", includeDeleted: true }).items.map((x) => x.noteId)).toEqual([a.noteId]);
    expect(w.svc.notes.listNotes({ sessionUid: "sess-1", scope: "project", includeDeleted: false }).items.map((x) => x.noteId)).toEqual([b.noteId]);
    expect(w.svc.notes.listNotes({ sessionUid: "sess-1", scope: "project", includeDeleted: true }).items.map((x) => x.noteId).sort()).toEqual([a.noteId, b.noteId].sort());
    const r = await dispatch(w, "GET", "/n1/rail/notes", {}, true, "sessionUid=sess-1&scope=project&includeDeleted=true");
    expect(r.responses[0]?.status).toBe(200);
  });

  it("archives the linked library note on soft delete and restores it to active (not pending) on restore", async () => {
    const w = makeWorld();
    const note = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "归档便签", body: "正文" });
    await w.svc.notes.deleteNote(note.noteId, 1);
    let item = w.library.snapshot("proj-1").items.find((i) => i.id === note.libraryItemId)!;
    expect(item.state).toBe("archived");
    expect(w.svc.materials.searchMaterials({ sessionUid: "sess-1" }).items.some((i) => i.id === note.libraryItemId)).toBe(false);
    expect(w.svc.notes.listNotes({ sessionUid: "sess-1", includeDeleted: true }).items.some((x) => x.noteId === note.noteId)).toBe(true);
    const restored = await w.svc.notes.restoreNote(note.noteId, 2);
    expect(restored.deletedAt).toBeNull();
    item = w.library.snapshot("proj-1").items.find((i) => i.id === note.libraryItemId)!;
    expect(item.state).toBe("active");
    expect(w.library.snapshot("proj-1").items.filter((i) => i.state === "pending")).toHaveLength(0);
  });

  it("excludes done=1 notes from listSharedNotesForBot and requires a positive baseRevision for DELETE", async () => {
    const w = makeWorld();
    const doneNote = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "完成", body: "做完了", shareWithBot: true, done: true });
    const openNote = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "未完成", body: "还没做", shareWithBot: true });
    expect(w.svc.notes.listSharedNotesForBot("sess-1").map((n) => n.noteId)).toEqual([openNote.noteId]);
    expect(w.svc.notes.listSharedNotesForBot("sess-1").some((n) => n.noteId === doneNote.noteId)).toBe(false);

    const n = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "删", body: "待删" });
    const noVer = await dispatch(w, "DELETE", `/n1/rail/notes/${n.noteId}`);
    expect(noVer.responses[0]?.status).toBe(400);
    expect(errCode(noVer.responses[0]!)).toBe("BASE_REVISION_REQUIRED");
    expect(w.svc.notes.getNote(n.noteId).deletedAt).toBeNull();
    const wrong = await dispatch(w, "DELETE", `/n1/rail/notes/${n.noteId}`, {}, true, "baseRevision=99");
    expect(wrong.responses[0]?.status).toBe(409);
    expect(errCode(wrong.responses[0]!)).toBe("RAIL_NOTE_CONFLICT");
    const ok = await dispatch(w, "DELETE", `/n1/rail/notes/${n.noteId}`, {}, true, "baseRevision=1");
    expect(ok.responses[0]?.status).toBe(200);
    expect((ok.responses[0]?.data as { note?: { deletedAt?: string | null } })?.note?.deletedAt).toBeTruthy();

    const n2 = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "删二", body: "待删二" });
    const bodyOk = await dispatch(w, "DELETE", `/n1/rail/notes/${n2.noteId}`, { baseRevision: 1 }, true);
    expect(bodyOk.responses[0]?.status).toBe(200);
  });
});

describe("sidebar rail review R2 round fixes: failure consistency and replays", () => {
  it("prevalidates title before writing and rolls the .md back byte-exact if library.mutate throws", async () => {
    const w = makeWorld();
    addProjectRoot(w.db, join(w.dir, "root-ok"));
    const tail = "尾段特征甲乙丙";
    const body = "长".repeat(2300) + tail;
    const n = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "原标题", body });
    expect(n.librarySync).toBe("synced");
    const loc = w.library.snapshot("proj-1").items.find((i) => i.id === n.libraryItemId)!.location;
    const before = readFileSync(loc, "utf8");
    expect(before).toContain(tail);

    const badTitle = await w.svc.notes.updateNote({ noteId: n.noteId, baseRevision: 1, patch: { title: "坏\n标题" } });
    expect(badTitle.librarySync).toBe("failed");
    expect(badTitle.librarySyncError ?? "").toContain("标题");
    expect(readFileSync(loc, "utf8")).toBe(before);

    const spy = vi.spyOn(w.library, "mutate").mockRejectedValueOnce(new Error("mutate boom"));
    const nextBody = "改".repeat(2300) + "新尾";
    const failed = await w.svc.notes.updateNote({ noteId: n.noteId, baseRevision: 2, patch: { title: "新标题", body: nextBody } });
    expect(failed.librarySync).toBe("failed");
    expect(failed.librarySyncError).toContain("mutate boom");
    expect(readFileSync(loc, "utf8")).toBe(before);
    spy.mockRestore();

    const retry = await w.svc.notes.updateNote({ noteId: n.noteId, baseRevision: 3, patch: { title: "新标题", body: nextBody } });
    expect(retry.librarySync).toBe("synced");
    expect(readFileSync(loc, "utf8")).toContain("新尾");
  });

  it("retries a failed restore on the next restoreNote call and only reports synced when the item is really active", async () => {
    const w = makeWorld();
    const n = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "恢复", body: "恢复正文" });
    await w.svc.notes.deleteNote(n.noteId, 1);
    expect(w.library.snapshot("proj-1").items.find((i) => i.id === n.libraryItemId)!.state).toBe("archived");
    const spy = vi.spyOn(w.library, "mutate").mockRejectedValueOnce(new Error("restore boom"));
    const first = await w.svc.notes.restoreNote(n.noteId, 2);
    expect(first.librarySync).toBe("failed");
    expect(first.librarySyncError).toContain("restore boom");
    expect(w.library.snapshot("proj-1").items.find((i) => i.id === n.libraryItemId)!.state).toBe("archived");
    expect(w.svc.notes.getNote(n.noteId).librarySync).toBe("failed");
    const second = await w.svc.notes.restoreNote(n.noteId, 3);
    expect(second.librarySync).toBe("synced");
    expect(second.deletedAt).toBeNull();
    expect(w.library.snapshot("proj-1").items.find((i) => i.id === n.libraryItemId)!.state).toBe("active");
  });

  it("reports archive failure on delete and compensates on a repeat delete call", async () => {
    const w = makeWorld();
    const n = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "删失败", body: "正文" });
    const spy = vi.spyOn(w.library, "mutate").mockRejectedValueOnce(new Error("archive boom"));
    const first = await w.svc.notes.deleteNote(n.noteId, 1);
    expect(first.librarySync).toBe("failed");
    expect(first.librarySyncError).toContain("archive boom");
    expect(first.deletedAt).toBeTruthy();
    expect(w.library.snapshot("proj-1").items.find((i) => i.id === n.libraryItemId)!.state).toBe("active");
    const second = await w.svc.notes.deleteNote(n.noteId, 2);
    expect(second.librarySync).toBe("synced");
    expect(w.library.snapshot("proj-1").items.find((i) => i.id === n.libraryItemId)!.state).toBe("archived");
  });

  it("reads the full long-note .md for detail and honestly marks a truncated basket item", async () => {
    const w = makeWorld();
    addProjectRoot(w.db, join(w.dir, "root-ok"));
    const tail = "尾段唯特征句XYZ";
    const n = await w.svc.notes.createNote({ sessionUid: "sess-1", body: "甲".repeat(2400) + tail });
    expect(n.librarySync).toBe("synced");
    const detail = w.svc.materials.getMaterialDetail({ sessionUid: "sess-1", materialId: n.libraryItemId! });
    expect(detail.preview?.text).toContain(tail);
    expect(detail.preview?.truncated).toBe(false);
    const out = await w.svc.materials.deliverReferenceBasket({ fromSessionUid: "sess-1", target: "current", requestId: "long-note-basket-1",
      items: [{ kind: "note", refId: n.noteId, label: "长便签" }] });
    expect(out.state).toBe("queued");
    expect(out.truncated).toBe(true);
  });

  it("replays the original success receipt for a requestId even after its note was soft deleted", async () => {
    const w = makeWorld();
    const n = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "会删", body: "会删正文" });
    const input = { fromSessionUid: "sess-1", target: "current" as const, requestId: "replay-after-delete-1", items: [{ kind: "note" as const, refId: n.noteId, label: "会删便签" }] };
    const first = await w.svc.materials.deliverReferenceBasket(input);
    expect(first.state).toBe("queued");
    expect(w.state.promptCalls).toHaveLength(1);
    await w.svc.notes.deleteNote(n.noteId, 1);
    const replay = await w.svc.materials.deliverReferenceBasket(input);
    expect(replay.state).toBe("queued");
    expect(replay.deduplicated).toBe(true);
    expect(replay.message).toBe(first.message);
    expect(w.state.promptCalls).toHaveLength(1);
  });
});

describe("sidebar rail review R3 round fixes: rollback honesty, exact length, ownership", () => {
  it("reports rollback failure alongside the original sync error when the .md rollback write throws", async () => {
    const w = makeWorld();
    addProjectRoot(w.db, join(w.dir, "root-ok"));
    const n = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "原标题", body: "长".repeat(2300) + "尾" });
    const loc = w.library.snapshot("proj-1").items.find((i) => i.id === n.libraryItemId)!.location;
    const mutateSpy = vi.spyOn(w.library, "mutate").mockImplementationOnce(async () => {
      nodeFs.unlinkSync(loc); nodeFs.mkdirSync(loc); throw new Error("mutate boom");
    });
    const failed = await w.svc.notes.updateNote({ noteId: n.noteId, baseRevision: 1, patch: { title: "新标题", body: "改".repeat(2300) + "新尾" } });
    mutateSpy.mockRestore();
    expect(failed.librarySync).toBe("failed");
    expect(failed.librarySyncError).toContain("mutate boom");
    expect(failed.librarySyncError).toContain("回滚");
    expect(failed.librarySyncError).toContain(loc);
    expect(nodeFs.statSync(loc).isDirectory()).toBe(true);
  });

  it("does not mark a complete exactly-2000-char note as truncated in getMaterialDetail", async () => {
    const w = makeWorld();
    const body = "甲".repeat(2000);
    const n = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "刚好两千", body });
    expect(n.librarySync).toBe("synced");
    const detail = w.svc.materials.getMaterialDetail({ sessionUid: "sess-1", materialId: n.libraryItemId! });
    expect(detail.preview?.text.length).toBe(2000);
    expect(detail.preview?.truncated).toBe(false);
  });

  it("rejects a null-owner receipt replay with RAIL_REQUEST_ID_CONFLICT while same-owner replay still works", async () => {
    const w = makeWorld();
    const input = { fromSessionUid: "sess-1", target: "current" as const, requestId: "null-owner-replay-1", items: [{ kind: "text" as const, label: "一句话", text: "重放" }] };
    const first = await w.svc.materials.deliverReferenceBasket(input);
    expect(first.state).toBe("queued");
    const replay = await w.svc.materials.deliverReferenceBasket(input);
    expect(replay.deduplicated).toBe(true);
    w.db.prepare("UPDATE sf_rail_delivery_receipts SET from_session_uid = NULL WHERE request_id = ?").run("null-owner-replay-1");
    await expect(w.svc.materials.deliverReferenceBasket(input)).rejects.toMatchObject({ code: "RAIL_REQUEST_ID_CONFLICT", status: 409 });
    expect(w.state.promptCalls).toHaveLength(1);
  });

  it("readRailNoteFile rejects out-of-directory and non-.md locations without leaking external content", () => {
    const w = makeWorld();
    addProjectRoot(w.db, join(w.dir, "root-ok"));
    const outside = join(w.dir, "outside.md");
    writeFileSync(outside, "OUTSIDE_SECRET_XYZ");
    const a = readRailNoteFile(w.db, "proj-1", outside);
    expect(a.ok).toBe(false);
    expect(JSON.stringify(a)).not.toContain("OUTSIDE_SECRET_XYZ");
    expect(readRailNoteFile(w.db, "proj-1", "../outside.md").ok).toBe(false);
    const dir = join(w.dir, "root-ok", "会话便签");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "note.txt"), "TXT_SECRET_XYZ");
    const c = readRailNoteFile(w.db, "proj-1", join(dir, "note.txt"));
    expect(c.ok).toBe(false);
    expect(JSON.stringify(c)).not.toContain("TXT_SECRET_XYZ");
    writeFileSync(join(dir, "good.md"), "GOOD");
    expect(readRailNoteFile(w.db, "proj-1", join(dir, "good.md"))).toEqual({ ok: true, text: "GOOD" });
  });

  it("rejects an unpaired surrogate title in precheck before touching the long-note .md", async () => {
    const w = makeWorld();
    addProjectRoot(w.db, join(w.dir, "root-ok"));
    const n = await w.svc.notes.createNote({ sessionUid: "sess-1", title: "原标题", body: "长".repeat(2300) + "尾" });
    const loc = w.library.snapshot("proj-1").items.find((i) => i.id === n.libraryItemId)!.location;
    const before = readFileSync(loc, "utf8");
    const bad = "坏\uD800标题";
    expect(precheckRailLibraryInput({ kind: "note", title: bad, location: "x", note: "ok", environment: "" })).not.toBeNull();
    const row = mapRailNoteRow(w.db.prepare("SELECT * FROM sf_rail_session_notes WHERE note_id = ?").get(n.noteId)!);
    const result = await syncRailNoteRow({ db: w.db, library: w.library }, { ...row, title: bad });
    expect(result.state).toBe("failed");
    expect(result.error ?? "").toContain("标题");
    expect(readFileSync(loc, "utf8")).toBe(before);
  });
});

describe("sidebar rail notes: send requestId non-empty guard and strict PATCH baseRevision", () => {
  it("never passes an empty or whitespace requestId to promptSession and rejects non-integer PATCH baseRevision with 400", async () => {
    const w = makeWorld();
    const note = await w.svc.notes.createNote({ sessionUid: "sess-1", body: "防空串幂等键便签" });

    const s1 = await dispatch(w, "POST", `/n1/rail/notes/${note.noteId}/send`, { requestId: "" });
    expect(s1.responses[0]).toMatchObject({ status: 200, ok: true });
    const s2 = await dispatch(w, "POST", `/n1/rail/notes/${note.noteId}/send`, { requestId: "   " });
    expect(s2.responses[0]).toMatchObject({ status: 200, ok: true });
    const s3 = await w.svc.notes.sendNoteToSession({ noteId: note.noteId, requestId: "" });
    expect(s3.receipt.state).toBe("queued");

    expect(w.state.promptCalls).toHaveLength(3);
    const ids = w.state.promptCalls.map((c) => String(c.requestId ?? ""));
    for (const id of ids) expect(id.trim().length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(3);

    const explicit = await dispatch(w, "POST", `/n1/rail/notes/${note.noteId}/send`, { requestId: "  custom-req-9  " });
    expect(explicit.responses[0]).toMatchObject({ status: 200, ok: true });
    expect(String(w.state.promptCalls[3].requestId)).toBe("custom-req-9");

    for (const bad of [true, false, null, undefined, [1], {}, "", "abc", 0, -1, 1.5]) {
      const r = await dispatch(w, "PATCH", `/n1/rail/notes/${note.noteId}`, { baseRevision: bad, patch: { body: "不应写入" } });
      expect(r.responses[0].status).toBe(400);
    }
    expect(w.svc.notes.getNote(note.noteId).body).toBe("防空串幂等键便签");

    const okUpd = await dispatch(w, "PATCH", `/n1/rail/notes/${note.noteId}`, { baseRevision: 1, patch: { body: "合法更新" } });
    expect(okUpd.responses[0]).toMatchObject({ status: 200, ok: true });
    expect(w.svc.notes.getNote(note.noteId).body).toBe("合法更新");
  });
});

describe("sidebar rail library PM-H2 guards: surrogate boundaries and backfill compensation", () => {
  it("syncs emoji straddling UTF-16 boundary 2000 without splitting", async () => {
    const w = makeWorld();
    addProjectRoot(w.db, join(w.dir, "root-ok"));
    const longEmojiBody = "字".repeat(1999) + "😀" + "尾段字";
    const n1 = await w.svc.notes.createNote({ sessionUid: "sess-1", body: longEmojiBody });
    expect(n1.librarySync).toBe("synced");
    const item = w.library.snapshot("proj-1").items.find((i) => i.id === n1.libraryItemId)!;
    expect(item.note.isWellFormed()).toBe(true);
    expect(item.note.length).toBe(1999);
    expect(readFileSync(item.location, "utf8")).toContain("😀尾段字");
  });

  it("rejects lone surrogate in tail after char 2000 on direct row sync and leaves no .md file", async () => {
    const w = makeWorld();
    addProjectRoot(w.db, join(w.dir, "root-ok"));
    const noteId = "note-tailsur-pmh3";
    w.db.prepare("INSERT INTO sf_rail_session_notes (note_id, session_uid, project_id, title, body, created_at, updated_at) VALUES (?, 'sess-1', 'proj-1', '尾部代理测试', '初始正文', ?, ?)")
      .run(noteId, TS, TS);
    const rawRow = w.db.prepare("SELECT * FROM sf_rail_session_notes WHERE note_id = ?").get(noteId)!;
    const badTail = "字".repeat(2010) + String.fromCharCode(0xd800);
    const rowWithBadTail = { ...mapRailNoteRow(rawRow), body: badTail };
    const res = await syncRailNoteRow({ db: w.db, library: w.library }, rowWithBadTail);
    expect(res.state).toBe("failed");
    expect(res.error).toBeTruthy();
    expect(existsSync(join(w.dir, "root-ok", "会话便签", `${noteId}.md`))).toBe(false);
  });

  it("archives newly created library item and rolls back honestly when link backfill UPDATE fails", async () => {
    const w = makeWorld();
    addProjectRoot(w.db, join(w.dir, "root-ok"));
    const noteId = "note-backfill-pmh2";
    const freshBody = "长".repeat(2100);
    w.db.prepare("INSERT INTO sf_rail_session_notes (note_id, session_uid, project_id, title, body, created_at, updated_at) VALUES (?, 'sess-1', 'proj-1', '回填补偿便签', ?, ?, ?)")
      .run(noteId, freshBody, TS, TS);
    const rawRow = w.db.prepare("SELECT * FROM sf_rail_session_notes WHERE note_id = ?").get(noteId)!;
    const rowUnlinked = mapRailNoteRow(rawRow);
    const mdPath = join(w.dir, "root-ok", "会话便签", `${noteId}.md`);
    const beforeIds = new Set(w.library.snapshot("proj-1").items.map((i) => i.id));
    const origPrepare = w.db.prepare.bind(w.db);
    const fakeDb = {
      prepare: (sql: string) => {
        if (typeof sql === "string" && sql.includes("SET library_item_id")) {
          return { run: () => { throw new Error("simulated backfill failure"); } };
        }
        return origPrepare(sql);
      },
    } as unknown as typeof w.db;

    const res = await syncRailNoteRow({ db: fakeDb, library: w.library }, rowUnlinked);
    expect(res.state).toBe("failed");
    expect(res.error).toContain("归档");
    expect(existsSync(mdPath)).toBe(false);
    const created = w.library.snapshot("proj-1").items.filter((i) => !beforeIds.has(i.id));
    expect(created).toHaveLength(1);
    expect(created[0].state).toBe("archived");
  });
});
