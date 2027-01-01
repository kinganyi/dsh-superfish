// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FunctionLibrary } from "../src/client/stage-n1/partner-bot/FunctionLibrary.tsx";
import { BotFunctionsSection } from "../src/client/stage-n1/partner-bot/function-lifecycle.tsx";
import { PartnerBotPage } from "../src/client/stage-n1/partner-bot/index.tsx";
import { fetchSuperfish, type FunctionBriefDto, type FunctionDetailDto } from "../src/client/api.ts";
import type { BotPageApiClient, N1BotDetail, N1BotSummary } from "../src/shared/stage-n1-contracts.ts";
import type {
  BotEnhancementsClient,
  N1BotFunctionCard,
} from "../src/shared/n1-bot-overview-contract.ts";

vi.mock("../src/client/api.ts", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../src/client/api.ts")>();
  return { ...mod, fetchSuperfish: vi.fn() };
});

afterEach(cleanup);
beforeEach(() => { vi.mocked(fetchSuperfish).mockReset(); });

function fnBrief(overrides: Partial<FunctionBriefDto> = {}): FunctionBriefDto {
  return {
    functionId: "fn-edit", slug: "daily-standup", name: "每日站立会", summary: "整理站会记录", level: "L2",
    status: "published", revision: 1, failureStreak: 0, stepCount: 1, caseCount: 2,
    mountedBotCount: 0, totalMountedEver: 0, unmountCount: 0, executionCount: 0, successCount: 0,
    updatedAt: "2026-12-28T00:00:00.000Z",
    ...overrides,
  };
}

const CANDIDATES: readonly FunctionBriefDto[] = [
  fnBrief({ functionId: "fn-cover", slug: "cover-review", name: "封面审校", summary: "检查封面可读性" }),
  fnBrief({ functionId: "fn-edit", slug: "daily-standup", name: "每日站立会", summary: "整理站会记录" }),
  fnBrief({ functionId: "fn-digest", slug: "weekly-digest", name: "Weekly Digest", summary: "汇总每周进展与风险" }),
  fnBrief({ functionId: "fn-draft", slug: "draft-skill", name: "草稿职能", summary: "尚未发布", status: "draft" }),
];

function functionCard(overrides: Partial<N1BotFunctionCard> = {}): N1BotFunctionCard {
  return {
    functionId: "fn-cover", slug: "cover-review", name: "封面审校", summary: "检查封面可读性", level: "L2",
    status: "published", revision: 3, revisionStatus: "published", mounted: true,
    covers: ["封面"], doesNotCover: ["正文"], avoidText: "", acceptance: ["给出对比度检查结论"], evidenceRequired: true,
    steps: [], caseCounts: { golden: 1, negative: 0, calibration: 0, regression: 0 }, caseCount: 1,
    failureStreak: 0, circuitBroken: false, blockedReason: null, executionCount: 2, successCount: 1,
    updatedAt: "2026-12-28T00:00:00.000Z",
    ...overrides,
  };
}

function makeEnhancements(cards: N1BotFunctionCard[] = []) {
  const client: BotEnhancementsClient = {
    getBotMemoryBuckets: vi.fn(async (botId: string) => ({
      botId, longTerm: [], projectShared: [], projectPersonal: [],
      personalMemoryModelSupported: false, personalMemoryModelNote: "", truncated: false, countNote: "",
    })),
    listBotFunctions: vi.fn(async (botId: string) => ({ botId, avoidText: "", functions: [...cards] })),
    listAvailableFunctions: vi.fn(async () => []),
    mountBotFunction: vi.fn(async (botId: string, functionId: string) => ({ botId, functionId })),
    unmountBotFunction: vi.fn(async (botId: string, functionId: string) => ({ botId, functionId })),
    exportFunctionMarkdown: vi.fn(async (functionId: string) => ({ functionId, name: "", markdown: "" })),
    importFunctionDraft: vi.fn(async () => { throw new Error("not used"); }),
    publishFunctionRevision: vi.fn(async () => { throw new Error("not used"); }),
  };
  return { client, cards };
}

