// @vitest-environment jsdom
/**
 * R-37 / R-38 右侧栏体验闭环：
 *  - 纯加载态：统一 SfLoading（金鲸 + 「正在加载中…」 + 随机小提示卡片），不再混入选择态；
 *  - 纯选择态：两个选项卡片（选择已绑定会话 / 绑定当前会话到项目），旧手动编号兜底彻底移除；
 *  - 选项二真实绑定：POST /n1/projects/:id/sessions { hostSessionIds: [hostSessionId] }，成功才跳转、失败如实报错；
 *  - 加载异常态：保留插图与真实错误 + 重试 + 选择其他会话，不混入选择态元素；
 *  - R-38 查看其他会话横幅：精致状态条 + 「回到当前」有边框按钮，切换行为不变。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/client/api.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/client/api.ts")>();
  return { ...actual, fetchSuperfish: vi.fn() };
});

import { fetchSuperfish, type FetchResult } from "../src/client/api.ts";
import { SidebarRailView } from "../src/client/sidebar-rail/view.tsx";
import { sidebarRailCss } from "../src/client/sidebar-rail/styles.ts";
import { createSidebarRailStore } from "../src/client/sidebar-rail/store.ts";
import { clearRememberedViewTabs } from "../src/client/sidebar-rail/state.ts";
import { resetLibraryStores } from "../src/client/library-core/store.ts";
import type { RailClient, RailSessionOption } from "../src/client/sidebar-rail/client.ts";
import type { RailContextDto, RailNoteDto } from "../src/shared/sidebar-rail-contract.ts";

const TS = "2026-12-28T00:00:00.000Z";

const railContext: RailContextDto = {
  sessionUid: "ses_1", hostSessionId: "host-1", sessionTitle: "会话一", projectId: "p1", projectName: "项目一",
  botId: "b1", botName: "小鲸", role: "worker", roleLabel: "执行", streamId: "st1", executorLabel: "本机",
  mountedFunctions: [], pendingCount: 0,
};

const OPTION_1: RailSessionOption = {
  sessionUid: "ses_1", hostSessionId: "host-1", title: "周报整理", botName: "小鲸", projectId: "p1", projectName: "项目甲",
};
const OPTION_2: RailSessionOption = {
  sessionUid: "ses_2", hostSessionId: "host-2", title: "方案评审", botName: null, projectId: "p2", projectName: "项目乙",
};

function railNote(): RailNoteDto {
  return {
    noteId: "n1", sessionUid: "ses_1", projectId: "p1", title: "标题", body: "原文", color: null, pinned: false,
    done: false, shareWithBot: false, libraryItemId: null, librarySync: null, baseRevision: 1, deletedAt: null,
    lastSentAt: null, lastSentStatus: null, createdAt: TS, updatedAt: TS, sourceSessionTitle: null,
  };
}

function makeRailMocks() {
  return {
    getContext: vi.fn(async () => railContext),
    getContextReceipt: vi.fn(async () => ({ basis: "current_configured_sources", note: "说明", generatedAt: TS, items: [], memorySummary: { count: 0, titles: [] } })),
    listFunctions: vi.fn(async () => ({ items: [] })),
    mountFunction: vi.fn(async () => ({ mountedFunctions: [] })),
    unmountFunction: vi.fn(async () => ({ mountedFunctions: [] })),
    listOutcomes: vi.fn(async () => ({ items: [], total: 0, filter: "review" as const })),
    listNotes: vi.fn(async () => ({ items: [railNote()], total: 1 })),
    createNote: vi.fn(async () => railNote()),
    updateNote: vi.fn(async () => railNote()),
    deleteNote: vi.fn(async () => railNote()),
    restoreNote: vi.fn(async () => railNote()),
    sendNote: vi.fn(async () => ({ note: railNote(), receipt: { state: "queued" as const, message: "已投递到会话队列", targetSessionUid: "ses_1" } })),
    syncNotes: vi.fn(async () => ({ sessionUid: "ses_1", total: 0, synced: 0, results: [] })),
    searchMaterials: vi.fn(async () => ({ items: [], total: 0, limit: 30, query: null, kind: "all" as const })),
    getMaterialDetail: vi.fn(async () => ({})),
    authorizeMaterial: vi.fn(async () => ({ ok: true, message: "已授权本会话使用", credentialExposed: false as const })),
    deliverBasket: vi.fn(async () => ({ state: "queued" as const, message: "已投递到会话队列", targetSessionUid: "ses_1", itemCount: 1, requestId: "r", deduplicated: false })),
    listInbox: vi.fn(async () => ({ items: [], pendingCount: 0, notes: [] })),
    answerQuestion: vi.fn(async () => ({ ticketId: "t1", status: "answered" as const, unblockedLive: true })),
    decideApproval: vi.fn(async () => ({ approvalId: "a1", decision: "approved" as const, scope: "once" as const })),
    getArtifactSnapshot: vi.fn(async () => ({ snapshot: {}, drift: "current", annotations: [] })),
    captureArtifactSnapshot: vi.fn(async () => ({})),
    reviewAnnotation: vi.fn(async () => ({})),
    listProjectSessions: vi.fn(async () => []),
  };
}

function notFoundError(): Error {
  return Object.assign(new Error("找不到该会话，请刷新后重试。"), { status: 404 });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function okResult<T>(data: T): FetchResult<T> {
  return { ok: true, data, durationMs: 1, ts: TS };
}

function projectsPayload(): unknown[] {
  return [
    { id: "p1", name: "项目甲", archived: false },
    { id: "p2", name: "项目乙", archived: true },
    { id: "p3", name: "项目丙", archived: false },
  ];
}

beforeEach(() => {
  vi.mocked(fetchSuperfish).mockReset();
});

afterEach(() => {
  cleanup();
  clearRememberedViewTabs();
  resetLibraryStores();
  vi.restoreAllMocks();
});

describe("R-37 纯加载态：统一 SfLoading（金鲸 + 正在加载中… + 随机小提示）", () => {
  it("contextLoading=true 且无 context 时不渲染标题、下拉、查看按钮、裸状态行或按编号查找", async () => {
    const pending = deferred<RailContextDto>();
    const m = makeRailMocks();
    m.getContext.mockImplementation(() => pending.promise);
    const store = createSidebarRailStore(m as unknown as RailClient);
    void store.setSessionUid("ses_bound");
    const listSessionOptions = vi.fn(async () => [OPTION_1, OPTION_2]);
    const { container } = render(<SidebarRailView store={store} listSessionOptions={listSessionOptions} />);
    expect(store.getState().contextLoading).toBe(true);

    const loading = screen.getByTestId("rail-session-loading");
    expect(loading.getAttribute("role")).toBe("status");
    expect(loading.textContent).toContain("正在加载中…");
    expect(loading.querySelector('[data-sf-loading="block"]')).toBeTruthy();
    expect(loading.querySelector("svg.sf-orca-logo")).toBeTruthy();
    expect(loading.querySelector(".sf-loading-label")?.textContent).toBe("正在加载中…");
    expect(loading.querySelector(".sf-loading-tip")?.textContent).toContain("小提示");
    expect(loading.querySelector(".folio-object")).toBeNull();
    expect(loading.querySelector(".sfr-loading-bar")).toBeNull();
    expect(listSessionOptions).not.toHaveBeenCalled();

    expect(screen.queryByText("这次跟随哪场对话？")).toBeNull();
    expect(container.querySelector("select")).toBeNull();
    expect(screen.queryByLabelText("选择已绑定会话")).toBeNull();
    expect(screen.queryByRole("button", { name: "查看这个会话" })).toBeNull();
    expect(screen.queryByText("正在读取可选会话…")).toBeNull();
    expect(screen.queryByText("正在读取会话上下文…")).toBeNull();
    expect(screen.queryByText("按会话编号查找")).toBeNull();
    expect(container.querySelector(".sfr-session-gate")).toBeNull();

    await act(async () => {
      pending.resolve(railContext);
      await Promise.resolve();
    });
  });
});

describe("R-37 纯选择态：双选项卡片", () => {
  it("选项一正常列出已绑定会话并可查看；无旧编号兜底/上下文裸行；选项二有真实项目下拉与绑定按钮", async () => {
    const m = makeRailMocks();
    m.getContext.mockImplementation(async (uid: string) => {
      if (uid === "ses_2") return { ...railContext, sessionUid: "ses_2", hostSessionId: "host-2", sessionTitle: "方案评审", projectId: "p2", projectName: "项目乙" };
      throw notFoundError();
    });
    vi.mocked(fetchSuperfish).mockImplementation((async (path: string) => {
      if (path === "/n1/projects") return okResult(projectsPayload());
      throw new Error(`unexpected ${path}`);
    }) as unknown as typeof fetchSuperfish);
    const store = createSidebarRailStore(m as unknown as RailClient, { resolveSessionUid: vi.fn(async () => null) });
    const listSessionOptions = vi.fn(async () => [OPTION_1, OPTION_2]);
    render(<SidebarRailView store={store} sessionCandidate="host-current" listSessionOptions={listSessionOptions} />);

    // 宿主当前会话未绑定（autoCandidate 404 静默复位）→ 选择态。
    const gate = await screen.findByTestId("rail-session-gate");
    expect(gate.querySelector(".folio-object")).toBeTruthy();
    expect(screen.getByText("这次跟随哪场对话？")).toBeTruthy();
    expect(store.getState().sessionUid).toBeNull();

    const select = screen.getByLabelText("选择已绑定会话") as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(3));
    expect(select.options[0].textContent).toBe("选择已绑定会话");
    expect(select.options[1].textContent).toBe("项目甲 · 周报整理（小鲸）");
    expect(select.options[2].textContent).toBe("项目乙 · 方案评审");

    expect(screen.queryByText("按会话编号查找")).toBeNull();
    expect(screen.queryByText("正在读取会话上下文…")).toBeNull();
    expect(screen.queryByLabelText("会话 UID")).toBeNull();
    expect(screen.queryByPlaceholderText("输入会话的 UID")).toBeNull();
    expect(gate.querySelector("details.sfr-uid-fallback")).toBeNull();

    // 选项二：项目下拉只列未归档项目，绑定按钮初始禁用。
    const projectSelect = screen.getByLabelText("选择要绑定的项目") as HTMLSelectElement;
    await waitFor(() => expect(projectSelect.options.length).toBe(3));
    expect(Array.from(projectSelect.options).map(option => option.textContent)).toEqual(["选择项目", "项目甲", "项目丙"]);
    const bindButton = screen.getByRole("button", { name: "绑定并查看" }) as HTMLButtonElement;
    expect(bindButton.disabled).toBe(true);
    expect(screen.getByText("选择已绑定的会话")).toBeTruthy();
    expect(screen.getByText("绑定当前会话到项目")).toBeTruthy();

    // 选项一：选择后点击「查看这个会话」进入真实加载/工作台。
    const setUid = vi.spyOn(store, "setSessionUid");
    const openButton = gate.querySelector(".sfr-row > button") as HTMLButtonElement;
    expect(openButton.textContent).toBe("查看这个会话");
    expect(openButton.disabled).toBe(true);
    fireEvent.change(select, { target: { value: "ses_2" } });
    expect(openButton.disabled).toBe(false);
    fireEvent.click(openButton);
    expect(setUid).toHaveBeenCalledWith("ses_2");
    await waitFor(() => expect(store.getState().context?.sessionTitle).toBe("方案评审"));
    expect(store.getState().sessionUid).toBe("ses_2");
    expect(screen.queryByTestId("rail-session-gate")).toBeNull();
  });
});

describe("R-37 选项二：把当前会话绑定到项目（真实接口）", () => {
  it("选择项目点「绑定并查看」→ POST /n1/projects/:id/sessions { hostSessionIds: [宿主会话号] }，成功后用返回的 sessionUid 进入会话", async () => {
    const m = makeRailMocks();
    m.getContext.mockImplementation(async (uid: string) => {
      if (uid === "ses_bound_new") {
        return { ...railContext, sessionUid: "ses_bound_new", hostSessionId: "host-current", sessionTitle: "绑定后的会话" };
      }
      throw notFoundError();
    });
    const fetchMock = vi.mocked(fetchSuperfish).mockImplementation((async (path: string, init?: RequestInit) => {
      if (path === "/n1/projects") return okResult(projectsPayload());
      if (path === "/n1/projects/p1/sessions" && init?.method === "POST") {
        return okResult([{ sessionUid: "ses_bound_new", hostSessionId: "host-current", name: "绑定后的会话" }]);
      }
      throw new Error(`unexpected ${path}`);
    }) as unknown as typeof fetchSuperfish);
    const store = createSidebarRailStore(m as unknown as RailClient, { resolveSessionUid: vi.fn(async () => null) });
    render(<SidebarRailView store={store} sessionCandidate="host-current" listSessionOptions={vi.fn(async () => [])} />);
    await screen.findByTestId("rail-session-gate");

    const projectSelect = screen.getByLabelText("选择要绑定的项目") as HTMLSelectElement;
    await waitFor(() => expect(projectSelect.options.length).toBe(3));
    const setUid = vi.spyOn(store, "setSessionUid");
    setUid.mockClear();

    fireEvent.change(projectSelect, { target: { value: "p1" } });
    const bindButton = screen.getByRole("button", { name: "绑定并查看" }) as HTMLButtonElement;
    expect(bindButton.disabled).toBe(false);
    fireEvent.click(bindButton);

    await waitFor(() => expect(setUid).toHaveBeenCalledWith("ses_bound_new"));
    const post = fetchMock.mock.calls.find(([path, init]) => path === "/n1/projects/p1/sessions" && (init as RequestInit | undefined)?.method === "POST");
    expect(post).toBeTruthy();
    const init = post![1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({ hostSessionIds: ["host-current"] });
    expect((init.headers as Record<string, string>)["content-type"]).toContain("application/json");
    expect(fetchMock.mock.calls.some(([path]) => path === "/n1/projects/p2/sessions")).toBe(false);
    await waitFor(() => expect(store.getState().sessionUid).toBe("ses_bound_new"));
    await waitFor(() => expect(store.getState().context?.sessionTitle).toBe("绑定后的会话"));
  });

  it("接口拒绝（ok:false）时在选项二内 role=alert 如实显示后端原因，不调用 setSessionUid、不清空项目选择", async () => {
    const m = makeRailMocks();
    m.getContext.mockRejectedValue(notFoundError());
    vi.mocked(fetchSuperfish).mockImplementation((async (path: string, init?: RequestInit) => {
      if (path === "/n1/projects") return okResult(projectsPayload());
      if (path === "/n1/projects/p1/sessions" && init?.method === "POST") {
        return { ok: false, code: "BIND_DENIED", message: "绑定被拒绝测试原因" } as FetchResult<never>;
      }
      throw new Error(`unexpected ${path}`);
    }) as unknown as typeof fetchSuperfish);
    const store = createSidebarRailStore(m as unknown as RailClient, { resolveSessionUid: vi.fn(async () => null) });
    render(<SidebarRailView store={store} sessionCandidate="host-current" listSessionOptions={vi.fn(async () => [])} />);
    await screen.findByTestId("rail-session-gate");

    const projectSelect = screen.getByLabelText("选择要绑定的项目") as HTMLSelectElement;
    await waitFor(() => expect(projectSelect.options.length).toBe(3));
    const setUid = vi.spyOn(store, "setSessionUid");
    setUid.mockClear();
    fireEvent.change(projectSelect, { target: { value: "p1" } });
    fireEvent.click(screen.getByRole("button", { name: "绑定并查看" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("绑定被拒绝测试原因");
    expect(setUid).not.toHaveBeenCalled();
    expect(store.getState().sessionUid).toBeNull();
    expect((screen.getByLabelText("选择要绑定的项目") as HTMLSelectElement).value).toBe("p1");
    await waitFor(() => expect((screen.getByRole("button", { name: "绑定并查看" }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("绑定成功但返回结构里没有 sessionUid 时回退重新读取会话列表匹配当前宿主会话，不假报跳转", async () => {
    const m = makeRailMocks();
    m.getContext.mockImplementation(async (uid: string) => {
      if (uid === "ses_found") return { ...railContext, sessionUid: "ses_found", hostSessionId: "host-current", sessionTitle: "回退定位到的会话" };
      throw notFoundError();
    });
    let postDone = false;
    const currentOption: RailSessionOption = {
      sessionUid: "ses_found", hostSessionId: "host-current", title: "回退定位到的会话", botName: null, projectId: "p1", projectName: "项目甲",
    };
    vi.mocked(fetchSuperfish).mockImplementation((async (path: string, init?: RequestInit) => {
      if (path === "/n1/projects") return okResult(projectsPayload());
      if (path === "/n1/projects/p1/sessions" && init?.method === "POST") {
        postDone = true;
        return okResult([]); // 已提交成功，但该响应未携带会话条目。
      }
      throw new Error(`unexpected ${path}`);
    }) as unknown as typeof fetchSuperfish);
    const store = createSidebarRailStore(m as unknown as RailClient, { resolveSessionUid: vi.fn(async () => null) });
    const listSessionOptions = vi.fn(async () => (postDone ? [currentOption] : []));
    render(<SidebarRailView store={store} sessionCandidate="host-current" listSessionOptions={listSessionOptions} />);
    await screen.findByTestId("rail-session-gate");
    const projectSelect = screen.getByLabelText("选择要绑定的项目") as HTMLSelectElement;
    await waitFor(() => expect(projectSelect.options.length).toBe(3));
    const setUid = vi.spyOn(store, "setSessionUid");
    setUid.mockClear();
    fireEvent.change(projectSelect, { target: { value: "p1" } });
    fireEvent.click(screen.getByRole("button", { name: "绑定并查看" }));
    await waitFor(() => expect(setUid).toHaveBeenCalledWith("ses_found"));
    await waitFor(() => expect(store.getState().context?.sessionTitle).toBe("回退定位到的会话"));
  });

  it("项目列表读取失败在选项二内 role=alert 显示原因并可点「重新读取项目」重试", async () => {
    const m = makeRailMocks();
    m.getContext.mockRejectedValue(notFoundError());
    let projectsAvailable = false;
    vi.mocked(fetchSuperfish).mockImplementation((async (path: string) => {
      if (path === "/n1/projects") {
        if (!projectsAvailable) return { ok: false, code: "PROJECTS_DOWN", message: "项目列表暂不可用" } as FetchResult<never>;
        return okResult(projectsPayload());
      }
      throw new Error(`unexpected ${path}`);
    }) as unknown as typeof fetchSuperfish);
    const store = createSidebarRailStore(m as unknown as RailClient, { resolveSessionUid: vi.fn(async () => null) });
    render(<SidebarRailView store={store} sessionCandidate="host-current" listSessionOptions={vi.fn(async () => [])} />);
    await screen.findByTestId("rail-session-gate");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("项目列表暂不可用");
    expect((screen.getByLabelText("选择要绑定的项目") as HTMLSelectElement).disabled).toBe(true);
    projectsAvailable = true;
    fireEvent.click(screen.getByRole("button", { name: "重新读取项目" }));
    await waitFor(() => expect(screen.getByRole("option", { name: "项目甲" })).toBeTruthy());
    expect(screen.queryByRole("alert")).toBeNull();
    expect((screen.getByLabelText("选择要绑定的项目") as HTMLSelectElement).disabled).toBe(false);
  });

  it("无当前会话上下文时诚实显示提示，项目下拉与绑定按钮禁用且不请求项目列表", async () => {
    const m = makeRailMocks();
    const store = createSidebarRailStore(m as unknown as RailClient);
    render(<SidebarRailView store={store} listSessionOptions={vi.fn(async () => [])} />);
    await screen.findByTestId("rail-session-gate");
    expect(screen.getByText("未检测到当前会话上下文，可在左侧选择已绑定会话查看。")).toBeTruthy();
    expect((screen.getByLabelText("选择要绑定的项目") as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "绑定并查看" }) as HTMLButtonElement).disabled).toBe(true);
    // R-42：SfLoading 首次挂载会静默 GET /loading-tips；这里只断言没有发出项目列表等业务请求。
    const businessCalls = vi.mocked(fetchSuperfish).mock.calls.filter(([path]) => !String(path).includes("/loading-tips"));
    expect(businessCalls).toHaveLength(0);
  });
});

describe("R-37 加载异常态：简洁提示卡（不混入选择态）", () => {
  it("contextError 非空且无 context 时展示 alert 错误 + 重试（重触发当前会话）+ 选择其他会话回到选择态", async () => {
    const m = makeRailMocks();
    m.getContext.mockRejectedValue(notFoundError());
    const store = createSidebarRailStore(m as unknown as RailClient, { resolveSessionUid: vi.fn(async () => null) });
    await act(async () => { await store.setSessionUid("ses_bad"); });
    expect(store.getState().contextError).toBe("找不到该会话，请刷新后重试。");

    const { container } = render(<SidebarRailView store={store} listSessionOptions={vi.fn(async () => [])} />);
    expect(screen.getByTestId("rail-session-error")).toBeTruthy();
    expect(container.querySelector(".folio-object")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe("找不到该会话，请刷新后重试。");
    expect(screen.queryByText("这次跟随哪场对话？")).toBeNull();
    expect(screen.queryByLabelText("选择已绑定会话")).toBeNull();
    expect(screen.queryByText(/还没有选择会话/)).toBeNull();

    const setUid = vi.spyOn(store, "setSessionUid");
    setUid.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(setUid).toHaveBeenCalledWith("ses_bad");
    await waitFor(() => expect(screen.getByTestId("rail-session-error")).toBeTruthy());
    expect(screen.getByRole("alert").textContent).toBe("找不到该会话，请刷新后重试。");

    fireEvent.click(screen.getByRole("button", { name: "选择其他会话" }));
    await screen.findByTestId("rail-session-gate");
    expect(store.getState().sessionUid).toBeNull();
    expect(screen.getByText("这次跟随哪场对话？")).toBeTruthy();
  });
});

describe("R-38 查看其他会话横幅：精致状态条 + 回到当前按钮", () => {
  it("viewingOther 时渲染 rail-foreign-banner；「查看其他会话」唯一、按钮带 sf-btn、点击回到当前宿主会话", async () => {
    const c2 = { ...railContext, sessionUid: "ses_2", hostSessionId: "host-2", sessionTitle: "会话二" };
    const m = makeRailMocks();
    m.getContext.mockImplementation(async (uid: string) => (uid === "ses_2" ? c2 : railContext));
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "r" });
    await store.setSessionUid("ses_1");
    render(
      <SidebarRailView store={store} sessionCandidate="host-1" listSessionOptions={vi.fn(async () => [OPTION_1, OPTION_2])} />,
    );
    expect(screen.queryByTestId("rail-foreign-banner")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /项目一/ }));
    fireEvent.click(await screen.findByRole("button", { name: /方案评审/ }));
    await waitFor(() => expect(store.getState().sessionUid).toBe("ses_2"));

    const banner = await screen.findByTestId("rail-foreign-banner");
    expect(banner.getAttribute("role")).toBe("status");
    expect(banner.className).toContain("sfr-foreign-hint");
    expect(screen.getAllByText("查看其他会话")).toHaveLength(1);
    const back = screen.getByRole("button", { name: "回到当前" });
    expect(back.className).toContain("sf-btn");
    expect(back.className).toContain("sfr-foreign-back");

    const setUid = vi.spyOn(store, "setSessionUid");
    fireEvent.click(back);
    await waitFor(() => expect(store.getState().sessionUid).toBe("ses_1"));
    expect(setUid).toHaveBeenCalledWith("host-1", { autoCandidate: true });
    await waitFor(() => expect(screen.queryByTestId("rail-foreign-banner")).toBeNull());
  });

  it("样式表：横幅是带边框/底色的完整状态条，「回到当前」不是透明背景裸链接", () => {
    const bannerRule = sidebarRailCss.match(/\.sfr-foreign-hint\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(bannerRule).toMatch(/border:1px solid var\(--sfr-line\)/);
    expect(bannerRule).toMatch(/background:var\(--sfr-soft\)/);
    expect(bannerRule).toMatch(/border-radius:8px/);
    expect(bannerRule).toMatch(/justify-content:space-between/);
    const backRule = sidebarRailCss.match(/\.sfr-foreign-hint button\.sfr-foreign-back\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(backRule).toMatch(/border:1px solid var\(--sfr-field\)/);
    expect(backRule).toMatch(/background:var\(--sfr-layer\)/);
    expect(backRule).toMatch(/border-radius:6px/);
    expect(backRule).not.toMatch(/background:transparent/);
    expect(sidebarRailCss).not.toMatch(/\.sfr-foreign-hint button\s*\{[^}]*background:transparent/);
  });
});
