// @vitest-environment jsdom
/**
 * m6x-notes：便签自动保存（含新建）、可选标题、鲜亮八色色块、失败/冲突草稿保护与跨会话/切页续写。
 * 正向：停输 700ms、失焦立即、保存中续写补写最新、只创建一次、继续新建、同条续写、切页/切会话回显。
 * 反向：699ms 不提交、输入法组合不提交、空白正文不创建、重复/循环不创建、失败不自动重试且不清空、409 封锁自动保存并显式重载。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SidebarRailView } from "../src/client/sidebar-rail/index.tsx";
import { createSidebarRailStore } from "../src/client/sidebar-rail/store.ts";
import { clearRememberedViewTabs } from "../src/client/sidebar-rail/state.ts";
import { getLibraryStore, resetLibraryStores } from "../src/client/library-core/store.ts";
import { NOTES_COMPOSER_CSS } from "../src/client/sidebar-rail/notes-pane.tsx";
import {
  NOTE_COLOR_HEX, NOTE_COLOR_KEYS, NOTE_COLOR_LABEL, NOTE_SWATCHES, NOTE_SWATCH_CSS,
} from "../src/client/sidebar-rail/noteSwatches.ts";
import {
  NOTE_AUTOSAVE_DELAY_MS, derivedNoteTitle, parseNoteTags,
} from "../src/client/sidebar-rail/note-autosave.ts";
import type { RailClient } from "../src/client/sidebar-rail/client.ts";
import type { RailContextDto, RailNoteDto } from "../src/shared/sidebar-rail-contract.ts";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  clearRememberedViewTabs();
  resetLibraryStores();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const TS = "2026-12-27T10:00:00.000Z";
const TS2 = "2026-12-31T10:00:00.000Z";

function contextFor(uid: string): RailContextDto {
  return {
    sessionUid: uid, hostSessionId: `host-${uid}`, sessionTitle: uid === "s2" ? "会话二" : "会话一",
    projectId: "p1", projectName: "项目一", botId: "b1", botName: "小鲸", role: "worker", roleLabel: "执行",
    streamId: "st1", executorLabel: "本机", mountedFunctions: [], pendingCount: 0,
  };
}

function note(patch: Partial<RailNoteDto> = {}): RailNoteDto {
  return {
    noteId: "n1", sessionUid: "s1", projectId: "p1", title: "标题", body: "原文", color: "yellow", pinned: false,
    done: false, shareWithBot: false, libraryItemId: null, librarySync: null, baseRevision: 1, deletedAt: null,
    lastSentAt: null, lastSentStatus: null, createdAt: TS, updatedAt: TS, sourceSessionTitle: null, ...patch,
  };
}

function createRailMocks(options: { sessions?: Record<string, RailNoteDto[]> } = {}) {
  const server: Record<string, RailNoteDto[]> = {
    s1: [note()],
    s2: [note({ noteId: "n2", sessionUid: "s2", title: "会话二便签", body: "会话二的正文", color: "purple" })],
    ...(options.sessions ?? {}),
  };
  let createdSeq = 0;
  const locate = (noteId: string): { uid: string; index: number; item: RailNoteDto } => {
    for (const [uid, list] of Object.entries(server)) {
      const index = list.findIndex(item => item.noteId === noteId);
      if (index >= 0) return { uid, index, item: list[index]! };
    }
    throw Object.assign(new Error("找不到该便签，可能已被删除。"), { status: 404 });
  };
  const getContext = vi.fn(async (uid: string) => contextFor(uid));
  const getContextReceipt = vi.fn();
  const listFunctions = vi.fn(async () => ({ items: [] }));
  const mountFunction = vi.fn();
  const unmountFunction = vi.fn();
  const listOutcomes = vi.fn(async () => ({ items: [], total: 0, filter: "review" as const }));
  const listNotes = vi.fn(async (uid: string) => ({ items: (server[uid] ?? []).map(item => ({ ...item })), total: (server[uid] ?? []).length }));
  const createNote = vi.fn(async (input: {
    sessionUid: string; body: string; title?: string; tags?: readonly string[]; crossProject?: boolean;
    color?: RailNoteDto["color"]; syncToLibrary?: boolean;
  }) => {
    const created: RailNoteDto = {
      noteId: `n-created-${++createdSeq}`, sessionUid: input.sessionUid, projectId: "p1",
      title: input.title?.trim() || derivedNoteTitle(input.body), body: input.body, color: input.color ?? null,
      pinned: false, done: false, shareWithBot: false, libraryItemId: null, librarySync: "synced",
      baseRevision: 1, deletedAt: null, lastSentAt: null, lastSentStatus: null, createdAt: TS2, updatedAt: TS2,
      sourceSessionTitle: null, tags: [...(input.tags ?? [])], crossProject: input.crossProject ?? false, syncToLibrary: true,
    };
    server[input.sessionUid] = [created, ...(server[input.sessionUid] ?? [])];
    return created;
  });
  const updateNote = vi.fn(async (noteId: string, input: { baseRevision: number; patch: Partial<RailNoteDto> }) => {
    const found = locate(noteId);
    if (input.baseRevision !== found.item.baseRevision) throw Object.assign(new Error("便签已被其他窗口修改，请刷新后重试。"), { status: 409 });
    if (input.patch.body !== undefined && String(input.patch.body).trim().length === 0) throw Object.assign(new Error("便签正文不能为空。"), { status: 400 });
    if (input.patch.title !== undefined && !String(input.patch.title).trim()) throw Object.assign(new Error("便签标题不能为空。"), { status: 400 });
    const updated: RailNoteDto = {
      ...found.item, ...input.patch, tags: input.patch.tags ? [...input.patch.tags].map(tag => tag.trim()).filter(Boolean) : found.item.tags,
      baseRevision: found.item.baseRevision + 1, updatedAt: TS2,
    };
    server[found.uid]![found.index] = updated;
    return updated;
  });
  const deleteNote = vi.fn(async (noteId: string, baseRevision: number) => {
    const found = locate(noteId);
    if (baseRevision !== found.item.baseRevision) throw Object.assign(new Error("便签已被其他窗口修改，请刷新后重试。"), { status: 409 });
    server[found.uid] = server[found.uid]!.filter(item => item.noteId !== noteId);
    return { ...found.item, baseRevision: found.item.baseRevision + 1, deletedAt: TS2 };
  });
  const restoreNote = vi.fn(async (noteId: string) => locate(noteId).item);
  const sendNote = vi.fn(async (noteId: string) => ({
    note: { ...locate(noteId).item, lastSentAt: TS2, lastSentStatus: "queued" as const },
    receipt: { state: "queued" as const, message: "已投递到会话队列", targetSessionUid: "s1" },
  }));
  const syncNotes = vi.fn();
  const searchMaterials = vi.fn(async () => ({ items: [], total: 0, limit: 30, query: null, kind: "all" as const }));
  const getMaterialDetail = vi.fn();
  const authorizeMaterial = vi.fn(async () => ({ ok: true, message: "已授权本会话使用该凭据。", credentialExposed: false as const }));
  const deliverBasket = vi.fn(async () => ({ state: "queued" as const, message: "已投递到会话队列", targetSessionUid: "s1", itemCount: 1, requestId: "r", deduplicated: false }));
  const listInbox = vi.fn(async () => ({ items: [], pendingCount: 0, notes: [] }));
  const answerQuestion = vi.fn();
  const decideApproval = vi.fn(async () => ({ approvalId: "ap1", decision: "approved" as const, scope: "once" as const }));
  const getArtifactSnapshot = vi.fn();
  const captureArtifactSnapshot = vi.fn();
  const reviewAnnotation = vi.fn();
  const listProjectSessions = vi.fn(async () => []);
  const m = {
    getContext, getContextReceipt, listFunctions, mountFunction, unmountFunction, listOutcomes, listNotes, createNote,
    updateNote, deleteNote, restoreNote, sendNote, syncNotes, searchMaterials, getMaterialDetail, authorizeMaterial,
    deliverBasket, listInbox, answerQuestion, decideApproval, getArtifactSnapshot, captureArtifactSnapshot,
    reviewAnnotation, listProjectSessions,
  };
  return { m, server };
}

type RailMocks = ReturnType<typeof createRailMocks>;

async function openNotes(options: { sessions?: Record<string, RailNoteDto[]>; initialSession?: string; strict?: boolean } = {}) {
  resetLibraryStores();
  getLibraryStore("p1", { client: {
    snapshot: vi.fn(async () => ({ items: [], projects: [], members: [], supported: true, sources: [] })),
    mutate: vi.fn(async () => ({ saved: true as const, id: "x" })),
    source: vi.fn(async () => ({ title: "", text: "", truncated: false })),
    authorizeForSession: vi.fn(async () => ({ ok: true, message: "已授权本会话使用该凭据。", credentialExposed: false as const })),
  } as never });
  const { m, server } = createRailMocks(options);
  const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "req-1" });
  await act(async () => { await store.setSessionUid(options.initialSession ?? "s1"); });
  render(options.strict ? <StrictMode><SidebarRailView store={store} /></StrictMode> : <SidebarRailView store={store} />);
  fireEvent.click(screen.getByRole("button", { name: /^提示词便签/ }));
  return { m, server, store };
}

async function advance(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

function openComposer(): { input: HTMLTextAreaElement; title: HTMLInputElement } {
  fireEvent.click(screen.getByTestId("notes-composer-toggle"));
  return {
    input: screen.getByLabelText("记一条便签") as HTMLTextAreaElement,
    title: screen.getByLabelText("新便签标题（可选）") as HTMLInputElement,
  };
}

function expandCard(noteId = "n1"): HTMLElement {
  const card = screen.getByLabelText(`便签-${noteId}`);
  fireEvent.click(card.querySelector(".sfr-note-summary")!);
  return card;
}

/** 新建并绑定一条便签，再制造一次 409 冲突，返回已展开的便签编辑器状态。 */
async function startBoundConflict() {
  const opened = await openNotes();
  vi.useFakeTimers();
  const { input } = openComposer();
  fireEvent.change(input, { target: { value: "第一条" } });
  await advance(700);
  expect(opened.m.createNote).toHaveBeenCalledTimes(1);
  expect(opened.m.createNote).toHaveBeenLastCalledWith({ sessionUid: "s1", body: "第一条", tags: [], crossProject: false, color: "yellow" });
  opened.m.updateNote.mockRejectedValueOnce(Object.assign(new Error("便签已被其他窗口修改"), { status: 409, code: "RAIL_NOTE_CONFLICT" }));
  fireEvent.change(input, { target: { value: "本地冲突改稿" } });
  await advance(700);
  expect(opened.m.updateNote).toHaveBeenCalledTimes(1);
  expect(opened.store.getState().notes.conflictIds).toContain("n-created-1");
  expect(screen.getByText("版本冲突，请先加载最新版本")).toBeTruthy();
  return { ...opened, input, noteId: "n-created-1" };
}

