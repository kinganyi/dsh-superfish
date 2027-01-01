// @vitest-environment jsdom
/**
 * R-45（IN-2026-12-29-007）提示词便签速记输入区：
 * 默认折叠；展开后自动聚焦、可连续输入（Enter 保存 / Shift+Enter 换行 / 输入法组合不误发）；
 * 收起只隐藏输入区并保留草稿；保存中 busy 不重复提交；展开/收起按钮可访问且字号 ≥15px。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SidebarRailView } from "../src/client/sidebar-rail/index.tsx";
import { DEFAULT_NOTE_COLOR, NOTES_COMPOSER_CSS } from "../src/client/sidebar-rail/notes-pane.tsx";
import { NOTE_AUTOSAVE_DELAY_MS, derivedNoteTitle } from "../src/client/sidebar-rail/note-autosave.ts";
import { TYPOGRAPHY_SIZES, typographyCssVars } from "../src/client/typography-tokens.ts";
import { createSidebarRailStore } from "../src/client/sidebar-rail/store.ts";
import { clearRememberedViewTabs } from "../src/client/sidebar-rail/state.ts";
import { getLibraryStore, resetLibraryStores } from "../src/client/library-core/store.ts";
import type { RailClient } from "../src/client/sidebar-rail/client.ts";
import type { RailContextDto, RailNoteDto } from "../src/shared/sidebar-rail-contract.ts";

afterEach(() => { vi.useRealTimers(); cleanup(); clearRememberedViewTabs(); resetLibraryStores(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const TS = "2026-12-26T10:00:00.000Z";
const context: RailContextDto = {
  sessionUid: "s1", hostSessionId: "h1", sessionTitle: "会话一", projectId: "p1", projectName: "项目一",
  botId: "b1", botName: "小鲸", role: "worker", roleLabel: "执行", streamId: "st1", executorLabel: "本机",
  mountedFunctions: [], pendingCount: 0,
};
function note(patch: Partial<RailNoteDto> = {}): RailNoteDto {
  return {
    noteId: "n1", sessionUid: "s1", projectId: "p1", title: "标题", body: "原文", color: "yellow", pinned: false,
    done: false, shareWithBot: false, libraryItemId: null, librarySync: null, baseRevision: 1, deletedAt: null,
    lastSentAt: null, lastSentStatus: null, createdAt: TS, updatedAt: TS, sourceSessionTitle: null, ...patch,
  };
}
function mocks() {
  let createSeq = 0;
  return {
    getContext: vi.fn(async () => context), getContextReceipt: vi.fn(), listFunctions: vi.fn(async () => ({ items: [] })),
    mountFunction: vi.fn(), unmountFunction: vi.fn(), listOutcomes: vi.fn(async () => ({ items: [], total: 0, filter: "review" as const })),
    listNotes: vi.fn(async () => ({ items: [note()], total: 1 })),
    createNote: vi.fn(async (input: { sessionUid: string; body: string; title?: string; tags?: readonly string[]; crossProject?: boolean; color?: RailNoteDto["color"] }) => note({
      noteId: `n-new-${++createSeq}`,
      sessionUid: input.sessionUid,
      title: input.title?.trim() ? input.title.trim() : derivedNoteTitle(input.body),
      body: input.body,
      tags: [...(input.tags ?? [])],
      color: input.color ?? DEFAULT_NOTE_COLOR,
      crossProject: input.crossProject ?? false,
      baseRevision: 1,
    })),
    updateNote: vi.fn(async (noteId: string, input: { baseRevision: number; patch: Partial<RailNoteDto> }) => {
      const updated: RailNoteDto = { ...note({ noteId }), ...(input.patch as RailNoteDto), noteId, baseRevision: input.baseRevision + 1 };
      return updated;
    }),
    deleteNote: vi.fn(), restoreNote: vi.fn(async () => note()),
    sendNote: vi.fn(async () => ({ note: note({ lastSentAt: TS, lastSentStatus: "queued" as const }), receipt: { state: "queued" as const, message: "已投递到会话队列", targetSessionUid: "s1" } })),
    syncNotes: vi.fn(), searchMaterials: vi.fn(async () => ({ items: [], total: 0, limit: 30, query: null, kind: "all" as const })),
    getMaterialDetail: vi.fn(), authorizeMaterial: vi.fn(async () => ({ ok: true, message: "已授权本会话使用", credentialExposed: false as const })),
    deliverBasket: vi.fn(async () => ({ state: "queued" as const, message: "已投递到会话队列", targetSessionUid: "s1", itemCount: 1, requestId: "r", deduplicated: false })),
    listInbox: vi.fn(async () => ({ items: [], pendingCount: 0, notes: [] })), answerQuestion: vi.fn(),
    decideApproval: vi.fn(async () => ({ approvalId: "ap1", decision: "approved" as const, scope: "once" as const })),
    getArtifactSnapshot: vi.fn(), captureArtifactSnapshot: vi.fn(), reviewAnnotation: vi.fn(), listProjectSessions: vi.fn(async () => []),
  };
}
async function openNotes(m = mocks()) {
  resetLibraryStores();
  getLibraryStore("p1", { client: {
    snapshot: vi.fn(async () => ({ items: [], projects: [], members: [], supported: true, sources: [] })),
    mutate: vi.fn(async () => ({ saved: true as const, id: "x" })), source: vi.fn(async () => ({ title: "", text: "", truncated: false })),
    authorizeForSession: vi.fn(async () => ({ ok: true, message: "已授权本会话使用该凭据。", credentialExposed: false as const })),
  } as never });
  const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "req-1" });
  await store.setSessionUid("s1");
  render(<SidebarRailView store={store} />);
  fireEvent.click(screen.getByRole("button", { name: /^提示词便签/ }));
  return { m, store };
}

async function advance(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

describe("R-45 提示词便签速记输入区可折叠", () => {
  it("① 默认折叠：不渲染 textarea/标签/保存按钮，顶部只有带 aria-expanded=false 的展开入口，便签列表照常可见", async () => {
    await openNotes();
    const toggle = screen.getByTestId("notes-composer-toggle");
    expect(toggle.tagName).toBe("BUTTON");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBe("sfr-note-composer");
    expect(screen.getByRole("button", { name: "写便签" })).toBe(toggle);
    expect(toggle.textContent).toContain("写便签");
    expect(screen.queryByLabelText("记一条便签")).toBeNull();
    expect(screen.queryByLabelText("新便签标签")).toBeNull();
    expect(screen.queryByRole("button", { name: "保存便签" })).toBeNull();
    expect(screen.queryByTestId("notes-composer-collapse")).toBeNull();
    expect(document.getElementById("sfr-note-composer")).toBeNull();
    // 列表与筛选仍直接可见，折叠只影响速记输入区。
    expect(screen.getByLabelText("便签-n1")).toBeTruthy();
    expect(screen.getByLabelText("搜索提示词")).toBeTruthy();
  });

  it("② 点击展开：显示完整速记区（标题 + textarea + 标签 details + 自动保存状态 + 收起，无显式保存按钮），aria-expanded=true 且焦点进入 textarea；再次点击 toggle 可收起", async () => {
    await openNotes();
    const toggle = screen.getByTestId("notes-composer-toggle");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const input = screen.getByLabelText("记一条便签") as HTMLTextAreaElement;
    expect(input.tagName).toBe("TEXTAREA");
    expect(input.getAttribute("title")).toBe("停止输入后自动保存，Enter 换行");
    expect((screen.getByLabelText("新便签标题（可选）") as HTMLInputElement).value).toBe("");
    expect(screen.getByLabelText("新便签标签")).toBeTruthy();
    const tagDetails = screen.getByLabelText("新便签标签").closest("details");
    expect(tagDetails).toBeTruthy();
    expect(tagDetails!.querySelector("summary")?.textContent).toContain("标签与可见范围");
    expect(screen.queryByRole("button", { name: "保存便签" })).toBeNull();
    const status = screen.getByTestId("notes-composer-status");
    expect(status.getAttribute("role")).toBe("status");
    expect(status.textContent).toContain("停止输入后自动保存 · 正文必填，标题可选");
    expect(screen.queryByRole("button", { name: "重试保存" })).toBeNull();
    expect(screen.queryByRole("button", { name: "继续新建" })).toBeNull();
    expect(screen.getByRole("checkbox", { name: "在其他项目的便签列表中也显示这条" })).toBeTruthy();
    const composer = document.getElementById("sfr-note-composer");
    expect(composer).toBeTruthy();
    expect(composer!.className).toContain("sfr-note-quick");
    expect(composer!.contains(input)).toBe(true);
    expect(document.activeElement).toBe(input);
    const collapse = screen.getByTestId("notes-composer-collapse");
    expect(collapse.getAttribute("aria-label")).toBe("收起便签输入");
    expect(collapse.textContent).toBe("收起");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByLabelText("记一条便签")).toBeNull();
    expect(screen.queryByLabelText("新便签标签")).toBeNull();
    expect(screen.queryByRole("button", { name: "保存便签" })).toBeNull();
    expect(screen.queryByTestId("notes-composer-status")).toBeNull();
    expect(document.getElementById("sfr-note-composer")).toBeNull();
  });

  it("③ 连续输入：Enter 换行不立即提交，停输自动保存成功后保留草稿续写同一条，点「继续新建」清空并保持展开聚焦后可再存第二条", async () => {
    const m = mocks();
    const { store } = await openNotes(m);
    try {
      vi.useFakeTimers();
      fireEvent.click(screen.getByTestId("notes-composer-toggle"));
      const toggle = screen.getByTestId("notes-composer-toggle");
      const input = screen.getByLabelText("记一条便签") as HTMLTextAreaElement;
      expect(document.activeElement).toBe(input);

      fireEvent.change(input, { target: { value: "第一条提示词" } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(m.createNote).not.toHaveBeenCalled();
      expect(input.value).toBe("第一条提示词");
      await advance(NOTE_AUTOSAVE_DELAY_MS - 1);
      expect(m.createNote).not.toHaveBeenCalled();
      await advance(1);
      await advance(0);
      expect(m.createNote).toHaveBeenCalledTimes(1);
      expect(m.createNote).toHaveBeenNthCalledWith(1, {
        sessionUid: "s1", body: "第一条提示词", tags: [], crossProject: false, color: DEFAULT_NOTE_COLOR,
      });
      expect(input.value).toBe("第一条提示词");
      expect(input.disabled).toBe(false);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(screen.getByTestId("notes-composer-collapse")).toBeTruthy();
      expect(screen.getByText("已保存到便签")).toBeTruthy();
      expect(screen.getByText("后续输入保存到同一条便签。")).toBeTruthy();
      expect(document.activeElement).toBe(input);

      // 保存后继续输入：更新同一条便签，不再新建第二条。
      fireEvent.change(input, { target: { value: "第一条提示词，续写" } });
      await advance(NOTE_AUTOSAVE_DELAY_MS);
      await advance(0);
      expect(m.createNote).toHaveBeenCalledTimes(1);
      expect(m.updateNote).toHaveBeenCalledTimes(1);
      expect(m.updateNote).toHaveBeenLastCalledWith("n-new-1", {
        baseRevision: 1,
        patch: expect.objectContaining({ body: "第一条提示词，续写" }),
      });
      expect(store.getState().notes.dirtyIds).toEqual([]);

      // 主动「继续新建」：清空编辑区但仍展开、回焦正文框，再输第二条走第二次创建。
      fireEvent.click(screen.getByRole("button", { name: "继续新建" }));
      await advance(0);
      expect(input.value).toBe("");
      expect(document.activeElement).toBe(input);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(screen.getByTestId("notes-composer-collapse")).toBeTruthy();
      expect(screen.getByLabelText("记一条便签")).toBe(input);
      expect(screen.queryByRole("button", { name: "继续新建" })).toBeNull();
      expect(screen.getByText("停止输入后自动保存 · 正文必填，标题可选")).toBeTruthy();

      fireEvent.change(input, { target: { value: "第二条提示词" } });
      await advance(NOTE_AUTOSAVE_DELAY_MS);
      await advance(0);
      expect(m.createNote).toHaveBeenCalledTimes(2);
      expect(m.createNote).toHaveBeenNthCalledWith(2, {
        sessionUid: "s1", body: "第二条提示词", tags: [], crossProject: false, color: DEFAULT_NOTE_COLOR,
      });
      expect(input.value).toBe("第二条提示词");
      expect(input.disabled).toBe(false);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(document.activeElement).toBe(input);
      expect(m.sendNote).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("④ 输入法组合（compositionStart 及 isComposing/keyCode 229）不提交，组合结束后停输自动保存；Shift+Enter 与正文 Enter 不触发重复新建", async () => {
    const m = mocks();
    await openNotes(m);
    try {
      vi.useFakeTimers();
      fireEvent.click(screen.getByTestId("notes-composer-toggle"));
      const input = screen.getByLabelText("记一条便签") as HTMLTextAreaElement;
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: "保留换行" } });
      fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
      fireEvent.keyDown(input, { key: "Enter", isComposing: true });
      fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
      await advance(1000);
      expect(m.createNote).not.toHaveBeenCalled();
      expect(input.value).toBe("保留换行");
      expect(screen.getByTestId("notes-composer-toggle").getAttribute("aria-expanded")).toBe("true");

      fireEvent.compositionEnd(input);
      await advance(NOTE_AUTOSAVE_DELAY_MS - 1);
      expect(m.createNote).not.toHaveBeenCalled();
      await advance(1);
      await advance(0);
      expect(m.createNote).toHaveBeenCalledTimes(1);
      expect(m.createNote).toHaveBeenCalledWith({
        sessionUid: "s1", body: "保留换行", tags: [], crossProject: false, color: DEFAULT_NOTE_COLOR,
      });
      expect(input.value).toBe("保留换行");
      expect(document.activeElement).toBe(input);

      input.focus();
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
      await advance(1000);
      expect(m.createNote).toHaveBeenCalledTimes(1);
      expect(input.value).toBe("保留换行");

      // 标题框普通 Enter 仅把焦点交给正文，不提交也不新建第二条。
      const titleInput = screen.getByLabelText("新便签标题（可选）") as HTMLInputElement;
      fireEvent.change(titleInput, { target: { value: "补充标题" } });
      titleInput.focus();
      fireEvent.keyDown(titleInput, { key: "Enter", isComposing: true });
      expect(document.activeElement).toBe(titleInput);
      fireEvent.keyDown(titleInput, { key: "Enter" });
      expect(document.activeElement).toBe(input);
      await advance(NOTE_AUTOSAVE_DELAY_MS);
      await advance(0);
      expect(m.createNote).toHaveBeenCalledTimes(1);
      expect(m.updateNote).toHaveBeenCalledTimes(1);
      expect(m.updateNote).toHaveBeenLastCalledWith("n-new-1", {
        baseRevision: 1,
        patch: expect.objectContaining({ title: "补充标题", body: "保留换行" }),
      });
      expect(m.sendNote).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("⑤ 收起只隐藏输入区（控件不在 DOM）并保留正文/标签/可见范围草稿；再展开草稿还在且继续聚焦", async () => {
    await openNotes();
    fireEvent.click(screen.getByTestId("notes-composer-toggle"));
    const input = screen.getByLabelText("记一条便签") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "写了一半的草稿" } });
    fireEvent.change(screen.getByLabelText("新便签标签"), { target: { value: "灵感,待办" } });
    const across = screen.getByRole("checkbox", { name: "在其他项目的便签列表中也显示这条" }) as HTMLInputElement;
    fireEvent.click(across);
    expect(across.checked).toBe(true);

    fireEvent.click(screen.getByTestId("notes-composer-collapse"));
    const toggle = screen.getByTestId("notes-composer-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByLabelText("记一条便签")).toBeNull();
    expect(screen.queryByLabelText("新便签标签")).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "在其他项目的便签列表中也显示这条" })).toBeNull();
    expect(screen.queryByRole("button", { name: "保存便签" })).toBeNull();
    expect(document.getElementById("sfr-note-composer")).toBeNull();
    expect(document.activeElement).toBe(toggle);

    fireEvent.click(toggle);
    const reopened = screen.getByLabelText("记一条便签") as HTMLTextAreaElement;
    expect(reopened).not.toBe(input);
    expect(reopened.value).toBe("写了一半的草稿");
    expect((screen.getByLabelText("新便签标签") as HTMLInputElement).value).toBe("灵感,待办");
    expect((screen.getByRole("checkbox", { name: "在其他项目的便签列表中也显示这条" }) as HTMLInputElement).checked).toBe(true);
    expect(document.activeElement).toBe(reopened);
  });

  it("⑥ 创建 busy 在途期间输入框不禁用、再次 Enter/失焦/输入不重复创建；完成后仍展开、保留最新草稿并聚焦，补写同一条", async () => {
    const m = mocks();
    const originalCreate = m.createNote.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    m.createNote.mockImplementationOnce(async (input) => { await gate; return originalCreate(input); });
    const { store } = await openNotes(m);
    try {
      vi.useFakeTimers();
      fireEvent.click(screen.getByTestId("notes-composer-toggle"));
      const toggle = screen.getByTestId("notes-composer-toggle");
      const input = screen.getByLabelText("记一条便签") as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: "连按只建一条" } });
      await advance(NOTE_AUTOSAVE_DELAY_MS);
      expect(m.createNote).toHaveBeenCalledTimes(1);
      expect(input.disabled).toBe(false);
      expect(screen.getByTestId("notes-composer-status").textContent).toContain("正在保存…");
      expect(screen.queryByRole("button", { name: "继续新建" })).toBeNull();

      // 在途期间再次 Enter/失焦触发保存及继续打字：只建一条、不并发 PATCH、不丢字。
      input.focus();
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.change(input, { target: { value: "连按只建一条，在途续写" } });
      fireEvent.blur(input, { relatedTarget: document.body });
      input.focus();
      await advance(NOTE_AUTOSAVE_DELAY_MS);
      expect(m.createNote).toHaveBeenCalledTimes(1);
      expect(m.updateNote).not.toHaveBeenCalled();
      expect(input.value).toBe("连按只建一条，在途续写");

      await act(async () => { release(); await vi.advanceTimersByTimeAsync(0); });
      expect(m.createNote).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button", { name: "继续新建" })).toBeTruthy();
      expect(input.value).toBe("连按只建一条，在途续写");
      expect(input.disabled).toBe(false);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(screen.getByTestId("notes-composer-collapse")).toBeTruthy();
      expect(document.activeElement).toBe(input);

      // 在途期间的新输入在首轮完成后自动补写到同一条，且补写后不再循环。
      await advance(NOTE_AUTOSAVE_DELAY_MS);
      await advance(0);
      expect(m.createNote).toHaveBeenCalledTimes(1);
      expect(m.updateNote).toHaveBeenCalledTimes(1);
      expect(m.updateNote).toHaveBeenLastCalledWith("n-new-1", {
        baseRevision: 1,
        patch: expect.objectContaining({ body: "连按只建一条，在途续写" }),
      });
      expect(store.getState().notes.dirtyIds).toEqual([]);
      await advance(2000);
      expect(m.updateNote).toHaveBeenCalledTimes(1);
      expect(m.sendNote).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("⑦ 字号与高度：新增样式 font-size 全部 ≥15px，展开/收起按钮 ≥32px，文案不含硬禁词", () => {
    const decls = [...NOTES_COMPOSER_CSS.matchAll(/font-size\s*:\s*([^;}]+)/g)].map(match => match[1]!.trim());
    expect(decls.length).toBeGreaterThanOrEqual(3);
    const fallbackPx = (raw: string): number => {
      const literal = raw.match(/^(\d+(?:\.\d+)?)px$/);
      if (literal) return Number(literal[1]);
      const token = raw.match(/^var\((--sf-font-[a-z]+)\s*,\s*(\d+(?:\.\d+)?)px\)$/);
      expect(token).toBeTruthy();
      return Number(token![2]);
    };
    const sizes = decls.map(fallbackPx);
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(15);
    // 除 CSS 兜底值外，还核对引用的 --sf-font-* 令牌在四档字号真源下的实际映射全部 ≥15px。
    for (const raw of decls) {
      const token = raw.match(/^var\((--sf-font-[a-z]+),/)?.[1];
      if (!token) continue;
      for (const tier of TYPOGRAPHY_SIZES) {
        expect(Number.parseFloat(typographyCssVars(tier)[token] ?? "0")).toBeGreaterThanOrEqual(15);
      }
    }
    expect(NOTES_COMPOSER_CSS).not.toMatch(/font-size\s*:[^;]*(?:\bem\b|\brem\b|%)/);
    const toggleBlock = NOTES_COMPOSER_CSS.match(/\.sfr-note-composer-toggle\s*\{([^}]*)\}/)?.[1] ?? "";
    const collapseBlock = NOTES_COMPOSER_CSS.match(/\.sfr-note-composer-collapse\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(toggleBlock).not.toBe("");
    expect(collapseBlock).not.toBe("");
    expect(toggleBlock).toMatch(/min-height:\s*36px/);
    expect(collapseBlock).toMatch(/min-height:\s*36px/);
    expect(Number(toggleBlock.match(/min-height:\s*(\d+(?:\.\d+)?)px/)?.[1])).toBeGreaterThanOrEqual(32);
    expect(Number(collapseBlock.match(/min-height:\s*(\d+(?:\.\d+)?)px/)?.[1])).toBeGreaterThanOrEqual(32);
    expect(fallbackPx((toggleBlock.match(/font-size:\s*([^;}]+)/)?.[1] ?? "").trim())).toBeGreaterThanOrEqual(15);
    expect(fallbackPx((collapseBlock.match(/font-size:\s*([^;}]+)/)?.[1] ?? "").trim())).toBeGreaterThanOrEqual(15);
    expect(toggleBlock).toMatch(/font-size:\s*var\(--sf-font-body,15px\)/);
    expect(collapseBlock).toMatch(/font-size:\s*var\(--sf-font-body,15px\)/);
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "client", "sidebar-rail", "notes-pane.tsx"), "utf8");
    expect(source).not.toContain("您");
    expect(source).not.toMatch(/Owner/);
    for (const match of source.matchAll(/fontSize:\s*(\d+(?:\.\d+)?)/g)) expect(Number(match[1])).toBeGreaterThanOrEqual(15);
  });

  it("⑧ 自动创建失败保留正文逐字/标题/颜色草稿、如实提示并停住自动重试；手动重试只建一条且保持焦点继续录入", async () => {
    const m = mocks();
    await openNotes(m);
    try {
      vi.useFakeTimers();
      let fail = true;
      const originalCreate = m.createNote.getMockImplementation()!;
      m.createNote.mockImplementation(async (input) => {
        if (fail) throw new Error("新建挂了");
        return originalCreate(input);
      });
      fireEvent.click(screen.getByTestId("notes-composer-toggle"));
      const input = screen.getByLabelText("记一条便签") as HTMLTextAreaElement;
      const title = screen.getByLabelText("新便签标题（可选）") as HTMLInputElement;
      fireEvent.change(title, { target: { value: "失败保稿标题" } });
      fireEvent.click(within(screen.getByRole("radiogroup", { name: "新便签颜色" })).getByRole("radio", { name: "绿色" }));
      fireEvent.change(input, { target: { value: "  失败保稿正文\n第二行原文  " } });
      await advance(NOTE_AUTOSAVE_DELAY_MS);
      await advance(0);
      expect(m.createNote).toHaveBeenCalledTimes(1);
      expect(screen.getByText("保存失败，草稿已保留。")).toBeTruthy();
      expect(screen.getByText("新建挂了")).toBeTruthy();
      expect(input.value).toBe("  失败保稿正文\n第二行原文  ");
      expect(title.value).toBe("失败保稿标题");
      expect(input.disabled).toBe(false);

      await advance(3000);
      expect(m.createNote).toHaveBeenCalledTimes(1);

      fail = false;
      input.focus();
      fireEvent.click(screen.getByRole("button", { name: "重试保存" }));
      await advance(0);
      expect(m.createNote).toHaveBeenCalledTimes(2);
      expect(m.createNote).toHaveBeenLastCalledWith({
        sessionUid: "s1", body: "  失败保稿正文\n第二行原文  ", tags: [], crossProject: false, color: "green", title: "失败保稿标题",
      });
      expect(input.value).toBe("  失败保稿正文\n第二行原文  ");
      expect(document.activeElement).toBe(input);
      expect(screen.getByText("已保存到便签")).toBeTruthy();
      expect(screen.queryByText("保存失败，草稿已保留。")).toBeNull();
      await advance(2000);
      expect(m.createNote).toHaveBeenCalledTimes(2);
      expect(m.updateNote).not.toHaveBeenCalled();
      expect(m.sendNote).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
