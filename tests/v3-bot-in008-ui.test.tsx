// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PartnerBotPage } from "../src/client/stage-n1/partner-bot/index.tsx";
import { MemoryBucketsSection } from "../src/client/stage-n1/partner-bot/memory-buckets.tsx";
import { BotFunctionsSection } from "../src/client/stage-n1/partner-bot/function-lifecycle.tsx";
import { fetchSuperfish, type FunctionBriefDto, type FunctionDetailDto } from "../src/client/api.ts";
import type { BotPageApiClient, N1BotDetail } from "../src/shared/stage-n1-contracts.ts";
import type {
  BotEnhancementsClient,
  N1BotFunctionCard,
  N1BotFunctionDraft,
  N1BotMemoryBuckets,
} from "../src/shared/n1-bot-overview-contract.ts";

vi.mock("../src/client/api.ts", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../src/client/api.ts")>();
  return { ...mod, fetchSuperfish: vi.fn() };
});

afterEach(cleanup);

function detail(botId: string, name: string): N1BotDetail {
  return { botId, name, tagline: "文字编辑", bio: `${name}的简介`, avatarUrl: null, skills: [], longTermMemories: [], projectMemories: [], activeSessions: [] };
}

function botClient() {
  const bots = [detail("ink", "云杉"), detail("lens", "小岚")];
  const find = (id: string) => bots.find((bot) => bot.botId === id) ?? (() => { throw new Error("missing partner"); })();
  return {
    listBotSummaries: vi.fn(async () => bots.map((bot) => ({ botId: bot.botId, name: bot.name, tagline: bot.tagline, avatarUrl: bot.avatarUrl, skillCount: 0, memoryCount: 0 }))),
    getBotDetail: vi.fn(async (id: string) => structuredClone(find(id))),
    updateBotProfile: vi.fn(async (id: string) => structuredClone(find(id))),
    forgetBotMemory: vi.fn(async () => undefined),
  } satisfies BotPageApiClient;
}

function buckets(botId: string, label = "云杉"): N1BotMemoryBuckets {
  return {
    botId,
    longTerm: [{ entryId: `${botId}-lt`, title: `${label}长期记忆`, excerpt: "长期正文", kind: "preference", kindLabel: "偏好", updatedAt: "2026-12-01T00:00:00.000Z", pinned: false }],
    projectShared: [{
      projectId: "p1", projectName: "夏日特刊",
      items: [{ entryId: `${botId}-shared`, title: `${label}共享记忆`, excerpt: "共享正文", kind: "lesson", kindLabel: "教训", updatedAt: "2026-12-02T00:00:00.000Z", pinned: false }],
    }],
    projectPersonal: [{ projectId: "p1", projectName: "夏日特刊", items: [] }],
    personalMemoryModelSupported: false,
    personalMemoryModelNote: "当前记忆库尚未区分项目内个人记忆与全员共享记忆，项目内记忆统一归入上方共享记忆展示",
    truncated: false,
    countNote: "统计口径：listMemories(scopeKind='project') 去重后按活跃项目过滤。",
  };
}

