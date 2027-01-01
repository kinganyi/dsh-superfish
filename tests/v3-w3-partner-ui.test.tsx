// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { W3MemoryBucketsView } from "../src/client/stage-n1/partner-bot/w3-memory-buckets.tsx";
import { PartnerBotPage } from "../src/client/stage-n1/partner-bot/index.tsx";
import { createW3PartnerClient, type W3PartnerClient, type W3PartnerMemoryBuckets } from "../src/client/stage-n1/partner-bot/w3-partner-client.ts";
import type { BotPageApiClient, N1BotDetail } from "../src/shared/stage-n1-contracts.ts";
import type { BotEnhancementsClient } from "../src/shared/n1-bot-overview-contract.ts";

afterEach(cleanup);

function item(entryId: string, title: string, aiVisible = true) {
  return { entryId, title, excerpt: `${title}正文`, kind: "fact", kindLabel: "事实",
    updatedAt: "2026-12-27T00:00:00.000Z", pinned: false, aiVisible, sourceCount: 0 };
}

function buckets(): W3PartnerMemoryBuckets {
  return {
    botId: "ink", longTerm: [item("mem-lt", "自身长期条目")], longTermCount: 1,
    projects: [{ projectId: "p1", projectName: "夏日特刊",
      shared: [item("mem-shared", "项目共享条目")], personal: [item("mem-personal", "个人条目")],
      sharedCount: 1, personalCount: 1 }],
    totalCount: 3, countNote: "统计口径：三类互斥按 entry_id 去重（3）", generatedAt: "2026-12-27T00:00:00.000Z",
  };
}

function makeW3Client(overrides: Partial<W3PartnerClient> = {}): W3PartnerClient {
  return {
    getMemoryBuckets: vi.fn(async (botId: string) => ({ ...buckets(), botId })),
    getMemoryCounts: vi.fn(async () => []),
    addPersonalMemory: vi.fn(async () => item("mem-new", "新个人记忆")),
    removePersonalMemory: vi.fn(async (_b: string, _p: string, memoryId: string) => ({ removed: true, memoryId })),
    setMemoryAiVisible: vi.fn(async (_b: string, memoryId: string, aiVisible: boolean) => ({ entryId: memoryId, aiVisible })),
    getInjectionReceipt: vi.fn(async (botId: string) => ({
      botId, generatedAt: "2026-12-27T00:00:00.000Z",
      ledger: { basis: "mem_access_action_inject", label: "真实注入记录（mem_access 记忆注入流水）", note: "note-ledger",
        totalRows: 1, totalBatches: 1,
        batches: [{ traceId: "trc-1", ts: "2026-12-27T01:00:00.000Z", sessionUid: "sess-1", projectId: "p1",
          entries: [{ entryId: "mem-lt", title: "自身长期条目", kind: "fact", kindLabel: "事实", excerpt: "自身长期条目正文" }] }],
        truncated: false, nextCursor: null },
      configured: { basis: "current_configured_sources", label: "当前生效注入配置（实时读取，非上一轮实测快照）", note: "note-configured",
        sources: [{ key: "self_memory", label: "自身长期记忆", detail: "1 条可注入", count: 1, items: ["自身长期条目"] }], notes: [] },
      sessions: [{ sessionUid: "sess-1", title: "回执会话", projectId: "p1", projectName: "夏日特刊", status: "active" }],
    })),
    getMemoryProvenance: vi.fn(async (entryId: string) => ({
      entryId, root: { kind: "memory", id: entryId, title: "个人条目", excerpt: "个人条目正文" },
      hop1: [{ rel: "derived_from", direction: "upstream", node: { kind: "doc", id: "doc1", title: "来源文档", excerpt: "摘录" } }], hop2: [],
    })),
    createPartner: vi.fn(async (input) => ({ botId: "new-bot", name: input.name, tagline: input.responsibility, avatarUrl: null })),
    ...overrides,
  };
}