function relativeLuminance(hex: string): number {
  const raw = hex.replace("#", "");
  const channels = [0, 2, 4].map(index => parseInt(raw.slice(index, index + 2), 16) / 255)
    .map(value => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
  return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
}

function contrast(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

describe("便签八色色块单源与可访问样式", () => {
  it("旧八色键完整保留、亮暗填充各不相同且勾选图标可辨、列表与色块共用变量、CSS 仅局部且字号≥15", () => {
    expect(NOTE_COLOR_KEYS).toEqual(["yellow", "orange", "red", "pink", "purple", "blue", "green", "gray"]);
    expect(Object.keys(NOTE_COLOR_LABEL)).toEqual([...NOTE_COLOR_KEYS]);
    expect(NOTE_SWATCHES.map(swatch => swatch.key)).toEqual([...NOTE_COLOR_KEYS]);
    expect(new Set(NOTE_SWATCHES.map(swatch => swatch.light)).size).toBe(8);
    expect(new Set(NOTE_SWATCHES.map(swatch => swatch.dark)).size).toBe(8);
    for (const swatch of NOTE_SWATCHES) {
      expect(NOTE_COLOR_HEX[swatch.key]).toBe(`var(--sfr-note-${swatch.key})`);
      expect(contrast(swatch.ink, swatch.light)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(swatch.ink, swatch.dark)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(swatch.light, "#111827")).toBeGreaterThanOrEqual(3);
      expect(contrast(swatch.dark, "#111827")).toBeGreaterThanOrEqual(3);
      expect(NOTE_SWATCH_CSS).toContain(`--sfr-note-${swatch.key}: ${swatch.light};`);
      expect(NOTE_SWATCH_CSS).toContain(`--sfr-note-${swatch.key}: ${swatch.dark};`);
      expect(NOTE_SWATCH_CSS).toContain(`[data-color="${swatch.key}"]`);
    }
    expect(NOTE_SWATCH_CSS).toMatch(/\.sfr-desk\[data-theme="dark"\] \.sfr-root\.sfr-jot/);
    expect(NOTE_SWATCH_CSS).toMatch(/\.sfr-note-swatches\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(NOTE_SWATCH_CSS).toMatch(/aria-checked="true"/);
    expect(NOTE_SWATCH_CSS).toMatch(/:focus-visible/);
    expect(NOTE_SWATCH_CSS).not.toMatch(/font-size:\s*\d+px/);
    expect(NOTE_SWATCH_CSS).toContain("font-size:var(--sf-font-meta,15px)");
    expect(NOTE_SWATCH_CSS).toContain("line-height:var(--sf-leading-meta,22px)");
    expect(NOTE_SWATCH_CSS).not.toContain(".sfr-search-field");
    expect(NOTES_COMPOSER_CSS).not.toMatch(/font-size:\s*\d+px/);
    expect(NOTES_COMPOSER_CSS).toContain("var(--sf-font-body,15px)");
    expect(NOTES_COMPOSER_CSS).toContain("var(--sf-font-meta,15px)");
    expect(NOTES_COMPOSER_CSS).toContain("var(--sf-font-title,18px)");
    expect(NOTES_COMPOSER_CSS).toContain("var(--sf-leading-body,22px)");
    expect(NOTES_COMPOSER_CSS).toContain("var(--sf-leading-meta,22px)");
    expect(NOTES_COMPOSER_CSS).toContain("var(--sf-leading-title,24px)");
    expect(NOTES_COMPOSER_CSS).not.toMatch(/white-space:\s*nowrap/);
    expect(NOTES_COMPOSER_CSS).toContain("min-width:0");
    expect(NOTES_COMPOSER_CSS).toContain("flex-wrap:wrap");
    expect(NOTES_COMPOSER_CSS).toContain("overflow-wrap:anywhere");
    for (const css of [NOTE_SWATCH_CSS, NOTES_COMPOSER_CSS]) {
      expect(css).not.toMatch(/\.sf-ui-|\.sfw-|\.dsw-|data-window-controls|\.dsh-/);
      for (const line of css.split("\n").map(text => text.trim()).filter(text => text.includes("{"))) {
        expect(line.startsWith(".sfr-root") || line.startsWith(".sfr-desk[data-theme=\"dark\"] .sfr-root")).toBe(true);
      }
    }
    expect(NOTE_AUTOSAVE_DELAY_MS).toBe(700);
    expect(parseNoteTags(" 灵感, 待办，灵感,, ")).toEqual(["灵感", "待办"]);
    const longFirstLine = "第一行标题很长很长很长很长很长很长很长很长超过二十四字";
    expect(derivedNoteTitle(`${longFirstLine}\n第二行`)).toBe(Array.from(longFirstLine).slice(0, 24).join(""));
    expect(derivedNoteTitle("   \n ")).toBe("未命名便签");
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "client", "sidebar-rail", "notes-pane.tsx"), "utf8");
    expect(source).not.toContain("保存便签");
    expect(source).not.toMatch(/>\s*保存\s*</);
    expect(source).not.toContain("<select aria-label={`便签颜色");
    expect(source).toContain("sfr-search-field sfr-note-search-field");
  });
});

describe("新建便签：可选标题、色块、停输自动保存与只创建一次", () => {
  it("展开即见可选标题与八色可预览色块，默认黄选中带勾与轮廓；无保存按钮；只有标题不创建；正文必填", async () => {
    const { m } = await openNotes();
    const listStyle = Array.from(document.querySelectorAll("style")).map(node => node.textContent ?? "").join("\n");
    expect(listStyle).toContain("--sfr-note-yellow: #FFD93D;");
    expect(screen.getByLabelText("便签-n1").getAttribute("style")).toContain("border-left-color: var(--sfr-note-yellow)");
    vi.useFakeTimers();
    const { input, title } = openComposer();
    expect(screen.queryByRole("button", { name: "保存便签" })).toBeNull();
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    expect(input.tagName).toBe("TEXTAREA");
    expect(title.tagName).toBe("INPUT");
    const group = screen.getByRole("radiogroup", { name: "新便签颜色" });
    const radios = within(group).getAllByRole("radio");
    expect(radios).toHaveLength(8);
    expect(radios.map(radio => radio.getAttribute("aria-label"))).toEqual(["黄色", "橙色", "红色", "粉色", "紫色", "蓝色", "绿色", "灰色"]);
    const yellow = within(group).getByRole("radio", { name: "黄色" });
    expect(yellow.getAttribute("aria-checked")).toBe("true");
    expect(yellow.getAttribute("tabindex")).toBe("0");
    expect(yellow.querySelector("svg.sfr-note-swatch-check")).toBeTruthy();
    for (const other of radios.filter(radio => radio !== yellow)) {
      expect(other.getAttribute("aria-checked")).toBe("false");
      expect(other.getAttribute("tabindex")).toBe("-1");
      expect(other.querySelector("svg")).toBeNull();
    }
    expect(screen.getByLabelText("新便签标签")).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "在其他项目的便签列表中也显示这条" })).toBeTruthy();
    expect(document.activeElement).toBe(input);
    expect(screen.getByText("停止输入后自动保存 · 正文必填，标题可选")).toBeTruthy();
    fireEvent.change(title, { target: { value: "只有标题" } });
    fireEvent.blur(title, { relatedTarget: document.body });
    await advance(2000);
    expect(m.createNote).not.toHaveBeenCalled();
    expect(title.value).toBe("只有标题");
    expect(input.value).toBe("");
  });

  it("停输 699ms 不建、700ms 只建一次；成功不清空不丢焦点；后续输入续写同一条；不自动转发", async () => {
    const { m, store } = await openNotes();
    vi.useFakeTimers();
    const { input, title } = openComposer();
    fireEvent.change(title, { target: { value: "标题甲" } });
    fireEvent.change(input, { target: { value: "第一条正文" } });
    await advance(699);
    expect(m.createNote).not.toHaveBeenCalled();
    await advance(1);
    expect(m.createNote).toHaveBeenCalledTimes(1);
    expect(m.createNote).toHaveBeenCalledWith({
      sessionUid: "s1", body: "第一条正文", tags: [], crossProject: false, color: "yellow", title: "标题甲",
    });
    await advance(3000);
    expect(m.createNote).toHaveBeenCalledTimes(1);
    expect(input.value).toBe("第一条正文");
    expect(input.disabled).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(screen.getByRole("button", { name: "继续新建" })).toBeTruthy();
    expect(screen.getByText("后续输入保存到同一条便签。")).toBeTruthy();
    expect(screen.getByText("已保存到便签")).toBeTruthy();
    const created = screen.getByLabelText("便签-n-created-1");
    expect(created.getAttribute("data-note-color")).toBe("yellow");
    expect(created.textContent).toContain("标题甲");

    fireEvent.change(input, { target: { value: "第一条正文续写" } });
    await advance(699);
    expect(m.updateNote).not.toHaveBeenCalled();
    await advance(1);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    expect(m.updateNote).toHaveBeenLastCalledWith("n-created-1", {
      baseRevision: 1,
      patch: { title: "标题甲", body: "第一条正文续写", tags: [], color: "yellow", crossProject: false },
    });
    expect(m.createNote).toHaveBeenCalledTimes(1);
    expect(input.value).toBe("第一条正文续写");
    expect(document.activeElement).toBe(input);
    expect(m.sendNote).not.toHaveBeenCalled();
    expect(m.deliverBasket).not.toHaveBeenCalled();
    expect(store.getState().notes.items.filter(item => item.noteId === "n-created-1")).toHaveLength(1);
  });

  it("标题留空时提交不带 title 由服务端按正文首行命名；选鲜亮粉/蓝色随新建提交并回显到列表同源色", async () => {
    const { m } = await openNotes();
    vi.useFakeTimers();
    const { input } = openComposer();
    const group = screen.getByRole("radiogroup", { name: "新便签颜色" });
    fireEvent.click(within(group).getByRole("radio", { name: "粉色" }));
    fireEvent.change(screen.getByLabelText("新便签标签"), { target: { value: " 灵感, 待办，灵感 " } });
    fireEvent.click(screen.getByRole("checkbox", { name: "在其他项目的便签列表中也显示这条" }));
    fireEvent.change(input, { target: { value: "  第一行作为默认标题的内容\n第二行 " } });
    await advance(700);
    expect(m.createNote).toHaveBeenCalledWith({
      sessionUid: "s1", body: "  第一行作为默认标题的内容\n第二行 ", tags: ["灵感", "待办"], crossProject: true, color: "pink",
    });
    const created = screen.getByLabelText("便签-n-created-1");
    expect(created.getAttribute("data-note-color")).toBe("pink");
    expect(created.textContent).toContain("第一行作为默认标题的内容");
  });

  it("切页卸载立即提交新建；未等响应返回即重挂也不重复新建、标题/颜色/正文与焦点状态保留", async () => {
    const { m } = await openNotes();
    vi.useFakeTimers();
    const { input, title } = openComposer();
    fireEvent.change(title, { target: { value: "跨页标题" } });
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "新便签颜色" })).getByRole("radio", { name: "蓝色" }));
    fireEvent.change(input, { target: { value: "跨页草稿" } });
    // 刚输入完就切页：不等 700ms，离开 NotesPane 立即提交创建。
    fireEvent.click(screen.getByRole("button", { name: /^项目资料/ }));
    expect(m.createNote).toHaveBeenCalledTimes(1);
    expect(m.createNote).toHaveBeenCalledWith({
      sessionUid: "s1", body: "跨页草稿", tags: [], crossProject: false, color: "blue", title: "跨页标题",
    });
    // 创建尚未 resolve 就切回便签页重挂。
    fireEvent.click(screen.getByRole("button", { name: /^提示词便签/ }));
    await advance(0);
    await advance(3000);
    expect(m.createNote).toHaveBeenCalledTimes(1);
    expect(m.updateNote).not.toHaveBeenCalled();
    const toggle = screen.getByTestId("notes-composer-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    const reopenedInput = screen.getByLabelText("记一条便签") as HTMLTextAreaElement;
    const reopenedTitle = screen.getByLabelText("新便签标题（可选）") as HTMLInputElement;
    expect(reopenedInput.value).toBe("跨页草稿");
    expect(reopenedTitle.value).toBe("跨页标题");
    expect(within(screen.getByRole("radiogroup", { name: "新便签颜色" })).getByRole("radio", { name: "蓝色" }).getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(reopenedInput);
    expect(screen.getByText("已保存到便签")).toBeTruthy();
    expect(screen.getByLabelText("便签-n-created-1").getAttribute("data-note-color")).toBe("blue");
    expect(screen.queryByText(/保存失败/)).toBeNull();
  });

  it("失焦离开编辑区域立即新建；编辑区内焦点转移不立即提交；输入法组合期间与 Enter 都不提交", async () => {
    const first = await openNotes();
    vi.useFakeTimers();
    const { input, title } = openComposer();
    fireEvent.change(input, { target: { value: "失焦草稿" } });
    fireEvent.blur(input, { relatedTarget: title });
    await advance(100);
    expect(first.m.createNote).not.toHaveBeenCalled();
    fireEvent.blur(title, { relatedTarget: document.body });
    expect(first.m.createNote).toHaveBeenCalledTimes(1);
    expect(first.m.createNote).toHaveBeenCalledWith({ sessionUid: "s1", body: "失焦草稿", tags: [], crossProject: false, color: "yellow" });
    await advance(0);
    first.m.createNote.mockClear();
    cleanup();
    resetLibraryStores();

    const second = await openNotes();
    vi.useFakeTimers();
    const secondComposer = openComposer();
    fireEvent.compositionStart(secondComposer.input);
    fireEvent.change(secondComposer.input, { target: { value: "zhongwen" } });
    fireEvent.keyDown(secondComposer.input, { key: "Enter" });
    await advance(1000);
    expect(second.m.createNote).not.toHaveBeenCalled();
    fireEvent.compositionEnd(secondComposer.input);
    await advance(699);
    expect(second.m.createNote).not.toHaveBeenCalled();
    await advance(1);
    expect(second.m.createNote).toHaveBeenCalledTimes(1);
    expect(second.m.createNote).toHaveBeenCalledWith({ sessionUid: "s1", body: "zhongwen", tags: [], crossProject: false, color: "yellow" });
    expect(secondComposer.input.value).toBe("zhongwen");
  });

  it("创建在途期间继续输入：不重复创建、不禁用输入框、不丢焦点；返回后自动补写最新到同一条", async () => {
    const { m } = await openNotes();
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const originalCreate = m.createNote.getMockImplementation()!;
    m.createNote.mockImplementationOnce(async (input: Parameters<typeof originalCreate>[0]) => {
      await gate;
      return originalCreate(input);
    });
    const { input, title } = openComposer();
    fireEvent.change(input, { target: { value: "第一版" } });
    await advance(700);
    expect(m.createNote).toHaveBeenCalledTimes(1);
    expect(input.disabled).toBe(false);
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "第一版续写" } });
    fireEvent.change(title, { target: { value: "后补标题" } });
    await advance(700);
    expect(m.createNote).toHaveBeenCalledTimes(1);
    expect(m.updateNote).not.toHaveBeenCalled();
    expect(input.value).toBe("第一版续写");
    await act(async () => { release(); await vi.advanceTimersByTimeAsync(0); });
    expect(m.createNote).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "继续新建" })).toBeTruthy();
    expect(input.value).toBe("第一版续写");
    expect(document.activeElement).toBe(input);
    await advance(700);
    expect(m.createNote).toHaveBeenCalledTimes(1);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    expect(m.updateNote).toHaveBeenLastCalledWith("n-created-1", {
      baseRevision: 1,
      patch: { title: "后补标题", body: "第一版续写", tags: [], color: "yellow", crossProject: false },
    });
    await advance(2000);
    expect(m.createNote).toHaveBeenCalledTimes(1);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
  });

  it("新建失败保留草稿与标题颜色、不循环自动重试；显式重试后只建一条并保持焦点可继续录入", async () => {
    const { m } = await openNotes();
    vi.useFakeTimers();
    let fail = true;
    const originalCreate = m.createNote.getMockImplementation()!;
    m.createNote.mockImplementation(async (input: Parameters<typeof originalCreate>[0]) => {
      if (fail) throw new Error("新建挂了");
      return originalCreate(input);
    });
    const { input, title } = openComposer();
    fireEvent.change(title, { target: { value: "失败留稿标题" } });
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "新便签颜色" })).getByRole("radio", { name: "绿色" }));
    fireEvent.change(input, { target: { value: "失败留稿正文" } });
    await advance(700);
    expect(m.createNote).toHaveBeenCalledTimes(1);
    expect(screen.getByText("保存失败，草稿已保留。")).toBeTruthy();
    expect(screen.getByText("新建挂了")).toBeTruthy();
    expect(input.value).toBe("失败留稿正文");
    expect(title.value).toBe("失败留稿标题");
    await advance(3000);
    expect(m.createNote).toHaveBeenCalledTimes(1);
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "重试保存" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(m.createNote).toHaveBeenCalledTimes(2);
    expect(m.createNote).toHaveBeenLastCalledWith({
      sessionUid: "s1", body: "失败留稿正文", tags: [], crossProject: false, color: "green", title: "失败留稿标题",
    });
    expect(input.value).toBe("失败留稿正文");
    expect(document.activeElement).toBe(input);
    expect(screen.getByText("已保存到便签")).toBeTruthy();
    await advance(2000);
    expect(m.createNote).toHaveBeenCalledTimes(2);
    expect(m.updateNote).not.toHaveBeenCalled();
  });

  it("「继续新建」先把待保存补写写回第一条，再清空并聚焦正文创建下一条", async () => {
    const { m } = await openNotes();
    vi.useFakeTimers();
    const { input, title } = openComposer();
    fireEvent.change(input, { target: { value: "第一条" } });
    await advance(700);
    expect(m.createNote).toHaveBeenCalledTimes(1);
    fireEvent.change(input, { target: { value: "第一条补充" } });
    fireEvent.change(title, { target: { value: "第一条标题" } });
    const continueBtn = screen.getByRole("button", { name: "继续新建" });
    fireEvent.click(continueBtn);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    expect(m.updateNote).toHaveBeenLastCalledWith("n-created-1", {
      baseRevision: 1,
      patch: { title: "第一条标题", body: "第一条补充", tags: [], color: "yellow", crossProject: false },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(input.value).toBe("");
    expect(title.value).toBe("");
    expect(document.activeElement).toBe(input);
    expect(screen.queryByRole("button", { name: "继续新建" })).toBeNull();
    expect(screen.getByText("停止输入后自动保存 · 正文必填，标题可选")).toBeTruthy();
    fireEvent.change(input, { target: { value: "第二条" } });
    await advance(700);
    expect(m.createNote).toHaveBeenCalledTimes(2);
    expect(m.createNote).toHaveBeenLastCalledWith({ sessionUid: "s1", body: "第二条", tags: [], crossProject: false, color: "yellow" });
    expect(m.updateNote).toHaveBeenCalledTimes(1);
  });

  it("未落库时点「继续新建」被拦住：不清空、不解绑、不丢草稿；保存成功后才允许清空并创建下一条", async () => {
    const { m } = await openNotes();
    vi.useFakeTimers();
    const { input, title } = openComposer();
    fireEvent.change(input, { target: { value: "第一条" } });
    await advance(700);
    expect(m.createNote).toHaveBeenCalledTimes(1);
    m.updateNote.mockRejectedValueOnce(new Error("第一次写失败"));
    fireEvent.change(title, { target: { value: "第一条标题" } });
    fireEvent.change(input, { target: { value: "第一条补充" } });
    await advance(700);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    expect(screen.getByText("保存失败，草稿已保留。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "继续新建" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    expect(input.value).toBe("第一条补充");
    expect(title.value).toBe("第一条标题");
    expect(screen.getByRole("button", { name: "继续新建" })).toBeTruthy();
    expect(screen.getByText("保存失败，草稿已保留。")).toBeTruthy();
    expect(m.createNote).toHaveBeenCalledTimes(1);
    // 手动重试成功后仍绑定同一条；这时再点继续新建才清空并开启下一条。
    fireEvent.click(screen.getByRole("button", { name: "重试保存" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(m.updateNote).toHaveBeenCalledTimes(2);
    expect(m.updateNote).toHaveBeenLastCalledWith("n-created-1", {
      baseRevision: 1,
      patch: { title: "第一条标题", body: "第一条补充", tags: [], color: "yellow", crossProject: false },
    });
    expect(input.value).toBe("第一条补充");
    fireEvent.click(screen.getByRole("button", { name: "继续新建" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(input.value).toBe("");
    expect(title.value).toBe("");
    fireEvent.change(input, { target: { value: "第二条" } });
    await advance(700);
    expect(m.createNote).toHaveBeenCalledTimes(2);
    expect(m.createNote).toHaveBeenLastCalledWith({ sessionUid: "s1", body: "第二条", tags: [], crossProject: false, color: "yellow" });
    expect(m.updateNote).toHaveBeenCalledTimes(2);
  });
});

describe("编辑便签：停输/失焦/输入法自动保存、色块键盘与同条续写", () => {
  it("编辑无保存按钮；旧便签色键回显选中；方向键/Home/End 切换色块并立即串行保存；持久 item 与列表同源", async () => {
    const { m } = await openNotes({ sessions: { s1: [note({ color: null, body: "原文" })] } });
    vi.useFakeTimers();
    const card = expandCard();
    expect(within(card).queryByRole("button", { name: "保存" })).toBeNull();
    expect(within(card).queryByRole("button", { name: "保存便签" })).toBeNull();
    expect(card.getAttribute("data-note-color")).toBe("gray");
    const group = within(card).getByRole("radiogroup", { name: "便签颜色-n1" });
    const gray = within(group).getByRole("radio", { name: "灰色" });
    expect(gray.getAttribute("aria-checked")).toBe("true");
    expect(gray.querySelector("svg.sfr-note-swatch-check")).toBeTruthy();
    fireEvent.keyDown(gray, { key: "Home" });
    const yellow = within(group).getByRole("radio", { name: "黄色" });
    expect(yellow.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(yellow);
    expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 1, patch: { color: "yellow" } });
    await advance(0);
    fireEvent.keyDown(yellow, { key: "ArrowRight" });
    const orange = within(group).getByRole("radio", { name: "橙色" });
    expect(orange.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(orange);
    expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 2, patch: { color: "orange" } });
    await advance(0);
    fireEvent.keyDown(orange, { key: "End" });
    const endGray = within(group).getByRole("radio", { name: "灰色" });
    expect(endGray.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(endGray);
    expect(within(card).queryByText("保存中…")).toBeTruthy();
    await advance(0);
    expect(card.getAttribute("data-note-color")).toBe("gray");
    fireEvent.keyDown(endGray, { key: "ArrowLeft" });
    const green = within(group).getByRole("radio", { name: "绿色" });
    expect(green.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(green);
    await advance(0);
    expect(card.getAttribute("data-note-color")).toBe("green");
  });

  it("编辑正文停输 699ms 不存、700ms 自动保存；成功后不清空不收起、可继续编辑并带新 baseRevision", async () => {
    const { m, store } = await openNotes();
    vi.useFakeTimers();
    const card = expandCard();
    const body = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "改过的" } });
    expect(store.getState().notes.dirtyIds).toContain("n1");
    expect(within(card).getByText("未保存")).toBeTruthy();
    await advance(699);
    expect(m.updateNote).not.toHaveBeenCalled();
    await advance(1);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 1, patch: { body: "改过的" } });
    expect(body.value).toBe("改过的");
    expect(within(card).getByText("已保存")).toBeTruthy();
    expect(store.getState().notes.dirtyIds).toEqual([]);
    fireEvent.change(body, { target: { value: "再改" } });
    await advance(700);
    expect(m.updateNote).toHaveBeenCalledTimes(2);
    expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 2, patch: { body: "再改" } });
    expect(body.value).toBe("再改");
    expect(store.getState().notes.items[0]!.body).toBe("再改");
  });

  it("标题可后改，清空标题回退正文首行默认；正文清空不提交并保留草稿，恢复正文后继续自动保存", async () => {
    const { m, store } = await openNotes();
    vi.useFakeTimers();
    const card = expandCard();
    const title = within(card).getByLabelText("便签标题-n1") as HTMLInputElement;
    const body = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    fireEvent.change(title, { target: { value: "后改标题" } });
    await advance(700);
    expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 1, patch: { title: "后改标题" } });
    await advance(0);
    fireEvent.change(title, { target: { value: "" } });
    fireEvent.change(body, { target: { value: "首行默认标题\n第二行" } });
    await advance(700);
    expect(m.updateNote).toHaveBeenLastCalledWith("n1", {
      baseRevision: 2, patch: { title: "首行默认标题", body: "首行默认标题\n第二行" },
    });
    await advance(0);
    expect((within(card).getByLabelText("便签标题-n1") as HTMLInputElement).value).toBe("首行默认标题");
    fireEvent.change(body, { target: { value: "   " } });
    await advance(2000);
    expect(m.updateNote).toHaveBeenCalledTimes(2);
    expect(body.value).toBe("   ");
    expect(store.getState().notes.dirtyIds).toContain("n1");
    fireEvent.change(body, { target: { value: "恢复正文" } });
    await advance(700);
    expect(m.updateNote).toHaveBeenCalledTimes(3);
    expect(m.updateNote).toHaveBeenLastCalledWith("n1", {
      baseRevision: 3, patch: { body: "恢复正文" },
    });
  });

  it("编辑失焦：焦点在编辑区内转移不立即提交；离开整个编辑区立即保存；输入法组合期间不提交、组合结束才计时", async () => {
    const { m } = await openNotes();
    vi.useFakeTimers();
    const card = expandCard();
    const body = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    const title = within(card).getByLabelText("便签标题-n1") as HTMLInputElement;
    fireEvent.change(body, { target: { value: "编辑失焦稿" } });
    fireEvent.blur(body, { relatedTarget: title });
    await advance(100);
    expect(m.updateNote).not.toHaveBeenCalled();
    fireEvent.blur(title, { relatedTarget: document.body });
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 1, patch: { body: "编辑失焦稿" } });
    await advance(0);
    m.updateNote.mockClear();
    fireEvent.compositionStart(body);
    fireEvent.change(body, { target: { value: "输入法内容" } });
    await advance(1000);
    expect(m.updateNote).not.toHaveBeenCalled();
    fireEvent.compositionEnd(body);
    await advance(699);
    expect(m.updateNote).not.toHaveBeenCalled();
    await advance(1);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 2, patch: { body: "输入法内容" } });
  });

  it("保存中继续输入并切换置顶/颜色：不并发第二个 PATCH、输入框不禁用；在途结束后自动补写最新合并草稿，不循环", async () => {
    const { m } = await openNotes();
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const originalUpdate = m.updateNote.getMockImplementation()!;
    m.updateNote.mockImplementationOnce(async (noteId: string, input: { baseRevision: number; patch: Record<string, unknown> }) => {
      await gate;
      return originalUpdate(noteId, input);
    });
    const card = expandCard();
    const body = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "第一版" } });
    await advance(700);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    expect(body.disabled).toBe(false);
    fireEvent.change(body, { target: { value: "第一版续写" } });
    fireEvent.click(within(card).getByRole("radio", { name: "橙色" }));
    fireEvent.click(within(card).getByRole("checkbox", { name: "置顶" }));
    expect(within(card).getByRole("radio", { name: "橙色" }).getAttribute("aria-checked")).toBe("true");
    await advance(700);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    await act(async () => { release(); await vi.advanceTimersByTimeAsync(0); });
    expect(m.updateNote).toHaveBeenCalledTimes(2);
    expect(m.updateNote).toHaveBeenLastCalledWith("n1", {
      baseRevision: 2,
      patch: { body: "第一版续写", color: "orange", pinned: true },
    });
    await advance(700);
    await advance(3000);
    expect(m.updateNote).toHaveBeenCalledTimes(2);
    expect(body.value).toBe("第一版续写");
    expect(card.getAttribute("data-note-color")).toBe("orange");
  });

  it("保存失败保留本地草稿与输入焦点、不自动循环重试；手动重试成功后清 dirty 且可继续录入", async () => {
    const { m, store } = await openNotes();
    vi.useFakeTimers();
    m.updateNote.mockRejectedValueOnce(new Error("保存挂了"));
    const card = expandCard();
    const body = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "失败也要保住" } });
    await advance(700);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    expect(screen.getByText("保存失败，草稿已保留。")).toBeTruthy();
    expect(screen.getByText("保存挂了")).toBeTruthy();
    expect(body.value).toBe("失败也要保住");
    expect(store.getState().notes.dirtyIds).toContain("n1");
    await advance(3000);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    m.updateNote.mockResolvedValueOnce(note({ baseRevision: 2, body: "失败也要保住" }));
    fireEvent.click(screen.getByRole("button", { name: "重试保存" }));
    expect(m.updateNote).toHaveBeenCalledTimes(2);
    expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 1, patch: { body: "失败也要保住" } });
    await advance(0);
    expect(store.getState().notes.dirtyIds).toEqual([]);
    expect(within(card).queryByText("保存失败，草稿已保留。")).toBeNull();
    expect(body.value).toBe("失败也要保住");
    expect(document.activeElement).toBe(body);
    fireEvent.change(body, { target: { value: "重试成功后再改" } });
    await advance(700);
    expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 2, patch: { body: "重试成功后再改" } });
  });

  it("409 冲突保留本地草稿、停止自动重试；显式加载最新版本后按新 baseRevision 重新自动保存", async () => {
    const { m, store } = await openNotes();
    vi.useFakeTimers();
    m.updateNote.mockRejectedValueOnce(Object.assign(new Error("便签已被其他窗口修改，请刷新后重试。"), { status: 409, code: "RAIL_NOTE_CONFLICT" }));
    const card = expandCard();
    const body = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "本地冲突稿" } });
    await advance(700);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    expect(screen.getByText("这张便签已在别处修改，点击加载最新版本后再改")).toBeTruthy();
    expect(body.value).toBe("本地冲突稿");
    expect(store.getState().notes.conflictIds).toContain("n1");
    expect(store.getState().notes.drafts.n1?.body).toBe("本地冲突稿");
    await advance(3000);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    fireEvent.change(body, { target: { value: "冲突中继续输入" } });
    await advance(3000);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    m.listNotes.mockResolvedValueOnce({ items: [note({ baseRevision: 2, body: "别处新稿" })], total: 1 });
    fireEvent.click(screen.getByRole("button", { name: "加载最新版本" }));
    await advance(0);
    expect(body.value).toBe("别处新稿");
    expect(screen.queryByText("这张便签已在别处修改，点击加载最新版本后再改")).toBeNull();
    expect(store.getState().notes.conflictIds).toEqual([]);
    m.updateNote.mockResolvedValueOnce(note({ baseRevision: 3, body: "冲突解决后再改" }));
    fireEvent.change(body, { target: { value: "冲突解决后再改" } });
    await advance(700);
    expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 2, patch: { body: "冲突解决后再改" } });
  });

  it("保留跨项目/伙伴共享/资料同步开关与转发入口，修改开关立即保存且不自动发送", async () => {
    const { m } = await openNotes();
    vi.useFakeTimers();
    const card = expandCard();
    for (const name of ["置顶", "已完成", "其他项目也可见", "允许伙伴参考", "同步到项目资料库"]) {
      expect(within(card).getByRole("checkbox", { name })).toBeTruthy();
    }
    const sync = within(card).getByRole("checkbox", { name: "同步到项目资料库" }) as HTMLInputElement;
    fireEvent.click(sync);
    expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 1, patch: { syncToLibrary: false } });
    await advance(0);
    const share = within(card).getByRole("checkbox", { name: "允许伙伴参考" }) as HTMLInputElement;
    fireEvent.click(share);
    expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 2, patch: { shareWithBot: true } });
    await advance(0);
    expect(within(card).getByRole("button", { name: "转发" })).toBeTruthy();
    expect(within(card).getByRole("button", { name: "删除便签" })).toBeTruthy();
    expect(within(card).queryByRole("button", { name: "保存" })).toBeNull();
    expect(m.sendNote).not.toHaveBeenCalled();
    expect(m.deliverBasket).not.toHaveBeenCalled();
  });
});