function functionCard(overrides: Partial<N1BotFunctionCard> = {}): N1BotFunctionCard {
  return {
    functionId: "fn-cover", slug: "cover-review", name: "封面审校", summary: "检查封面可读性", level: "L2",
    status: "blocked", revision: 3, revisionStatus: "published", mounted: true,
    covers: ["封面"], doesNotCover: ["正文"], avoidText: "禁止越界（封面审校）：正文",
    acceptance: ["给出对比度检查结论"], evidenceRequired: true,
    steps: [{ ordinal: 1, title: "核对对比度", instruction: "检查对比度", acceptance: "给出对比度检查结论", evidenceRequired: true }],
    caseCounts: { golden: 2, negative: 1, calibration: 3, regression: 4 }, caseCount: 10,
    failureStreak: 3, circuitBroken: true, blockedReason: "连续失败 3 次自动熔断",
    executionCount: 5, successCount: 2, updatedAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

const draft: N1BotFunctionDraft = {
  functionId: "fn-draft", revisionId: "rev-1", name: "封面检查", slug: "cover-check", summary: "检查封面", level: "L2",
  status: "draft", revision: 3, revisionStatus: "draft", acceptance: ["给出对比度检查结论"],
  liveRevision: 2, liveRevisionId: "rev-2", functionStatus: "published",
};

function brief(overrides: Partial<FunctionBriefDto> = {}): FunctionBriefDto {
  return {
    functionId: "fn-cover", slug: "cover-review", name: "封面审校", summary: "检查封面可读性", level: "L2",
    status: "published", revision: 3, failureStreak: 0, stepCount: 1, caseCount: 10,
    mountedBotCount: 0, totalMountedEver: 0, unmountCount: 0, executionCount: 5, successCount: 2,
    updatedAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

function functionDetail(mounted: readonly string[] = []): FunctionDetailDto {
  return {
    functionId: "fn-cover", slug: "cover-review", name: "封面审校", summary: "检查封面可读性", level: "L2",
    status: "published", revision: 3, currentRevisionId: "rev-1", covers: ["封面"], doesNotCover: ["正文"],
    skillRef: null, originRoleKey: null, ownerBotId: null, failureStreak: 0, blockedReason: null,
    body: "# 封面审校\n\n检查对比度。", steps: [], cases: [],
    mountedBots: mounted.map((botId) => ({ botId, name: botId === "ink" ? "云杉" : botId, isFlagship: false })),
    revisions: [], updatedAt: "2026-12-20T00:00:00.000Z",
  };
}

/** 让职能库（直接走 fetchSuperfish）在 jsdom 里返回受控的真实形状数据；已挂载职能随真实写操作变化。 */
function mockFunctionsApi(options: { mountedFunctions?: readonly string[]; list?: readonly FunctionBriefDto[] } = {}) {
  const mountedFunctions: string[] = [...(options.mountedFunctions ?? [])];
  const calls = { list: 0, detail: 0 };
  const impl = vi.fn(async (path: string) => {
    const clean = path.split("?")[0];
    if (clean === "/functions") {
      calls.list += 1;
      return {
        ok: true as const,
        data: options.list ?? [
          brief({ mountedBotCount: mountedFunctions.includes("fn-cover") ? 1 : 0 }),
          brief({ functionId: "fn-draft", slug: "cover-check", name: "封面检查", status: "draft", revision: 3, mountedBotCount: 0 }),
        ],
        durationMs: 1, ts: "2026-12-27T00:00:00.000Z",
      };
    }
    if (clean === "/functions/fn-cover") {
      calls.detail += 1;
      // 详情里的 mountedBots 是伙伴 id 列表；本次只模拟「云杉 ink 挂载了 fn-cover」。
      return { ok: true as const, data: functionDetail(mountedFunctions.includes("fn-cover") ? ["ink"] : []), durationMs: 1, ts: "2026-12-27T00:00:00.000Z" };
    }
    return { ok: false as const, code: "NOT_FOUND", message: "找不到这条职能" };
  });
  vi.mocked(fetchSuperfish).mockImplementation(impl as unknown as typeof fetchSuperfish);
  return { impl, mountedFunctions, calls };
}

function enhancements() {
  const client: BotEnhancementsClient = {
    getBotMemoryBuckets: vi.fn(async (botId: string) => buckets(botId, botId === "ink" ? "云杉" : "小岚")),
    listBotFunctions: vi.fn(async (botId: string) => ({ botId, avoidText: "禁止越界（封面审校）：正文", functions: botId === "ink" ? [functionCard()] : [] })),
    listAvailableFunctions: vi.fn(async () => [{ functionId: "fn-cover", slug: "cover-review", name: "封面审校", summary: "检查封面可读性", level: "L2", status: "published" }]),
    mountBotFunction: vi.fn(async (botId: string, functionId: string) => ({ botId, functionId })),
    unmountBotFunction: vi.fn(async (botId: string, functionId: string) => ({ botId, functionId })),
    exportFunctionMarkdown: vi.fn(async (functionId: string) => ({ functionId, name: "封面审校", markdown: "# 封面审校 (cover-review)\n\n## 执行后回报（反馈闭环）\nsuperfish_record_function_outcome" })),
    importFunctionDraft: vi.fn(async () => draft),
    publishFunctionRevision: vi.fn(async () => ({ functionId: "fn-draft", name: "封面检查", level: "L2", status: "published", revision: 3, revisionId: "rev-1", revisionStatus: "published", acceptance: draft.acceptance, verified: true })),
  };
  return client;
}

beforeEach(() => {
  mockFunctionsApi();
});

/** 伙伴页真实点击链路：名录 → 伙伴资料 → 选了房间的那枚侧栏按钮。 */
async function openBotRoom(name: string, room: "已挂载职能" | "项目会话" | "记忆" | "伙伴资料") {
  await screen.findByText(name);
  fireEvent.click(screen.getByRole("button", { name: `${name} · 伙伴资料` }));
  await screen.findByText(`${name}的简介`);
  fireEvent.click(screen.getByRole("button", { name: room }));
}

/** 从页面顶部「职能库」页签进入纯职能库（与伙伴详情互斥），在库里点底部「导入职能」。 */
async function openFunctionImportFromBot(client: BotEnhancementsClient) {
  render(<PartnerBotPage client={botClient()} openSession={vi.fn()} enhancementsClient={client} />);
  await screen.findByText("云杉");
  fireEvent.click(screen.getByRole("button", { name: "职能库" }));
  fireEvent.click(await screen.findByRole("button", { name: "导入职能" }));
  const area = await screen.findByLabelText("粘贴 SKILL.md 或 sffunction@1 JSON") as HTMLTextAreaElement;
  return area;
}

describe("伙伴页 · 三类记忆分桶 UI", () => {
  it("renders three buckets by project, the honest personal-model note, and keeps the new text at least 15px", async () => {
    const client = enhancements();
    render(<PartnerBotPage client={botClient()} openSession={vi.fn()} enhancementsClient={client} />);
    await openBotRoom("云杉", "记忆");
    await screen.findByText("云杉长期记忆");
    const region = screen.getByRole("region", { name: "伙伴记忆" });
    expect(region.style.fontSize).toBe("15px");
    expect(within(region).getByRole("heading", { name: /自身长期记忆/ })).toBeTruthy();
    expect(within(region).getByRole("heading", { name: /参与项目的共享记忆/ })).toBeTruthy();
    expect(within(region).getByRole("heading", { name: /在该项目中的个人记忆/ })).toBeTruthy();
    expect(within(region).getAllByText("夏日特刊").length).toBeGreaterThan(0);
    expect(within(region).getByText("云杉共享记忆")).toBeTruthy();
    expect(within(region).getByText("当前记忆库尚未区分项目内个人记忆与全员共享记忆，项目内记忆统一归入上方共享记忆展示")).toBeTruthy();
    expect(screen.queryByText("云杉个人项目记忆")).toBeNull();
    expect(client.getBotMemoryBuckets).toHaveBeenCalledWith("ink");
    expect(screen.getAllByRole("region", { name: "伙伴记忆" })).toHaveLength(1);
    expect(screen.queryByRole("tablist", { name: "记忆范围" })).toBeNull();
    expect(screen.queryByText("它记得什么")).toBeNull();
    const longTermArticle = screen.getByText("云杉长期记忆").closest("article") as HTMLElement;
    expect(within(longTermArticle).getByRole("button", { name: "遗忘" })).toBeTruthy();
  });

  it("switching bot refetches and a late old response never overwrites the new bot", async () => {
    const client = enhancements();
    let releaseOld!: (value: N1BotMemoryBuckets) => void;
    client.getBotMemoryBuckets.mockImplementation((botId: string) => botId === "ink"
      ? new Promise<N1BotMemoryBuckets>((resolve) => { releaseOld = resolve; })
      : Promise.resolve(buckets(botId, "小岚")));
    const view = render(<MemoryBucketsSection botId="ink" client={client} />);
    await screen.findByText("正在读取三类记忆…");
    view.rerender(<MemoryBucketsSection botId="lens" client={client} />);
    await screen.findByText("小岚长期记忆");
    await act(async () => { releaseOld(buckets("ink", "云杉")); });
    expect(screen.getByText("小岚长期记忆")).toBeTruthy();
    expect(screen.queryByText("云杉长期记忆")).toBeNull();
    expect(client.getBotMemoryBuckets.mock.calls.map((call) => call[0])).toEqual(["ink", "lens"]);
  });

  it("shows an honest note when personal project memory is not modelled", async () => {
    const client = enhancements();
    client.getBotMemoryBuckets.mockResolvedValueOnce({ ...buckets("ink"), projectPersonal: [], personalMemoryModelSupported: false, personalMemoryModelNote: "当前记忆库尚未区分项目内个人记忆与全员共享记忆，项目内记忆统一归入上方共享记忆展示" });
    render(<MemoryBucketsSection botId="ink" client={client} />);
    await screen.findByText("当前记忆库尚未区分项目内个人记忆与全员共享记忆，项目内记忆统一归入上方共享记忆展示");
    expect(screen.queryByText("云杉个人项目记忆")).toBeNull();
  });

  it("shows a real retry on failure", async () => {
    const client = enhancements();
    client.getBotMemoryBuckets.mockRejectedValueOnce(new Error("network"));
    render(<MemoryBucketsSection botId="ink" client={client} />);
    await screen.findByText("三类记忆读取失败");
    fireEvent.click(screen.getByRole("button", { name: "重试读取三类记忆" }));
    await screen.findByText("云杉长期记忆");
    expect(client.getBotMemoryBuckets).toHaveBeenCalledTimes(2);
  });
});

describe("伙伴页 · 职能全生命周期 UI", () => {
  it("shows level status covers boundaries case counts and circuit alert, and exports SKILL.md", async () => {
    const client = enhancements();
    render(<BotFunctionsSection botId="ink" client={client} />);
    await screen.findByText("封面审校", { selector: "h4" });
    expect(screen.getByText("L2")).toBeTruthy();
    expect(screen.getByText("熔断受阻")).toBeTruthy();
    expect(screen.getByText("v3")).toBeTruthy();
    expect(screen.getByText(/擅长：封面/)).toBeTruthy();
    expect(screen.getByText(/不覆盖：正文/)).toBeTruthy();
    expect(screen.getByText(/金标 2 · 反例 1 · 校准 3 · 回归 4/)).toBeTruthy();
    expect(screen.getByText(/已熔断：连续失败 3 次/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "导出 SKILL.md - 封面审校" }));
    await screen.findByText(/执行后回报/);
    const pre = screen.getByText(/执行后回报/).closest("pre") as HTMLElement;
    expect(pre.style.fontSize).toBe("15px");
    expect(screen.getByRole("button", { name: "下载 .md 文件 - 封面审校" })).toBeTruthy();
    expect(client.exportFunctionMarkdown).toHaveBeenCalledWith("fn-cover");
  });

  it("imports as draft, gates publish on the checkbox, calls publish and shows failure text", async () => {
    const client = enhancements();
    const area = await openFunctionImportFromBot(client);
    fireEvent.change(area, { target: { value: "---\nname: cover-check\n---\n# 封面检查" } });
    fireEvent.click(screen.getByRole("button", { name: "导入为草稿" }));
    await screen.findByText("已导入为未发布草稿，请核对验收口径与等级后人工确认发布");
    expect(screen.getByText("封面检查", { selector: ".n1e-draft-title" })).toBeTruthy();
    expect(screen.getAllByText("给出对比度检查结论").length).toBeGreaterThan(0);
    expect(screen.getByText("当前生效：v2 · 本次新草稿：v3（未发布）")).toBeTruthy();
    const checkbox = screen.getByRole("checkbox", { name: /我已核对验收口径与等级，确认发布此版本/ });
    const confirm = screen.getByRole("button", { name: "确认发布" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(checkbox);
    expect(confirm.disabled).toBe(false);
    client.publishFunctionRevision.mockRejectedValueOnce(new Error("未通过发布检查：缺少用例回放结果"));
    fireEvent.click(confirm);
    await screen.findByText("未通过发布检查：缺少用例回放结果");
    expect(client.publishFunctionRevision).toHaveBeenCalledWith({ functionId: "fn-draft", revision: 3, confirmed: true });
    fireEvent.click(confirm);
    await waitFor(() => expect(client.publishFunctionRevision).toHaveBeenCalledTimes(2));
    await screen.findByText("已发布：封面检查");
    // 发布成功后弹窗内 1 步直达刚发布的职能详情（不关窗翻找）
    fireEvent.click(screen.getByRole("button", { name: "查看刚发布的职能" }));
    await screen.findByRole("heading", { name: "封面检查" });
  });

  it("mounts inline from the partner search picker without leaving the profile", async () => {
    const client = enhancements();
    const api = mockFunctionsApi({ mountedFunctions: [] });
    // 真实写操作在 resolve 前更新挂载列表，之后 fetchSuperfish 的 mountedBots 会动态反映它。
    client.mountBotFunction.mockImplementation(async (botId: string, functionId: string) => {
      if (!api.mountedFunctions.includes(functionId)) api.mountedFunctions.push(functionId);
      return { botId, functionId };
    });
    client.listBotFunctions.mockImplementation(async (botId: string) => ({
      botId, avoidText: "禁止越界（封面审校）：正文",
      functions: botId === "ink" && api.mountedFunctions.includes("fn-cover") ? [functionCard()] : [],
    }));
    const pageClient = botClient();
    render(<PartnerBotPage client={pageClient} openSession={vi.fn()} enhancementsClient={client} />);
    await openBotRoom("云杉", "已挂载职能");
    expect(client.listBotFunctions).toHaveBeenCalledTimes(1);
    // 仍停留在伙伴详情：没有跳到职能库，页面没有出现职能库的导入/新建入口。
    expect(screen.queryByRole("button", { name: "导入职能" })).toBeNull();
    expect(screen.queryByRole("button", { name: "新建职能" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "搜索职能挂载" }));
    await screen.findByTestId("bot-function-picker-option-fn-cover");
    fireEvent.change(screen.getByLabelText("搜索可挂载职能"), { target: { value: "封面" } });
    fireEvent.click(screen.getByTestId("bot-function-picker-option-fn-cover"));
    await waitFor(() => expect(client.mountBotFunction).toHaveBeenCalledTimes(1));
    expect(client.mountBotFunction).toHaveBeenCalledWith("ink", "fn-cover");
    // 选中即直接挂载（不再二次确认），下拉保持展开并立即标成「已挂载」。
    expect(screen.queryByRole("dialog", { name: "确认职能变更" })).toBeNull();
    const mounted = await screen.findByTestId("bot-function-picker-option-fn-cover") as HTMLButtonElement;
    await waitFor(() => expect(mounted.disabled).toBe(true));
    expect(mounted.textContent).toContain("已挂载");
    // 已挂载列表与伙伴详情都已刷新，新卡片出现在弹窗内
    await screen.findByText("封面审校", { selector: "h4" });
    expect(client.listBotFunctions.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(pageClient.getBotDetail.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole("dialog", { name: "云杉" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "导入职能" })).toBeNull();
    expect(api.mountedFunctions).toContain("fn-cover");
  });

  it("unmounts a card through the real client calls", async () => {
    const unmounting = enhancements();
    render(<BotFunctionsSection botId="ink" client={unmounting} />);
    await screen.findByText("封面审校", { selector: "h4" });
    fireEvent.click(screen.getByRole("button", { name: "卸载职能 - 封面审校" }));
    await waitFor(() => expect(unmounting.unmountBotFunction).toHaveBeenCalledWith("ink", "fn-cover"));
  });
});

describe("伙伴页 · 三类记忆区的遗忘确认", () => {
  it("自身记忆点遗忘 → 确认说明 → 取消不写库 → 再确认调用 forgetBotMemory 一次；项目共享记忆不渲染遗忘按钮", async () => {
    const client = botClient();
    let current = buckets("ink");
    const ench = enhancements();
    ench.getBotMemoryBuckets.mockImplementation(async () => current);
    client.forgetBotMemory.mockImplementation(async (_botId: string, memoryId: string) => {
      current = { ...current, longTerm: current.longTerm.filter(item => item.entryId !== memoryId) };
    });
    render(<PartnerBotPage client={client} openSession={vi.fn()} enhancementsClient={ench} />);
    await openBotRoom("云杉", "记忆");
    await screen.findByText("云杉共享记忆");
    const sharedArticle = () => screen.getByText("云杉共享记忆").closest("article") as HTMLElement;
    const ownArticle = () => screen.getByText("云杉长期记忆").closest("article") as HTMLElement;
    expect(within(sharedArticle()).queryByRole("button", { name: "遗忘" })).toBeNull();
    fireEvent.click(within(ownArticle()).getByRole("button", { name: "遗忘" }));
    expect(screen.getByRole("group", { name: "确认遗忘" })).toBeTruthy();
    expect(screen.getByText(/这位伙伴将不再使用这条记忆/)).toBeTruthy();
    expect(screen.queryByText(/其他伙伴也无法再使用它/)).toBeNull();
    fireEvent.click(within(screen.getByRole("group", { name: "确认遗忘" })).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("group", { name: "确认遗忘" })).toBeNull();
    expect(client.forgetBotMemory).not.toHaveBeenCalled();

    fireEvent.click(within(ownArticle()).getByRole("button", { name: "遗忘" }));
    fireEvent.click(screen.getByRole("button", { name: "确认遗忘" }));
    await waitFor(() => expect(client.forgetBotMemory).toHaveBeenCalledTimes(1));
    expect(client.forgetBotMemory).toHaveBeenCalledWith("ink", "ink-lt");
    await waitFor(() => expect(screen.queryByText("云杉长期记忆")).toBeNull());
    expect(screen.getByText("云杉共享记忆")).toBeTruthy();
    await waitFor(() => expect(ench.getBotMemoryBuckets).toHaveBeenCalledTimes(2));
  });
});

describe("G7 Codex review mutual-exclusion and human-gate recheck guards", () => {
  it("blocks confirming memory forget while profile save is still in flight and unlocks afterwards", async () => {
    let releaseSave!: () => void;
    const bc = botClient();
    bc.updateBotProfile.mockImplementation(() => new Promise(resolve => { releaseSave = () => resolve(structuredClone(detail("ink", "云杉"))); }));
    const ec = enhancements();
    render(<PartnerBotPage client={bc} openSession={vi.fn()} enhancementsClient={ec} />);
    await openBotRoom("云杉", "伙伴资料");
    await screen.findByText("云杉长期记忆");
    const identity = screen.getByRole("region", { name: "它是谁" });
    fireEvent.click(within(identity).getByRole("button", { name: /编辑资料/ }));
    fireEvent.click(within(identity).getByRole("button", { name: "保存" }));
    await within(identity).findByRole("button", { name: "保存中…" });

    const ltArticle = screen.getByText("云杉长期记忆").closest("article") as HTMLElement;
    const forgetBtn = ltArticle.querySelector("button") as HTMLButtonElement;
    expect(forgetBtn.textContent).toBe("遗忘");
    expect(forgetBtn.disabled).toBe(true);

    releaseSave();
    await within(identity).findByRole("button", { name: /编辑资料/ });
    await waitFor(() => {
      const freshArt = screen.getByText("云杉长期记忆").closest("article") as HTMLElement;
      const freshForget = freshArt.querySelector("button") as HTMLButtonElement;
      expect(freshForget.textContent).toBe("遗忘");
      expect(freshForget.disabled).toBe(false);
    });
    expect(bc.forgetBotMemory).not.toHaveBeenCalled();
  });

  it("also refuses forget when externalBusy is set directly on MemoryBucketsSection", async () => {
    const ec = enhancements();
    const onForget = vi.fn(async () => true);
    render(<MemoryBucketsSection botId="ink" client={ec} externalBusy={true} onForgetMemory={onForget} />);
    await screen.findByText("云杉长期记忆");
    const ltArticle = screen.getByText("云杉长期记忆").closest("article") as HTMLElement;
    const forgetBtn = within(ltArticle).getByRole("button", { name: "遗忘" }) as HTMLButtonElement;
    expect(forgetBtn.disabled).toBe(true);
    fireEvent.click(forgetBtn);
    expect(screen.queryByRole("group", { name: "确认遗忘" })).toBeNull();
    expect(onForget).not.toHaveBeenCalled();
  });

  it("clears previous publish checkbox confirmation when importing a replacement draft with the same key", async () => {
    const client = enhancements();
    const area = await openFunctionImportFromBot(client);
    fireEvent.change(area, { target: { value: "第一版草稿内容" } });
    fireEvent.click(screen.getByRole("button", { name: "导入为草稿" }));
    const checkbox = await screen.findByRole("checkbox", { name: /我已核对验收口径与等级，确认发布此版本/ }) as HTMLInputElement;
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    const confirm = screen.getByRole("button", { name: "确认发布" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);

    fireEvent.change(area, { target: { value: "同键替换的新草稿内容，未经重新核对不应保留勾选" } });
    fireEvent.click(screen.getByRole("button", { name: "导入为草稿" }));
    await waitFor(() => expect((screen.getByRole("checkbox", { name: /我已核对验收口径与等级，确认发布此版本/ }) as HTMLInputElement).checked).toBe(false));
    expect((screen.getByRole("button", { name: "确认发布" }) as HTMLButtonElement).disabled).toBe(true);
  });
});


describe("G7 BE truncation note UI", () => {
  it("shows longTermTruncated note only when own long-term bucket reports truncation", async () => {
    const ench = enhancements();
    ench.getBotMemoryBuckets.mockResolvedValue({ ...buckets("ink"), longTermTruncated: true });
    const { unmount } = render(<MemoryBucketsSection botId="ink" client={ench} />);
    expect(await screen.findByText(/自身长期记忆已达到单次读取上限/)).toBeTruthy();
    unmount();
    ench.getBotMemoryBuckets.mockResolvedValue({ ...buckets("ink"), longTermTruncated: false });
    render(<MemoryBucketsSection botId="ink" client={ench} />);
    await screen.findByText("云杉长期记忆");
    expect(screen.queryByText(/自身长期记忆已达到单次读取上限/)).toBeNull();
  });
});