describe("W3 伙伴页 · 记忆范围按钮与全文阅读（真实接口数据）", () => {
  it("三个范围按钮「长期记忆 / 项目经历 / 团队共享」显示计数，点击切换真实内容", () => {
    const client = makeW3Client();
    render(<W3MemoryBucketsView botId="ink" data={buckets()} client={client} reload={vi.fn()} />);
    const region = screen.getByRole("region", { name: "伙伴记忆" });
    expect(region).toBeTruthy();
    const longTab = screen.getByRole("button", { name: /^长期记忆\s+\d+$/ });
    const personalTab = screen.getByRole("button", { name: /^项目经历\s+\d+$/ });
    const sharedTab = screen.getByRole("button", { name: /^团队共享\s+\d+$/ });
    expect(longTab.getAttribute("aria-pressed")).toBe("true");
    expect(longTab.textContent).toContain("1");
    expect(personalTab.textContent).toContain("1");
    expect(sharedTab.textContent).toContain("1");
    expect(screen.getByText("自身长期条目")).toBeTruthy();
    expect(screen.getByText("自身长期条目正文")).toBeTruthy();
    expect(screen.queryByText("个人条目正文")).toBeNull();
    expect(screen.getByText("跟随这位伙伴，换项目也能用。可以直接修改，或暂停使用某一条。")).toBeTruthy();

    fireEvent.click(personalTab);
    expect(personalTab.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("个人条目")).toBeTruthy();
    expect(screen.getByText("个人条目正文")).toBeTruthy();
    expect(screen.queryByText("自身长期条目正文")).toBeNull();
    expect(screen.getAllByText("夏日特刊").length).toBeGreaterThan(0);
    expect(screen.getByRole("heading", { name: "夏日特刊" })).toBeTruthy();
    expect(screen.getByText("只属于这位伙伴在指定项目中的经历。选择项目后可添加。")).toBeTruthy();

    fireEvent.click(sharedTab);
    expect(sharedTab.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("项目共享条目")).toBeTruthy();
    expect(screen.queryByText("个人条目")).toBeNull();
    expect(screen.queryByRole("tablist", { name: "记忆范围" })).toBeNull();
  });

  it("在「项目经历」里新增个人记忆：弹窗标题/正文/标签 → 真实 addPersonalMemory 调用并 reload", async () => {
    const client = makeW3Client();
    const reload = vi.fn();
    render(<W3MemoryBucketsView botId="ink" data={buckets()} client={client} reload={reload} />);
    fireEvent.click(screen.getByRole("button", { name: /^项目经历\s+\d+$/ }));
    fireEvent.click(screen.getByRole("button", { name: /新增个人项目记忆 - 夏日特刊/ }));
    fireEvent.change(screen.getByLabelText("记忆标题"), { target: { value: "新条目标题" } });
    fireEvent.change(screen.getByLabelText("记忆正文"), { target: { value: "新条目正文" } });
    fireEvent.change(screen.getByLabelText("标签（可选，逗号分隔）"), { target: { value: "甲，乙" } });
    fireEvent.click(screen.getByRole("button", { name: "保存个人记忆" }));
    await waitFor(() => expect(client.addPersonalMemory).toHaveBeenCalledWith("ink", "p1", { title: "新条目标题", body: "新条目正文", tags: ["甲", "乙"] }));
    await waitFor(() => expect(reload).toHaveBeenCalled());
  });

  it("个人条目的 AI 可见开关、查看来源（两跳）、转为长期记忆都调用真实 w3 接口", async () => {
    const client = makeW3Client();
    const reload = vi.fn();
    render(<W3MemoryBucketsView botId="ink" data={buckets()} client={client} reload={reload} />);
    fireEvent.click(screen.getByRole("button", { name: /^项目经历\s+\d+$/ }));
    fireEvent.click(screen.getByRole("button", { name: "允许伙伴使用 - 个人条目" }));
    await waitFor(() => expect(client.setMemoryAiVisible).toHaveBeenCalledWith("ink", "mem-personal", false));
    fireEvent.click(screen.getByRole("button", { name: "查看来源 - 个人条目" }));
    await screen.findByText(/直接来源 · 来源文档/);
    expect(client.getMemoryProvenance).toHaveBeenCalledWith("mem-personal");
    fireEvent.click(screen.getByRole("button", { name: "转为长期记忆" }));
    expect(screen.getByText("转为长期记忆后，其他项目也能使用这条经历。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "确认转为长期记忆" }));
    await waitFor(() => expect(client.removePersonalMemory).toHaveBeenCalledWith("ink", "p1", "mem-personal"));
  });

  it("无项目参与显示「暂未参与项目」真实空态与「前往项目绑定会话」直达按钮", () => {
    render(<W3MemoryBucketsView botId="ink" data={{ ...buckets(), projects: [], totalCount: 1 }} client={makeW3Client()} reload={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /^项目经历\s+\d+$/ }));
    expect(screen.getByText("暂未参与项目")).toBeTruthy();
    expect(screen.getByRole("button", { name: "前往项目绑定会话" })).toBeTruthy();
  });

  it("「查看全文」1 步只读全文（不打开编辑框），弹窗里可再点「修改这条记忆」进入编辑", async () => {
    const client = makeW3Client({
      readLongTerm: vi.fn(async () => ({ title: "自身长期条目", body: "完整正文没有被摘要截断。", updatedAt: "2026-12-27T00:00:00.000Z" })),
      saveLongTerm: vi.fn(async () => item("mem-lt", "自身长期条目")),
    });
    render(<W3MemoryBucketsView botId="ink" data={buckets()} client={client} reload={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "查看全文 - 自身长期条目" }));
    await screen.findByText("完整正文没有被摘要截断。");
    expect(screen.getByRole("dialog", { name: "长期记忆全文" })).toBeTruthy();
    expect(screen.queryByDisplayValue("自身长期条目")).toBeNull();
    expect(client.readLongTerm).toHaveBeenCalledWith("ink", "mem-lt");
    fireEvent.click(screen.getByRole("button", { name: "修改这条记忆" }));
    await screen.findByDisplayValue("完整正文没有被摘要截断。");
  });

  it("「查看使用记录」按钮打开弹窗，两块来源分别标注，支持按会话筛选", async () => {
    const client = makeW3Client();
    render(<W3MemoryBucketsView botId="ink" data={buckets()} client={client} reload={vi.fn()} />);
    fireEvent.click(screen.getByText("查看伙伴在对话中用过的记忆"));
    fireEvent.click(screen.getByRole("button", { name: "查看使用记录" }));
    await screen.findByText("会话收到的记忆");
    expect(screen.getByText("note-ledger")).toBeTruthy();
    expect(screen.getByText("note-configured")).toBeTruthy();
    expect(screen.getByText("当前可供选择的内容")).toBeTruthy();
    const select = screen.getByLabelText("按会话筛选") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "sess-1" } });
    await waitFor(() => expect(client.getInjectionReceipt).toHaveBeenCalledWith("ink", { sessionUid: "sess-1" }));
    expect(screen.getByRole("button", { name: "关闭" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "知道了" })).toBeTruthy();
  });
});

