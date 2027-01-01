// @vitest-environment jsdom
/** W4 G5a Y5 便签语义分离 UI：分享说明 + 同步到项目资料库独立开关。 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SidebarRailView } from "../src/client/sidebar-rail/index.tsx";
import { createSidebarRailStore } from "../src/client/sidebar-rail/store.ts";
import { clearRememberedViewTabs } from "../src/client/sidebar-rail/state.ts";
import { getLibraryStore, resetLibraryStores } from "../src/client/library-core/store.ts";
import type { RailClient } from "../src/client/sidebar-rail/client.ts";
import type { RailContextDto, RailNoteDto } from "../src/shared/sidebar-rail-contract.ts";

afterEach(() => { cleanup(); clearRememberedViewTabs(); resetLibraryStores(); });
const TS = "2026-12-26T10:00:00.000Z";
const context: RailContextDto = {
  sessionUid: "s1", hostSessionId: "h1", sessionTitle: "会话一", projectId: "p1", projectName: "项目一",
  botId: "b1", botName: "小鲸", role: "worker", roleLabel: "执行", streamId: "st1", executorLabel: "本机",
  mountedFunctions: [], pendingCount: 0,
};
function note(patch: Partial<RailNoteDto> = {}): RailNoteDto {
  return {
    noteId: "n1", sessionUid: "s1", projectId: "p1", title: "标题", body: "原文", color: "yellow", pinned: false,
    done: false, shareWithBot: false, syncToLibrary: true, libraryItemId: null, librarySync: null, baseRevision: 1,
    deletedAt: null, lastSentAt: null, lastSentStatus: null, createdAt: TS, updatedAt: TS, sourceSessionTitle: null, ...patch,
  };
}
function mocks() {
  return {
    getContext: vi.fn(async () => context), getContextReceipt: vi.fn(), listFunctions: vi.fn(async () => ({ items: [] })),
    mountFunction: vi.fn(), unmountFunction: vi.fn(), listOutcomes: vi.fn(async () => ({ items: [], total: 0, filter: "review" as const })),
    listNotes: vi.fn(async () => ({ items: [note()], total: 1 })), createNote: vi.fn(async () => note({ noteId: "n2" })),
    updateNote: vi.fn(async () => note({ baseRevision: 2, syncToLibrary: false })), deleteNote: vi.fn(), restoreNote: vi.fn(async () => note()),
    sendNote: vi.fn(async () => ({ note: note(), receipt: { state: "queued" as const, message: "已投递到会话队列", targetSessionUid: "s1" } })),
    syncNotes: vi.fn(), searchMaterials: vi.fn(async () => ({ items: [], total: 0, limit: 30, query: null, kind: "all" as const })),
    getMaterialDetail: vi.fn(), authorizeMaterial: vi.fn(), deliverBasket: vi.fn(),
    listInbox: vi.fn(async () => ({ items: [], pendingCount: 0, notes: [] })), answerQuestion: vi.fn(),
    decideApproval: vi.fn(), getArtifactSnapshot: vi.fn(), captureArtifactSnapshot: vi.fn(), reviewAnnotation: vi.fn(),
    listProjectSessions: vi.fn(async () => []),
  };
}
async function setup() {
  const m = mocks();
  resetLibraryStores();
  getLibraryStore("p1", { client: {
    snapshot: vi.fn(async () => ({ items: [], projects: [], members: [], supported: true, sources: [] })),
    mutate: vi.fn(async () => ({ saved: true as const, id: "x" })), source: vi.fn(async () => ({ title: "", text: "", truncated: false })),
    authorizeForSession: vi.fn(async () => ({ ok: true, message: "已授权本会话使用该凭据。", credentialExposed: false as const })),
  } as never });
  const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "req-1" });
  await store.setSessionUid("s1");
  return { m, store };
}

describe("Y5 便签分享语义分离 UI", () => {
  it("Y5: 分享开关用简洁标签并在工具提示中说明自动带入上下文；同步到项目资料库仍是独立开关并写回 patch", async () => {
    const { m, store } = await setup();
    render(<SidebarRailView store={store} />);
    fireEvent.click(screen.getByRole("button", { name: /^提示词便签/ }));
    const card = screen.getByLabelText("便签-n1");
    fireEvent.click(card.querySelector(".sfr-note-summary")!);
    const shareBox = within(card).getByRole("checkbox", { name: "允许伙伴参考" }) as HTMLInputElement;
    expect(shareBox.checked).toBe(false);
    expect(shareBox.closest("label")?.getAttribute("title")).toBe("允许本会话伙伴参考：自动带入本会话伙伴的上下文，标记完成后不再带入。");
    expect(card.textContent).not.toContain("自动带入本会话伙伴的上下文；便签标记完成后不再带入。");
    expect(card.textContent).toContain("关闭「允许伙伴参考」后，伙伴不会自动读到这条便签。");
    const syncBox = within(card).getByRole("checkbox", { name: "同步到项目资料库" }) as HTMLInputElement;
    expect((syncBox as HTMLInputElement).checked).toBe(true);
    fireEvent.click(syncBox);
    await waitFor(() => expect(m.updateNote).toHaveBeenCalledWith("n1", { baseRevision: 1, patch: { syncToLibrary: false } }));
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    expect(shareBox.checked).toBe(false);
  });
});
