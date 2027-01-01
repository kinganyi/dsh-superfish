// @vitest-environment jsdom
/**
 * R-49 项目资料小眼睛：隐藏全部条目的摘要与展开内容，保留标题/类目/状态/操作，
 * 隐藏态展开不拉取正文，偏好写入 localStorage 并在重新挂载时沿用。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarRailView } from "../src/client/sidebar-rail/index.tsx";
import { createSidebarRailStore } from "../src/client/sidebar-rail/store.ts";
import { clearRememberedViewTabs } from "../src/client/sidebar-rail/state.ts";
import { getLibraryStore, resetLibraryStores } from "../src/client/library-core/store.ts";
import type { RailClient } from "../src/client/sidebar-rail/client.ts";
import type { RailContextDto } from "../src/shared/sidebar-rail-contract.ts";

const HIDE_KEY = "superfish.rail.materials.hideContent";
const TS = "2026-12-29T10:00:00.000Z";

const context: RailContextDto = {
  sessionUid: "s1", hostSessionId: "h1", sessionTitle: "会话一", projectId: "p1", projectName: "项目一",
  botId: "b1", botName: "小鲸", role: "worker", roleLabel: "执行", streamId: "st1", executorLabel: "本机",
  mountedFunctions: [], pendingCount: 0,
};

function railMocks(over: Record<string, unknown> = {}) {
  return {
    getContext: vi.fn(async () => context),
    getContextReceipt: vi.fn(),
    listFunctions: vi.fn(async () => ({ items: [] })),
    mountFunction: vi.fn(), unmountFunction: vi.fn(),
    listOutcomes: vi.fn(async () => ({ items: [], total: 0, filter: "review" as const })),
    listNotes: vi.fn(async () => ({ items: [], total: 0 })),
    createNote: vi.fn(), updateNote: vi.fn(), deleteNote: vi.fn(), restoreNote: vi.fn(), sendNote: vi.fn(),
    syncNotes: vi.fn(), searchMaterials: vi.fn(), getMaterialDetail: vi.fn(), authorizeMaterial: vi.fn(),
    deliverBasket: vi.fn(), listInbox: vi.fn(async () => ({ items: [], pendingCount: 0, notes: [] })),
    answerQuestion: vi.fn(), decideApproval: vi.fn(),
    getArtifactSnapshot: vi.fn(), captureArtifactSnapshot: vi.fn(), reviewAnnotation: vi.fn(),
    listProjectSessions: vi.fn(async () => []),
    ...over,
  };
}

type TestItem = Record<string, unknown> & { id: string; kind: string; title: string; state: string; version: number };
function libItem(patch: Partial<TestItem> & { id: string; kind: string; title: string; state: string }): TestItem {
  return {
    version: 1, account: "", note: "", links: [], source: "owner", sessionId: null, botId: null,
    updatedAt: TS, environment: "", location: "", ...patch,
  };
}

const ACTIVE_DOC = libItem({
  id: "d1", kind: "document", title: "项目规范", state: "active",
  location: "D:\\docs\\spec.md", note: "现行资料说明",
});
const URL_DOC = libItem({
  id: "d2", kind: "service", title: "仓库地址", state: "active",
  location: "https://git.example.test/demo/repo.git",
});
const PENDING_DOC = libItem({
  id: "p1", kind: "document", title: "待确认规范", state: "pending",
  location: "D:\\docs\\pending.md", note: "AI 提议的规范说明",
});
const PENDING_ROTATE = libItem({
  id: "pc1", kind: "credential", title: "待更新凭据", state: "pending",
  account: "rotate_account_demo",
  conflict: { id: "c-old", title: "旧凭据", version: 1, projects: 1 },
});
const ACTIVE_CRED = libItem({
  id: "c1", kind: "credential", title: "数据库口令", state: "active",
  account: "cli_aad_demo",
});
const ARCHIVED_NOTE = libItem({
  id: "n1", kind: "note", title: "会话便签标题", state: "archived",
  environment: "会话便签", note: "便签正文片段",
});

async function setup(items: TestItem[], over: Record<string, unknown> = {}) {
  const m = railMocks();
  const lib = {
    snapshot: vi.fn(async () => ({ items, projects: [], members: [], supported: true, sources: [] })),
    mutate: vi.fn(async () => ({ saved: true as const, id: "x" })),
    source: vi.fn(async () => ({ title: "项目规范", text: "规范正文预览", truncated: false })),
    authorizeForSession: vi.fn(async () => ({ ok: true, message: "已授权本会话使用该凭据。", credentialExposed: false as const })),
    ...over,
  };
  resetLibraryStores();
  getLibraryStore("p1", { client: lib as never });
  const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "req-1" });
  await store.setSessionUid("s1");
  return { m, lib, store };
}

async function renderRail(items: TestItem[], over: Record<string, unknown> = {}) {
  const ctx = await setup(items, over);
  render(<SidebarRailView store={ctx.store} />);
  await screen.findByText(items[0]!.title, { selector: "strong" });
  return ctx;
}

/** IN-020：默认状态为「在用」；需要查看其他状态的断言先主动切筛选。 */
async function showStatus(label: RegExp) {
  const summary = screen.getByLabelText("筛选项目资料");
  const details = summary.closest("details") as HTMLDetailsElement;
  if (!details.open) fireEvent.click(summary);
  fireEvent.click(screen.getByRole("button", { name: label }));
  if (details.open) fireEvent.click(summary);
}

