/** Sidebar rail R2 store/client: pure Node state commands and fetch envelope tests. */
import { describe, expect, it, vi } from "vitest";
import { buildSnapshotStreamUrl, createRailClient, findRailSessionUidByHostSession, listBoundRailSessions, type RailClient } from "../src/client/sidebar-rail/client.ts";
import { createSidebarRailStore } from "../src/client/sidebar-rail/store.ts";
import type { RailContextDto, RailNoteDto } from "../src/shared/sidebar-rail-contract.ts";

const TS = "2026-12-26T10:00:00.000Z";
const context: RailContextDto = {
  sessionUid: "s1", hostSessionId: "h1", sessionTitle: "会话一", projectId: "p1", projectName: "项目一",
  botId: "b1", botName: "小鲸", role: "worker", roleLabel: "执行", streamId: "st1", executorLabel: "本机",
  mountedFunctions: [], pendingCount: 2,
};
function note(patch: Partial<RailNoteDto> = {}): RailNoteDto {
  return {
    noteId: "n1", sessionUid: "s1", projectId: "p1", title: "标题", body: "原文", color: null, pinned: false,
    done: false, shareWithBot: false, libraryItemId: null, librarySync: null, baseRevision: 1, deletedAt: null,
    lastSentAt: null, lastSentStatus: null, createdAt: TS, updatedAt: TS, sourceSessionTitle: null, ...patch,
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void; let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function mocks() {
  return {
    getContext: vi.fn(async () => context),
    getContextReceipt: vi.fn(async () => ({ basis: "current_configured_sources", note: "说明", generatedAt: TS, items: [], memorySummary: { count: 0, titles: [] } })),
    listFunctions: vi.fn(async () => ({ items: [] })),
    mountFunction: vi.fn(async () => ({ mountedFunctions: [] })),
    unmountFunction: vi.fn(async () => ({ mountedFunctions: [] })),
    listOutcomes: vi.fn(async () => ({ items: [], total: 0, filter: "review" as const })),
    listNotes: vi.fn(async () => ({ items: [note()], total: 1 })),
    createNote: vi.fn(async () => note({ noteId: "n2", body: "新的一条" })),
    updateNote: vi.fn(async () => note({ baseRevision: 2 })),
    deleteNote: vi.fn(async () => note({ deletedAt: TS })),
    restoreNote: vi.fn(async () => note()),
    sendNote: vi.fn(async () => ({ note: note({ lastSentAt: TS, lastSentStatus: "queued" as const }), receipt: { state: "queued" as const, message: "已投递到会话队列", targetSessionUid: "s1" } })),
    syncNotes: vi.fn(async () => ({ sessionUid: "s1", total: 0, synced: 0, results: [] })),
    searchMaterials: vi.fn(async () => ({ items: [], total: 0, limit: 30, query: null, kind: "all" as const })),
    getMaterialDetail: vi.fn(async () => ({} as never)),
    authorizeMaterial: vi.fn(async () => ({ ok: true, message: "已授权本会话使用", credentialExposed: false as const })),
    deliverBasket: vi.fn(async () => ({ state: "queued" as const, message: "已投递到会话队列", targetSessionUid: "s1", itemCount: 1, requestId: "req-1", deduplicated: false })),
    listInbox: vi.fn(async () => ({ items: [], pendingCount: 2, notes: [] })),
    answerQuestion: vi.fn(async () => ({ ticketId: "t1", status: "answered" as const, unblockedLive: true })),
    decideApproval: vi.fn(async () => ({ approvalId: "a1", decision: "approved" as const, scope: "once" as const })),
    getArtifactSnapshot: vi.fn(async () => ({ snapshot: {}, drift: "current", annotations: [] })),
    captureArtifactSnapshot: vi.fn(async () => ({})),
    reviewAnnotation: vi.fn(async () => ({})),
    listProjectSessions: vi.fn(async () => []),
  };
}

async function setup(over: Partial<ReturnType<typeof mocks>> = {}) {
  const m = { ...mocks(), ...over };
  const client = m as unknown as RailClient;
  const store = createSidebarRailStore(client, { uuid: () => "req-1" });
  await store.setSessionUid("s1");
  return { m, store };
}

describe("sidebar rail store — 便签编辑与乐观锁", () => {
  it("新建便签带 sessionUid 并把返回的便签插到最前", async () => {
    const { m, store } = await setup();
    const created = await store.createNote({ title: "新标题", body: "新的一条", color: "blue" });
    expect(m.createNote).toHaveBeenCalledWith({ sessionUid: "s1", title: "新标题", body: "新的一条", color: "blue" });
    expect(created?.noteId).toBe("n2");
    expect(store.getState().notes.items[0].noteId).toBe("n2");
  });

  it("editNoteLocal 即时改草稿；保存 200 后换上新 baseRevision / librarySync 并清 dirty", async () => {
    const { m, store } = await setup();
    store.editNoteLocal("n1", { body: "改过的" });
    expect(store.getState().notes.dirtyIds).toContain("n1");
    expect(store.getState().notes.drafts.n1?.body).toBe("改过的");
    m.updateNote.mockResolvedValue(note({ body: "改过的", baseRevision: 2, librarySync: "synced" }));
    await store.saveNote("n1");
    expect(m.updateNote).toHaveBeenCalledWith("n1", { baseRevision: 1, patch: { body: "改过的" } });
    const saved = store.getState().notes.items[0];
    expect(saved.baseRevision).toBe(2);
    expect(saved.librarySync).toBe("synced");
    expect(store.getState().notes.dirtyIds).toEqual([]);
    expect(store.getState().notes.savedIds).toContain("n1");
  });

  it("409 标记 conflictIds 且保留本地未保存正文；reloadNotes 后恢复一致", async () => {
    const { m, store } = await setup();
    store.editNoteLocal("n1", { body: "本地改的" });
    m.updateNote.mockRejectedValue(Object.assign(new Error("版本冲突"), { status: 409, code: "RAIL_NOTE_CONFLICT" }));
    await store.saveNote("n1");
    const s = store.getState();
    expect(s.notes.conflictIds).toContain("n1");
    expect(s.notes.drafts.n1?.body).toBe("本地改的");
    expect(s.notes.items[0].body).toBe("原文");
    m.listNotes.mockResolvedValue({ items: [note({ body: "别处改的", baseRevision: 3 })], total: 1 });
    await store.reloadNotes();
    const after = store.getState();
    expect(after.notes.conflictIds).toEqual([]);
    expect(after.notes.drafts).toEqual({});
    expect(after.notes.items[0].body).toBe("别处改的");
    expect(after.notes.items[0].baseRevision).toBe(3);
  });

  it("软删带 baseRevision，恢复重新拉取；scope 与已删除开关传正确查询参数", async () => {
    const { m, store } = await setup();
    await store.setNotesScope("project");
    expect(m.listNotes).toHaveBeenLastCalledWith("s1", { scope: "project" });
    await store.setNotesShowDeleted(true);
    expect(m.listNotes).toHaveBeenLastCalledWith("s1", { scope: "project", onlyDeleted: true });
    await store.setNotesShowDeleted(false);
    await store.deleteNote("n1");
    expect(m.deleteNote).toHaveBeenCalledWith("n1", 1);
    expect(store.getState().notes.items).toEqual([]);
    m.listNotes.mockResolvedValue({ items: [note({ deletedAt: TS })], total: 1 });
    await store.setNotesShowDeleted(true);
    expect(store.getState().notes.items[0].deletedAt).toBe(TS);
    m.restoreNote.mockResolvedValue(note());
    await store.restoreNote("n1");
    expect(m.restoreNote).toHaveBeenCalledWith("n1", 1);
  });

  it("删除遇 409 重新拉取最新便签并提示，不静默覆盖", async () => {
    const { m, store } = await setup();
    m.listNotes.mockResolvedValue({ items: [note({ body: "服务端最新", baseRevision: 2 })], total: 1 });
    m.deleteNote.mockRejectedValue(Object.assign(new Error("conflict"), { status: 409 }));
    await store.deleteNote("n1");
    expect(store.getState().notes.error).toContain("已加载最新状态");
    expect(store.getState().notes.items[0]?.body).toBe("服务端最新");
  });

  it("sendNote 生成 requestId，写入 lastSentAt 与回执 message", async () => {
    const { m, store } = await setup();
    await store.sendNote("n1");
    expect(m.sendNote).toHaveBeenCalledWith("n1", { requestId: "req-1" });
    expect(store.getState().notes.items[0].lastSentAt).toBe(TS);
    expect(store.getState().actionMessage).toBe("已投递到会话队列");
    expect(store.getState().notes.sendReceipts.n1?.message).toBe("已投递到会话队列");
  });
});

describe("sidebar rail store — 引用篮", () => {
  it("addToBasket 同 kind+refId 去重并打开面板", async () => {
    const { store } = await setup();
    store.addToBasket({ kind: "material", refId: "m1", label: "资料一" });
    store.addToBasket({ kind: "material", refId: "m1", label: "资料一" });
    expect(store.getState().basket.items).toHaveLength(1);
    expect(store.getState().basket.open).toBe(true);
    expect(store.getState().basket.notice).toBe("已在引用篮中");
  });

  it("deliverBasket 传 requestId/target/targetSessionUid；sending 锁防连点；成功清空", async () => {
    const { m, store } = await setup();
    store.addToBasket({ kind: "material", refId: "m1", label: "资料一" });
    const hold = deferred<Awaited<ReturnType<RailClient["deliverBasket"]>>>();
    m.deliverBasket.mockReturnValueOnce(hold.promise);
    const first = store.deliverBasket({ target: "seat", targetSessionUid: "s2", instruction: "请参考" });
    expect(store.getState().basket.sending).toBe(true);
    const second = store.deliverBasket({ target: "seat", targetSessionUid: "s2", instruction: "请参考" });
    expect(m.deliverBasket).toHaveBeenCalledTimes(1);
    hold.resolve({ state: "queued", message: "已投递到会话队列", targetSessionUid: "s2", itemCount: 1, requestId: "req-1", deduplicated: true });
    await Promise.all([first, second]);
    expect(m.deliverBasket).toHaveBeenCalledWith(expect.objectContaining({
      fromSessionUid: "s1", target: "seat", targetSessionUid: "s2", instruction: "请参考", requestId: "req-1",
      items: [expect.objectContaining({ kind: "material", refId: "m1", label: "资料一" })],
    }));
    expect(store.getState().basket.items).toEqual([]);
    expect(store.getState().basket.lastResult?.message).toBe("已投递到会话队列");
    expect(store.getState().basket.sending).toBe(false);
  });

  it("投递失败保留篮子并可再次投递", async () => {
    const { m, store } = await setup();
    store.addToBasket({ kind: "text", label: "批注意见", text: "改稿" });
    m.deliverBasket.mockRejectedValueOnce(new Error("网络断了"));
    await store.deliverBasket({ target: "current" });
    expect(store.getState().basket.items).toHaveLength(1);
    expect(store.getState().basket.error).toBe("网络断了");
    expect(store.getState().basket.sending).toBe(false);
  });
});

describe("sidebar rail store — 收件箱与职能", () => {
  it("answerQuestion 正确传 answers 并刷新 inbox，pendingCount 角标同步更新", async () => {
    const { m, store } = await setup();
    const answers = [{ id: "q1", selected: ["选项一"], custom: "补充" }];
    m.listInbox.mockResolvedValue({ items: [], pendingCount: 0, notes: [] });
    await store.answerQuestion("t1", answers);
    expect(m.answerQuestion).toHaveBeenCalledWith("t1", { answers, requestId: "req-1" });
    expect(m.listInbox.mock.calls.length).toBeGreaterThan(1);
    expect(store.getState().inbox?.pendingCount).toBe(0);
    expect(store.getState().context?.pendingCount).toBe(0);
    expect(store.getState().actionMessage).toBeTruthy();
  });

  it("decideApproval 参数为 decision:approved + scope:once，成功后刷新 inbox", async () => {
    const { m, store } = await setup();
    await store.decideApproval("a1", "approved", "once");
    expect(m.decideApproval).toHaveBeenCalledWith("a1", { decision: "approved", scope: "once" });
    expect(m.listInbox.mock.calls.length).toBeGreaterThan(1);
  });

  it("mountFunction 后用返回的 mountedFunctions 刷新 context", async () => {
    const { m, store } = await setup();
    m.mountFunction.mockResolvedValue({ mountedFunctions: [{ functionId: "f1", title: "职能一" }] });
    await store.mountFunction("f1");
    expect(m.mountFunction).toHaveBeenCalledWith("f1", { sessionUid: "s1" });
    expect(store.getState().context?.mountedFunctions).toEqual([{ functionId: "f1", title: "职能一" }]);
    expect(store.getState().actionMessage).toContain("下一轮对话生效");
  });
});

describe("sidebar rail client — 请求层", () => {
  function fakeFetch(payload: unknown, status = 200) {
    return vi.fn(async () => new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } })) as unknown as typeof fetch;
  }

  it("deleteNote 把 baseRevision 放 query；正常信封返回 data", async () => {
    const fetchImpl = fakeFetch({ ok: true, data: { note: note({ deletedAt: TS }) }, error: null });
    const client = createRailClient({ fetchImpl });
    const out = await client.deleteNote("n 1", 5);
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/superfish/api/n1/rail/notes/n%201?baseRevision=5");
    expect(init.method).toBe("DELETE");
    expect(out.deletedAt).toBe(TS);
  });

  it("非 ok 信封抛出带 status/code 的中文错误；网络失败不抛未捕获", async () => {
    const fetchImpl = fakeFetch({ ok: false, data: null, error: { code: "RAIL_NOTE_CONFLICT", message: "便签已在别处更新" } }, 409);
    const client = createRailClient({ fetchImpl });
    await expect(client.getContext("s1")).rejects.toMatchObject({ message: "便签已在别处更新", status: 409, code: "RAIL_NOTE_CONFLICT" });
    const broken = vi.fn(async () => { throw new Error("boom"); }) as unknown as typeof fetch;
    await expect(createRailClient({ fetchImpl: broken }).getContext("s1")).rejects.toThrow("无法连接服务，请检查网络后重试");
  });

  it("buildSnapshotStreamUrl 是 n1/file 的 deliveryId 流地址（含可选 blob）", () => {
    expect(buildSnapshotStreamUrl("d1")).toBe("/superfish/api/n1/file?deliveryId=d1");
    expect(buildSnapshotStreamUrl("d1", "ab".repeat(32))).toContain("deliveryId=d1&blob=");
  });
});