function mockFunctionList(items: readonly FunctionBriefDto[] = CANDIDATES) {
  vi.mocked(fetchSuperfish).mockImplementation((async (path: string) => {
    if (path !== "/functions") throw new Error(`unexpected path ${path}`);
    return { ok: true as const, data: items, durationMs: 1, ts: "2026-12-28T00:00:00.000Z" };
  }) as unknown as typeof fetchSuperfish);
}

const BOT_SUMMARY: N1BotSummary = { botId: "ink", name: "云杉", tagline: "文字编辑", avatarUrl: null, skillCount: 0, memoryCount: 0 };

function fnDetail(overrides: Partial<FunctionDetailDto> = {}): FunctionDetailDto {
  return {
    functionId: "fn-cover", slug: "cover-review", name: "封面审校", summary: "检查封面可读性", level: "L2",
    status: "published", revision: 3, currentRevisionId: "rev-1", covers: ["封面"], doesNotCover: ["正文"],
    skillRef: null, originRoleKey: null, ownerBotId: null, failureStreak: 0, blockedReason: null,
    body: "# 封面审校\n\n检查对比度。", steps: [], cases: [], mountedBots: [],
    revisions: [], updatedAt: "2026-12-28T00:00:00.000Z",
    ...overrides,
  };
}

describe("R-31 伙伴详情内联职能搜索下拉", () => {
  it("有已挂载职能时仍渲染搜索下拉，选择后直接挂载且从不调用 choose", async () => {
    mockFunctionList();
    const { client, cards } = makeEnhancements([functionCard()]);
    client.mountBotFunction.mockImplementation(async (botId: string, functionId: string) => {
      if (!cards.some((card) => card.functionId === functionId)) {
        cards.push(functionCard({ functionId, slug: "daily-standup", name: "每日站立会", summary: "整理站会记录" }));
      }
      return { botId, functionId };
    });
    const choose = vi.fn();
    const onChanged = vi.fn();
    render(<BotFunctionsSection botId="ink" client={client} choose={choose} onChanged={onChanged} />);
    await screen.findByText("封面审校", { selector: "h4" });
    expect(screen.queryByRole("button", { name: "去职能库选择" })).toBeNull();
    const trigger = screen.getByRole("button", { name: "搜索职能挂载" });
    expect(trigger.closest(".fn-collection")).toBeTruthy();
    fireEvent.click(trigger);
    await screen.findByTestId("bot-function-picker-option-fn-edit");
    expect(screen.queryByRole("button", { name: "去职能库选择" })).toBeNull();
    fireEvent.click(screen.getByTestId("bot-function-picker-option-fn-edit"));
    await waitFor(() => expect(client.mountBotFunction).toHaveBeenCalledWith("ink", "fn-edit"));
    expect(choose).not.toHaveBeenCalled();
    // 没有跳到职能库：详情弹窗里不会出现职能库的导入/新建入口。
    expect(screen.queryByRole("button", { name: "导入职能" })).toBeNull();
    expect(screen.queryByRole("button", { name: "新建职能" })).toBeNull();
  });

  it("无已挂载职能时仍渲染搜索下拉，空态提示改为就地挂载且不再出现去职能库选择", async () => {
    mockFunctionList();
    const { client } = makeEnhancements([]);
    const choose = vi.fn();
    render(<BotFunctionsSection botId="ink" client={client} choose={choose} />);
    await screen.findByText("还没有挂载职能");
    expect(screen.getByRole("button", { name: "搜索职能挂载" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "去职能库选择" })).toBeNull();
    expect(screen.getByText(/搜索并选择一项职能，直接挂载给这位伙伴/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "搜索职能挂载" }));
    await screen.findByLabelText("搜索可挂载职能");
    expect(choose).not.toHaveBeenCalled();
  });

  it("展开后从 GET /functions 拉取候选，支持名称或用途或标识过滤，显示已挂载与未发布状态，挂载成功后刷新", async () => {
    mockFunctionList();
    const { client, cards } = makeEnhancements([functionCard()]);
    client.mountBotFunction.mockImplementation(async (botId: string, functionId: string) => {
      if (!cards.some((card) => card.functionId === functionId)) {
        cards.push(functionCard({ functionId, slug: "daily-standup", name: "每日站立会", summary: "整理站会记录" }));
      }
      return { botId, functionId };
    });
    const onChanged = vi.fn();
    render(<BotFunctionsSection botId="ink" client={client} onChanged={onChanged} />);
    await screen.findByText("封面审校", { selector: "h4" });
    const listCallsBefore = client.listBotFunctions.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "搜索职能挂载" }));
    const search = await screen.findByLabelText("搜索可挂载职能") as HTMLInputElement;
    expect(fetchSuperfish).toHaveBeenCalledWith("/functions");
    await screen.findByTestId("bot-function-picker-option-fn-edit");
    expect(document.activeElement).toBe(search);

    const mountedOption = screen.getByTestId("bot-function-picker-option-fn-cover") as HTMLButtonElement;
    expect(mountedOption.disabled).toBe(true);
    expect(mountedOption.textContent).toContain("已挂载");
    const draftOption = screen.getByTestId("bot-function-picker-option-fn-draft") as HTMLButtonElement;
    expect(draftOption.disabled).toBe(true);
    expect(draftOption.textContent).toContain("草稿");

    // 名称子串
    fireEvent.change(search, { target: { value: "站立" } });
    expect(screen.getByTestId("bot-function-picker-option-fn-edit")).toBeTruthy();
    expect(screen.queryByTestId("bot-function-picker-option-fn-digest")).toBeNull();
    // 用途子串（中文）
    fireEvent.change(search, { target: { value: "风险" } });
    expect(screen.getByTestId("bot-function-picker-option-fn-digest")).toBeTruthy();
    expect(screen.queryByTestId("bot-function-picker-option-fn-edit")).toBeNull();
    // 名称或标识大小写不敏感
    fireEvent.change(search, { target: { value: "WEEKLY" } });
    expect(screen.getByTestId("bot-function-picker-option-fn-digest")).toBeTruthy();
    // 无匹配
    fireEvent.change(search, { target: { value: "不存在的词" } });
    await screen.findByText("没有找到匹配的职能");
    expect(screen.queryByTestId("bot-function-picker-option-fn-edit")).toBeNull();

    // 清空后点可挂载项：直接挂载，成功后保持展开、清空搜索词、刷新并标成已挂载。
    fireEvent.change(search, { target: { value: "" } });
    const editOption = screen.getByTestId("bot-function-picker-option-fn-edit") as HTMLButtonElement;
    expect(editOption.disabled).toBe(false);
    fireEvent.click(editOption);
    await waitFor(() => expect(client.mountBotFunction).toHaveBeenCalledWith("ink", "fn-edit"));
    await waitFor(() => expect(client.mountBotFunction).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(client.listBotFunctions.mock.calls.length).toBeGreaterThan(listCallsBefore));
    const mountedEdit = await screen.findByTestId("bot-function-picker-option-fn-edit") as HTMLButtonElement;
    await waitFor(() => expect(mountedEdit.disabled).toBe(true));
    expect(mountedEdit.textContent).toContain("已挂载");
    expect((screen.getByLabelText("搜索可挂载职能") as HTMLInputElement).value).toBe("");
    expect(screen.getByText("挂载成功")).toBeTruthy();
  });

  it("挂载接口 reject 时在面板内显示 role=alert 错误且保持展开、不标为已挂载", async () => {
    mockFunctionList();
    const { client } = makeEnhancements([functionCard()]);
    client.mountBotFunction.mockRejectedValueOnce(new Error("挂载被拒绝：当前状态不可挂载"));
    const onChanged = vi.fn();
    render(<BotFunctionsSection botId="ink" client={client} onChanged={onChanged} />);
    await screen.findByText("封面审校", { selector: "h4" });
    fireEvent.click(screen.getByRole("button", { name: "搜索职能挂载" }));
    const option = await screen.findByTestId("bot-function-picker-option-fn-edit") as HTMLButtonElement;
    fireEvent.click(option);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("挂载被拒绝：当前状态不可挂载");
    expect(screen.getByLabelText("搜索可挂载职能")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "确认职能变更" })).toBeNull();
    expect(option.textContent).toContain("挂载");
    expect(option.textContent).not.toContain("已挂载");
    expect(option.disabled).toBe(false);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("候选列表读取失败时在下拉内显示 role=alert 与重试，重试成功后出现候选", async () => {
    let attempt = 0;
    vi.mocked(fetchSuperfish).mockImplementation((async (path: string) => {
      if (path !== "/functions") throw new Error(`unexpected path ${path}`);
      attempt += 1;
      if (attempt === 1) return { ok: false as const, code: "HTTP_ERROR", message: "读取职能列表失败（HTTP 500）" };
      return { ok: true as const, data: CANDIDATES, durationMs: 1, ts: "2026-12-28T00:00:00.000Z" };
    }) as unknown as typeof fetchSuperfish);
    const { client } = makeEnhancements([]);
    render(<BotFunctionsSection botId="ink" client={client} />);
    await screen.findByText("还没有挂载职能");
    fireEvent.click(screen.getByRole("button", { name: "搜索职能挂载" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("读取职能列表失败（HTTP 500）");
    fireEvent.click(within(alert).getByRole("button", { name: "重试" }));
    await screen.findByTestId("bot-function-picker-option-fn-edit");
    expect(attempt).toBe(2);
  });

  it("按下 Escape 只收起搜索下拉并拦截冒泡，不触发外层关闭；点击面板外也收起", async () => {
    mockFunctionList();
    const { client } = makeEnhancements([]);
    const parentKeyDown = vi.fn();
    render(<div onKeyDown={parentKeyDown}><BotFunctionsSection botId="ink" client={client} /></div>);
    await screen.findByText("还没有挂载职能");
    fireEvent.click(screen.getByRole("button", { name: "搜索职能挂载" }));
    const search = await screen.findByLabelText("搜索可挂载职能") as HTMLInputElement;
    await screen.findByTestId("bot-function-picker-option-fn-edit");
    expect(search.closest("[data-sf-local-escape]")).toBeTruthy();
    expect(search.closest("[data-sf-portal-root]")).toBeNull();
    search.focus();
    fireEvent.keyDown(search, { key: "Escape" });
    expect(screen.queryByLabelText("搜索可挂载职能")).toBeNull();
    expect(parentKeyDown).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "搜索职能挂载" })).toBeTruthy();

    // 重新展开后点击面板外收起
    fireEvent.click(screen.getByRole("button", { name: "搜索职能挂载" }));
    await screen.findByLabelText("搜索可挂载职能");
    await screen.findByTestId("bot-function-picker-option-fn-edit");
    fireEvent.mouseDown(document.body);
    expect(screen.queryByLabelText("搜索可挂载职能")).toBeNull();
    expect(parentKeyDown).not.toHaveBeenCalled();
  });

  it("切换 botId 时重置下拉状态并忽略旧请求的晚到响应", async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    vi.mocked(fetchSuperfish).mockImplementation(((path: string) => {
      // R-42: SfLoading 挂载会静默请求 /loading-tips，不混入候选会话的挂起计数。
      if (String(path).includes("/loading-tips")) return Promise.resolve({ ok: false, code: "NOT_FOUND", message: "not found", durationMs: 0, ts: "" });
      return new Promise((resolve) => { resolvers.push(resolve); });
    }) as unknown as typeof fetchSuperfish);
    const { client } = makeEnhancements([]);
    const view = render(<BotFunctionsSection botId="ink" client={client} />);
    await screen.findByText("还没有挂载职能");
    fireEvent.click(screen.getByRole("button", { name: "搜索职能挂载" }));
    fireEvent.change(await screen.findByLabelText("搜索可挂载职能"), { target: { value: "站立" } });
    expect(resolvers).toHaveLength(1);

    view.rerender(<BotFunctionsSection botId="lens" client={client} />);
    await screen.findByText("还没有挂载职能");
    expect(screen.queryByLabelText("搜索可挂载职能")).toBeNull();
    await act(async () => { resolvers[0]!({ ok: true, data: CANDIDATES, durationMs: 1, ts: "t" }); });
    await waitFor(() => expect(client.listBotFunctions).toHaveBeenCalledWith("lens"));
    expect(screen.queryByLabelText("搜索可挂载职能")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "搜索职能挂载" }));
    const freshSearch = await screen.findByLabelText("搜索可挂载职能") as HTMLInputElement;
    expect(freshSearch.value).toBe("");
    expect(screen.queryByTestId("bot-function-picker-option-fn-edit")).toBeNull();
    expect(resolvers).toHaveLength(2);
    await act(async () => { resolvers[1]!({ ok: true, data: [fnBrief()], durationMs: 1, ts: "t" }); });
    await screen.findByTestId("bot-function-picker-option-fn-edit");
  });

  it("显式传入外部技能回退块且已有已挂载职能时，搜索下拉仍可见并可继续挂载", async () => {
    mockFunctionList();
    const { client, cards } = makeEnhancements([functionCard()]);
    client.mountBotFunction.mockImplementation(async (botId: string, functionId: string) => {
      if (!cards.some((card) => card.functionId === functionId)) {
        cards.push(functionCard({ functionId, slug: "daily-standup", name: "每日站立会", summary: "整理站会记录" }));
      }
      return { botId, functionId };
    });
    render(<BotFunctionsSection botId="ink" client={client} readOnlySkills={<div data-testid="external-skills-fallback">外部技能块</div>} />);
    await screen.findByText("封面审校", { selector: "h4" });
    expect(screen.getByTestId("bot-function-search-picker")).toBeTruthy();
    expect(screen.queryByTestId("external-skills-fallback")).toBeNull();
    expect(screen.queryByRole("button", { name: "去职能库选择" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "搜索职能挂载" }));
    await screen.findByTestId("bot-function-picker-option-fn-edit");
    fireEvent.click(screen.getByTestId("bot-function-picker-option-fn-edit"));
    await waitFor(() => expect(client.mountBotFunction).toHaveBeenCalledWith("ink", "fn-edit"));
    expect(screen.getByTestId("bot-function-search-picker")).toBeTruthy();
  });

  it("显式传入外部技能回退块且无已挂载职能时，回退块与搜索下拉同时渲染且可挂载", async () => {
    mockFunctionList();
    const { client, cards } = makeEnhancements([]);
    client.mountBotFunction.mockImplementation(async (botId: string, functionId: string) => {
      if (!cards.some((card) => card.functionId === functionId)) {
        cards.push(functionCard({ functionId, slug: "daily-standup", name: "每日站立会", summary: "整理站会记录" }));
      }
      return { botId, functionId };
    });
    render(<BotFunctionsSection botId="ink" client={client} readOnlySkills={<div data-testid="external-skills-fallback">外部技能块</div>} />);
    await screen.findByTestId("external-skills-fallback");
    expect(screen.getByText("外部技能块")).toBeTruthy();
    expect(screen.getByTestId("bot-function-search-picker")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "去职能库选择" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "搜索职能挂载" }));
    await screen.findByTestId("bot-function-picker-option-fn-edit");
    fireEvent.click(screen.getByTestId("bot-function-picker-option-fn-edit"));
    await waitFor(() => expect(client.mountBotFunction).toHaveBeenCalledWith("ink", "fn-edit"));
    await screen.findByText("每日站立会", { selector: "h4" });
    expect(screen.getByTestId("bot-function-search-picker")).toBeTruthy();
  });

  it("首次挂载后 readOnlySkills 从 null 变为非空且列表新增挂载项时，搜索下拉不消失", async () => {
    mockFunctionList();
    const { client, cards } = makeEnhancements([]);
    client.mountBotFunction.mockImplementation(async (botId: string, functionId: string) => {
      if (!cards.some((card) => card.functionId === functionId)) {
        cards.push(functionCard({ functionId, slug: "daily-standup", name: "每日站立会", summary: "整理站会记录" }));
      }
      return { botId, functionId };
    });
    const view = render(<BotFunctionsSection botId="ink" client={client} readOnlySkills={null} />);
    await screen.findByText("还没有挂载职能");
    fireEvent.click(screen.getByRole("button", { name: "搜索职能挂载" }));
    fireEvent.click(await screen.findByTestId("bot-function-picker-option-fn-edit"));
    await waitFor(() => expect(client.mountBotFunction).toHaveBeenCalledWith("ink", "fn-edit"));
    await screen.findByText("每日站立会", { selector: "h4" });
    expect(screen.getByTestId("bot-function-search-picker")).toBeTruthy();

    // 模拟真实父组件详情刷新后因 bot.skills.length > 0 把 readOnlySkills 变为非空 ReactNode
    view.rerender(<BotFunctionsSection botId="ink" client={client} readOnlySkills={<div data-testid="external-skills-fallback">外部技能块</div>} />);
    expect(screen.getByTestId("bot-function-search-picker")).toBeTruthy();
    expect(screen.queryByTestId("external-skills-fallback")).toBeNull();
    await screen.findByText("每日站立会", { selector: "h4" });
    // 收起后重新展开仍正常，已挂载项正确禁用
    if (screen.queryByLabelText("搜索可挂载职能")) fireEvent.click(screen.getByRole("button", { name: "搜索职能挂载" }));
    expect(screen.queryByLabelText("搜索可挂载职能")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "搜索职能挂载" }));
    const mountedOption = await screen.findByTestId("bot-function-picker-option-fn-edit") as HTMLButtonElement;
    expect(mountedOption.disabled).toBe(true);
    expect(mountedOption.textContent).toContain("已挂载");
    await screen.findByTestId("bot-function-picker-option-fn-cover");
  });

  it("真实 PartnerBotPage 在 bot.skills 非空时仍渲染搜索下拉并可挂载增强职能", async () => {
    mockFunctionList();
    const detail: N1BotDetail = {
      botId: "ink", name: "云杉", tagline: "文字编辑", bio: "整理访谈，核对引文。", avatarUrl: null,
      skills: [{ skillId: "edit", title: "采访整理", version: "v2.1.4", enabled: true, summary: "保留原话中的语气。" }],
      longTermMemories: [], projectMemories: [], activeSessions: [],
    };
    const pageClient: BotPageApiClient = {
      listBotSummaries: vi.fn(async () => [{ botId: "ink", name: "云杉", tagline: "文字编辑", avatarUrl: null, skillCount: 1, memoryCount: 0 }]),
      getBotDetail: vi.fn(async () => structuredClone(detail)),
      updateBotProfile: vi.fn(async () => structuredClone(detail)),
      forgetBotMemory: vi.fn(async () => undefined),
    };
    const { client, cards } = makeEnhancements([]);
    client.mountBotFunction.mockImplementation(async (botId: string, functionId: string) => {
      if (!cards.some((card) => card.functionId === functionId)) {
        cards.push(functionCard({ functionId, slug: "daily-standup", name: "每日站立会", summary: "整理站会记录" }));
      }
      return { botId, functionId };
    });
    render(<PartnerBotPage client={pageClient} openSession={vi.fn()} enhancementsClient={client} />);
    await screen.findByText("云杉");
    fireEvent.click(screen.getByRole("button", { name: "云杉 · 伙伴资料" }));
    await screen.findByText("整理访谈，核对引文。");
    fireEvent.click(screen.getByRole("button", { name: "已挂载职能" }));
    // 真实父组件在 bot.skills.length > 0 时把 <Skills/> 作为 readOnlySkills 传入；外部技能区与搜索下拉必须同时可见
    expect(await screen.findByText("采访整理")).toBeTruthy();
    const trigger = await screen.findByTestId("bot-function-search-picker");
    expect(trigger.getAttribute("aria-label")).toBe("搜索职能挂载");
    fireEvent.click(trigger);
    await screen.findByTestId("bot-function-picker-option-fn-edit");
    fireEvent.click(screen.getByTestId("bot-function-picker-option-fn-edit"));
    await waitFor(() => expect(client.mountBotFunction).toHaveBeenCalledWith("ink", "fn-edit"));
    // 挂载后详情刷新（skills 仍非空）且新卡片出现，搜索下拉不消失
    await screen.findByText("每日站立会", { selector: "h4" });
    expect(screen.getByTestId("bot-function-search-picker")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "去职能库选择" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "云杉" })).toBeTruthy();
  });
});