// Node 24 shadows jsdom's window.localStorage with an unavailable built-in (same shim as v3-fb-s6-sidebar.test.tsx).
function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear() { data.clear(); },
    getItem(key) { return data.has(key) ? (data.get(key) as string) : null; },
    key(index) { return Array.from(data.keys())[index] ?? null; },
    removeItem(key) { data.delete(key); },
    setItem(key, value) { data.set(String(key), String(value)); },
  };
}

beforeEach(() => {
  const storage = memoryStorage();
  Object.defineProperty(window, "localStorage", { value: storage, configurable: true });
  try { Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true }); } catch { /* window === globalThis */ }
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  clearRememberedViewTabs();
  resetLibraryStores();
});

const ALL_ITEMS = [ACTIVE_DOC, URL_DOC, PENDING_DOC, PENDING_ROTATE, ACTIVE_CRED, ARCHIVED_NOTE];
const ALL_SUMMARIES = [
  "D:\\docs\\spec.md",
  "https://git.example.test/demo/repo.git",
  "D:\\docs\\pending.md",
  "rotate_account_demo",
  "cli_aad_demo",
  "便签正文片段",
];

describe("R-49 项目资料小眼睛开关", () => {
  it("默认在用态：只列在用资料；切到全部后摘要可见，小眼睛与管理在轻工具行内，提示词收在更多菜单", async () => {
    await renderRail(ALL_ITEMS);
    // IN-020：默认只看在用（d1/d2/c1），待确认与已归档不混入首屏。
    for (const id of ["d1", "d2", "c1"]) expect(screen.getByLabelText(`资料-${id}`)).toBeTruthy();
    for (const id of ["p1", "pc1", "n1"]) expect(screen.queryByLabelText(`资料-${id}`)).toBeNull();
    expect(screen.getByLabelText("筛选项目资料").textContent).toBe("筛选 · 1 · 3 条");

    await showStatus(/全部 6/);
    const eye = screen.getByTestId("materials-eye-toggle") as HTMLButtonElement;
    expect(eye.tagName).toBe("BUTTON");
    expect(eye.getAttribute("type")).toBe("button");
    expect(eye.className).toContain("sf-btn");
    expect(eye.className).toContain("sf-btn-sm");
    expect(eye.className).toContain("sfr-eye-toggle");
    expect(eye.getAttribute("aria-pressed")).toBe("false");
    expect(eye.getAttribute("aria-label")).toBe("隐藏条目内容");
    expect(eye.getAttribute("title")).toBe("隐藏条目内容");

    const svg = eye.querySelector("svg") as SVGSVGElement;
    expect(svg).toBeTruthy();
    expect(svg.getAttribute("width")).toBe("18");
    expect(svg.getAttribute("height")).toBe("18");
    expect(svg.getAttribute("fill")).toBe("none");
    expect(svg.getAttribute("stroke")).toBe("currentColor");
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.querySelectorAll("circle")).toHaveLength(1);
    expect(svg.querySelectorAll("path")).toHaveLength(1);

    const guide = screen.getByRole("button", { name: "提示词", hidden: true });
    const manage = screen.getByRole("button", { name: "打开完整资料管理台" });
    const toolbar = eye.parentElement as HTMLElement;
    expect(toolbar.className).toContain("sfr-row");
    expect(toolbar.className).toContain("sfr-find");
    expect(manage.parentElement).toBe(toolbar);
    expect(guide.closest(".sfr-more-menu")).toBeTruthy();
    expect(Array.from(toolbar.children).includes(guide)).toBe(false);
    const children = Array.from(toolbar.children);
    expect(children.indexOf(eye)).toBeLessThan(children.indexOf(manage));

    for (const [id, summary] of [
      ["d1", "D:\\docs\\spec.md"],
      ["d2", "https://git.example.test/demo/repo.git"],
      ["p1", "D:\\docs\\pending.md"],
      ["pc1", "rotate_account_demo"],
      ["c1", "cli_aad_demo"],
      ["n1", "便签正文片段"],
    ] as const) {
      const card = screen.getByLabelText(`资料-${id}`);
      expect(within(card).getByText(summary)).toBeTruthy();
      expect(card.querySelector(".sfr-material-head .sfr-ellipsis")?.textContent).toBe(summary);
    }
    for (const title of ["项目规范", "仓库地址", "待确认规范", "待更新凭据", "数据库口令", "会话便签标题"]) {
      expect(screen.getByText(title, { selector: "strong" })).toBeTruthy();
    }
    expect(localStorage.getItem(HIDE_KEY)).toBeNull();
  });

  it("点击隐藏：所有摘要从 DOM 消失，标题/类目状态/pending 操作/搜索筛选计数保留", async () => {
    const { lib } = await renderRail(ALL_ITEMS);
    await showStatus(/全部 6/);
    for (const summary of ALL_SUMMARIES) expect(screen.getByText(summary)).toBeTruthy();

    const eye = screen.getByTestId("materials-eye-toggle");
    fireEvent.click(eye);

    expect(eye.getAttribute("aria-pressed")).toBe("true");
    expect(eye.getAttribute("aria-label")).toBe("隐藏条目内容");
    expect(eye.getAttribute("title")).toBe("当前已隐藏条目内容，点击显示");
    expect(localStorage.getItem(HIDE_KEY)).toBe("1");
    // 隐藏态图标带斜杠（睁眼 path + 斜杠 path）。
    expect(eye.querySelectorAll("svg path")).toHaveLength(2);
    expect(eye.querySelectorAll("svg path")[1]?.getAttribute("d")).toBe("M2 2l20 20");

    for (const summary of ALL_SUMMARIES) expect(screen.queryByText(summary)).toBeNull();
    expect(document.querySelectorAll(".sfr-material-head .sfr-ellipsis")).toHaveLength(0);

    for (const row of [
      { id: "d1", title: "项目规范", kind: "文档与记忆" },
      { id: "d2", title: "仓库地址", kind: "服务与网站" },
      { id: "p1", title: "待确认规范", kind: "待确认" },
      { id: "pc1", title: "待更新凭据", kind: "待确认" },
      { id: "c1", title: "数据库口令", kind: "账号与密钥" },
      { id: "n1", title: "会话便签标题", kind: "已归档" },
    ]) {
      const card = screen.getByLabelText(`资料-${row.id}`);
      expect(within(card).getByText(row.title, { selector: "strong" })).toBeTruthy();
      expect(card.querySelector(".sfr-kind")?.textContent).toBe(row.kind);
      expect(card.querySelector(".sfr-material-head")).toBeTruthy();
    }

    // pending 的收录/忽略/更新原凭据按钮仍保留并可用。
    const pendingCard = screen.getByLabelText("资料-p1");
    expect(within(pendingCard).getByRole("button", { name: "忽略" })).toBeTruthy();
    fireEvent.click(within(pendingCard).getByRole("button", { name: "收录" }));
    await waitFor(() => expect(lib.mutate).toHaveBeenCalledWith({ action: "accept", id: "p1", version: 1, projectId: "p1" }));
    const rotateCard = screen.getByLabelText("资料-pc1");
    fireEvent.click(within(rotateCard).getByRole("button", { name: "更新原凭据" }));
    expect(within(rotateCard).getByRole("button", { name: "确认更新原凭据" })).toBeTruthy();
    expect(within(rotateCard).getByRole("button", { name: "取消" })).toBeTruthy();

    // 工具栏、搜索、筛选、计数仍在；筛选行为不变。
    expect(screen.getByLabelText("搜索资料")).toBeTruthy();
    expect(screen.getByRole("button", { name: "提示词", hidden: true })).toBeTruthy();
    expect(screen.getByRole("button", { name: "打开完整资料管理台" })).toBeTruthy();
    fireEvent.click(screen.getByLabelText("筛选项目资料"));
    expect(screen.getByRole("button", { name: /全部 6/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /待确认 2/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /待确认 2/ }));
    expect(screen.getByText("待确认规范", { selector: "strong" })).toBeTruthy();
    expect(screen.getByText("待更新凭据", { selector: "strong" })).toBeTruthy();
    expect(screen.queryByText("项目规范", { selector: "strong" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /全部 6/ }));
    expect(screen.getByText("项目规范", { selector: "strong" })).toBeTruthy();
  });

  it("隐藏态展开行不泄露路径/说明/正文：统一遮罩提示、facts 保留、不拉取正文、凭据卡原样", async () => {
    const { lib } = await renderRail([ACTIVE_DOC, PENDING_DOC, ACTIVE_CRED, ARCHIVED_NOTE]);
    await showStatus(/全部 4/);
    const eye = screen.getByTestId("materials-eye-toggle");
    fireEvent.click(eye);

    // pending 展开卡：路径与说明被遮罩替换，提示与 facts、收录/忽略保留。
    const pendingCard = screen.getByLabelText("资料-p1");
    fireEvent.click(pendingCard.querySelector(".sfr-material-head")!);
    expect(pendingCard.querySelector(".sfr-material-head")?.getAttribute("aria-expanded")).toBe("true");
    const pendingMasked = within(pendingCard).getByTestId("material-masked-p1");
    expect(pendingMasked.textContent).toBe("内容已隐藏，点击上方小眼睛可重新显示。");
    // 字号由公共角色变量（.sfr-material-detail p / .sfr-muted）驱动，不再用内联 15px 锁死。
    expect(pendingMasked.style.fontSize).toBe("");
    expect(pendingMasked.className).toContain("sfr-muted");
    expect(pendingCard.querySelector(".sfr-card")?.contains(pendingMasked)).toBe(true);
    expect(within(pendingCard).queryByTestId("material-pending-p1")).toBeNull();
    expect(within(pendingCard).queryByTestId("material-location-p1")).toBeNull();
    expect(within(pendingCard).queryByTestId("material-note-p1")).toBeNull();
    expect(within(pendingCard).queryByText("D:\\docs\\pending.md")).toBeNull();
    expect(within(pendingCard).queryByText("AI 提议的规范说明")).toBeNull();
    expect(pendingCard.querySelector(".sfr-material-facts")?.textContent).toBe("文档与记忆 · 待确认");
    expect(within(pendingCard).getByRole("button", { name: "收录" })).toBeTruthy();
    expect(within(pendingCard).getByRole("button", { name: "忽略" })).toBeTruthy();

    // active 非凭据展开卡：路径/说明/复制路径都不渲染。
    const activeCard = screen.getByLabelText("资料-d1");
    fireEvent.click(activeCard.querySelector(".sfr-material-head")!);
    expect(within(activeCard).getByTestId("material-masked-d1").textContent).toBe("内容已隐藏，点击上方小眼睛可重新显示。");
    expect(activeCard.textContent).not.toContain("D:\\docs\\spec.md");
    expect(activeCard.textContent).not.toContain("现行资料说明");
    expect(within(activeCard).queryByTestId("material-location-d1")).toBeNull();
    expect(within(activeCard).queryByTestId("material-copy-path-d1")).toBeNull();
    expect(activeCard.querySelector(".sfr-material-facts")?.textContent).toBe("文档与记忆 · 在用");

    // 非 active 非凭据（归档会话便签）展开卡同样遮罩，便签正文不出现。
    const noteCard = screen.getByLabelText("资料-n1");
    fireEvent.click(noteCard.querySelector(".sfr-material-head")!);
    expect(within(noteCard).getByTestId("material-masked-n1")).toBeTruthy();
    expect(noteCard.textContent).not.toContain("便签正文片段");
    expect(noteCard.querySelector(".sfr-material-facts")?.textContent).toContain("会话便签");

    // 凭据展开卡保持原样（无敏感正文的元信息说明 + 授权按钮）。
    const credCard = screen.getByLabelText("资料-c1");
    fireEvent.click(credCard.querySelector(".sfr-material-head")!);
    expect(credCard.textContent).toContain("凭据仅显示元信息，可在上方授权本会话使用。");
    expect(within(credCard).getByRole("button", { name: "授权本会话使用" })).toBeTruthy();
    expect(within(credCard).queryByTestId("material-masked-c1")).toBeNull();
    expect(credCard.textContent).not.toContain("cli_aad_demo");

    // 收起/再展开正常，隐藏态全程不触发 loadSource（点击凭据行后 pending 行已折叠）。
    fireEvent.click(pendingCard.querySelector(".sfr-material-head")!);
    expect(pendingCard.querySelector(".sfr-material-head")?.getAttribute("aria-expanded")).toBe("true");
    expect(within(pendingCard).getByTestId("material-masked-p1")).toBeTruthy();
    fireEvent.click(pendingCard.querySelector(".sfr-material-head")!);
    expect(pendingCard.querySelector(".sfr-material-head")?.getAttribute("aria-expanded")).toBe("false");
    expect(within(pendingCard).queryByTestId("material-masked-p1")).toBeNull();
    fireEvent.click(pendingCard.querySelector(".sfr-material-head")!);
    expect(within(pendingCard).getByTestId("material-masked-p1")).toBeTruthy();
    expect(lib.source).not.toHaveBeenCalled();
  });

  it("再点小眼睛恢复显示：摘要回来，已展开的内容恢复，遮罩消失", async () => {
    const { lib } = await renderRail([ACTIVE_DOC, PENDING_DOC, ACTIVE_CRED, ARCHIVED_NOTE]);
    await showStatus(/全部 4/);
    const activeCard = screen.getByLabelText("资料-d1");
    const pendingCard = screen.getByLabelText("资料-p1");
    const noteCard = screen.getByLabelText("资料-n1");
    const credCard = screen.getByLabelText("资料-c1");
    const eye = screen.getByTestId("materials-eye-toggle");

    // 1) active 条目：显示态展开正常加载正文，隐藏后遮罩，恢复后正文/路径/复制路径回来。
    fireEvent.click(activeCard.querySelector(".sfr-material-head")!);
    await waitFor(() => expect(lib.source).toHaveBeenCalledWith("d1"));
    expect(await within(activeCard).findByText("规范正文预览")).toBeTruthy();
    expect(activeCard.textContent).toContain("D:\\docs\\spec.md");
    expect(within(activeCard).getByTestId("material-copy-path-d1")).toBeTruthy();

    fireEvent.click(eye);
    expect(eye.getAttribute("aria-pressed")).toBe("true");
    expect(eye.getAttribute("aria-label")).toBe("隐藏条目内容");
    expect(eye.getAttribute("title")).toBe("当前已隐藏条目内容，点击显示");
    expect(localStorage.getItem(HIDE_KEY)).toBe("1");
    expect(document.querySelectorAll(".sfr-material-head .sfr-ellipsis")).toHaveLength(0);
    expect(within(activeCard).getByTestId("material-masked-d1")).toBeTruthy();
    expect(activeCard.textContent).not.toContain("规范正文预览");
    expect(activeCard.textContent).not.toContain("D:\\docs\\spec.md");
    expect(activeCard.textContent).not.toContain("现行资料说明");
    expect(within(activeCard).queryByTestId("material-copy-path-d1")).toBeNull();

    fireEvent.click(eye);
    expect(eye.getAttribute("aria-pressed")).toBe("false");
    expect(eye.getAttribute("aria-label")).toBe("隐藏条目内容");
    expect(eye.getAttribute("title")).toBe("隐藏条目内容");
    expect(localStorage.getItem(HIDE_KEY)).toBe("0");
    expect(within(activeCard).queryByTestId("material-masked-d1")).toBeNull();
    expect(activeCard.querySelector(".sfr-material-head .sfr-ellipsis")?.textContent).toBe("D:\\docs\\spec.md");
    expect(within(activeCard).getByText("规范正文预览")).toBeTruthy();
    expect(within(activeCard).getByTestId("material-copy-path-d1")).toBeTruthy();
    expect(activeCard.textContent).toContain("D:\\docs\\spec.md");

    // 2) pending 条目：显示态展开有路径与说明；隐藏后遮罩；恢复后路径与说明回来。
    fireEvent.click(pendingCard.querySelector(".sfr-material-head")!);
    expect(pendingCard.textContent).toContain("D:\\docs\\pending.md");
    expect(pendingCard.textContent).toContain("AI 提议的规范说明");
    fireEvent.click(eye);
    expect(within(pendingCard).getByTestId("material-masked-p1")).toBeTruthy();
    expect(pendingCard.textContent).not.toContain("D:\\docs\\pending.md");
    expect(pendingCard.textContent).not.toContain("AI 提议的规范说明");
    fireEvent.click(eye);
    expect(within(pendingCard).queryByTestId("material-masked-p1")).toBeNull();
    expect(pendingCard.querySelector(".sfr-material-head .sfr-ellipsis")?.textContent).toBe("D:\\docs\\pending.md");
    expect(pendingCard.textContent).toContain("AI 提议的规范说明");

    // 3) 归档会话便签：显示态展开正文；隐藏后遮罩；恢复后正文回来。
    fireEvent.click(noteCard.querySelector(".sfr-material-head")!);
    expect(noteCard.textContent).toContain("便签正文片段");
    fireEvent.click(eye);
    expect(within(noteCard).getByTestId("material-masked-n1")).toBeTruthy();
    expect(noteCard.textContent).not.toContain("便签正文片段");
    fireEvent.click(eye);
    expect(within(noteCard).queryByTestId("material-masked-n1")).toBeNull();
    expect(noteCard.querySelector(".sfr-material-head .sfr-ellipsis")?.textContent).toBe("便签正文片段");
    expect(noteCard.textContent).toContain("便签正文片段");

    // 4) 凭据：显示态展开为元信息说明 + 授权按钮，隐藏态保持原样（无遮罩）。
    fireEvent.click(credCard.querySelector(".sfr-material-head")!);
    expect(credCard.textContent).toContain("凭据仅显示元信息");
    expect(within(credCard).getByRole("button", { name: "授权本会话使用" })).toBeTruthy();
    fireEvent.click(eye);
    expect(credCard.textContent).toContain("凭据仅显示元信息");
    expect(within(credCard).getByRole("button", { name: "授权本会话使用" })).toBeTruthy();
    expect(within(credCard).queryByTestId("material-masked-c1")).toBeNull();
    expect(credCard.textContent).not.toContain("cli_aad_demo");
    fireEvent.click(eye);
    expect(credCard.querySelector(".sfr-material-head .sfr-ellipsis")?.textContent).toBe("cli_aad_demo");

    // 只有 active 非凭据条目在显示态展开时拉取过一次正文，切眼睛/展开其他行不重复拉取。
    expect(lib.source).toHaveBeenCalledTimes(1);
  });

  it("持久化：预置 localStorage \"1\" 重新挂载即默认隐藏；切换写回并在重新挂载后沿用", async () => {
    localStorage.setItem(HIDE_KEY, "1");
    const { store } = await setup(ALL_ITEMS);
    const first = render(<SidebarRailView store={store} />);
    await screen.findByText("项目规范", { selector: "strong" });
    const eye = screen.getByTestId("materials-eye-toggle");
    expect(eye.getAttribute("aria-pressed")).toBe("true");
    expect(eye.getAttribute("aria-label")).toBe("隐藏条目内容");
    expect(eye.getAttribute("title")).toBe("当前已隐藏条目内容，点击显示");
    expect(screen.queryByText("D:\\docs\\spec.md")).toBeNull();
    expect(screen.queryByText("cli_aad_demo")).toBeNull();
    expect(screen.getByText("项目规范", { selector: "strong" })).toBeTruthy();
    expect(screen.getByText("数据库口令", { selector: "strong" })).toBeTruthy();

    fireEvent.click(eye);
    expect(localStorage.getItem(HIDE_KEY)).toBe("0");
    expect(eye.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText("D:\\docs\\spec.md")).toBeTruthy();
    expect(screen.getByText("cli_aad_demo")).toBeTruthy();

    first.unmount();
    const second = render(<SidebarRailView store={store} />);
    await screen.findByText("项目规范", { selector: "strong" });
    expect(screen.getByTestId("materials-eye-toggle").getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText("D:\\docs\\spec.md")).toBeTruthy();

    fireEvent.click(screen.getByTestId("materials-eye-toggle"));
    expect(localStorage.getItem(HIDE_KEY)).toBe("1");
    second.unmount();
    render(<SidebarRailView store={store} />);
    await screen.findByText("项目规范", { selector: "strong" });
    expect(screen.getByTestId("materials-eye-toggle").getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByText("D:\\docs\\spec.md")).toBeNull();
  });

  it("隐藏态展开 active 条目未拉正文；恢复显示时补拉正文并展示", async () => {
    localStorage.setItem(HIDE_KEY, "1");
    const { lib } = await renderRail([ACTIVE_DOC]);
    const card = screen.getByLabelText("资料-d1");
    fireEvent.click(card.querySelector(".sfr-material-head")!);
    expect(card.querySelector(".sfr-material-head")?.getAttribute("aria-expanded")).toBe("true");
    expect(within(card).getByTestId("material-masked-d1")).toBeTruthy();
    expect(lib.source).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("materials-eye-toggle"));
    await waitFor(() => expect(lib.source).toHaveBeenCalledWith("d1"));
    expect(await within(card).findByText("规范正文预览")).toBeTruthy();
    expect(card.querySelector(".sfr-material-head .sfr-ellipsis")?.textContent).toBe("D:\\docs\\spec.md");
    expect(screen.queryByTestId("material-masked-d1")).toBeNull();
  });

  it("ORANGE-1 回归：隐藏态展开的 active 条目被搜索移出后恢复显示仍补拉正文，清筛选后展开正文可见", async () => {
    localStorage.setItem(HIDE_KEY, "1");
    const { lib } = await renderRail([ACTIVE_DOC, URL_DOC]);
    const card = screen.getByLabelText("资料-d1");
    fireEvent.click(card.querySelector(".sfr-material-head")!);
    expect(card.querySelector(".sfr-material-head")?.getAttribute("aria-expanded")).toBe("true");
    expect(within(card).getByTestId("material-masked-d1")).toBeTruthy();
    expect(lib.source).not.toHaveBeenCalled();

    // 搜索使展开项移出当前筛选结果（expandedId 仍指向 d1，但 ordered 中已没有它）。
    fireEvent.change(screen.getByLabelText("搜索资料"), { target: { value: "仓库" } });
    expect(screen.getByText("仓库地址", { selector: "strong" })).toBeTruthy();
    expect(screen.queryByLabelText("资料-d1")).toBeNull();
    expect(lib.source).not.toHaveBeenCalled();

    // 点小眼睛恢复显示：即使 d1 不在当前筛选结果里，也必须从完整 items 找到并补拉正文。
    fireEvent.click(screen.getByTestId("materials-eye-toggle"));
    await waitFor(() => expect(lib.source).toHaveBeenCalledWith("d1"));
    expect(screen.queryByLabelText("资料-d1")).toBeNull();

    // 清除搜索：d1 回来时仍保持展开，正文已加载展示，不再空白/遮罩。
    fireEvent.change(screen.getByLabelText("搜索资料"), { target: { value: "" } });
    const restored = await screen.findByLabelText("资料-d1");
    expect(restored.querySelector(".sfr-material-head")?.getAttribute("aria-expanded")).toBe("true");
    expect(await within(restored).findByText("规范正文预览")).toBeTruthy();
    expect(within(restored).queryByTestId("material-masked-d1")).toBeNull();
  });

  it("localStorage 不可用时安全兜底：默认显示，切换仍在本页生效", async () => {
    const broken = {
      get length() { throw new Error("storage disabled"); },
      clear() { throw new Error("storage disabled"); },
      getItem() { throw new Error("storage disabled"); },
      key() { throw new Error("storage disabled"); },
      removeItem() { throw new Error("storage disabled"); },
      setItem() { throw new Error("storage disabled"); },
    } as unknown as Storage;
    Object.defineProperty(window, "localStorage", { value: broken, configurable: true });
    try { Object.defineProperty(globalThis, "localStorage", { value: broken, configurable: true }); } catch { /* window === globalThis */ }

    const { store } = await setup([ACTIVE_DOC]);
    render(<SidebarRailView store={store} />);
    await screen.findByText("项目规范", { selector: "strong" });
    const eye = screen.getByTestId("materials-eye-toggle");
    expect(eye.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText("D:\\docs\\spec.md")).toBeTruthy();
    fireEvent.click(eye);
    expect(eye.getAttribute("aria-pressed")).toBe("true");
    expect(eye.getAttribute("aria-label")).toBe("隐藏条目内容");
    expect(eye.getAttribute("title")).toBe("当前已隐藏条目内容，点击显示");
    expect(screen.queryByText("D:\\docs\\spec.md")).toBeNull();
  });
});

