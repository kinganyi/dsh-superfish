// @vitest-environment jsdom
/**
 * R-40：右侧栏「项目成果」直接提出成果需求。
 * - 工具栏常驻入口（所有筛选与空态下都在），原有筛选、刷新与空态动作保留；
 * - 弹窗复用统一 CommissionDialog / CommissionFields 内核（不再引用旧 RequirementForm），真实驱动项目四件套读取与创建接口，测试里只替换 HTTP 传输；
 * - 真实回执决定后续：首投全部确认开跑立即切到实际可见分组（新建需求初始 pending/running ⇒ 「在做」）并刷新列表；投递失败/旧服无回执留回执页如实展示，重试仅 /ask 不重复建单，显式完成/关闭后才回传刷新；创建失败如实显示且不假装关闭。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SidebarRailView } from "../src/client/sidebar-rail/index.tsx";
import { createSidebarRailStore } from "../src/client/sidebar-rail/store.ts";
import { clearRememberedViewTabs, createInitialRailState } from "../src/client/sidebar-rail/state.ts";
import type { SidebarRailStore } from "../src/client/sidebar-rail/store-types.ts";
import { describeOutcomeSavedNotice, OutcomesPane } from "../src/client/sidebar-rail/tabs-outcomes.tsx";
import { getLibraryStore, resetLibraryStores } from "../src/client/library-core/store.ts";
import type { RailClient } from "../src/client/sidebar-rail/client.ts";
import type { RailContextDto } from "../src/shared/sidebar-rail-contract.ts";
import type { N1OutcomeItem, N1ProjectDetail, N1PushReceipt, N1SessionBinding } from "../src/shared/stage-n1-contracts.ts";

afterEach(() => {
  cleanup();
  clearRememberedViewTabs();
  resetLibraryStores();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const TS = "2026-12-29T00:00:00.000Z";
const context: RailContextDto = {
  sessionUid: "s1", hostSessionId: "h1", sessionTitle: "会话一", projectId: "p1", projectName: "项目一",
  botId: "b1", botName: "小鲸", role: "worker", roleLabel: "执行", streamId: "st1", executorLabel: "本机",
  mountedFunctions: [], pendingCount: 0,
};
const project: N1ProjectDetail = {
  id: "p1", name: "放映周", description: "", rootPaths: [], archived: false, updatedAt: TS, sessionCount: 1,
  outcomeCounts: { pending: 0, running: 0, review: 0, blocked: 0, done: 0 }, goalContent: null, goalVersion: null,
};
const author: N1SessionBinding = {
  sessionUid: "author", hostSessionId: "host-author", name: "剪辑间", status: "idle",
  botId: "bot-author", botName: "导演", roleKey: "worker", roleLabel: "执行成员", roleTitle: "执行成员",
  streamId: null, streamName: null, locationGroup: "local", deviceId: null,
  executorKind: "dsh", executorModel: "对话一号", shareRule: "confirm_each", membershipId: null,
};
function outcome(overrides: Partial<N1OutcomeItem> = {}): N1OutcomeItem {
  return {
    id: "out-new", projectId: "p1", name: "展会主视觉", spec: "高清主视觉与延展尺寸", status: "pending",
    teamSessionUids: ["author"], versions: [], events: [], deliveryCount: 0, nudgeCount: 0, maxNudgeRounds: 2,
    blockReason: null, progressNote: null, updatedAt: TS, ...overrides,
  };
}

/** 只替换右侧栏自己的 /rail 客户端；主页 /n1 接口走下面的真实 api-client（仅替换全局 fetch）。 */
function railMocks(created: N1OutcomeItem[], overrides: Record<string, unknown> = {}) {
  return {
    getContext: vi.fn(async () => context), getContextReceipt: vi.fn(), listFunctions: vi.fn(async () => ({ items: [] })),
    mountFunction: vi.fn(), unmountFunction: vi.fn(),
    listOutcomes: vi.fn(async (_uid: string, filter: string) => {
      // 与后端 sidebar-rail-service 同一分组口径：待你看=review；在做=pending/running/blocked；已定稿=done。
      const picked = created.filter(item => filter === "review" ? item.status === "review"
        : filter === "done" ? item.status === "done"
          : item.status === "pending" || item.status === "running" || item.status === "blocked");
      return {
        items: picked.map(item => ({ outcomeId: item.id, name: item.name, status: item.status, updatedAt: item.updatedAt, versions: [] })),
        total: picked.length, filter,
      };
    }),
    listNotes: vi.fn(async () => ({ items: [], total: 0 })), createNote: vi.fn(), updateNote: vi.fn(), deleteNote: vi.fn(), restoreNote: vi.fn(),
    sendNote: vi.fn(), syncNotes: vi.fn(), searchMaterials: vi.fn(), getMaterialDetail: vi.fn(), authorizeMaterial: vi.fn(),
    deliverBasket: vi.fn(), listInbox: vi.fn(async () => ({ items: [], pendingCount: 0, notes: [] })), answerQuestion: vi.fn(), decideApproval: vi.fn(),
    getArtifactSnapshot: vi.fn(), captureArtifactSnapshot: vi.fn(), reviewAnnotation: vi.fn(), listProjectSessions: vi.fn(async () => []),
    ...overrides,
  };
}