describe("sidebar rail store — 乱序响应防覆盖（epoch 守卫）", () => {
  it("两次 loadContext 后发先回：保留第二次结果，先发慢回被丢弃", async () => {
    const { m, store } = await setup();
    const slow = deferred<RailContextDto>();
    const fast = deferred<RailContextDto>();
    m.getContext.mockReturnValueOnce(slow.promise).mockReturnValueOnce(fast.promise);
    const pSlow = store.loadContext();
    const pFast = store.loadContext();
    fast.resolve({ ...context, sessionTitle: "新标题" });
    await pFast;
    expect(store.getState().context?.sessionTitle).toBe("新标题");
    slow.resolve({ ...context, sessionTitle: "旧标题" });
    await pSlow;
    expect(store.getState().context?.sessionTitle).toBe("新标题");
  });

  it("两次 loadOutcomes / loadNotes 后发先回：第二次的结果不被第一次覆盖", async () => {
    const { m, store } = await setup();
    const slowOutcome = deferred<Awaited<ReturnType<RailClient["listOutcomes"]>>>();
    const fastOutcome = deferred<Awaited<ReturnType<RailClient["listOutcomes"]>>>();
    m.listOutcomes.mockReturnValueOnce(slowOutcome.promise).mockReturnValueOnce(fastOutcome.promise);
    const p1 = store.loadOutcomes();
    const p2 = store.loadOutcomes();
    fastOutcome.resolve({ items: [{ outcomeId: "new", name: "新成果", status: "review", updatedAt: TS, versions: [] }], total: 1, filter: "review" });
    await p2;
    slowOutcome.resolve({ items: [{ outcomeId: "old", name: "旧成果", status: "review", updatedAt: TS, versions: [] }], total: 1, filter: "review" });
    await p1;
    expect(store.getState().outcomes.items[0]?.outcomeId).toBe("new");

    const slowNotes = deferred<Awaited<ReturnType<RailClient["listNotes"]>>>();
    const fastNotes = deferred<Awaited<ReturnType<RailClient["listNotes"]>>>();
    m.listNotes.mockReturnValueOnce(slowNotes.promise).mockReturnValueOnce(fastNotes.promise);
    const p3 = store.loadNotes();
    const p4 = store.loadNotes();
    fastNotes.resolve({ items: [note({ noteId: "new-note" })], total: 1 });
    await p4;
    slowNotes.resolve({ items: [note({ noteId: "old-note" })], total: 1 });
    await p3;
    expect(store.getState().notes.items[0]?.noteId).toBe("new-note");
  });

  it("切会话后旧会话迟到响应不覆盖新会话（含 sessionUid）", async () => {
    const { m, store } = await setup();
    const stale = deferred<RailContextDto>();
    m.getContext.mockImplementation((uid: string) => uid === "s1"
      ? stale.promise
      : Promise.resolve({ ...context, sessionUid: "s2", hostSessionId: "h2", sessionTitle: "会话二" }));
    const pOld = store.loadContext();
    const pSwitch = store.setSessionUid("s2");
    await pSwitch;
    expect(store.getState().context?.sessionTitle).toBe("会话二");
    stale.resolve({ ...context, sessionTitle: "旧会话标题" });
    await pOld;
    expect(store.getState().context?.sessionTitle).toBe("会话二");
    expect(store.getState().sessionUid).toBe("s2");
  });
});

