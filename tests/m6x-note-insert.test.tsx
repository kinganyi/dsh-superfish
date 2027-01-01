// @vitest-environment jsdom
/**
 * m6x-note-insert：便签右侧操作区「追加到当前会话输入区」小图标按钮契约测试。
 * 正向：按钮位置/aria/title/SVG 图标、复用 selectedText（当前草稿值，标题+换行+正文或纯正文）、
 *       有 writer 与 hostSessionId 时只写草稿一次、成功提示「已追加到当前会话输入区，未发送」经 Feedback portal 独立显示并自动消失、
 *       真实 createHostDraftWriter 的 whenDraftExists="append" 不覆盖既有输入草稿、绝不发送。
 * 反向：无 writer / 无 hostSessionId（空串与 null）时不调用 writer、不假成功，复制内容兜底；
 *       writer 失败/抛错/宿主 blocked、剪贴板拒绝/不可用均如实提示；失败提示独立浮层持久可关闭并保留复制入口。
 *       不删便签、不清草稿、不改自动保存状态；折叠/展开共用一条状态，卸载/切会话清理定时与 portal。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SidebarRailView } from "../src/client/sidebar-rail/index.tsx";
import { createSidebarRailStore } from "../src/client/sidebar-rail/store.ts";
import { clearRememberedViewTabs } from "../src/client/sidebar-rail/state.ts";
import { getLibraryStore, resetLibraryStores } from "../src/client/library-core/store.ts";
import { NOTES_COMPOSER_CSS } from "../src/client/sidebar-rail/notes-pane.tsx";
import {
  createHostDraftWriter, getActiveHostDraftWriter, setActiveHostDraftWriter,
  type HostDraftWriter,
} from "../src/client/forward/hostDraftWriter.ts";
import type { RailClient } from "../src/client/sidebar-rail/client.ts";
import type { RailContextDto, RailNoteDto } from "../src/shared/sidebar-rail-contract.ts";

const INSERT_LABEL = "追加到当前会话输入区";
const INSERT_SUCCESS = "已追加到当前会话输入区，未发送";
const TS = "2026-12-27T10:00:00.000Z";
const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");

afterEach(() => {
  cleanup();
  setActiveHostDraftWriter(null);
  vi.useRealTimers();
  clearRememberedViewTabs();
  resetLibraryStores();
  if (originalClipboardDescriptor) Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
  else delete (navigator as { clipboard?: unknown }).clipboard;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function contextFor(uid: string, patch: Partial<RailContextDto> = {}): RailContextDto {
  return {
    sessionUid: uid, hostSessionId: `host-${uid}`, sessionTitle: uid === "s2" ? "会话二" : "会话一",
    projectId: "p1", projectName: "项目一", botId: "b1", botName: "小鲸", role: "worker", roleLabel: "执行",
    streamId: "st1", executorLabel: "本机", mountedFunctions: [], pendingCount: 0, ...patch,
  };
}

function note(patch: Partial<RailNoteDto> = {}): RailNoteDto {
  return {
    noteId: "n1", sessionUid: "s1", projectId: "p1", title: "标题", body: "原文", color: "yellow", pinned: false,
    done: false, shareWithBot: false, libraryItemId: null, librarySync: null, baseRevision: 1, deletedAt: null,
    lastSentAt: null, lastSentStatus: null, createdAt: TS, updatedAt: TS, sourceSessionTitle: null, ...patch,
  };
}

function createRailMocks(options: { notes?: RailNoteDto[]; contextPatch?: Partial<RailContextDto> } = {}) {
  const server: Record<string, RailNoteDto[]> = {
    s1: (options.notes ?? [note()]).map(item => ({ ...item })),
  };
  const locate = (noteId: string): { uid: string; index: number; item: RailNoteDto } => {
    for (const [uid, list] of Object.entries(server)) {
      const index = list.findIndex(item => item.noteId === noteId);
      if (index >= 0) return { uid, index, item: list[index]! };
    }
    throw Object.assign(new Error("找不到该便签，可能已被删除。"), { status: 404 });
  };
  const getContext = vi.fn(async (uid: string) => contextFor(uid, uid === "s1" ? (options.contextPatch ?? {}) : {}));
  const listNotes = vi.fn(async (uid: string) => ({
    items: (server[uid] ?? []).map(item => ({ ...item })), total: (server[uid] ?? []).length,
  }));
  const updateNote = vi.fn(async (noteId: string, input: { baseRevision: number; patch: Partial<RailNoteDto> }) => {
    const found = locate(noteId);
    const updated: RailNoteDto = { ...found.item, ...input.patch, baseRevision: found.item.baseRevision + 1 };
    server[found.uid]![found.index] = updated;
    return updated;
  });
  const deleteNote = vi.fn(async (noteId: string) => {
    const found = locate(noteId);
    server[found.uid] = server[found.uid]!.filter(item => item.noteId !== noteId);
    return { ...found.item, deletedAt: TS };
  });
  const sendNote = vi.fn(async (noteId: string) => ({
    note: locate(noteId).item,
    receipt: { state: "queued" as const, message: "已投递到会话队列", targetSessionUid: "s1" },
  }));
  const deliverBasket = vi.fn(async () => ({ state: "queued" as const }));
  const m = {
    getContext,
    getContextReceipt: vi.fn(),
    listFunctions: vi.fn(async () => ({ items: [] })),
    mountFunction: vi.fn(),
    unmountFunction: vi.fn(),
    listOutcomes: vi.fn(async () => ({ items: [], total: 0, filter: "review" as const })),
    listNotes,
    createNote: vi.fn(async () => { throw new Error("本测试不新建便签"); }),
    updateNote,
    deleteNote,
    restoreNote: vi.fn(async (noteId: string) => locate(noteId).item),
    sendNote,
    syncNotes: vi.fn(),
    searchMaterials: vi.fn(async () => ({ items: [], total: 0, limit: 30, query: null, kind: "all" as const })),
    getMaterialDetail: vi.fn(),
    authorizeMaterial: vi.fn(async () => ({ ok: true, message: "ok", credentialExposed: false as const })),
    deliverBasket,
    listInbox: vi.fn(async () => ({ items: [], pendingCount: 0, notes: [] })),
    answerQuestion: vi.fn(),
    decideApproval: vi.fn(),
    getArtifactSnapshot: vi.fn(),
    captureArtifactSnapshot: vi.fn(),
    reviewAnnotation: vi.fn(),
    listProjectSessions: vi.fn(async () => []),
  };
  return { m, server };
}

async function openNotes(options: { notes?: RailNoteDto[]; contextPatch?: Partial<RailContextDto> } = {}) {
  resetLibraryStores();
  getLibraryStore("p1", { client: {
    snapshot: vi.fn(async () => ({ items: [], projects: [], members: [], supported: true, sources: [] })),
    mutate: vi.fn(async () => ({ saved: true as const, id: "x" })),
    source: vi.fn(async () => ({ title: "", text: "", truncated: false })),
    authorizeForSession: vi.fn(async () => ({ ok: true, message: "ok", credentialExposed: false as const })),
  } as never });
  const { m, server } = createRailMocks(options);
  const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "req-insert-1" });
  await act(async () => { await store.setSessionUid("s1"); });
  const view = render(<SidebarRailView store={store} />);
  fireEvent.click(screen.getByRole("button", { name: /^提示词便签/ }));
  return { m, server, store, unmount: view.unmount };
}

function expandCard(noteId = "n1"): HTMLElement {
  const card = screen.getByLabelText(`便签-${noteId}`);
  fireEvent.click(card.querySelector(".sfr-note-summary")!);
  return screen.getByLabelText(`便签-${noteId}`);
}

function getInsertButton(card: HTMLElement = screen.getByLabelText("便签-n1")): HTMLButtonElement {
  return within(card).getByRole("button", { name: INSERT_LABEL }) as HTMLButtonElement;
}

async function clickInsert(card?: HTMLElement): Promise<void> {
  const button = getInsertButton(card);
  await act(async () => {
    fireEvent.click(button);
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function clickCopy(): Promise<void> {
  const fb = feedbackEl();
  expect(fb).toBeTruthy();
  const button = within(fb as HTMLElement).getByRole("button", { name: "复制内容" });
  await act(async () => {
    fireEvent.click(button);
    await Promise.resolve();
    await Promise.resolve();
  });
}

function stubClipboard(writeText?: (text: string) => Promise<void>) {
  const spy = writeText ? vi.fn(writeText) : undefined;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: spy ? { writeText: spy } : undefined,
  });
  return spy;
}

function feedbackStack(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-testid="sidebar-rail"] .sf-feedback-stack');
}

function feedbackEl(): HTMLElement | null {
  return feedbackStack()?.querySelector<HTMLElement>(".sf-feedback") ?? null;
}

describe("便签追加小图标按钮：位置、无障碍与文本契约", () => {
  it("按钮位于 .sfr-note-actions 内「转发」旁，aria-label/title 精确、带输入箭头小 SVG，样式字号 ≥15px 令牌", async () => {
    await openNotes();
    const card = expandCard();
    const actions = card.querySelector(".sfr-note-actions") as HTMLElement;
    expect(actions).toBeTruthy();
    const forwardBtn = within(actions).getByRole("button", { name: "转发" });
    const insertBtn = getInsertButton(card);
    expect(actions.contains(insertBtn)).toBe(true);
    expect(insertBtn.previousElementSibling).toBe(forwardBtn);
    expect(insertBtn.tagName).toBe("BUTTON");
    expect(insertBtn.getAttribute("type")).toBe("button");
    expect(insertBtn.getAttribute("aria-label")).toBe(INSERT_LABEL);
    expect(insertBtn.getAttribute("title")).toBe(INSERT_LABEL);
    expect(insertBtn.disabled).toBe(false);
    const svg = insertBtn.querySelector("svg");
    expect(svg).toBeTruthy();
    expect(svg?.getAttribute("aria-hidden")).toBe("true");
    // 既有删除/转发入口与无保存按钮约束不变
    expect(within(card).getByRole("button", { name: "删除便签" })).toBeTruthy();
    expect(within(card).queryByRole("button", { name: "保存" })).toBeNull();
    // 样式只用 ≥15px 的字体角色令牌，不含裸小字号 px
    expect(NOTES_COMPOSER_CSS).not.toMatch(/font-size:\s*\d+px/);
    expect(NOTES_COMPOSER_CSS).toContain("button.sfr-note-insert {");
    expect(NOTES_COMPOSER_CSS).toContain(".sfr-root .sf-feedback .sfr-note-insert-copy {");
    expect(NOTES_COMPOSER_CSS).toMatch(/\.sfr-root \.sf-feedback \.sfr-note-insert-copy \{[^}]*font-size:var\(--sf-font-meta,15px\)/);
    // 旧的流式反馈条已彻底移除，不再有撑开卡片高度的 DOM/样式
    expect(NOTES_COMPOSER_CSS).not.toContain(".sfr-note-insert-bar");
    expect(NOTES_COMPOSER_CSS).not.toContain(".sfr-note-insert-feedback");
  });

  it("有 writer 与 hostSessionId 时只调用一次，文本为当前草稿 selectedText（标题+换行+正文），成功提示精确且不发送/不删/不清草稿/不改保存状态", async () => {
    const { m, store } = await openNotes({ notes: [note({ title: "原标题", body: "原正文" })] });
    vi.useFakeTimers();
    const writerSpy = vi.fn(async (_target: string, _text: string) => ({ ok: true as const, via: "host" as const, message: "ok" }));
    setActiveHostDraftWriter(writerSpy);
    const writeText = stubClipboard(async () => {});

    const card = expandCard();
    const titleInput = within(card).getByLabelText("便签标题-n1") as HTMLInputElement;
    const bodyInput = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    fireEvent.change(titleInput, { target: { value: "  草稿新标题  " } });
    fireEvent.change(bodyInput, { target: { value: "未落库正文第一行\n第二行  " } });

    const notesBefore = store.getState().notes;
    const draftsBefore = JSON.parse(JSON.stringify(notesBefore.drafts));
    const dirtyBefore = [...notesBefore.dirtyIds];
    const updateCallsBefore = m.updateNote.mock.calls.length;
    const expectedText = "草稿新标题\n未落库正文第一行\n第二行  ";

    await clickInsert(card);

    expect(writerSpy).toHaveBeenCalledTimes(1);
    expect(writerSpy).toHaveBeenCalledWith("host-s1", expectedText);
    expect(getActiveHostDraftWriter()).toBe(writerSpy);
    const successNode = screen.getByText(INSERT_SUCCESS);
    expect(successNode.textContent).toBe(INSERT_SUCCESS);
    expect(feedbackEl()?.textContent).toBe(INSERT_SUCCESS);
    expect(card.contains(feedbackEl())).toBe(false);
    expect(feedbackEl()?.getAttribute("data-tone")).toBe("ok");
    expect(feedbackStack()?.contains(feedbackEl())).toBe(true);
    expect(card.querySelector(".sfr-note-insert-bar")).toBeNull();
    expect(card.querySelector(".sf-feedback")).toBeNull();

    // 不直接发送、不删除、不清空便签草稿、不改变自动保存状态
    expect(m.sendNote).not.toHaveBeenCalled();
    expect(m.deliverBasket).not.toHaveBeenCalled();
    expect(m.deleteNote).not.toHaveBeenCalled();
    expect(m.updateNote.mock.calls.length).toBe(updateCallsBefore);
    expect(store.getState().notes.items.map(item => item.noteId)).toEqual(["n1"]);
    expect(store.getState().notes.drafts).toEqual(draftsBefore);
    expect(store.getState().notes.dirtyIds).toEqual(dirtyBefore);
    expect(store.getState().notes.conflictIds).toEqual([]);
    expect(titleInput.value).toBe("  草稿新标题  ");
    expect(bodyInput.value).toBe("未落库正文第一行\n第二行  ");
    expect(card.getAttribute("data-expanded")).toBe("true");
    expect(writeText).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
  });

  it("selectedText 分支一致：标题空白或与正文相同只追加正文原文，标题不同则标题换行拼接正文", async () => {
    // 1) 标题仅空白 -> 正文原样（含首尾空白）
    const first = await openNotes({ notes: [note({ title: "   ", body: "  纯正文保留空白  \n第二行" })] });
    const writer1 = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "ok" }));
    setActiveHostDraftWriter(writer1);
    await clickInsert(expandCard());
    expect(writer1).toHaveBeenCalledTimes(1);
    expect(writer1).toHaveBeenLastCalledWith("host-s1", "  纯正文保留空白  \n第二行");

    cleanup();
    setActiveHostDraftWriter(null);

    // 2) 标题与正文相同（去空白比较） -> 正文原文
    await openNotes({ notes: [note({ title: "同文", body: "同文" })] });
    const writer2 = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "ok" }));
    setActiveHostDraftWriter(writer2);
    await clickInsert(expandCard());
    expect(writer2).toHaveBeenCalledTimes(1);
    expect(writer2).toHaveBeenLastCalledWith("host-s1", "同文");

    cleanup();
    setActiveHostDraftWriter(null);
    void first;

    // 3) 标题非空且不同，正文仅空白 -> 仅标题
    await openNotes({ notes: [note({ title: "独立标题", body: "   " })] });
    const writer3 = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "ok" }));
    setActiveHostDraftWriter(writer3);
    await clickInsert(expandCard());
    expect(writer3).toHaveBeenCalledTimes(1);
    expect(writer3).toHaveBeenLastCalledWith("host-s1", "独立标题");
  });

  it("接入真实 createHostDraftWriter：requestDraftInitialization 收到 whenDraftExists=append，既有宿主草稿保留追加且不发送", async () => {
    let hostDraft = "用户已经写了一半的草稿";
    const requestDraftInitialization = vi.fn((_binding: unknown, options: { prompt: string; whenDraftExists: "append" }) => {
      if (options.whenDraftExists === "append") {
        hostDraft = hostDraft ? `${hostDraft}\n${options.prompt}` : options.prompt;
      } else {
        // 覆盖分支（本契约绝不应走到）
        hostDraft = options.prompt;
      }
      return "applied" as const;
    });
    const release = vi.fn();
    const retain = vi.fn(() => ({ binding: { sessionId: "host-s1" }, release }));
    const openSession = vi.fn();
    const ctx = {
      get(name: string): unknown {
        if (name === "sessions") return { retain };
        if (name === "conversation") return { input: { requestDraftInitialization } };
        if (name === "uiWorkspace") return { openSession };
        return undefined;
      },
    };
    const realWriter = createHostDraftWriter(ctx);
    expect(realWriter).toBeTruthy();
    setActiveHostDraftWriter(realWriter);
    const fetchSpy = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, data: [] }) }));
    vi.stubGlobal("fetch", fetchSpy);

    const { m } = await openNotes({ notes: [note({ title: "便签标题", body: "便签正文" })] });
    await clickInsert(expandCard());

    expect(requestDraftInitialization).toHaveBeenCalledTimes(1);
    expect(requestDraftInitialization).toHaveBeenCalledWith(
      { sessionId: "host-s1" },
      { prompt: "便签标题\n便签正文", whenDraftExists: "append" },
    );
    // 既有草稿未被覆盖，追加在其后
    expect(hostDraft).toBe("用户已经写了一半的草稿\n便签标题\n便签正文");
    expect(hostDraft.startsWith("用户已经写了一半的草稿")).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    expect(openSession).toHaveBeenCalledWith("host-s1");
    expect(screen.getByText(INSERT_SUCCESS)).toBeTruthy();
    // 绝不调用直接发送接口
    expect(m.sendNote).not.toHaveBeenCalled();
    expect(m.deliverBasket).not.toHaveBeenCalled();
    expect(fetchSpy.mock.calls.some(call => String(call[0]).includes("/deliver"))).toBe(false);
  });

  it("宿主草稿缝返回 blocked/preserved 时 writer 返回失败，界面如实提示未成功且不显示已追加", async () => {
    let hostDraft = "原样保留的草稿";
    const requestDraftInitialization = vi.fn(() => "blocked" as const);
    const ctx = {
      get(name: string): unknown {
        if (name === "sessions") return { retain: () => ({ binding: { sessionId: "host-s1" }, release: vi.fn() }) };
        if (name === "conversation") return { input: { requestDraftInitialization } };
        if (name === "uiWorkspace") return { openSession: vi.fn() };
        return undefined;
      },
    };
    setActiveHostDraftWriter(createHostDraftWriter(ctx));
    stubClipboard(async () => {});
    const { m, store } = await openNotes();
    const card = expandCard();
    await clickInsert(card);

    expect(requestDraftInitialization).toHaveBeenCalledTimes(1);
    expect(hostDraft).toBe("原样保留的草稿");
    expect(screen.queryByText(INSERT_SUCCESS)).toBeNull();
    const fb = feedbackEl();
    expect(fb?.textContent).toContain("追加未成功");
    expect(fb?.textContent).toContain("未发送");
    expect(fb?.textContent).toContain("暂不可写入");
    expect(fb?.getAttribute("data-tone")).toBe("danger");
    expect(card.contains(fb)).toBe(false);
    expect(feedbackStack()?.contains(fb)).toBe(true);
    expect(within(fb as HTMLElement).getByRole("button", { name: "复制内容" })).toBeTruthy();
    expect(within(fb as HTMLElement).getByRole("button", { name: "关闭提示" })).toBeTruthy();
    expect(store.getState().notes.items).toHaveLength(1);
    expect(m.deleteNote).not.toHaveBeenCalled();
    expect(m.sendNote).not.toHaveBeenCalled();
  });
});

describe("失败不假成功与「复制内容」兜底", () => {
  it("无 writer 时：如实失败提示且不假成功，复制内容兜底写入同一 selectedText 并如实提示已复制", async () => {
    setActiveHostDraftWriter(null);
    expect(getActiveHostDraftWriter()).toBeNull();
    const writeText = stubClipboard(async () => {});
    const { m, store } = await openNotes({ notes: [note({ title: "无写器标题", body: "无写器正文" })] });
    const card = expandCard();
    await clickInsert(card);

    expect(screen.queryByText(INSERT_SUCCESS)).toBeNull();
    expect(feedbackEl()?.textContent).toContain("未能追加");
    expect(feedbackEl()?.textContent).toContain("暂不支持");
    expect(feedbackEl()?.textContent).toContain("未发送");
    expect(feedbackEl()?.getAttribute("data-tone")).toBe("danger");
    expect(card.contains(feedbackEl())).toBe(false);
    expect(feedbackStack()?.contains(feedbackEl())).toBe(true);
    expect(within(feedbackEl() as HTMLElement).getByRole("button", { name: "复制内容" })).toBeTruthy();
    expect(store.getState().notes.items).toHaveLength(1);

    await clickCopy();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenLastCalledWith("无写器标题\n无写器正文");
    expect(screen.queryByText(INSERT_SUCCESS)).toBeNull();
    expect(feedbackEl()?.textContent).toContain("已复制");
    expect(feedbackEl()?.getAttribute("data-tone")).toBe("ok");
    expect(card.contains(feedbackEl())).toBe(false);
    expect(m.sendNote).not.toHaveBeenCalled();
    expect(m.deleteNote).not.toHaveBeenCalled();
  });

  it("无 hostSessionId（空串）：即使 writer 存在也绝不调用 writer、不假成功，并提供可用复制兜底", async () => {
    const writerSpy = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "ok" }));
    setActiveHostDraftWriter(writerSpy);
    const writeText = stubClipboard(async () => {});
    const { m, store } = await openNotes({
      notes: [note({ title: "无会话ID", body: "正文兜底" })],
      contextPatch: { hostSessionId: "" },
    });
    expect(store.getState().context?.hostSessionId).toBe("");
    const card = expandCard();
    await clickInsert(card);

    expect(writerSpy).not.toHaveBeenCalled();
    expect(screen.queryByText(INSERT_SUCCESS)).toBeNull();
    expect(feedbackEl()?.textContent).toContain("未能追加");
    expect(feedbackEl()?.textContent).toContain("宿主标识");
    expect(feedbackEl()?.textContent).not.toContain("已追加到当前会话输入区");

    await clickCopy();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenLastCalledWith("无会话ID\n正文兜底");
    expect(feedbackEl()?.textContent).toContain("已复制");
    expect(m.sendNote).not.toHaveBeenCalled();
  });

  it("无 hostSessionId（null/纯空白）：writer 零调用且不假成功", async () => {
    const writerSpy = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "ok" }));
    setActiveHostDraftWriter(writerSpy);
    const first = await openNotes({
      notes: [note()],
      contextPatch: { hostSessionId: null as unknown as string },
    });
    await clickInsert(expandCard());
    expect(writerSpy).not.toHaveBeenCalled();
    expect(screen.queryByText(INSERT_SUCCESS)).toBeNull();
    expect(feedbackEl()?.textContent).toContain("宿主标识");
    expect(first.m.sendNote).not.toHaveBeenCalled();

    cleanup();
    setActiveHostDraftWriter(writerSpy);

    await openNotes({ notes: [note()], contextPatch: { hostSessionId: "   " } });
    await clickInsert(expandCard());
    expect(writerSpy).not.toHaveBeenCalled();
    expect(screen.queryByText(INSERT_SUCCESS)).toBeNull();
    expect(feedbackEl()?.textContent).toContain("宿主标识");
  });

  it("writer 返回 ok:false 或抛异常时：如实失败提示并透出原因，绝不显示成功文案，便签草稿不动", async () => {
    const failWriter = vi.fn(async () => ({ ok: false as const, message: "目标会话当前未能写入草稿（原有草稿未改动），请稍后再试" }));
    setActiveHostDraftWriter(failWriter);
    stubClipboard(async () => {});
    const { m, store } = await openNotes({ notes: [note({ body: "服务端原正文" })] });
    const card = expandCard();
    const bodyInput = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    fireEvent.change(bodyInput, { target: { value: "失败时保住的本地草稿" } });
    await clickInsert(card);

    expect(failWriter).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(INSERT_SUCCESS)).toBeNull();
    expect(feedbackEl()?.textContent).toContain("追加未成功");
    expect(feedbackEl()?.textContent).toContain("原有草稿未改动");
    expect(bodyInput.value).toBe("失败时保住的本地草稿");
    expect(store.getState().notes.items[0]?.body).toBe("服务端原正文");
    expect(store.getState().notes.drafts.n1?.body).toBe("失败时保住的本地草稿");

    const throwingWriter = vi.fn(async () => { throw new Error("host bridge crashed"); }) as unknown as HostDraftWriter;
    setActiveHostDraftWriter(throwingWriter);
    await clickInsert(card);
    expect(throwingWriter).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(INSERT_SUCCESS)).toBeNull();
    expect(feedbackEl()?.textContent).toContain("追加未成功");
    expect(feedbackEl()?.textContent).toContain("未发送");
    expect(bodyInput.value).toBe("失败时保住的本地草稿");
    expect(m.deleteNote).not.toHaveBeenCalled();
  });

  it("复制兜底本身失败（writeText 拒绝或 clipboard API 不可用）时如实提示复制未成功，不假报已复制", async () => {
    setActiveHostDraftWriter(null);
    const writeText = stubClipboard(async () => { throw new Error("NotAllowedError"); });
    await openNotes({ notes: [note({ title: "复制失败", body: "正文" })] });
    const card = expandCard();
    // 新设计只在追加/复制失败时提供复制兜底；先触发无 writer 失败提示。
    await clickInsert(card);
    expect(feedbackEl()?.textContent).toContain("未能追加");
    await clickCopy();
    expect(writeText).toHaveBeenCalledWith("复制失败\n正文");
    expect(screen.queryByText(/已复制便签内容/)).toBeNull();
    expect(feedbackEl()?.textContent).toContain("复制未成功");
    expect(feedbackEl()?.textContent).not.toContain("已追加");

    // clipboard API 不存在同样如实失败
    stubClipboard(undefined);
    await clickCopy();
    expect(screen.queryByText(/已复制便签内容/)).toBeNull();
    expect(feedbackEl()?.textContent).toContain("复制未成功");
  });
});

describe("既有便签功能不回归", () => {
  it("追加成功不影响原删除、转发与颜色/自动保存；转发弹窗仍可正常打开关闭且不触发发送", async () => {
    const fetchSpy = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, data: [] }) }));
    vi.stubGlobal("fetch", fetchSpy);
    const writerSpy = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "ok" }));
    setActiveHostDraftWriter(writerSpy);
    const { m, store } = await openNotes({ notes: [note({ color: "blue", tags: ["灵感"] })] });
    vi.useFakeTimers();
    const card = expandCard();

    await clickInsert(card);
    expect(writerSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText(INSERT_SUCCESS)).toBeTruthy();
    expect(card.getAttribute("data-note-color")).toBe("blue");

    // 原「转发」按钮照常打开 SessionForwardDialog 并关闭
    fireEvent.click(within(card).getByRole("button", { name: "转发" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByText("转到会话")).toBeTruthy();
    await act(async () => {
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "关闭" }));
      await Promise.resolve();
    });
    expect(screen.queryByRole("dialog")).toBeNull();

    // 便签仍在、正文与自动保存语义不变、从未发送或投递
    expect(store.getState().notes.items.map(item => item.noteId)).toEqual(["n1"]);
    expect(screen.getByLabelText("便签-n1")).toBeTruthy();
    expect(m.sendNote).not.toHaveBeenCalled();
    expect(m.deliverBasket).not.toHaveBeenCalled();
    expect(m.deleteNote).not.toHaveBeenCalled();
    expect(fetchSpy.mock.calls.some(call => String(call[0]).includes("/deliver"))).toBe(false);
  });

  it("既有删除与自动保存逻辑保持可用（未追加时照常自动保存，手动删除仍走原 store 流程）", async () => {
    const { m, store } = await openNotes();
    vi.useFakeTimers();
    const card = expandCard();
    const body = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "正常自动保存的新正文" } });
    expect(store.getState().notes.dirtyIds).toContain("n1");
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    expect(store.getState().notes.dirtyIds).toEqual([]);

    await act(async () => { await store.deleteNote("n1"); });
    expect(m.deleteNote).toHaveBeenCalledTimes(1);
    expect(store.getState().notes.items).toEqual([]);
  });

  it("只读参照 hostDraftWriter.ts 未被改动且仍以 append 写入宿主草稿", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..");
    const writerSource = readFileSync(join(root, "src", "client", "forward", "hostDraftWriter.ts"), "utf8");
    expect(writerSource).toContain('whenDraftExists: "append"');
    expect(writerSource).not.toContain('whenDraftExists: "overwrite"');
    const paneSource = readFileSync(join(root, "src", "client", "sidebar-rail", "notes-pane.tsx"), "utf8");
    expect(paneSource).toContain("getActiveHostDraftWriter()");
    expect(paneSource).not.toContain("w24-forward/deliver");
  });
});

describe("折叠态卡片右侧追加入口与就近反馈", () => {
  it("折叠卡片右侧有独立追加图标按钮：不在 .sfr-note-summary 内，与 summary 同处弹性行容器，summary 原语义/可访问名不变", async () => {
    await openNotes({ notes: [note({ title: "折叠标题", body: "折叠正文" })] });
    const card = screen.getByLabelText("便签-n1");
    expect(card.getAttribute("data-expanded")).toBe("false");
    const summary = card.querySelector(".sfr-note-summary") as HTMLButtonElement;
    expect(summary).toBeTruthy();
    expect(summary.tagName).toBe("BUTTON");
    expect(summary.getAttribute("aria-expanded")).toBe("false");
    // summary 的可访问名仍由其原有内容派生（标题/摘要/标签），不被追加按钮文案污染，也没有另设 aria-label
    expect(summary.getAttribute("aria-label")).toBeNull();
    expect(summary.textContent).toContain("折叠标题");
    expect(summary.textContent).not.toContain(INSERT_LABEL);

    const insertBtn = getInsertButton(card);
    expect(insertBtn.tagName).toBe("BUTTON");
    expect(insertBtn.getAttribute("type")).toBe("button");
    expect(insertBtn.getAttribute("aria-label")).toBe(INSERT_LABEL);
    expect(insertBtn.getAttribute("title")).toBe(INSERT_LABEL);
    expect(insertBtn.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    // 严禁 button 嵌套：追加图标按钮是 summary 的兄弟节点，二者被同一个 flex 行容器包住
    expect(summary.contains(insertBtn)).toBe(false);
    const row = summary.parentElement as HTMLElement;
    expect(row.classList.contains("sfr-note-summary-row")).toBe(true);
    expect(row.contains(insertBtn)).toBe(true);
    expect(insertBtn.parentElement).toBe(row);
    expect(summary.nextElementSibling).toBe(insertBtn);
    // 未展开：没有编辑器、没有收起按钮
    expect(card.querySelector(".sfr-note-editor")).toBeNull();
    expect(screen.queryByRole("button", { name: "收起便签" })).toBeNull();
    // 折叠态样式：行容器 flex，图标按钮沿用 34×34 与 ≥15px 字体令牌，不出现裸小字号
    expect(NOTES_COMPOSER_CSS).toContain(".sfr-note-summary-row { display:flex;");
    expect(NOTES_COMPOSER_CSS).toContain(".sfr-note-summary-row button.sfr-note-insert {");
    expect(NOTES_COMPOSER_CSS).not.toMatch(/font-size:\s*\d+px/);
  });

  it("折叠态点击右侧图标：writer 只调用一次、文本为当前未保存草稿 selectedText（标题+换行+正文）、不展开不发送，成功提示走独立浮层不撑开卡片", async () => {
    const { m, store } = await openNotes({ notes: [note({ title: "原标题", body: "原正文", color: "blue" })] });
    const writerSpy = vi.fn(async (_target: string, _text: string) => ({ ok: true as const, via: "host" as const, message: "ok" }));
    setActiveHostDraftWriter(writerSpy);
    await act(async () => {
      store.editNoteLocal("n1", { title: "  草稿新标题  ", body: "未落库正文第一行\n第二行  " });
    });
    const card = screen.getByLabelText("便签-n1");
    expect(card.getAttribute("data-expanded")).toBe("false");
    const notesBefore = store.getState().notes;
    const draftsBefore = JSON.parse(JSON.stringify(notesBefore.drafts));
    const dirtyBefore = [...notesBefore.dirtyIds];
    const updateCallsBefore = m.updateNote.mock.calls.length;

    await clickInsert(card);

    expect(writerSpy).toHaveBeenCalledTimes(1);
    expect(writerSpy).toHaveBeenCalledWith("host-s1", "草稿新标题\n未落库正文第一行\n第二行  ");
    // 点击追加绝不触发展开：卡片仍折叠、摘要仍在、编辑器未出现
    expect(card.getAttribute("data-expanded")).toBe("false");
    expect(card.querySelector(".sfr-note-editor")).toBeNull();
    expect(card.querySelector(".sfr-note-summary")).toBeTruthy();
    // 成功反馈经 Feedback portal 出现在独立浮层，不在折叠卡片内部，也不产生流式反馈条
    const fb = feedbackEl();
    expect(fb?.textContent).toBe(INSERT_SUCCESS);
    expect(fb?.getAttribute("data-tone")).toBe("ok");
    expect(card.contains(fb)).toBe(false);
    expect(feedbackStack()?.contains(fb)).toBe(true);
    expect(within(card).queryByText(INSERT_SUCCESS)).toBeNull();
    expect(card.querySelector(".sfr-note-insert-bar")).toBeNull();
    expect(card.querySelector(".sf-feedback")).toBeNull();
    // 成功提示无需复制兜底，但有可访问关闭入口
    expect(within(fb as HTMLElement).queryByRole("button", { name: "复制内容" })).toBeNull();
    expect(within(fb as HTMLElement).getByRole("button", { name: "关闭提示" })).toBeTruthy();
    // 不发送、不删除、不清便签草稿、不改自动保存/颜色/冲突状态
    expect(m.sendNote).not.toHaveBeenCalled();
    expect(m.deliverBasket).not.toHaveBeenCalled();
    expect(m.deleteNote).not.toHaveBeenCalled();
    expect(m.updateNote.mock.calls.length).toBe(updateCallsBefore);
    expect(store.getState().notes.items.map(item => item.noteId)).toEqual(["n1"]);
    expect(store.getState().notes.drafts).toEqual(draftsBefore);
    expect(store.getState().notes.dirtyIds).toEqual(dirtyBefore);
    expect(store.getState().notes.conflictIds).toEqual([]);
    expect(card.getAttribute("data-note-color")).toBe("blue");
  });

  it("折叠态 selectedText 分支一致：标题仅空白或与正文相同只追加正文原文；不同则标题换行拼接正文（均不展开）", async () => {
    // 1) 标题仅空白 -> 正文原文（含首尾空白）
    const first = await openNotes({ notes: [note({ title: "原标题", body: "原正文" })] });
    const writer1 = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "ok" }));
    setActiveHostDraftWriter(writer1);
    await act(async () => {
      first.store.editNoteLocal("n1", { title: "   ", body: "  纯正文保留空白  \n第二行" });
    });
    await clickInsert(screen.getByLabelText("便签-n1"));
    expect(writer1).toHaveBeenCalledTimes(1);
    expect(writer1).toHaveBeenLastCalledWith("host-s1", "  纯正文保留空白  \n第二行");
    expect(screen.getByLabelText("便签-n1").getAttribute("data-expanded")).toBe("false");

    cleanup();
    setActiveHostDraftWriter(null);

    // 2) 标题与正文相同（去空白比较） -> 正文原文
    await openNotes({ notes: [note({ title: "同文", body: "同文" })] });
    const writer2 = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "ok" }));
    setActiveHostDraftWriter(writer2);
    await clickInsert(screen.getByLabelText("便签-n1"));
    expect(writer2).toHaveBeenCalledTimes(1);
    expect(writer2).toHaveBeenLastCalledWith("host-s1", "同文");
    expect(screen.getByLabelText("便签-n1").getAttribute("data-expanded")).toBe("false");
  });

  it("折叠态无 writer：如实失败且不假成功，失败浮层提供「复制内容」写同一 selectedText 并如实提示已复制，不展开不发送", async () => {
    setActiveHostDraftWriter(null);
    expect(getActiveHostDraftWriter()).toBeNull();
    const writeText = stubClipboard(async () => {});
    const { m, store } = await openNotes({ notes: [note({ title: "无写器标题", body: "无写器正文" })] });
    const card = screen.getByLabelText("便签-n1");
    await clickInsert(card);

    expect(screen.queryByText(INSERT_SUCCESS)).toBeNull();
    const fb = feedbackEl();
    expect(fb?.textContent).toContain("未能追加");
    expect(fb?.textContent).toContain("暂不支持");
    expect(fb?.textContent).toContain("未发送");
    expect(fb?.getAttribute("data-tone")).toBe("danger");
    expect(card.contains(fb)).toBe(false);
    expect(feedbackStack()?.contains(fb)).toBe(true);
    expect(within(fb as HTMLElement).getByRole("button", { name: "复制内容" })).toBeTruthy();
    expect(card.getAttribute("data-expanded")).toBe("false");
    expect(writeText).not.toHaveBeenCalled();
    expect(store.getState().notes.items).toHaveLength(1);

    await clickCopy();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenLastCalledWith("无写器标题\n无写器正文");
    expect(screen.queryByText(INSERT_SUCCESS)).toBeNull();
    expect(feedbackEl()?.textContent).toContain("已复制");
    expect(feedbackEl()?.getAttribute("data-tone")).toBe("ok");
    expect(feedbackStack()?.contains(feedbackEl())).toBe(true);
    expect(card.getAttribute("data-expanded")).toBe("false");
    expect(card.querySelector(".sfr-note-editor")).toBeNull();
    expect(m.sendNote).not.toHaveBeenCalled();
    expect(m.deleteNote).not.toHaveBeenCalled();
  });

  it("折叠态无 hostSessionId（空串/null/纯空白）：writer 零调用且不假成功，失败反馈就近可见，复制兜底写同一文本并如实提示", async () => {
    const writerSpy = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "ok" }));
    setActiveHostDraftWriter(writerSpy);
    const writeText = stubClipboard(async () => {});
    for (const bad of ["", null, "   "] as unknown[]) {
      cleanup();
      setActiveHostDraftWriter(writerSpy);
      await openNotes({
        notes: [note({ title: "无会话ID", body: "正文兜底" })],
        contextPatch: { hostSessionId: bad as string },
      });
      const card = screen.getByLabelText("便签-n1");
      await clickInsert(card);

      expect(writerSpy).not.toHaveBeenCalled();
      expect(screen.queryByText(INSERT_SUCCESS)).toBeNull();
      const fb = feedbackEl();
      expect(fb?.textContent).toContain("未能追加");
      expect(fb?.textContent).toContain("宿主标识");
      expect(fb?.textContent).not.toContain("已追加到当前会话输入区");
      expect(fb?.getAttribute("data-tone")).toBe("danger");
      expect(card.contains(fb)).toBe(false);
      expect(feedbackStack()?.contains(fb)).toBe(true);
      expect(within(fb as HTMLElement).getByRole("button", { name: "复制内容" })).toBeTruthy();
      expect(card.getAttribute("data-expanded")).toBe("false");

      await clickCopy();
      expect(writeText).toHaveBeenLastCalledWith("无会话ID\n正文兜底");
      expect(feedbackEl()?.textContent).toContain("已复制");
      expect(card.getAttribute("data-expanded")).toBe("false");
    }
    expect(writerSpy).not.toHaveBeenCalled();
  });

  it("折叠态 writer 返回失败或抛错：如实提示未成功、绝不显示成功文案、仍不展开，便签草稿保留且不发送", async () => {
    const failWriter = vi.fn(async () => ({ ok: false as const, message: "目标会话当前未能写入草稿（原有草稿未改动），请稍后再试" }));
    setActiveHostDraftWriter(failWriter);
    stubClipboard(async () => {});
    const { m, store } = await openNotes({ notes: [note({ title: "失败标题", body: "服务端原正文" })] });
    await act(async () => { store.editNoteLocal("n1", { body: "失败时保住的本地草稿" }); });
    const card = screen.getByLabelText("便签-n1");
    await clickInsert(card);

    expect(failWriter).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(INSERT_SUCCESS)).toBeNull();
    expect(feedbackEl()?.textContent).toContain("追加未成功");
    expect(feedbackEl()?.textContent).toContain("原有草稿未改动");
    expect(card.contains(feedbackEl())).toBe(false);
    expect(feedbackStack()?.contains(feedbackEl())).toBe(true);
    expect(within(feedbackEl() as HTMLElement).getByRole("button", { name: "复制内容" })).toBeTruthy();
    expect(card.getAttribute("data-expanded")).toBe("false");
    expect(store.getState().notes.drafts.n1?.body).toBe("失败时保住的本地草稿");
    expect(store.getState().notes.items[0]?.body).toBe("服务端原正文");

    const throwingWriter = vi.fn(async () => { throw new Error("host bridge crashed"); }) as unknown as HostDraftWriter;
    setActiveHostDraftWriter(throwingWriter);
    await clickInsert(card);
    expect(throwingWriter).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(INSERT_SUCCESS)).toBeNull();
    expect(feedbackEl()?.textContent).toContain("追加未成功");
    expect(feedbackEl()?.textContent).toContain("未发送");
    expect(card.getAttribute("data-expanded")).toBe("false");
    expect(store.getState().notes.drafts.n1?.body).toBe("失败时保住的本地草稿");
    expect(m.deleteNote).not.toHaveBeenCalled();
    expect(m.sendNote).not.toHaveBeenCalled();
  });

  it("追加反馈提升到独立浮层：展开态追加成功后收起，折叠态仍显示同一成功提示且不重复，追加按钮只渲染一个", async () => {
    const writerSpy = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "ok" }));
    setActiveHostDraftWriter(writerSpy);
    stubClipboard(async () => {});
    await openNotes({ notes: [note({ title: "折叠联动", body: "联动正文" })] });
    const card = expandCard();
    await clickInsert(card);
    expect(screen.getByText(INSERT_SUCCESS)).toBeTruthy();
    expect(card.getAttribute("data-expanded")).toBe("true");

    await act(async () => {
      fireEvent.click(within(card).getByRole("button", { name: "收起便签" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(card.getAttribute("data-expanded")).toBe("false");
    expect(card.querySelector(".sfr-note-editor")).toBeNull();
    expect(card.querySelector(".sfr-note-summary")).toBeTruthy();
    const fb = feedbackEl();
    expect(fb?.textContent).toBe(INSERT_SUCCESS);
    expect(card.contains(fb)).toBe(false);
    expect(feedbackStack()?.contains(fb)).toBe(true);
    expect(document.querySelectorAll(".sf-feedback")).toHaveLength(1);
    expect(card.querySelector(".sfr-note-insert-bar")).toBeNull();
    expect(within(fb as HTMLElement).getByRole("button", { name: "关闭提示" })).toBeTruthy();
    expect(within(card).getAllByRole("button", { name: INSERT_LABEL })).toHaveLength(1);
    expect(writerSpy).toHaveBeenCalledTimes(1);
  });
});

describe("追加反馈独立浮层：自动消失、连续替换、失败持久与清理", () => {
  it("成功提示经 Feedback portal 独立显示、可访问关闭，约4.2秒后自动消失且不撑开卡片文档流", async () => {
    const writerSpy = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "ok" }));
    setActiveHostDraftWriter(writerSpy);
    await openNotes();
    vi.useFakeTimers();
    const card = screen.getByLabelText("便签-n1");
    const summaryHtmlBefore = card.querySelector(".sfr-note-summary-row")?.innerHTML;
    await clickInsert(card);

    const fb = feedbackEl();
    expect(fb).toBeTruthy();
    expect(fb?.getAttribute("data-tone")).toBe("ok");
    expect(within(fb as HTMLElement).getByRole("status").textContent).toBe(INSERT_SUCCESS);
    expect(card.contains(fb)).toBe(false);
    expect(feedbackStack()?.contains(fb)).toBe(true);
    expect(card.querySelector(".sfr-note-insert-bar")).toBeNull();
    expect(card.querySelector(".sf-feedback")).toBeNull();
    // 浮层不改变卡片内文档流：摘要行 HTML 原样，不插入任何反馈节点
    expect(card.querySelector(".sfr-note-summary-row")?.innerHTML).toBe(summaryHtmlBefore);
    const close = within(fb as HTMLElement).getByRole("button", { name: "关闭提示" });
    expect(close.tagName).toBe("BUTTON");
    expect(close.getAttribute("aria-label")).toBe("关闭提示");

    await act(async () => { await vi.advanceTimersByTimeAsync(4199); });
    expect(feedbackEl()).toBe(fb);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(feedbackEl()).toBeNull();
    expect(feedbackStack()?.querySelector(".sf-feedback") ?? null).toBeNull();
  });

  it("成功浮层的关闭入口可立即清除消息与 portal，不影响便签与发送语义", async () => {
    const writerSpy = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "ok" }));
    setActiveHostDraftWriter(writerSpy);
    const { m } = await openNotes();
    await clickInsert(screen.getByLabelText("便签-n1"));
    const fb = feedbackEl();
    expect(fb).toBeTruthy();
    await act(async () => {
      fireEvent.click(within(fb as HTMLElement).getByRole("button", { name: "关闭提示" }));
      await Promise.resolve();
    });
    expect(feedbackEl()).toBeNull();
    expect(feedbackStack()?.childElementCount ?? 0).toBe(0);
    expect(screen.getByLabelText("便签-n1")).toBeTruthy();
    expect(m.sendNote).not.toHaveBeenCalled();
    expect(m.deleteNote).not.toHaveBeenCalled();
  });

  it("连续两次成功只保留最新一条浮层，旧定时不会提前清掉新消息，新消息满4.2秒才消失", async () => {
    const writerSpy = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "ok" }));
    setActiveHostDraftWriter(writerSpy);
    await openNotes();
    vi.useFakeTimers();
    const card = screen.getByLabelText("便签-n1");
    await clickInsert(card);
    const first = feedbackEl();
    expect(first).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(feedbackEl()).toBe(first);

    await clickInsert(card);
    expect(writerSpy).toHaveBeenCalledTimes(2);
    const second = feedbackEl();
    expect(second).toBeTruthy();
    expect(document.querySelectorAll(".sf-feedback")).toHaveLength(1);
    expect(within(second as HTMLElement).getByRole("status").textContent).toBe(INSERT_SUCCESS);

    // t=5000：若旧定时（t=4200）未随旧实例卸载清理，这里的新消息会被提前清掉
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(feedbackEl()).toBe(second);
    expect(second).not.toBe(first);
    // 新消息自第二次点击（t=3000）满 4200ms 才消失
    await act(async () => { await vi.advanceTimersByTimeAsync(2199); });
    expect(feedbackEl()).toBe(second);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(feedbackEl()).toBeNull();
  });

  it("失败提示持久不占文档流、提供复制与关闭；复制写入同一 selectedText，复制成功自动消失", async () => {
    setActiveHostDraftWriter(null);
    const writeText = stubClipboard(async () => {});
    await openNotes({ notes: [note({ title: "兜底标题", body: "兜底正文" })] });
    vi.useFakeTimers();
    const card = screen.getByLabelText("便签-n1");
    await clickInsert(card);
    const fail = feedbackEl();
    expect(fail?.getAttribute("data-tone")).toBe("danger");
    expect(within(fail as HTMLElement).getByRole("alert").textContent).toContain("未能追加");
    expect(card.contains(fail)).toBe(false);
    expect(feedbackStack()?.contains(fail)).toBe(true);
    expect(card.querySelector(".sfr-note-insert-bar")).toBeNull();
    expect(within(fail as HTMLElement).getByRole("button", { name: "关闭提示" })).toBeTruthy();

    // 失败持久：超过成功提示 TTL 也保留，直到关闭或被新结果替换
    await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
    expect(feedbackEl()).toBe(fail);

    await act(async () => {
      fireEvent.click(within(fail as HTMLElement).getByRole("button", { name: "复制内容" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenLastCalledWith("兜底标题\n兜底正文");
    const copied = feedbackEl();
    expect(copied).not.toBe(fail);
    expect(copied?.getAttribute("data-tone")).toBe("ok");
    expect(within(copied as HTMLElement).getByRole("status").textContent).toContain("已复制便签内容到剪贴板");
    expect(document.querySelectorAll(".sf-feedback")).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(4199); });
    expect(feedbackEl()).toBe(copied);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(feedbackEl()).toBeNull();
  });

  it("失败浮层可通过可访问关闭入口清除，关闭后 portal 清空且便签仍在", async () => {
    setActiveHostDraftWriter(null);
    await openNotes();
    await clickInsert(screen.getByLabelText("便签-n1"));
    const fail = feedbackEl();
    expect(fail?.getAttribute("data-tone")).toBe("danger");
    await act(async () => {
      fireEvent.click(within(fail as HTMLElement).getByRole("button", { name: "关闭提示" }));
      await Promise.resolve();
    });
    expect(feedbackEl()).toBeNull();
    expect(feedbackStack()?.childElementCount ?? 0).toBe(0);
    expect(screen.getByLabelText("便签-n1")).toBeTruthy();
  });

  it("折叠与展开切换共用同一条反馈与计时器，不产生第二个反馈框，也不重置自动消失计时", async () => {
    const writerSpy = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "ok" }));
    setActiveHostDraftWriter(writerSpy);
    await openNotes();
    vi.useFakeTimers();
    const card = screen.getByLabelText("便签-n1");
    await clickInsert(card);
    const fb = feedbackEl();
    expect(fb).toBeTruthy();

    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await act(async () => {
      fireEvent.click(card.querySelector(".sfr-note-summary") as HTMLElement);
      await Promise.resolve();
    });
    expect(screen.getByLabelText("便签-n1")).toBe(card);
    expect(card.getAttribute("data-expanded")).toBe("true");
    expect(feedbackEl()).toBe(fb);
    expect(document.querySelectorAll(".sf-feedback")).toHaveLength(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await act(async () => {
      fireEvent.click(within(card).getByRole("button", { name: "收起便签" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(card.getAttribute("data-expanded")).toBe("false");
    expect(feedbackEl()).toBe(fb);
    expect(document.querySelectorAll(".sf-feedback")).toHaveLength(1);
    expect(within(fb as HTMLElement).getByRole("button", { name: "关闭提示" })).toBeTruthy();

    await act(async () => { await vi.advanceTimersByTimeAsync(2199); });
    expect(feedbackEl()).toBe(fb);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(feedbackEl()).toBeNull();
    expect(writerSpy).toHaveBeenCalledTimes(1);
  });

  it("卸载清理定时与 portal：卸载后浮层消失，Feedback 的 4200ms 定时被显式清除", async () => {
    const writerSpy = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "ok" }));
    setActiveHostDraftWriter(writerSpy);
    const { unmount } = await openNotes();
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");
    await clickInsert(screen.getByLabelText("便签-n1"));
    expect(feedbackEl()).toBeTruthy();
    const timerIndex = setTimeoutSpy.mock.calls.findIndex(call => call[1] === 4200);
    expect(timerIndex).toBeGreaterThanOrEqual(0);
    const timerId = setTimeoutSpy.mock.results[timerIndex]?.value;

    unmount();
    expect(feedbackEl()).toBeNull();
    expect(feedbackStack()).toBeNull();
    expect(clearTimeoutSpy.mock.calls.some(call => call[0] === timerId)).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(feedbackEl()).toBeNull();
  });

  it("切会话卸载便签页并清理旧反馈与定时；重新进入便签页不残留旧会话消息", async () => {
    const writerSpy = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "ok" }));
    setActiveHostDraftWriter(writerSpy);
    const { store } = await openNotes();
    vi.useFakeTimers();
    await clickInsert(screen.getByLabelText("便签-n1"));
    expect(feedbackEl()).toBeTruthy();

    await act(async () => { await store.setSessionUid("s2"); });
    expect(store.getState().sessionUid).toBe("s2");
    expect(feedbackEl()).toBeNull();
    expect(feedbackStack()).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(feedbackEl()).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /^提示词便签/ }));
    expect(feedbackEl()).toBeNull();
    expect(feedbackStack()?.querySelector(".sf-feedback") ?? null).toBeNull();
  });
});