function resetLibrary() {
  resetLibraryStores();
  const lib = {
    snapshot: vi.fn(async () => ({ projects: [], members: [], supported: true, sources: [], items: [] })),
    mutate: vi.fn(), source: vi.fn(), authorizeForSession: vi.fn(),
  };
  getLibraryStore("p1", { client: lib as never });
}

/** 真实 N1 项目接口的 HTTP 层替身；created 与右侧栏列表共享同一份内存数据。 */
function stubProjectFetch(options: { created?: N1OutcomeItem[]; failCreate?: boolean; failCreateOnce?: boolean; failProjectOnce?: boolean; initialReceipt?: N1PushReceipt; askReceipt?: N1PushReceipt } = {}) {
  const created = options.created ?? [];
  let projectAttempts = 0;
  let createAttempts = 0;
  const fetchMock = vi.fn(async (input: unknown, init?: { method?: string; body?: unknown }) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : String((input as { url?: string })?.url ?? input);
    const method = (init?.method ?? "GET").toUpperCase();
    const reply = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
    if (url === "/superfish/api/n1/projects/p1" && method === "GET") {
      projectAttempts += 1;
      if (options.failProjectOnce && projectAttempts === 1) {
        return reply({ ok: false, error: { code: "INTERNAL", message: "项目读取暂时不可用" } }, 500);
      }
      return reply({ ok: true, data: project, error: null });
    }
    if (url === "/superfish/api/n1/projects/p1/sessions" && method === "GET") return reply({ ok: true, data: [author], error: null });
    if (url === "/superfish/api/n1/projects/p1/settings" && method === "GET") {
      return reply({ ok: true, data: { managerSessionUid: null, maxNudgeRounds: 2 }, error: null });
    }
    if (url === "/superfish/api/n1/projects/p1/outcomes" && method === "GET") return reply({ ok: true, data: [...created], error: null });
    if (url === "/superfish/api/n1/projects/p1/outcomes" && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { name: string; spec: string; teamSessionUids: string[] };
      createAttempts += 1;
      if (options.failCreate) {
        return reply({ ok: false, error: { code: "FORBIDDEN", message: "没有创建成果需求的权限" } }, 403);
      }
      if (options.failCreateOnce && createAttempts === 1) {
        return reply({ ok: false, error: { code: "INTERNAL", message: "创建服务暂时不可用" } }, 500);
      }
      const createdItem = outcome({ name: body.name, spec: body.spec, teamSessionUids: body.teamSessionUids, status: "pending" });
      created.unshift(createdItem);
      return reply({ ok: true, data: options.initialReceipt ? { ...createdItem, initialReceipt: options.initialReceipt } : createdItem, error: null });
    }
    const askMatch = /^\/superfish\/api\/n1\/outcomes\/([^/]+)\/ask$/.exec(url);
    if (askMatch && method === "POST") {
      const outcomeId = decodeURIComponent(askMatch[1]!);
      const askReceipt: N1PushReceipt = options.askReceipt ?? options.initialReceipt ?? {
        requestedCount: 1, confirmedRunningCount: 1, queuedUnconfirmedCount: 0, failedCount: 0,
        perSession: [{ sessionUid: "author", status: "running", message: "会话已接收" }],
        honestSummary: "已创建成果需求《展会主视觉》：1 个会话已确认开跑。",
      };
      return reply({ ok: true, data: { outcome: outcome({ id: outcomeId, name: "展会主视觉" }), receipt: askReceipt }, error: null });
    }
    return reply({ ok: true, data: [], error: null });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, created };
}

async function mountRail(created: N1OutcomeItem[]) {
  resetLibrary();
  const m = railMocks(created);
  const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "r" });
  await store.setSessionUid("s1");
  render(<SidebarRailView store={store} />);
  fireEvent.click(screen.getByRole("button", { name: /^项目成果/ }));
  return { m, store };
}