describe("G5b Codex review race and resilience guards", () => {
  it("findRailSessionUidByHostSession skips an unreadable project and finds binding in a later project", async () => {
    const fakeFetch = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.endsWith("/n1/projects")) return { ok: true, status: 200, json: async () => ({ ok: true, data: [{ id: "p-bad" }, { id: "p-good" }], error: null }) } as any;
      if (u.includes("/n1/projects/p-bad/sessions")) return { ok: false, status: 500, json: async () => ({ ok: false, data: null, error: { code: "BOOM", message: "项目一读取失败" } }) } as any;
      if (u.includes("/n1/projects/p-good/sessions")) return { ok: true, status: 200, json: async () => ({ ok: true, data: { items: [{ sessionUid: "su-found", hostSessionId: "h-target" }] }, error: null }) } as any;
      throw new Error("unexpected url " + u);
    });
    const found = await findRailSessionUidByHostSession("h-target", { fetchImpl: fakeFetch as any });
    expect(found).toBe("su-found");
  });

  it("readApiData preserves server error.message on non-ok envelope", async () => {
    const fakeFetch = vi.fn(async () => ({ ok: false, status: 403, json: async () => ({ ok: false, data: null, error: { code: "FORBIDDEN", message: "项目列表无权限读取" } }) }) as any);
    await expect(listBoundRailSessions({ fetchImpl: fakeFetch as any })).rejects.toThrow("项目列表无权限读取");
  });

  it("deliverBasket keeps basket items added while a delivery is in flight", async () => {
    const { m, store } = await setup();
    const hold = deferred<Awaited<ReturnType<RailClient["deliverBasket"]>>>();
    m.deliverBasket.mockReturnValueOnce(hold.promise);
    store.addToBasket({ kind: "note", refId: "n-first", label: "先加的便签" });
    const sending = store.deliverBasket({ target: "current" });
    expect(store.getState().basket.sending).toBe(true);
    store.addToBasket({ kind: "material", refId: "m-second", label: "发送中途新加的资料" });
    hold.resolve({ state: "queued", message: "已投递", targetSessionUid: "s1", itemCount: 1, requestId: "req-1", deduplicated: false });
    await sending;
    const left = store.getState().basket.items;
    expect(left.map(i => i.refId)).toEqual(["m-second"]);
  });

  it("mountFunction invalidates an in-flight stale loadContext so mountedFunctions is not rolled back", async () => {
    const { m, store } = await setup();
    const hold = deferred<RailContextDto>();
    m.getContext.mockReturnValueOnce(hold.promise);
    const staleRefresh = store.refreshAll();
    m.mountFunction.mockResolvedValueOnce({ mountedFunctions: [{ functionId: "f-new", title: "新挂载职能" }] } as any);
    await store.mountFunction("f-new");
    expect(store.getState().context?.mountedFunctions.map(f => f.functionId)).toEqual(["f-new"]);
    hold.resolve({ ...context, mountedFunctions: [] });
    await staleRefresh;
    expect(store.getState().context?.mountedFunctions.map(f => f.functionId)).toEqual(["f-new"]);
  });
});