describe("W3 伙伴页 · 极简新建伙伴", () => {
  function botClient(): BotPageApiClient & { listBotSummaries: ReturnType<typeof vi.fn> } {
    const detail: N1BotDetail = { botId: "ink", name: "云杉", tagline: "文字编辑", bio: "简介", avatarUrl: null,
      skills: [], longTermMemories: [], projectMemories: [], activeSessions: [] };
    return {
      listBotSummaries: vi.fn(async () => [{ botId: "ink", name: "云杉", tagline: "文字编辑", avatarUrl: null, skillCount: 0, memoryCount: 1 }]),
      getBotDetail: vi.fn(async (id: string) => {
        if (id === "new-bot") return { ...detail, botId: "new-bot", name: "新伙伴" };
        return detail;
      }),
      updateBotProfile: vi.fn(async () => detail),
      forgetBotMemory: vi.fn(async () => undefined),
    };
  }
  function enhancements(): BotEnhancementsClient {
    return {
      getBotMemoryBuckets: vi.fn(async (botId: string) => ({
        botId, longTerm: [], projectShared: [], projectPersonal: [], personalMemoryModelSupported: false,
        personalMemoryModelNote: "旧占位", truncated: false, countNote: "x",
      })),
      listBotFunctions: vi.fn(async (botId: string) => ({ botId, avoidText: "", functions: [] })),
      listAvailableFunctions: vi.fn(async () => []),
      mountBotFunction: vi.fn(async (botId: string, functionId: string) => ({ botId, functionId })),
      unmountBotFunction: vi.fn(async (botId: string, functionId: string) => ({ botId, functionId })),
      exportFunctionMarkdown: vi.fn(async (functionId: string) => ({ functionId, name: "", markdown: "" })),
      importFunctionDraft: vi.fn(async () => ({ functionId: "", revisionId: "", name: "", slug: "", summary: "", level: "", status: "draft", revision: 1, revisionStatus: null, acceptance: [], liveRevision: null, liveRevisionId: null, functionStatus: "draft" })),
      publishFunctionRevision: vi.fn(async (input: { functionId: string; revision: number; confirmed: boolean }) => ({ functionId: input.functionId, name: "", level: "", status: "published", revision: input.revision, revisionId: "", revisionStatus: "published", acceptance: [], verified: true })),
    };
  }

  it("页面头部「新建伙伴」→ 弹窗 3 字段 → 调用 w3 createPartner → 刷新名录并选中新伙伴", async () => {
    const w3 = makeW3Client();
    const client = botClient();
    render(<PartnerBotPage client={client} openSession={vi.fn()} enhancementsClient={enhancements()} w3Client={w3} />);
    await screen.findByText("云杉");
    fireEvent.click(screen.getByRole("button", { name: "新建伙伴" }));
    fireEvent.change(screen.getByLabelText("伙伴名字"), { target: { value: "新伙伴" } });
    fireEvent.change(screen.getByLabelText("一句话职责"), { target: { value: "负责新建伙伴验证" } });
    fireEvent.click(screen.getByRole("button", { name: "创建伙伴" }));
    await waitFor(() => expect(w3.createPartner).toHaveBeenCalledWith({ name: "新伙伴", responsibility: "负责新建伙伴验证" }));
    await screen.findByText("已创建伙伴「新伙伴」");
  });

  it("createW3PartnerClient 走真实生产 URL /superfish/api/w3/partner/bots/quick-create", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ ok: true, data: { botId: "b1", name: "新伙伴", tagline: "职责", avatarUrl: null } }), { status: 200, headers: { "content-type": "application/json" } }));
    const client = createW3PartnerClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await client.createPartner({ name: "新伙伴", responsibility: "职责" });
    expect(String(fetchImpl.mock.calls[0]![0])).toBe("/superfish/api/w3/partner/bots/quick-create");
    const init = fetchImpl.mock.calls[0]![1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ name: "新伙伴", responsibility: "职责" });
  });
});