describe("R-40 右侧栏项目成果直接提出成果需求", () => {
  it("所有筛选与空态下工具栏都常驻「提出成果需求」入口，原筛选、刷新与空态按钮仍保留", async () => {
    const { m } = await mountRail([]);
    const toolbar = await screen.findByTestId("outcomes-toolbar");
    const entry = within(toolbar).getByTestId("outcomes-new-request");
    expect(entry.getAttribute("aria-label")).toBe("提出成果需求");
    expect(entry.getAttribute("title")).toBe("提出成果需求");
    expect(entry.textContent).toContain("提出成果需求");
    expect(entry.querySelector("svg")).toBeTruthy();
    expect(Number.parseFloat(entry.style.fontSize)).toBeGreaterThanOrEqual(15);
    // 入口在刷新按钮所在的行尾按钮组里；空态原有提示与「查看在做」保持不动。
    const refresh = within(toolbar).getByTestId("outcomes-refresh");
    expect(refresh.parentElement).toBe(entry.parentElement);
    expect(await screen.findByText("当前「待你看」筛选下暂无成果。")).toBeTruthy();
    expect(screen.getByRole("button", { name: "查看在做" })).toBeTruthy();
    expect(within(toolbar).getByRole("group", { name: "成果筛选" }).contains(entry)).toBe(false);

    const callsBefore = m.listOutcomes.mock.calls.length;
    fireEvent.click(refresh);
    await waitFor(() => expect(m.listOutcomes.mock.calls.length).toBeGreaterThan(callsBefore));

    for (const [key, label] of [["active", "在做"], ["done", "已定稿"], ["review", "待你看"]] as const) {
      const filters = within(screen.getByTestId("outcomes-toolbar")).getByRole("group", { name: "成果筛选" });
      fireEvent.click(within(filters).getByRole("button", { name: label }));
      await waitFor(() => expect(m.listOutcomes).toHaveBeenLastCalledWith("s1", key));
      expect(within(screen.getByTestId("outcomes-toolbar")).getByTestId("outcomes-new-request")).toBeTruthy();
      expect(within(screen.getByTestId("outcomes-toolbar")).getByTestId("outcomes-refresh")).toBeTruthy();
    }
  });

  it("弹窗读取项目四件套并渲染统一 CommissionFields 表单，提交真实创建接口并按真实投递回执刷新", async () => {
    resetLibrary();
    const { fetchMock, created } = stubProjectFetch();
    const { m, store } = await mountRail(created);
    await screen.findByText("当前「待你看」筛选下暂无成果。");
    expect(store.getState().context?.projectId).toBe("p1");

    fireEvent.click(screen.getByTestId("outcomes-new-request"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "提出成果需求" })).toBeTruthy();
    // 四件套读取完成后出现统一 CommissionFields 的字段与绑定/搜索交互（统一 CommissionDialog 不叠第二层 SfDialog）。
    const nameInput = await screen.findByLabelText("成果名称");
    const liveDialog = screen.getByRole("dialog");
    expect(liveDialog.className).toContain("sf-commission-dialog");
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
    expect(nameInput.tagName).toBe("INPUT");
    const specInput = within(liveDialog).getByLabelText("交付要求与验收约定");
    expect(specInput.tagName).toBe("TEXTAREA");
    expect(within(liveDialog).getByRole("button", { name: "创建需求" })).toBeTruthy();
    expect(within(liveDialog).getByRole("button", { name: "取消" })).toBeTruthy();
    expect(within(liveDialog).getByRole("button", { name: "绑定现有会话" })).toBeTruthy();
    expect(within(liveDialog).getByLabelText("搜索负责会话")).toBeTruthy();

    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    for (const path of ["/superfish/api/n1/projects/p1", "/superfish/api/n1/projects/p1/sessions",
      "/superfish/api/n1/projects/p1/settings", "/superfish/api/n1/projects/p1/outcomes"]) {
      expect(urls).toContain(path);
    }

    fireEvent.change(nameInput, { target: { value: " 展会主视觉 " } });
    fireEvent.change(specInput, { target: { value: "高清主视觉与延展尺寸" } });
    fireEvent.click(within(liveDialog).getByRole("checkbox", { name: /剪辑间/ }));
    fireEvent.click(within(liveDialog).getByRole("button", { name: "创建需求" }));

    await waitFor(() => {
      const post = fetchMock.mock.calls.find(([url, init]) => String(url) === "/superfish/api/n1/projects/p1/outcomes" && init?.method === "POST");
      expect(post).toBeTruthy();
      expect(JSON.parse(String(post![1]?.body))).toEqual({
        name: "展会主视觉", spec: "高清主视觉与延展尺寸", teamSessionUids: ["author"],
      });
    });

    // 旧服未回 initialReceipt：创建已落库，但投递未确认——留在统一回执页，不立即关窗、不提前弹父层通知或刷新分组。
    const receiptPanel = await within(liveDialog).findByTestId("commission-receipt");
    expect(receiptPanel.getAttribute("data-kind")).toBe("unconfirmed");
    expect(receiptPanel.getAttribute("data-tone")).toBe("warn");
    expect(receiptPanel.textContent).toContain("需求已保存，投递结果未确认");
    expect(receiptPanel.textContent).toContain("不能视为投递成功");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(store.getState().outcomes.filter).toBe("review");
    expect(document.querySelector(".sf-feedback")).toBeNull();

    // 用户显式点「完成」后才关闭回执页并回传真实创建结果（未伪造 initialReceipt），父层切到「在做」并刷新。
    fireEvent.click(within(liveDialog).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(m.listOutcomes).toHaveBeenLastCalledWith("s1", "active"));
    expect(store.getState().outcomes.filter).toBe("active");
    const card = await screen.findByLabelText("成果-out-new");
    expect(within(card).getByText("展会主视觉")).toBeTruthy();
    expect(within(card).getByText("待开工")).toBeTruthy();
    const filters = within(screen.getByTestId("outcomes-toolbar")).getByRole("group", { name: "成果筛选" });
    expect(within(filters).getByRole("button", { name: "在做" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByLabelText("成果-out-new")).toBeTruthy();
    expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith("/ask") && (init as { method?: string } | undefined)?.method === "POST")).toBe(false);

    // 纯函数对照：真实 initialReceipt 已确认开跑为 ok；投递失败为 danger（不冒充成功）。
    const baseReceipt: N1PushReceipt = {
      requestedCount: 1, confirmedRunningCount: 1, queuedUnconfirmedCount: 0, failedCount: 0,
      perSession: [{ sessionUid: "author", status: "running", message: "会话已接收" }],
      honestSummary: "已创建成果需求《展会主视觉》：1 个会话已确认开跑。",
    };
    expect(describeOutcomeSavedNotice(outcome({ initialReceipt: baseReceipt }))).toEqual({ tone: "ok", message: baseReceipt.honestSummary });
    const failedReceipt: N1PushReceipt = {
      ...baseReceipt, confirmedRunningCount: 0, failedCount: 1,
      perSession: [{ sessionUid: "author", status: "failed", message: "目标会话不可写" }],
      honestSummary: "已创建成果需求《展会主视觉》：1 个会话投递失败。",
    };
    const failedNotice = describeOutcomeSavedNotice(outcome({ initialReceipt: failedReceipt }));
    expect(failedNotice.tone).toBe("danger");
    expect(failedNotice.heading).toContain("1 个会话投递失败");
    expect(failedNotice.message).toContain("投递失败");

    // 失败重试不缺失：首次 POST 500 留在弹窗如实报错、保留草稿、按钮恢复可点且不刷新列表；重试成功后给真实 ok 回执（role=status）。
    cleanup();
    clearRememberedViewTabs();
    const retryReceipt: N1PushReceipt = { ...baseReceipt, honestSummary: "已创建成果需求《展会重试》：1 个会话已确认开跑。" };
    const retryStub = stubProjectFetch({ failCreateOnce: true, initialReceipt: retryReceipt });
    const retryMounted = await mountRail(retryStub.created);
    await screen.findByText("当前「待你看」筛选下暂无成果。");
    fireEvent.click(screen.getByTestId("outcomes-new-request"));
    const retryDialog = await screen.findByRole("dialog");
    await within(retryDialog).findByLabelText("成果名称");
    fireEvent.change(within(retryDialog).getByLabelText("成果名称"), { target: { value: "展会重试" } });
    fireEvent.change(within(retryDialog).getByLabelText("交付要求与验收约定"), { target: { value: "高清主视觉与延展尺寸" } });
    fireEvent.click(within(retryDialog).getByRole("checkbox", { name: /剪辑间/ }));
    const listCallsBeforeFail = retryMounted.m.listOutcomes.mock.calls.length;
    fireEvent.click(within(retryDialog).getByRole("button", { name: "创建需求" }));
    const retryAlert = await within(retryDialog).findByRole("alert");
    expect(retryAlert.textContent).toContain("创建服务暂时不可用");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect((within(retryDialog).getByLabelText("成果名称") as HTMLInputElement).value).toBe("展会重试");
    expect(retryMounted.store.getState().outcomes.filter).toBe("review");
    expect(retryMounted.m.listOutcomes.mock.calls.length).toBe(listCallsBeforeFail);
    const retryBtn = within(retryDialog).getByRole("button", { name: "创建需求" }) as HTMLButtonElement;
    await waitFor(() => expect(retryBtn.disabled).toBe(false));
    fireEvent.click(retryBtn);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(retryMounted.m.listOutcomes).toHaveBeenLastCalledWith("s1", "active"));
    const okCard = await waitFor(() => {
      const el = document.querySelector(".sf-feedback");
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    expect(okCard.getAttribute("data-tone")).toBe("ok");
    expect(within(okCard).getByRole("status").textContent).toContain(retryReceipt.honestSummary);
    expect(okCard.textContent).not.toContain("投递结果未确认");
    expect(within(okCard).queryByRole("alert")).toBeNull();
    expect(await screen.findByLabelText("成果-out-new")).toBeTruthy();
    const postBodies = retryStub.fetchMock.mock.calls
      .filter(([url, init]) => String(url) === "/superfish/api/n1/projects/p1/outcomes" && (init as { method?: string } | undefined)?.method === "POST")
      .map(([, init]) => JSON.parse(String((init as { body?: unknown })?.body)));
    expect(postBodies).toHaveLength(2);
    expect(postBodies[0]).toEqual(postBodies[1]);
  });

  it("创建接口失败时弹窗内如实报错、保留已填内容且不假装成功关闭或刷新列表", async () => {
    resetLibrary();
    const { fetchMock, created } = stubProjectFetch({ failCreate: true });
    const { m, store } = await mountRail(created);
    await screen.findByText("当前「待你看」筛选下暂无成果。");

    fireEvent.click(screen.getByTestId("outcomes-new-request"));
    const dialog = await screen.findByRole("dialog");
    const nameInput = await within(dialog).findByLabelText("成果名称");
    fireEvent.change(nameInput, { target: { value: "展会主视觉" } });
    fireEvent.change(within(dialog).getByLabelText("交付要求与验收约定"), { target: { value: "高清主视觉" } });
    const callsBefore = m.listOutcomes.mock.calls.length;

    fireEvent.click(within(dialog).getByRole("button", { name: "创建需求" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain("没有创建成果需求的权限");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect((within(dialog).getByLabelText("成果名称") as HTMLInputElement).value).toBe("展会主视觉");
    expect(fetchMock.mock.calls.some(([url, init]) => String(url) === "/superfish/api/n1/projects/p1/outcomes" && init?.method === "POST")).toBe(true);
    expect(store.getState().outcomes.filter).toBe("review");
    expect(m.listOutcomes.mock.calls.length).toBe(callsBefore);
    expect(screen.queryByLabelText("成果-out-new")).toBeNull();
  });

  it("项目信息读取失败显示角色为 alert 的错误与「重试」，重试成功后恢复表单", async () => {
    resetLibrary();
    const { fetchMock } = stubProjectFetch({ failProjectOnce: true });
    const { m } = await mountRail([]);
    await screen.findByText("当前「待你看」筛选下暂无成果。");
    fireEvent.click(screen.getByTestId("outcomes-new-request"));
    const dialog = await screen.findByRole("dialog");
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain("项目信息加载失败");
    expect(within(dialog).queryByLabelText("成果名称")).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: "重试" }));
    // 重试期间错误态 SfDialog 卸载为 loading 卡、随后挂载新的 CommissionDialog，必须用 screen 查询当前实时 DOM。
    await screen.findByLabelText("成果名称", undefined, { timeout: 5000 });
    const restoredDialog = screen.getByRole("dialog");
    expect(within(restoredDialog).getByLabelText("交付要求与验收约定")).toBeTruthy();
    const projectGets = fetchMock.mock.calls.filter(([url, init]) => String(url) === "/superfish/api/n1/projects/p1"
      && (init?.method ?? "GET") === "GET");
    expect(projectGets.length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("未关联项目时打开弹窗只提示先关联项目，不发起任何项目请求", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const initial = createInitialRailState();
    const state = {
      ...initial, sessionUid: "s1",
      context: { ...context, projectId: null, projectName: null },
      outcomes: { ...initial.outcomes, filter: "review" as const, items: [], loading: false, error: null },
    };
    const store = { loadOutcomes: vi.fn(async () => {}), setOutcomeFilter: vi.fn(async () => {}) } as unknown as SidebarRailStore;
    render(<OutcomesPane store={store} state={state} />);
    fireEvent.click(screen.getByTestId("outcomes-new-request"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("status").textContent).toContain("当前会话尚未关联项目");
    expect(within(dialog).queryByLabelText("成果名称")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store.setOutcomeFilter).not.toHaveBeenCalled();
  });
});