describe("G5b-notes Codex review store-notes safety guards", () => {
  it("saveNote keeps keystrokes typed during save flight and refreshes baseRevision for next save", async () => {
    const { m, store } = await setup();
    const hold = deferred<RailNoteDto>();
    m.updateNote.mockReturnValueOnce(hold.promise);
    store.editNoteLocal("n1", { body: "第一版输入" });
    const saving = store.saveNote("n1");
    store.editNoteLocal("n1", { body: "保存途中新打的字" });
    hold.resolve(note({ body: "第一版输入", baseRevision: 2 }));
    await saving;
    let s = store.getState().notes;
    expect(s.drafts.n1?.body).toBe("保存途中新打的字");
    expect(s.dirtyIds).toContain("n1");
    expect(s.items[0].baseRevision).toBe(2);
    expect(s.savingIds).not.toContain("n1");

    m.updateNote.mockResolvedValueOnce(note({ body: "保存途中新打的字", baseRevision: 3 }));
    await store.saveNote("n1");
    expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 2, patch: expect.objectContaining({ body: "保存途中新打的字" }) });
    s = store.getState().notes;
    expect(s.drafts.n1).toBeUndefined();
    expect(s.dirtyIds).not.toContain("n1");
  });

  it("scope loadNotes preserves unsaved drafts while explicit reloadNotes discards them", async () => {
    const { m, store } = await setup();
    store.editNoteLocal("n1", { body: "切换范围也不能丢的草稿" });
    m.listNotes.mockResolvedValue({ items: [note()], total: 1 });
    await store.setNotesScope("project");
    expect(store.getState().notes.drafts.n1?.body).toBe("切换范围也不能丢的草稿");
    expect(store.getState().notes.dirtyIds).toContain("n1");
    await store.reloadNotes();
    expect(store.getState().notes.drafts).toEqual({});
    expect(store.getState().notes.dirtyIds).toEqual([]);
  });

  it("saveNote refuses to save over an unresolved conflict and validates baseRevision", async () => {
    const { m, store } = await setup();
    m.updateNote.mockRejectedValueOnce(Object.assign(new Error("版本冲突"), { status: 409 }));
    store.editNoteLocal("n1", { body: "本地冲突稿" });
    await store.saveNote("n1");
    expect(store.getState().notes.conflictIds).toContain("n1");
    m.updateNote.mockClear();
    await store.saveNote("n1");
    expect(m.updateNote).not.toHaveBeenCalled();
    expect(store.getState().notes.drafts.n1?.body).toBe("本地冲突稿");
  });

  it("sendNote concurrent with saveNote never invalidates save result or hijacks baseRevision", async () => {
    const { m, store } = await setup();
    const saveHold = deferred<RailNoteDto>();
    const sendHold = deferred<{ note: RailNoteDto; receipt: { state: "queued"; message: string; targetSessionUid: string } }>();
    m.updateNote.mockReturnValueOnce(saveHold.promise);
    m.sendNote.mockReturnValueOnce(sendHold.promise);
    store.editNoteLocal("n1", { body: "并发保存正文" });
    const sp = store.saveNote("n1");
    const ep = store.sendNote("n1");
    sendHold.resolve({ note: note({ baseRevision: 99, lastSentAt: TS, lastSentStatus: "queued" }), receipt: { state: "queued", message: "已投递到会话队列", targetSessionUid: "s1" } });
    await ep;
    expect(store.getState().notes.items[0].baseRevision).toBe(1);
    saveHold.resolve(note({ body: "并发保存正文", baseRevision: 2 }));
    await sp;
    const s = store.getState().notes;
    expect(s.items[0].baseRevision).toBe(2);
    expect(s.drafts.n1).toBeUndefined();
    expect(s.savingIds).not.toContain("n1");
  });

  it("createNote and saveNote block concurrent re-entry to prevent duplicate rows and double-save 409", async () => {
    const { m, store } = await setup();
    const cHold = deferred<RailNoteDto>();
    m.createNote.mockReturnValueOnce(cHold.promise);
    const p1 = store.createNote({ body: "只建一张" });
    const p2 = store.createNote({ body: "只建一张" });
    expect(m.createNote).toHaveBeenCalledTimes(1);
    cHold.resolve(note({ noteId: "n-only", body: "只建一张" }));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1?.noteId).toBe("n-only");
    expect(r2).toBeNull();
    expect(store.getState().notes.items.filter(i => i.noteId === "n-only")).toHaveLength(1);

    const sHold = deferred<RailNoteDto>();
    m.updateNote.mockReturnValueOnce(sHold.promise);
    store.editNoteLocal("n1", { body: "只存一次" });
    const sp1 = store.saveNote("n1");
    const sp2 = store.saveNote("n1");
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    sHold.resolve(note({ body: "只存一次", baseRevision: 2 }));
    await Promise.all([sp1, sp2]);
    expect(store.getState().notes.savingIds).toEqual([]);
  });
});