describe("跨会话不串写、切会话返回续写与筛选开合", () => {
  it("保存中的便签在切到 s2 后迟到响应不污染 s2；s2 自己的便签正常显示", async () => {
    const { m, store } = await openNotes();
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const originalUpdate = m.updateNote.getMockImplementation()!;
    m.updateNote.mockImplementationOnce(async (noteId: string, input: { baseRevision: number; patch: Record<string, unknown> }) => {
      await gate;
      return originalUpdate(noteId, input);
    });
    const card = expandCard();
    const body = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "s1 迟稿" } });
    await advance(700);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
    await act(async () => { await store.setSessionUid("s2"); });
    expect(store.getState().sessionUid).toBe("s2");
    fireEvent.click(screen.getByRole("button", { name: /^提示词便签/ }));
    expect(screen.getByLabelText("便签-n2")).toBeTruthy();
    expect(screen.queryByLabelText("便签-n1")).toBeNull();
    await act(async () => { release(); await Promise.resolve(); await Promise.resolve(); });
    expect(store.getState().sessionUid).toBe("s2");
    const s2 = store.getState().notes;
    expect(s2.items.map(item => item.noteId)).toEqual(["n2"]);
    expect(s2.drafts).toEqual({});
    expect(s2.dirtyIds).toEqual([]);
    expect(s2.conflictIds).toEqual([]);
    expect(s2.error).toBeNull();
    expect(screen.getByLabelText("便签-n2")).toBeTruthy();
    expect(screen.queryByText("s1 迟稿")).toBeNull();
  });

  it("新建输入后立即切会话：不向新会话写入；回到原会话标题/颜色/正文都在且只创建一次", async () => {
    const { m, store } = await openNotes();
    vi.useFakeTimers();
    const { input, title } = openComposer();
    fireEvent.change(title, { target: { value: "会话标题" } });
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "新便签颜色" })).getByRole("radio", { name: "粉色" }));
    fireEvent.change(input, { target: { value: "会话草稿" } });
    vi.useRealTimers();
    await act(async () => { await store.setSessionUid("s2"); });
    expect(store.getState().sessionUid).toBe("s2");
    expect(m.createNote).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /^提示词便签/ }));
    expect(screen.getByLabelText("便签-n2")).toBeTruthy();
    expect(store.getState().notes.items.map(item => item.noteId)).toEqual(["n2"]);
    await act(async () => { await store.setSessionUid("s1"); });
    expect(store.getState().sessionUid).toBe("s1");
    // 回来后便签页重挂为折叠态；打开即恢复 body/标题/颜色，并在停输后自动创建一次。
    expect(screen.getByTestId("notes-composer-toggle").getAttribute("aria-expanded")).toBe("false");
    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId("notes-composer-toggle"));
    const backInput = screen.getByLabelText("记一条便签") as HTMLTextAreaElement;
    const backTitle = screen.getByLabelText("新便签标题（可选）") as HTMLInputElement;
    expect(backInput.value).toBe("会话草稿");
    expect(backTitle.value).toBe("会话标题");
    expect(within(screen.getByRole("radiogroup", { name: "新便签颜色" })).getByRole("radio", { name: "粉色" }).getAttribute("aria-checked")).toBe("true");
    await advance(700);
    expect(m.createNote).toHaveBeenCalledTimes(1);
    expect(m.createNote).toHaveBeenCalledWith({
      sessionUid: "s1", body: "会话草稿", tags: [], crossProject: false, color: "pink", title: "会话标题",
    });
    await advance(3000);
    expect(m.createNote).toHaveBeenCalledTimes(1);
    expect(m.updateNote).not.toHaveBeenCalled();
    expect(within(screen.getByLabelText("便签-n-created-1")).getByText("会话标题")).toBeTruthy();
  });

  it("新建保存中切到 s2 后迟到成功不写 s2；回 s1 已生成便签直接绑定回显，不重复创建", async () => {
    const { m, store } = await openNotes();
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const originalCreate = m.createNote.getMockImplementation()!;
    m.createNote.mockImplementationOnce(async (input: Parameters<typeof originalCreate>[0]) => {
      await gate;
      return originalCreate(input);
    });
    const { input, title } = openComposer();
    fireEvent.change(title, { target: { value: "跨会话标题" } });
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "新便签颜色" })).getByRole("radio", { name: "绿色" }));
    fireEvent.change(input, { target: { value: "跨会话在途草稿" } });
    await advance(700);
    expect(m.createNote).toHaveBeenCalledTimes(1);
    // 创建已到服务端但未回包期间继续输入；切走后返回必须认回原 noteId 并补写最新内容。
    fireEvent.change(title, { target: { value: "跨会话标题2" } });
    fireEvent.change(input, { target: { value: "跨会话在途草稿补充" } });
    vi.useRealTimers();
    await act(async () => { await store.setSessionUid("s2"); });
    expect(store.getState().sessionUid).toBe("s2");
    await act(async () => { release(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    // s2 不得看到 s1 的迟到新建结果。
    expect(store.getState().notes.items.map(item => item.noteId)).toEqual(["n2"]);
    fireEvent.click(screen.getByRole("button", { name: /^提示词便签/ }));
    expect(screen.getByLabelText("便签-n2")).toBeTruthy();
    expect(screen.queryByText("跨会话在途草稿")).toBeNull();
    vi.useFakeTimers();
    await act(async () => { await store.setSessionUid("s1"); });
    expect(store.getState().notes.items.map(item => item.noteId)).toContain("n-created-1");
    fireEvent.click(screen.getByTestId("notes-composer-toggle"));
    await advance(3000);
    expect(m.createNote).toHaveBeenCalledTimes(1);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    expect(m.updateNote).toHaveBeenLastCalledWith("n-created-1", {
      baseRevision: 1,
      patch: { title: "跨会话标题2", body: "跨会话在途草稿补充", tags: [], color: "green", crossProject: false },
    });
    expect((screen.getByLabelText("记一条便签") as HTMLTextAreaElement).value).toBe("跨会话在途草稿补充");
    expect((screen.getByLabelText("新便签标题（可选）") as HTMLInputElement).value).toBe("跨会话标题2");
    expect(within(screen.getByRole("radiogroup", { name: "新便签颜色" })).getByRole("radio", { name: "绿色" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("button", { name: "继续新建" })).toBeTruthy();
    expect(screen.getByText("已保存到便签")).toBeTruthy();
    await advance(2000);
    expect(m.createNote).toHaveBeenCalledTimes(1);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
  });

  it("新建迟到失败：s2 不受影响，回 s1 仍保留标题/颜色/正文并显式失败停住自动新建，手动重试只建一次", async () => {
    const { m, store } = await openNotes();
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const originalCreate = m.createNote.getMockImplementation()!;
    m.createNote.mockImplementationOnce(async (input: Parameters<typeof originalCreate>[0]) => {
      await gate;
      throw new Error("迟到失败");
    });
    const { input, title } = openComposer();
    fireEvent.change(title, { target: { value: "失败标题" } });
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "新便签颜色" })).getByRole("radio", { name: "红色" }));
    fireEvent.change(input, { target: { value: "失败草稿" } });
    await advance(700);
    expect(m.createNote).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
    await act(async () => { await store.setSessionUid("s2"); });
    await act(async () => { release(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(store.getState().notes.items.map(item => item.noteId)).toEqual(["n2"]);
    expect(store.getState().notes.error).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^提示词便签/ }));
    expect(screen.getByLabelText("便签-n2")).toBeTruthy();
    expect(screen.queryByText("迟到失败")).toBeNull();
    await act(async () => { await store.setSessionUid("s1"); });
    expect(screen.getByTestId("notes-composer-toggle").getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(screen.getByTestId("notes-composer-toggle"));
    expect((screen.getByLabelText("记一条便签") as HTMLTextAreaElement).value).toBe("失败草稿");
    expect((screen.getByLabelText("新便签标题（可选）") as HTMLInputElement).value).toBe("失败标题");
    expect(within(screen.getByRole("radiogroup", { name: "新便签颜色" })).getByRole("radio", { name: "红色" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("保存失败，草稿已保留。")).toBeTruthy();
    vi.useFakeTimers();
    await advance(3000);
    expect(m.createNote).toHaveBeenCalledTimes(1);
    m.createNote.mockImplementation(originalCreate);
    fireEvent.click(screen.getByRole("button", { name: "重试保存" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(m.createNote).toHaveBeenCalledTimes(2);
    expect(m.createNote).toHaveBeenLastCalledWith({
      sessionUid: "s1", body: "失败草稿", tags: [], crossProject: false, color: "red", title: "失败标题",
    });
    expect((screen.getByLabelText("记一条便签") as HTMLTextAreaElement).value).toBe("失败草稿");
    expect(screen.getByText("已保存到便签")).toBeTruthy();
    await advance(2000);
    expect(m.createNote).toHaveBeenCalledTimes(2);
  });

  it("便签筛选再次点击可收起、条件保留；Escape/完成/外点关闭并把焦点还给筛选按钮；搜索仍保留 .sfr-search-field 公共类", async () => {
    const { store } = await openNotes({ sessions: { s1: [note({ tags: ["灵感"] })] } });
    expect(document.querySelector(".sfr-note-search .sfr-search-field.sfr-note-search-field")).toBeTruthy();
    const details = document.querySelector("details.sfr-note-filter") as HTMLDetailsElement;
    const summary = details.querySelector("summary") as HTMLElement;
    expect(details.open).toBe(false);
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    const groupBtn = within(details).getByRole("button", { name: "按标签分组" });
    fireEvent.click(groupBtn);
    expect(groupBtn.getAttribute("aria-pressed")).toBe("true");
    fireEvent.change(within(details).getByLabelText("筛选标签"), { target: { value: "灵感" } });
    fireEvent.click(summary);
    expect(details.open).toBe(false);
    expect(groupBtn.getAttribute("aria-pressed")).toBe("true");
    expect((within(details).getByLabelText("筛选标签") as HTMLSelectElement).value).toBe("灵感");
    expect(store.getState().notes.scope).toBe("session");
    // 展开后 Escape 收起并聚焦 summary
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    fireEvent.keyDown(details, { key: "Escape" });
    expect(details.open).toBe(false);
    expect(document.activeElement).toBe(summary);
    // 展开后点完成收起并聚焦 summary
    fireEvent.click(summary);
    fireEvent.click(within(details).getByRole("button", { name: "完成" }));
    expect(details.open).toBe(false);
    expect(document.activeElement).toBe(summary);
    // 展开后焦点移到内部不关闭；移动到外部或失焦到空处关闭
    fireEvent.click(summary);
    const tagSelect = within(details).getByLabelText("筛选标签");
    fireEvent.blur(tagSelect, { relatedTarget: groupBtn });
    expect(details.open).toBe(true);
    fireEvent.blur(groupBtn, { relatedTarget: document.body });
    expect(details.open).toBe(false);
    fireEvent.click(summary);
    fireEvent.blur(tagSelect, { relatedTarget: null });
    expect(details.open).toBe(false);
    // 清除筛选恢复全部标签/不分组
    fireEvent.click(summary);
    fireEvent.click(within(details).getByRole("button", { name: "清除筛选" }));
    expect(groupBtn.getAttribute("aria-pressed")).toBe("false");
    expect((within(details).getByLabelText("筛选标签") as HTMLSelectElement).value).toBe("");
  });

  it("删除前先落盘未保存草稿；保存失败或冲突时绝不误删且保留草稿", async () => {
    const { m, store } = await openNotes({ sessions: { s1: [note()] } });
    store.editNoteLocal("n1", { body: "改后删" });
    await store.deleteNote("n1");
    expect(m.updateNote).toHaveBeenCalledWith("n1", { baseRevision: 1, patch: { body: "改后删" } });
    expect(m.deleteNote).toHaveBeenCalledWith("n1", 2);
    expect(store.getState().notes.items).toEqual([]);

    cleanup();
    clearRememberedViewTabs();
    resetLibraryStores();
    const second = createRailMocks({ sessions: { s1: [note()] } });
    const secondStore = createSidebarRailStore(second.m as unknown as RailClient, { uuid: () => "req-2" });
    await secondStore.setSessionUid("s1");
    second.m.updateNote.mockRejectedValueOnce(new Error("写失败"));
    secondStore.editNoteLocal("n1", { body: "不能删的草稿" });
    await secondStore.deleteNote("n1");
    expect(second.m.deleteNote).not.toHaveBeenCalled();
    expect(secondStore.getState().notes.items.map(item => item.noteId)).toEqual(["n1"]);
    expect(secondStore.getState().notes.drafts.n1?.body).toBe("不能删的草稿");
    expect(secondStore.getState().notes.error).toContain("未删除");

    second.m.updateNote.mockReset();
    second.m.updateNote.mockRejectedValueOnce(Object.assign(new Error("版本冲突"), { status: 409 }));
    secondStore.editNoteLocal("n1", { body: "冲突稿" });
    await secondStore.saveNote("n1");
    expect(secondStore.getState().notes.conflictIds).toContain("n1");
    await secondStore.deleteNote("n1");
    expect(second.m.deleteNote).not.toHaveBeenCalled();
    expect(secondStore.getState().notes.drafts.n1?.body).toBe("冲突稿");
    expect(secondStore.getState().notes.error).toContain("冲突");

    // 保存中删除：等待在途保存结束，用新 baseRevision 删除；不会用旧版本直接 DELETE。
    cleanup();
    clearRememberedViewTabs();
    resetLibraryStores();
    const third = createRailMocks({ sessions: { s1: [note()] } });
    const thirdStore = createSidebarRailStore(third.m as unknown as RailClient, { uuid: () => "req-3" });
    await thirdStore.setSessionUid("s1");
    let releaseUpdate!: () => void;
    const updateGate = new Promise<void>(resolve => { releaseUpdate = resolve; });
    const originalUpdate = third.m.updateNote.getMockImplementation()!;
    third.m.updateNote.mockImplementationOnce(async (noteId: string, input: { baseRevision: number; patch: Record<string, unknown> }) => {
      await updateGate;
      return originalUpdate(noteId, input);
    });
    thirdStore.editNoteLocal("n1", { body: "保存中要删" });
    const saving = thirdStore.saveNote("n1");
    const deleting = thirdStore.deleteNote("n1");
    expect(third.m.deleteNote).not.toHaveBeenCalled();
    releaseUpdate();
    await saving;
    await deleting;
    expect(third.m.updateNote).toHaveBeenCalledTimes(1);
    expect(third.m.deleteNote).toHaveBeenCalledWith("n1", 2);
    expect(thirdStore.getState().notes.items).toEqual([]);
    expect(thirdStore.getState().notes.drafts).toEqual({});
  });
});

describe("既有便签草稿跨会话隔离、在途响应、StrictMode 与字体令牌", () => {
  it("已有便签编辑 699ms 内切会话再回：真实 store 草稿不丢、不串 s2，回原会话展开后续写同一条", async () => {
    const { m, store } = await openNotes();
    vi.useFakeTimers();
    let card = expandCard();
    let body = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "切走前的草稿" } });
    await advance(699);
    expect(m.updateNote).not.toHaveBeenCalled();
    expect(store.getState().notes.drafts.n1?.body).toBe("切走前的草稿");
    vi.useRealTimers();
    await act(async () => { await store.setSessionUid("s2"); });
    expect(store.getState().sessionUid).toBe("s2");
    expect(store.getState().notes.items.map(item => item.noteId)).toEqual(["n2"]);
    expect(store.getState().notes.drafts).toEqual({});
    expect(m.updateNote).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /^提示词便签/ }));
    expect(screen.getByLabelText("便签-n2")).toBeTruthy();
    await act(async () => { await store.setSessionUid("s1"); });
    expect(store.getState().sessionUid).toBe("s1");
    expect(store.getState().notes.drafts.n1?.body).toBe("切走前的草稿");
    expect(store.getState().notes.dirtyIds).toContain("n1");
    expect(screen.getByLabelText("便签-n1").textContent).toContain("切走前的草稿");
    vi.useFakeTimers();
    card = expandCard();
    body = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    expect(body.value).toBe("切走前的草稿");
    await advance(700);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 1, patch: { body: "切走前的草稿" } });
    await advance(0);
    expect(store.getState().notes.dirtyIds).toEqual([]);
    expect(store.getState().notes.items.find(item => item.noteId === "n1")?.body).toBe("切走前的草稿");
  });

  it("保存失败后切会话再回：草稿与失败锁存保留、不自动重试；手动重试仍保存同一 ID", async () => {
    const { m, store } = await openNotes();
    vi.useFakeTimers();
    m.updateNote.mockRejectedValueOnce(new Error("写失败"));
    let card = expandCard();
    let body = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "失败草稿" } });
    await advance(700);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    expect(screen.getByText("保存失败，草稿已保留。")).toBeTruthy();
    vi.useRealTimers();
    await act(async () => { await store.setSessionUid("s2"); });
    fireEvent.click(screen.getByRole("button", { name: /^提示词便签/ }));
    await act(async () => { await store.setSessionUid("s1"); });
    expect(store.getState().notes.drafts.n1?.body).toBe("失败草稿");
    expect(store.getState().notes.dirtyIds).toContain("n1");
    vi.useFakeTimers();
    card = expandCard();
    body = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    expect(body.value).toBe("失败草稿");
    expect(screen.getByText("保存失败，草稿已保留。")).toBeTruthy();
    await advance(3000);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    m.updateNote.mockResolvedValueOnce(note({ baseRevision: 2, body: "失败草稿" }));
    fireEvent.click(screen.getByRole("button", { name: "重试保存" }));
    expect(m.updateNote).toHaveBeenCalledTimes(2);
    expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 1, patch: { body: "失败草稿" } });
    await advance(0);
    expect(store.getState().notes.dirtyIds).toEqual([]);
    expect(screen.queryByText("保存失败，草稿已保留。")).toBeNull();
  });

  it("409 冲突后切会话再回：冲突标记与本地草稿都在、不自动覆盖；显式加载最新后才允许再改", async () => {
    const { m, store } = await openNotes();
    vi.useFakeTimers();
    m.updateNote.mockRejectedValueOnce(Object.assign(new Error("版本冲突"), { status: 409, code: "RAIL_NOTE_CONFLICT" }));
    let card = expandCard();
    let body = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "冲突草稿" } });
    await advance(700);
    expect(store.getState().notes.conflictIds).toContain("n1");
    vi.useRealTimers();
    await act(async () => { await store.setSessionUid("s2"); });
    fireEvent.click(screen.getByRole("button", { name: /^提示词便签/ }));
    await act(async () => { await store.setSessionUid("s1"); });
    expect(store.getState().notes.conflictIds).toContain("n1");
    expect(store.getState().notes.drafts.n1?.body).toBe("冲突草稿");
    vi.useFakeTimers();
    card = expandCard();
    body = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    expect(body.value).toBe("冲突草稿");
    expect(screen.getByText("这张便签已在别处修改，点击加载最新版本后再改")).toBeTruthy();
    await advance(3000);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    m.listNotes.mockResolvedValueOnce({ items: [note({ baseRevision: 2, body: "他人新稿" })], total: 1 });
    fireEvent.click(screen.getByRole("button", { name: "加载最新版本" }));
    await advance(0);
    expect(body.value).toBe("他人新稿");
    expect(store.getState().notes.conflictIds).toEqual([]);
    m.updateNote.mockResolvedValueOnce(note({ baseRevision: 3, body: "解决后再改" }));
    fireEvent.change(body, { target: { value: "解决后再改" } });
    await advance(700);
    expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 2, patch: { body: "解决后再改" } });
  });

  it("旧版本草稿不覆盖他人新稿：切走期间服务端升版，回来自动保存显式转冲突而非用新 revision 覆盖", async () => {
    const { m, store } = await openNotes();
    vi.useFakeTimers();
    let card = expandCard();
    let body = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "本地旧稿" } });
    await advance(699);
    vi.useRealTimers();
    await act(async () => { await store.setSessionUid("s2"); });
    // 另一个窗口在 s1 的 n1 上保存了新稿 → 服务端 baseRevision=2。
    await act(async () => { await m.updateNote("n1", { baseRevision: 1, patch: { body: "他人新稿" } }); });
    m.updateNote.mockClear();
    await act(async () => { await store.setSessionUid("s1"); });
    expect(store.getState().notes.items.find(item => item.noteId === "n1")?.body).toBe("他人新稿");
    expect(store.getState().notes.items.find(item => item.noteId === "n1")?.baseRevision).toBe(2);
    expect(store.getState().notes.drafts.n1?.body).toBe("本地旧稿");
    vi.useFakeTimers();
    card = expandCard();
    body = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    expect(body.value).toBe("本地旧稿");
    await advance(700);
    expect(m.updateNote).not.toHaveBeenCalled();
    expect(store.getState().notes.conflictIds).toContain("n1");
    expect(body.value).toBe("本地旧稿");
    expect(screen.getByText("这张便签已在别处修改，点击加载最新版本后再改")).toBeTruthy();
    expect(store.getState().notes.items.find(item => item.noteId === "n1")?.body).toBe("他人新稿");
    fireEvent.click(screen.getByRole("button", { name: "加载最新版本" }));
    await advance(0);
    expect(body.value).toBe("他人新稿");
    expect(store.getState().notes.conflictIds).toEqual([]);
    expect(m.updateNote).not.toHaveBeenCalled();
  });

  it("在途补写切会话再回：返回时仍在途则恢复 savingIds 不并发；旧响应回来刷新基版后自动补写最新草稿", async () => {
    const { m, store } = await openNotes();
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const originalUpdate = m.updateNote.getMockImplementation()!;
    m.updateNote.mockImplementationOnce(async (noteId: string, input: { baseRevision: number; patch: Record<string, unknown> }) => {
      await gate;
      return originalUpdate(noteId, input);
    });
    let card = expandCard();
    let body = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "第一版" } });
    await advance(700);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    fireEvent.change(body, { target: { value: "第一版续写" } });
    vi.useRealTimers();
    await act(async () => { await store.setSessionUid("s2"); });
    fireEvent.click(screen.getByRole("button", { name: /^提示词便签/ }));
    await act(async () => { await store.setSessionUid("s1"); });
    expect(store.getState().notes.drafts.n1?.body).toBe("第一版续写");
    expect(store.getState().notes.savingIds).toContain("n1");
    card = screen.getByLabelText("便签-n1");
    fireEvent.click(card.querySelector(".sfr-note-summary")!);
    body = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    expect(body.value).toBe("第一版续写");
    vi.useFakeTimers();
    await advance(700);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    await act(async () => { release(); await vi.advanceTimersByTimeAsync(0); });
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    expect(store.getState().notes.items.find(item => item.noteId === "n1")?.baseRevision).toBe(2);
    expect(store.getState().notes.drafts.n1?.body).toBe("第一版续写");
    await advance(1000);
    expect(m.updateNote).toHaveBeenCalledTimes(2);
    expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 2, patch: { body: "第一版续写" } });
    await advance(0);
    expect(store.getState().notes.dirtyIds).toEqual([]);
    expect(m.updateNote).toHaveBeenCalledTimes(2);
  });

  it("reloadNotes 在途切会话后迟到返回，绝不清掉新会话里同 noteId 的草稿", async () => {
    const { m, store } = await openNotes({ sessions: {
      s1: [note({ noteId: "n1", body: "s1原文" })],
      s2: [note({ noteId: "n1", sessionUid: "s2", body: "s2原文", title: "会话二标题" })],
    } });
    let releaseList!: (value: unknown) => void;
    const pending = new Promise<unknown>(resolve => { releaseList = resolve; });
    m.listNotes.mockImplementationOnce(() => pending as never);
    const reloading = store.reloadNotes("n1");
    await act(async () => { await store.setSessionUid("s2"); });
    expect(store.getState().sessionUid).toBe("s2");
    store.editNoteLocal("n1", { body: "s2 新会话草稿" });
    expect(store.getState().notes.drafts.n1?.body).toBe("s2 新会话草稿");
    releaseList({ items: [note({ noteId: "n1", body: "s1原文" })], total: 1 });
    await act(async () => { await reloading; await Promise.resolve(); });
    expect(store.getState().sessionUid).toBe("s2");
    expect(store.getState().notes.drafts.n1?.body).toBe("s2 新会话草稿");
    expect(store.getState().notes.dirtyIds).toContain("n1");
    expect(store.getState().notes.items.find(item => item.noteId === "n1")?.sessionUid).toBe("s2");
  });

  it("reloadNotes() 全量刷新在途切会话后迟到返回，同样不清新会话草稿", async () => {
    const { m, store } = await openNotes({ sessions: {
      s1: [note({ noteId: "n1", body: "s1原文" })],
      s2: [note({ noteId: "n1", sessionUid: "s2", body: "s2原文", title: "会话二标题" })],
    } });
    let releaseList!: (value: unknown) => void;
    const pending = new Promise<unknown>(resolve => { releaseList = resolve; });
    m.listNotes.mockImplementationOnce(() => pending as never);
    store.editNoteLocal("n1", { body: "s1全量刷新前草稿" });
    const reloading = store.reloadNotes();
    await act(async () => { await store.setSessionUid("s2"); });
    expect(store.getState().sessionUid).toBe("s2");
    store.editNoteLocal("n1", { body: "s2全量刷新后草稿" });
    releaseList({ items: [note({ noteId: "n1", body: "s1原文" })], total: 1 });
    await act(async () => { await reloading; await Promise.resolve(); });
    expect(store.getState().sessionUid).toBe("s2");
    expect(store.getState().notes.drafts.n1?.body).toBe("s2全量刷新后草稿");
    expect(store.getState().notes.dirtyIds).toContain("n1");
    expect(store.getState().notes.items.find(item => item.noteId === "n1")?.sessionUid).toBe("s2");
  });

  it("StrictMode 真实双挂载后：既有便签编辑与新建便签的自动保存都仍然生效", async () => {
    const { m } = await openNotes({ strict: true });
    vi.useFakeTimers();
    const card = expandCard();
    const body = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "双挂载编辑" } });
    await advance(700);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
    expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 1, patch: { body: "双挂载编辑" } });
    await advance(0);
    const { input } = openComposer();
    fireEvent.change(input, { target: { value: "双挂载新建" } });
    await advance(700);
    expect(m.createNote).toHaveBeenCalledTimes(1);
    expect(m.createNote).toHaveBeenCalledWith({ sessionUid: "s1", body: "双挂载新建", tags: [], crossProject: false, color: "yellow" });
    await advance(0);
    expect(screen.getByText("已保存到便签")).toBeTruthy();
  });

  it("会话草稿只在内存按 store+会话隔离，敏感正文不写入 localStorage/sessionStorage", async () => {
    const makeStorage = (): Storage => {
      const data = new Map<string, string>();
      return {
        get length() { return data.size; },
        clear: () => { data.clear(); },
        getItem: key => (data.has(String(key)) ? data.get(String(key))! : null),
        key: index => Array.from(data.keys())[index] ?? null,
        removeItem: key => { data.delete(String(key)); },
        setItem: (key, value) => { data.set(String(key), String(value)); },
      };
    };
    const local = makeStorage();
    const session = makeStorage();
    vi.stubGlobal("localStorage", local);
    vi.stubGlobal("sessionStorage", session);
    local.clear();
    session.clear();
    const { store } = await openNotes();
    vi.useFakeTimers();
    const secret = "敏感便签正文-仅内存缓存-9F3A";
    const card = expandCard();
    fireEvent.change(within(card).getByLabelText("便签正文-n1"), { target: { value: secret } });
    await advance(200);
    vi.useRealTimers();
    await act(async () => { await store.setSessionUid("s2"); });
    await act(async () => { await store.setSessionUid("s1"); });
    expect(store.getState().notes.drafts.n1?.body).toBe(secret);
    const dump = (storage: Storage): string => {
      const parts: string[] = [];
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        if (key !== null) parts.push(key, storage.getItem(key) ?? "");
      }
      return parts.join("\n");
    };
    expect(dump(local)).not.toContain(secret);
    expect(dump(session)).not.toContain(secret);
  });
});

