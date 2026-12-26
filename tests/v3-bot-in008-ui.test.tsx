// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PartnerBotPage } from "../src/client/stage-n1/partner-bot/index.tsx";
import { MemoryBucketsSection } from "../src/client/stage-n1/partner-bot/memory-buckets.tsx";
import { BotFunctionsSection } from "../src/client/stage-n1/partner-bot/function-lifecycle.tsx";
import type { BotPageApiClient, N1BotDetail } from "../src/shared/stage-n1-contracts.ts";
import type {
  BotEnhancementsClient,
  N1BotFunctionCard,
  N1BotFunctionDraft,
  N1BotMemoryBuckets,
} from "../src/shared/n1-bot-overview-contract.ts";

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

describe("伙伴页 · 三类记忆分桶 UI", () => {
  it("renders three buckets by project, the honest personal-model note, and keeps the new text at least 15px", async () => {
    const client = enhancements();
    render(<PartnerBotPage client={botClient()} openSession={vi.fn()} enhancementsClient={client} />);
    await screen.findByText("云杉长期记忆");
    expect(screen.getByRole("heading", { name: /自身长期记忆/ })).toBeTruthy();
    expect(screen.getByRole("heading", { name: /参与项目的共享记忆/ })).toBeTruthy();
    expect(screen.getByRole("heading", { name: /在该项目中的个人记忆/ })).toBeTruthy();
    expect(screen.getAllByText("夏日特刊").length).toBeGreaterThan(0);
    expect(screen.getByText("云杉共享记忆")).toBeTruthy();
    expect(screen.getByText("当前记忆库尚未区分项目内个人记忆与全员共享记忆，项目内记忆统一归入上方共享记忆展示")).toBeTruthy();
    expect(screen.queryByText("云杉个人项目记忆")).toBeNull();
    const section = screen.getByRole("region", { name: "三类记忆" }) as HTMLElement;
    expect(section.style.fontSize).toBe("15px");
    expect(client.getBotMemoryBuckets).toHaveBeenCalledWith("ink");
    expect(screen.getAllByRole("region", { name: "三类记忆" })).toHaveLength(1);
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
    render(<BotFunctionsSection botId="ink" client={client} />);
    await screen.findByText("封面审校", { selector: "h4" });
    fireEvent.click(screen.getByRole("button", { name: "导入职能" }));
    const area = screen.getByLabelText("粘贴 SKILL.md 或 sffunction@1 JSON") as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: "---\nname: cover-check\n---\n# 封面检查" } });
    fireEvent.click(screen.getByRole("button", { name: "导入为草稿" }));
    await screen.findByText("已导入为未发布草稿，请核对验收口径与等级后人工确认发布");
    expect(screen.getByText("封面检查")).toBeTruthy();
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
  });

  it("mounts from the select dropdown and unmounts a card through the real client calls", async () => {
    const client = enhancements();
    render(<BotFunctionsSection botId="ink" client={client} />);
    await screen.findByText("封面审校", { selector: "h4" });
    const select = screen.getByLabelText("选择要挂载的职能") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "fn-cover" } });
    fireEvent.click(screen.getByRole("button", { name: "挂载职能到当前伙伴" }));
    await waitFor(() => expect(client.mountBotFunction).toHaveBeenCalledWith("ink", "fn-cover"));
    fireEvent.click(screen.getByRole("button", { name: "卸载职能 - 封面审校" }));
    await waitFor(() => expect(client.unmountBotFunction).toHaveBeenCalledWith("ink", "fn-cover"));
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
    await screen.findByText("云杉共享记忆");
    const sharedArticle = () => screen.getByText("云杉共享记忆").closest("article") as HTMLElement;
    const ownArticle = () => screen.getByText("云杉长期记忆").closest("article") as HTMLElement;
    expect(within(sharedArticle()).queryByRole("button", { name: "遗忘" })).toBeNull();
    fireEvent.click(within(ownArticle()).getByRole("button", { name: "遗忘" }));
    expect(screen.getByRole("group", { name: "确认遗忘" })).toBeTruthy();
    expect(screen.getByText(/这位伙伴将不再使用这条记忆/)).toBeTruthy();
    expect(screen.queryByText(/其他伙伴也无法再使用它/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("group", { name: "确认遗忘" })).toBeNull();
    expect(client.forgetBotMemory).not.toHaveBeenCalled();

    fireEvent.click(within(ownArticle()).getByRole("button", { name: "遗忘" }));
    fireEvent.click(screen.getByRole("button", { name: "确认遗忘" }));
    await waitFor(() => expect(client.forgetBotMemory).toHaveBeenCalledTimes(1));
    expect(client.forgetBotMemory).toHaveBeenCalledWith("ink", "ink-lt");
    await waitFor(() => expect(screen.queryByText("云杉长期记忆")).toBeNull());
    expect(screen.getByText("云杉共享记忆")).toBeTruthy();
    expect(ench.getBotMemoryBuckets).toHaveBeenCalledTimes(2);
  });
});

describe("G7 Codex review mutual-exclusion and human-gate recheck guards", () => {
  it("blocks confirming memory forget while profile save is still in flight and unlocks afterwards", async () => {
    let releaseSave!: () => void;
    const bc = botClient();
    bc.updateBotProfile.mockImplementation(() => new Promise(resolve => { releaseSave = () => resolve(structuredClone(detail("ink", "云杉"))); }));
    const ec = enhancements();
    const view = render(<PartnerBotPage client={bc} openSession={vi.fn()} enhancementsClient={ec} />);
    await screen.findByText("云杉长期记忆");
    const identity = view.container.querySelector(".n1b-identity") as HTMLElement;
    const editBtn = Array.from(identity.querySelectorAll("button")).find(b => /编辑|修改/.test(b.textContent || "")) as HTMLButtonElement;
    expect(editBtn).toBeTruthy();
    fireEvent.click(editBtn);
    fireEvent.click(within(identity).getByRole("button", { name: "保存" }));
    await within(identity).findByRole("button", { name: "保存中…" });

    const ltArticle = screen.getByText("云杉长期记忆").closest("article") as HTMLElement;
    const forgetBtn = within(ltArticle).getByRole("button", { name: "遗忘" }) as HTMLButtonElement;
    expect(forgetBtn.disabled).toBe(true);

    releaseSave();
    await within(identity).findByRole("button", { name: "编辑资料" });
    await waitFor(() => {
      const freshArt = screen.getByText("云杉长期记忆").closest("article") as HTMLElement;
      expect((within(freshArt).getByRole("button", { name: "遗忘" }) as HTMLButtonElement).disabled).toBe(false);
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
    render(<BotFunctionsSection botId="ink" client={client} />);
    await screen.findByText("封面审校", { selector: "h4" });
    fireEvent.click(screen.getByRole("button", { name: "导入职能" }));
    const area = screen.getByLabelText("粘贴 SKILL.md 或 sffunction@1 JSON") as HTMLTextAreaElement;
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
