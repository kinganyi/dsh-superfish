// @vitest-environment jsdom
/** W24 sidebar-rail bug fixes: conflict-reload draft retention, explicit note target + save-first, unblockedLive. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSidebarRailStore } from "../src/client/sidebar-rail/store.ts";
import { clearRememberedViewTabs } from "../src/client/sidebar-rail/state.ts";
import type { RailClient } from "../src/client/sidebar-rail/client.ts";
import type { RailContextDto, RailNoteDto } from "../src/shared/sidebar-rail-contract.ts";

afterEach(() => { clearRememberedViewTabs(); });
const TS = "2026-12-27T10:00:00.000Z";
const context: RailContextDto = {
  sessionUid: "s1", hostSessionId: "h1", sessionTitle: "会话一", projectId: "p1", projectName: "项目一",
  botId: "b1", botName: "小鲸", role: "worker", roleLabel: "执行", streamId: "st1", executorLabel: "本机",
  mountedFunctions: [], pendingCount: 0,
};
function note(patch: Partial<RailNoteDto> = {}): RailNoteDto {
  return { noteId: "n1", sessionUid: "s1", projectId: "p1", title: "标题", body: "原文", color: "yellow", pinned: false,
    done: false, shareWithBot: false, libraryItemId: null, librarySync: null, baseRevision: 1, deletedAt: null,
    lastSentAt: null, lastSentStatus: null, createdAt: TS, updatedAt: TS, sourceSessionTitle: null, ...patch };
}
function mocks(over: Record<string, unknown> = {}) {
  return {
    getContext: vi.fn(async () => context), getContextReceipt: vi.fn(), listFunctions: vi.fn(async () => ({ items: [] })),
    mountFunction: vi.fn(), unmountFunction: vi.fn(), listOutcomes: vi.fn(async () => ({ items: [], total: 0, filter: "review" as const })),
    listNotes: vi.fn(async () => ({ items: [], total: 0 })), createNote: vi.fn(), updateNote: vi.fn(), deleteNote: vi.fn(),
    restoreNote: vi.fn(), sendNote: vi.fn(async () => ({ note: note({ lastSentAt: TS, lastSentStatus: "queued" as const }),
      receipt: { state: "queued" as const, message: "已投递到会话队列", targetSessionUid: "s1" } })),
    syncNotes: vi.fn(), searchMaterials: vi.fn(), getMaterialDetail: vi.fn(), authorizeMaterial: vi.fn(),
    deliverBasket: vi.fn(), listInbox: vi.fn(async () => ({ items: [], pendingCount: 0, notes: [] })),
    answerQuestion: vi.fn(async () => ({ ticketId: "t1", status: "answered" as const, unblockedLive: false })),
    decideApproval: vi.fn(), getArtifactSnapshot: vi.fn(), captureArtifactSnapshot: vi.fn(), reviewAnnotation: vi.fn(),
    listProjectSessions: vi.fn(async () => []), ...over,
  };
}

describe("W24 Bug4 冲突重载只清冲突项，其它草稿保留", () => {
  it("reloadNotes(noteId) keeps other notes' drafts; only the conflicted note is reset", async () => {
    let list = [note({ noteId: "n1", baseRevision: 1 }), note({ noteId: "n2", baseRevision: 1 })];
    const m = mocks({ listNotes: vi.fn(async () => ({ items: list, total: 2 })) });
    m.updateNote.mockRejectedValue(Object.assign(new Error("便签已被其他窗口修改"), { status: 409 }));
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "req-1" });
    await store.setSessionUid("s1");
    store.editNoteLocal("n1", { body: "本地1" });
    store.editNoteLocal("n2", { body: "本地2" });
    await store.saveNote("n1");
    expect(store.getState().notes.conflictIds).toContain("n1");
    list = [note({ noteId: "n1", baseRevision: 2, body: "服务端新" }), note({ noteId: "n2", baseRevision: 1 })];
    await store.reloadNotes("n1");
    const s = store.getState().notes;
    expect(s.conflictIds).not.toContain("n1");
    expect(s.drafts.n1).toBeUndefined();
    expect(s.items.find(x => x.noteId === "n1")!.body).toBe("服务端新");
    expect(s.drafts.n2).toEqual({ body: "本地2" });
    expect(s.dirtyIds).toContain("n2");
  });
});

describe("W24 Bug3 跨会话便签名确目标与脏稿先保存", () => {
  it("sendNote(noteId, targetSessionUid) sends targetSessionUid and saves dirty draft first", async () => {
    const other = note({ noteId: "n1", sessionUid: "s2", sourceSessionTitle: "会话二", title: "别处便签" });
    const m = mocks({ listNotes: vi.fn(async () => ({ items: [other], total: 1 })) });
    m.updateNote.mockResolvedValue(note({ noteId: "n1", sessionUid: "s2", body: "本地改", baseRevision: 2 }));
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "req-1" });
    await store.setSessionUid("s1");
    await store.setNotesScope("project");
    store.editNoteLocal("n1", { body: "本地改" });
    await store.sendNote("n1", "s1");
    expect(m.updateNote).toHaveBeenCalledWith("n1", { baseRevision: 1, patch: { body: "本地改" } });
    expect(m.sendNote).toHaveBeenCalledWith("n1", { requestId: "req-1", targetSessionUid: "s1" });
  });

  it("a failed save blocks the send and tells the user", async () => {
    const other = note({ noteId: "n1", sessionUid: "s2", sourceSessionTitle: "会话二" });
    const m = mocks({ listNotes: vi.fn(async () => ({ items: [other], total: 1 })) });
    m.updateNote.mockRejectedValue(new Error("保存挂了"));
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "req-1" });
    await store.setSessionUid("s1");
    store.editNoteLocal("n1", { body: "本地改" });
    await store.sendNote("n1", "s1");
    expect(m.sendNote).not.toHaveBeenCalled();
    expect(store.getState().notes.error).toContain("未发送");
  });
});

describe("W24 Bug6 回答提问 unblockedLive 如实显示", () => {
  it("unblockedLive=true says the other session continued; false does not overclaim", async () => {
    const m1 = mocks({ answerQuestion: vi.fn(async () => ({ ticketId: "t1", status: "answered" as const, unblockedLive: true })) });
    const s1 = createSidebarRailStore(m1 as unknown as RailClient, { uuid: () => "r" });
    await s1.setSessionUid("s1");
    await s1.answerQuestion("t1", []);
    expect(s1.getState().actionMessage).toContain("答案已保存");
    expect(s1.getState().actionMessage).toContain("对方会话已继续运行");
    const m2 = mocks({ answerQuestion: vi.fn(async () => ({ ticketId: "t1", status: "answered" as const, unblockedLive: false })) });
    const s2 = createSidebarRailStore(m2 as unknown as RailClient, { uuid: () => "r" });
    await s2.setSessionUid("s1");
    await s2.answerQuestion("t1", []);
    expect(s2.getState().actionMessage).toContain("答案已保存");
    expect(s2.getState().actionMessage).not.toContain("继续运行");
  });
});