describe("R-31 职能库去掉跨页选人横幅", () => {
  it("即使传入 recipient 也不渲染 fn-target 或挂载此职能/完成并返回/取消选择，同时保留挂载到伙伴页签与 fn.mount 能力标记", async () => {
    vi.mocked(fetchSuperfish).mockImplementation((async (path: string) => {
      if (path === "/functions") {
        return {
          ok: true as const,
          data: [fnBrief({ functionId: "fn-cover", slug: "cover-review", name: "封面审校", summary: "检查封面可读性" })],
          durationMs: 1, ts: "2026-12-28T00:00:00.000Z",
        };
      }
      if (path === "/functions/fn-cover") return { ok: true as const, data: fnDetail(), durationMs: 1, ts: "2026-12-28T00:00:00.000Z" };
      throw new Error(`unexpected path ${path}`);
    }) as unknown as typeof fetchSuperfish);
    const onReturnToBot = vi.fn();
    const clearRecipient = vi.fn();
    const { container } = render(<FunctionLibrary client={makeEnhancements().client} members={[BOT_SUMMARY]} recipient={BOT_SUMMARY}
      clearRecipient={clearRecipient} onReturnToBot={onReturnToBot} inspect={vi.fn()} changed={vi.fn()} />);
    await screen.findByRole("heading", { name: "封面审校" });
    // 等详情正文读完，确保「挂载到伙伴」页签里的正常挂载按钮已挂载到 DOM。
    await screen.findByText(/执行 0 次，其中成功 0 次/);
    expect(container.querySelector(".fn-target")).toBeNull();
    expect(screen.queryByRole("button", { name: "挂载此职能" })).toBeNull();
    expect(screen.queryByRole("button", { name: /完成并返回/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "取消选择" })).toBeNull();
    expect(screen.queryByText(/为 .* 选择职能/)).toBeNull();
    // 正常「挂载到伙伴」页签里的 fn.mount 能力标记原样保留且只有一处（横幅里那份已删除）。
    expect(container.querySelectorAll('[data-sf-cap="fn.mount"]').length).toBe(1);
    const labels = screen.getAllByRole("button").map((button) => button.textContent ?? "");
    for (const tab of ["用法", "步骤", "用例", "修订", "挂载到伙伴"]) {
      expect(labels.some((text) => text.trim() === tab)).toBe(true);
    }
    fireEvent.click(screen.getByRole("button", { name: "挂载到伙伴" }));
    const mount = await screen.findByRole("button", { name: "挂载" });
    expect(mount.getAttribute("data-sf-cap")).toBe("fn.mount");
    expect(screen.getByRole("button", { name: "云杉 ↗" })).toBeTruthy();
    expect(onReturnToBot).not.toHaveBeenCalled();
    expect(clearRecipient).not.toHaveBeenCalled();
  });
});