describe("R-50 项目资料筛选面板：点击摘要展开，再次点击同一摘要收起", () => {
  it("筛选浮层锚定内层工具行正下方；再次点击摘要收起并保留已选条件；默认在用，可切待确认与全部", async () => {
    await renderRail([ACTIVE_DOC, PENDING_DOC]);
    const summary = screen.getByLabelText("筛选项目资料");
    // 默认状态在用：2 条中 1 条在用可见。
    expect(summary.textContent).toBe("筛选 · 1 · 1 条");
    expect(screen.getByText("项目规范", { selector: "strong" })).toBeTruthy();
    expect(screen.queryByText("待确认规范", { selector: "strong" })).toBeNull();
    const details = summary.closest("details") as HTMLDetailsElement;
    expect(details).toBeTruthy();
    expect(details.className).toContain("sfr-sieve");
    expect(details.style.position).toBe("static");

    const toolbar = details.parentElement as HTMLElement;
    expect(toolbar.className).toContain("sfr-row");
    expect(toolbar.className).toContain("sfr-find");
    expect(toolbar.style.position).toBe("relative");

    const options = details.querySelector(".sfr-filter-options") as HTMLElement;
    expect(options).toBeTruthy();
    expect(options.style.top).toBe("calc(100% + 4px)");
    expect(options.style.left).toBe("0px");
    expect(options.style.right).toBe("0px");
    expect(options.style.bottom).toBe("auto");
    expect(options.style.width).toBe("auto");
    expect(options.style.width).not.toContain("cqw");
    expect(options.style.maxHeight).toBe("min(380px, 50vh)");
    expect(details.open).toBe(false);

    // 第一次点击：展开。
    fireEvent.click(summary);
    expect(details.open).toBe(true);

    // 再次点击同一摘要：收起（旧实现被浮层盖住摘要，无法收起）。
    fireEvent.click(summary);
    expect(details.open).toBe(false);

    // 第三次点击展开后筛选计数更新，摘要文本仍是无多余前缀字符的「筛选 · 1 · 1 条」。
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /待确认 1/ }));
    await waitFor(() => expect(screen.getByText("待确认规范", { selector: "strong" })).toBeTruthy());
    expect(screen.queryByText("项目规范", { selector: "strong" })).toBeNull();
    expect(screen.getByRole("button", { name: /待确认 1/ }).getAttribute("aria-pressed")).toBe("true");
    // 再次点击摘要收起后重开：手选的「待确认」保留，不回退默认。
    fireEvent.click(summary);
    expect(details.open).toBe(false);
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    expect(screen.getByRole("button", { name: /待确认 1/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("待确认规范", { selector: "strong" })).toBeTruthy();
    // 「全部」可达：0 个筛选生效，2 条可见，摘要回到「筛选 · 2 条」。
    fireEvent.click(screen.getByRole("button", { name: /全部 2/ }));
    await waitFor(() => expect(summary.textContent).toBe("筛选 · 2 条"));
    expect(screen.getByText("项目规范", { selector: "strong" })).toBeTruthy();
    expect(screen.getByText("待确认规范", { selector: "strong" })).toBeTruthy();
    expect(details.open).toBe(true);
  });

  it("Esc 关闭筛选面板并把焦点移回摘要", async () => {
    await renderRail([ACTIVE_DOC, PENDING_DOC]);
    const summary = screen.getByLabelText("筛选项目资料") as HTMLElement;
    const details = summary.closest("details") as HTMLDetailsElement;
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    fireEvent.keyDown(summary, { key: "Escape" });
    expect(details.open).toBe(false);
    expect(document.activeElement).toBe(summary);
    expect(summary.textContent).toBe("筛选 · 1 · 1 条");
  });

  it("焦点移出筛选面板（onBlur relatedTarget 在 details 外）时自动收起", async () => {
    await renderRail([ACTIVE_DOC, PENDING_DOC]);
    const summary = screen.getByLabelText("筛选项目资料") as HTMLElement;
    const details = summary.closest("details") as HTMLDetailsElement;
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    const outside = screen.getByTestId("materials-eye-toggle");
    fireEvent.focusOut(details, { relatedTarget: outside });
    expect(details.open).toBe(false);
    expect(summary.textContent).toBe("筛选 · 1 · 1 条");
  });
});