describe("冲突重载竞态：迟到/失败/缺行/新输入/重试/双点/输入法", () => {
  it("reloadNotes(noteId) 在途新输入不被迟到响应清掉（真实 store）", async () => {
    const { m, store } = await openNotes();
    store.editNoteLocal("n1", { body: "旧稿" });
    let releaseList!: (value: unknown) => void;
    const pending = new Promise<unknown>(resolve => { releaseList = resolve; });
    m.listNotes.mockImplementationOnce(() => pending as never);
    const reloading = store.reloadNotes("n1");
    store.editNoteLocal("n1", { body: "重载期间新输入" });
    releaseList({ items: [note({ baseRevision: 2, body: "服务端新稿" })], total: 1 });
    await reloading;
    const notes = store.getState().notes;
    expect(notes.drafts.n1?.body).toBe("重载期间新输入");
    expect(notes.dirtyIds).toContain("n1");
    expect(notes.items.find(item => item.noteId === "n1")?.body).toBe("服务端新稿");
  });

  it("reloadNotes(noteId) 目标被过滤/缺行时不清稿、不换成空列表；冲突保留且重试恢复", async () => {
    const { m, store } = await openNotes();
    m.updateNote.mockRejectedValueOnce(Object.assign(new Error("版本冲突"), { status: 409, code: "RAIL_NOTE_CONFLICT" }));
    store.editNoteLocal("n1", { body: "本地冲突稿" });
    await store.saveNote("n1");
    expect(store.getState().notes.conflictIds).toContain("n1");
    m.listNotes.mockResolvedValueOnce({ items: [], total: 0 });
    await store.reloadNotes("n1");
    expect(store.getState().notes.drafts.n1?.body).toBe("本地冲突稿");
    expect(store.getState().notes.conflictIds).toContain("n1");
    expect(store.getState().notes.error).toContain("未能读取该便签的最新版本");
    expect(store.getState().notes.items.some(item => item.noteId === "n1")).toBe(true);
    m.listNotes.mockResolvedValueOnce({ items: [note({ baseRevision: 2, body: "服务端最新" })], total: 1 });
    await store.reloadNotes("n1");
    expect(store.getState().notes.drafts.n1).toBeUndefined();
    expect(store.getState().notes.conflictIds).toEqual([]);
    expect(store.getState().notes.items.find(item => item.noteId === "n1")?.body).toBe("服务端最新");
    expect(store.getState().notes.error).toBeNull();
  });

  it("reloadNotes() 无参失败不清稿；成功后仍按明确放弃旧稿语义清理，重试可行", async () => {
    const { m, store } = await openNotes();
    store.editNoteLocal("n1", { body: "全量刷新前草稿" });
    m.listNotes.mockRejectedValueOnce(new Error("列表读取失败"));
    await store.reloadNotes();
    expect(store.getState().notes.drafts.n1?.body).toBe("全量刷新前草稿");
    expect(store.getState().notes.dirtyIds).toContain("n1");
    expect(store.getState().notes.error).toContain("列表读取失败");
    m.listNotes.mockResolvedValueOnce({ items: [note({ baseRevision: 1, body: "原文" })], total: 1 });
    await store.reloadNotes();
    expect(store.getState().notes.drafts).toEqual({});
    expect(store.getState().notes.dirtyIds).toEqual([]);
    expect(store.getState().notes.error).toBeNull();
  });

  it("已绑定新建框冲突重载期间输入法新稿：迟到服务端值不覆盖新稿，冲突保留且组合结束后不自动提交", async () => {
    const { m, store, input, noteId } = await startBoundConflict();
    let releaseList!: (value: unknown) => void;
    const pending = new Promise<unknown>(resolve => { releaseList = resolve; });
    m.listNotes.mockImplementationOnce(() => pending as never);
    const listCalls = m.listNotes.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "加载最新版本" }));
    expect(m.listNotes.mock.calls.length).toBe(listCalls + 1);
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "重载中输入法新稿" } });
    expect(store.getState().notes.drafts[noteId]?.body).toBe("重载中输入法新稿");
    releaseList({ items: [note({ noteId, body: "服务端旧稿", baseRevision: 2 })], total: 1 });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(input.value).toBe("重载中输入法新稿");
    expect(store.getState().notes.conflictIds).toContain(noteId);
    expect(store.getState().notes.drafts[noteId]?.body).toBe("重载中输入法新稿");
    fireEvent.compositionEnd(input);
    await advance(1000);
    expect(input.value).toBe("重载中输入法新稿");
    expect(m.updateNote).toHaveBeenCalledTimes(1);
  });

  it("已绑定新建框冲突重载失败不覆盖本地新稿并显示错误；再次点击可恢复并采用服务端最新", async () => {
    const { m, store, input, noteId } = await startBoundConflict();
    m.listNotes.mockRejectedValueOnce(new Error("列表失败"));
    fireEvent.click(screen.getByRole("button", { name: "加载最新版本" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(input.value).toBe("本地冲突改稿");
    expect(store.getState().notes.conflictIds).toContain(noteId);
    expect(store.getState().notes.drafts[noteId]?.body).toBe("本地冲突改稿");
    expect(store.getState().notes.error).toContain("列表失败");
    expect((screen.getByRole("button", { name: "加载最新版本" }) as HTMLButtonElement).disabled).toBe(false);
    m.listNotes.mockResolvedValueOnce({ items: [note({ noteId, body: "服务端最新", baseRevision: 2 })], total: 1 });
    fireEvent.click(screen.getByRole("button", { name: "加载最新版本" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(input.value).toBe("服务端最新");
    expect(store.getState().notes.conflictIds).toEqual([]);
    expect(store.getState().notes.drafts[noteId]).toBeUndefined();
    expect(store.getState().notes.error).toBeNull();
  });

  it("已绑定新建框冲突重载按钮双点只发一次请求，按钮在途禁用；成功后采用服务端最新", async () => {
    const { m, store, input, noteId } = await startBoundConflict();
    let releaseList!: (value: unknown) => void;
    const pending = new Promise<unknown>(resolve => { releaseList = resolve; });
    m.listNotes.mockImplementationOnce(() => pending as never);
    const listCalls = m.listNotes.mock.calls.length;
    const button = screen.getByRole("button", { name: "加载最新版本" }) as HTMLButtonElement;
    fireEvent.click(button);
    fireEvent.click(button);
    expect(m.listNotes.mock.calls.length).toBe(listCalls + 1);
    expect((screen.getByRole("button", { name: "加载最新版本" }) as HTMLButtonElement).disabled).toBe(true);
    releaseList({ items: [note({ noteId, body: "双点后的服务端最新", baseRevision: 2 })], total: 1 });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(input.value).toBe("双点后的服务端最新");
    expect(store.getState().notes.conflictIds).toEqual([]);
    expect(screen.queryByRole("button", { name: "加载最新版本" })).toBeNull();
  });

  it("编辑器 409 冲突点加载期间继续输入：迟到服务端版本不覆盖新输入；保留冲突后重试可加载最新", async () => {
    const { m, store } = await openNotes();
    vi.useFakeTimers();
    m.updateNote.mockRejectedValueOnce(Object.assign(new Error("版本冲突"), { status: 409, code: "RAIL_NOTE_CONFLICT" }));
    const card = expandCard();
    const body = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "冲突本地稿" } });
    await advance(700);
    expect(store.getState().notes.conflictIds).toContain("n1");
    let releaseList!: (value: unknown) => void;
    const pending = new Promise<unknown>(resolve => { releaseList = resolve; });
    m.listNotes.mockImplementationOnce(() => pending as never);
    fireEvent.click(screen.getByRole("button", { name: "加载最新版本" }));
    fireEvent.change(body, { target: { value: "加载后继续输入" } });
    releaseList({ items: [note({ baseRevision: 2, body: "服务端最新" })], total: 1 });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(body.value).toBe("加载后继续输入");
    expect(store.getState().notes.conflictIds).toContain("n1");
    expect(store.getState().notes.drafts.n1?.body).toBe("加载后继续输入");
    // 未新编辑时再次点击：明确放弃旧稿，采用服务端最新。
    m.listNotes.mockResolvedValueOnce({ items: [note({ baseRevision: 2, body: "服务端最新" })], total: 1 });
    fireEvent.click(screen.getByRole("button", { name: "加载最新版本" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(body.value).toBe("服务端最新");
    expect(store.getState().notes.conflictIds).toEqual([]);
    expect(store.getState().notes.drafts.n1).toBeUndefined();
  });
});
