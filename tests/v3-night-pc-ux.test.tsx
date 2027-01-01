// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LongTermEditor } from "../src/client/stage-n1/partner-bot/LongTermEditor.tsx";
import { W3MemoryBucketsView } from "../src/client/stage-n1/partner-bot/w3-memory-buckets.tsx";
import { Sessions } from "../src/client/stage-n1/partner-bot/sections.tsx";
import { FunctionLibrary, sanitizeFunctionSlug, suggestFunctionSlug } from "../src/client/stage-n1/partner-bot/FunctionLibrary.tsx";
import { createW3PartnerClient, type W3PartnerClient, type W3PartnerMemoryItem } from "../src/client/stage-n1/partner-bot/w3-partner-client.ts";
import { NavigatorProvider, type SuperfishNavigator } from "../src/client/platform/navigator.ts";
import { fetchSuperfish, type FunctionBriefDto, type FunctionDetailDto } from "../src/client/api.ts";
import type { BotEnhancementsClient } from "../src/shared/n1-bot-overview-contract.ts";
import type { N1BotSummary } from "../src/shared/stage-n1-contracts.ts";

vi.mock("../src/client/api.ts", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../src/client/api.ts")>();
  return { ...mod, fetchSuperfish: vi.fn() };
});

afterEach(cleanup);
beforeEach(() => { vi.mocked(fetchSuperfish).mockReset(); });

function memItem(entryId: string, title: string, body: string): W3PartnerMemoryItem {
  return { entryId, title, excerpt: body.slice(0, 20), kind: "fact", kindLabel: "事实", updatedAt: "2026-12-27T00:00:00.000Z", pinned: false, aiVisible: true, sourceCount: 0 };
}

function fakeNav(): SuperfishNavigator & { navigate: ReturnType<typeof vi.fn>; onNavigate: ReturnType<typeof vi.fn> } {
  return { navigate: vi.fn(), onNavigate: vi.fn(() => () => {}) };
}

const botSummary: N1BotSummary = { botId: "ink", name: "云杉", tagline: "文字编辑", avatarUrl: null, skillCount: 0, memoryCount: 0 };

function brief(overrides: Partial<FunctionBriefDto> = {}): FunctionBriefDto {
  return {
    functionId: "fn-cover", slug: "cover-review", name: "封面审校", summary: "检查封面可读性", level: "L2",
    status: "published", revision: 3, failureStreak: 0, stepCount: 0, caseCount: 0,
    mountedBotCount: 1, totalMountedEver: 1, unmountCount: 0, executionCount: 0, successCount: 0,
    updatedAt: "2026-12-20T00:00:00.000Z", ...overrides,
  };
}

function detailWith(mounted: readonly string[]): FunctionDetailDto {
  return {
    functionId: "fn-cover", slug: "cover-review", name: "封面审校", summary: "检查封面可读性", level: "L2",
    status: "published", revision: 3, currentRevisionId: "rev-1", covers: [], doesNotCover: [],
    skillRef: null, originRoleKey: null, ownerBotId: null, failureStreak: 0, blockedReason: null,
    body: "检查对比度。", steps: [], cases: [],
    mountedBots: mounted.map((botId) => ({ botId, name: botId === "ink" ? "云杉" : botId, isFlagship: false })),
    revisions: [], updatedAt: "2026-12-20T00:00:00.000Z",
  };
}

function enhancements(): BotEnhancementsClient {
  return {
    getBotMemoryBuckets: vi.fn(async (botId: string) => ({ botId, longTerm: [], projectShared: [], projectPersonal: [], personalMemoryModelSupported: false, personalMemoryModelNote: "", truncated: false, countNote: "" })),
    listBotFunctions: vi.fn(async (botId: string) => ({ botId, avoidText: "", functions: [] })),
    listAvailableFunctions: vi.fn(async () => []),
    mountBotFunction: vi.fn(async (botId: string, functionId: string) => ({ botId, functionId })),
    unmountBotFunction: vi.fn(async (botId: string, functionId: string) => ({ botId, functionId })),
    exportFunctionMarkdown: vi.fn(async (functionId: string) => ({ functionId, name: "封面审校", markdown: "" })),
    importFunctionDraft: vi.fn(async () => ({ functionId: "fn-new", revisionId: "r1", name: "新职能", slug: "new-fn", summary: "s", level: "L2", status: "draft", revision: 1, revisionStatus: "draft", acceptance: [], liveRevision: null, liveRevisionId: null, functionStatus: "draft" })),
    publishFunctionRevision: vi.fn(async (input: { functionId: string; revision: number; confirmed: boolean }) => ({ functionId: input.functionId, name: "", level: "L2", status: "published", revision: input.revision, revisionId: "r1", revisionStatus: "published", acceptance: [], verified: true })),
  };
}

describe("S05 长期记忆 409 冲突恢复（v3-night-pc）", () => {
  it("w3 client 在失败时透传后端业务码 code 与 HTTP status", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ ok: false, data: null, error: { code: "STALE_MEMORY", message: "这条记忆已被更新，请重新打开后核对。" } }), { status: 409, headers: { "content-type": "application/json" } }));
    const client = createW3PartnerClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(client.saveLongTerm!("ink", { title: "标题", body: "正文", updatedAt: "v1" }, "mem-1")).rejects.toMatchObject({
      message: "这条记忆已被更新，请重新打开后核对。", code: "STALE_MEMORY", status: 409,
    });
  });

  it("STALE_MEMORY：保留用户正文、原地拉最新版本对照，点「基于最新版重试保存」用新 updatedAt 成功保存", async () => {
    const readLongTerm = vi.fn()
      .mockResolvedValueOnce({ title: "标题", body: "最初的正文", updatedAt: "v1" })
      .mockResolvedValue({ title: "标题", body: "别人刚保存的新正文", updatedAt: "v2" });
    const saveLongTerm = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("这条记忆已被更新，请重新打开后核对。"), { code: "STALE_MEMORY", status: 409 }))
      .mockResolvedValue(memItem("mem-2", "标题", "我的补充：最初的正文"));
    const client: W3PartnerClient = {
      readLongTerm, saveLongTerm,
      getMemoryBuckets: vi.fn(), getMemoryCounts: vi.fn(), addPersonalMemory: vi.fn(), removePersonalMemory: vi.fn(),
      setMemoryAiVisible: vi.fn(), getInjectionReceipt: vi.fn(), getMemoryProvenance: vi.fn(), createPartner: vi.fn(),
    } as unknown as W3PartnerClient;
    const saved = vi.fn(async () => undefined);
    render(<LongTermEditor client={client} botId="ink" memoryId="mem-1" close={vi.fn()} saved={saved} />);
    const body = await screen.findByDisplayValue("最初的正文") as HTMLTextAreaElement;
    const saveButton = screen.getByRole("button", { name: "保存记忆" }) as HTMLButtonElement;
    // 无变化禁用保存，防 DUPLICATE_MEMORY
    expect(saveButton.disabled).toBe(true);
    fireEvent.change(body, { target: { value: "我的补充：最初的正文" } });
    expect(saveButton.disabled).toBe(false);
    fireEvent.click(saveButton);
    await screen.findByText("这条记忆刚有新版本，已保留你的修改，点击重试将基于最新版本保存");
    expect((screen.getByLabelText("要记住的内容") as HTMLTextAreaElement).value).toBe("我的补充：最初的正文");
    expect((screen.getByLabelText("标题") as HTMLInputElement).value).toBe("标题");
    expect(readLongTerm).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "查看当前最新版本" }));
    expect(screen.getByText("别人刚保存的新正文")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "基于最新版重试保存" }));
    await waitFor(() => expect(saveLongTerm).toHaveBeenCalledTimes(2));
    expect(saveLongTerm.mock.calls[1]).toEqual(["ink", { title: "标题", body: "我的补充：最初的正文", updatedAt: "v2" }, "mem-1"]);
    await waitFor(() => expect(saved).toHaveBeenCalledWith({ item: expect.objectContaining({ entryId: "mem-2" }), keepOpen: false }));
  });

  it("「保存并继续修订」把编辑器原地切到返回的新 entryId，再保存时用新 entryId 与新基线", async () => {
    const readLongTerm = vi.fn(async (_botId: string, memoryId: string) => memoryId === "mem-1"
      ? { title: "标题", body: "第一版正文", updatedAt: "v1" }
      : { title: "标题", body: "修订一轮后的正文", updatedAt: "v2" });
    const saveLongTerm = vi.fn()
      .mockResolvedValueOnce(memItem("mem-2", "标题", "修订一轮后的正文"))
      .mockResolvedValueOnce(memItem("mem-3", "标题", "修订一轮后的正文 再补一句"));
    const client: W3PartnerClient = {
      readLongTerm, saveLongTerm,
      getMemoryBuckets: vi.fn(), getMemoryCounts: vi.fn(), addPersonalMemory: vi.fn(), removePersonalMemory: vi.fn(),
      setMemoryAiVisible: vi.fn(), getInjectionReceipt: vi.fn(), getMemoryProvenance: vi.fn(), createPartner: vi.fn(),
    } as unknown as W3PartnerClient;
    const saved = vi.fn(async () => undefined);
    render(<LongTermEditor client={client} botId="ink" memoryId="mem-1" close={vi.fn()} saved={saved} />);
    const body = await screen.findByDisplayValue("第一版正文") as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "修订一轮后的正文" } });
    fireEvent.click(screen.getByRole("button", { name: "保存并继续修订" }));
    await waitFor(() => expect(saved).toHaveBeenCalledWith({ item: expect.objectContaining({ entryId: "mem-2" }), keepOpen: true }));
    // 旧版已 supersede 不再是 active：必须 read 新 entryId，并在表单里显示重读回来的正文
    const fresh = await screen.findByDisplayValue("修订一轮后的正文") as HTMLTextAreaElement;
    expect(readLongTerm).toHaveBeenLastCalledWith("ink", "mem-2");
    fireEvent.change(fresh, { target: { value: "修订一轮后的正文 再补一句" } });
    fireEvent.click(screen.getByRole("button", { name: "保存记忆" }));
    await waitFor(() => expect(saveLongTerm).toHaveBeenCalledTimes(2));
    expect(saveLongTerm.mock.calls[1]).toEqual(["ink", { title: "标题", body: "修订一轮后的正文 再补一句", updatedAt: "v2" }, "mem-2"]);
  });
});

describe("S12 职能库 slug 自动生成与「选完即回」（v3-night-pc）", () => {
  it("中文职能名自动生成合规 slug，用户手改后不再被名称变化覆盖；重新生成可用", async () => {
    expect(suggestFunctionSlug("Layout Review")).toBe("layout-review");
    expect(suggestFunctionSlug("skill:cover-check")).toBe("cover-check");
    expect(suggestFunctionSlug("界面审校")).toMatch(/^fn-[a-z0-9]{6}$/);
    expect(sanitizeFunctionSlug("  Skill:Hello__World! ")).toBe("hello-world");
    expect(sanitizeFunctionSlug("纯中文")).toBe("");

    vi.mocked(fetchSuperfish).mockResolvedValueOnce({ ok: true as const, data: [], durationMs: 1, ts: "t" } as never);
    render(<FunctionLibrary client={enhancements()} members={[botSummary]} inspect={vi.fn()} changed={vi.fn()} />);
    await screen.findByText("还没有职能");
    fireEvent.click(screen.getByRole("button", { name: "新建职能" }));
    const dialog = screen.getByRole("dialog", { name: "新建职能" });
    const name = dialog.querySelector('input[name="name"]') as HTMLInputElement;
    const slug = dialog.querySelector('input[name="slug"]') as HTMLInputElement;
    fireEvent.change(name, { target: { value: "界面审校" } });
    expect(slug.value).toMatch(/^fn-[a-z0-9]{6}$/);
    fireEvent.change(slug, { target: { value: "My-Review" } });
    fireEvent.change(name, { target: { value: "界面审校专家" } });
    expect(slug.value).toBe("my-review");
    // 输入即过滤非法字符为 kebab-case
    fireEvent.change(slug, { target: { value: "中文 slug_ABC" } });
    expect(slug.value).toBe("slugabc");
    fireEvent.change(dialog.querySelector('textarea[name="body"]') as HTMLTextAreaElement, { target: { value: "# 工作方法" } });
    fireEvent.change(dialog.querySelector('input[name="summary"]') as HTMLInputElement, { target: { value: "检查界面字号" } });
    fireEvent.click(screen.getByRole("button", { name: "保存为草稿" }));
    await waitFor(() => expect(fetchSuperfish).toHaveBeenCalledTimes(2));
    const [path, init] = vi.mocked(fetchSuperfish).mock.calls[1] as [string, RequestInit];
    expect(path).toBe("/functions");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ name: "界面审校专家", slug: "slugabc", summary: "检查界面字号", body: "# 工作方法", status: "draft" });
  });

  it.each([
    {
      shape: "错位旧返回：code=FUNCTION_CREATE_FAILED + message=INVALID_FUNCTION_SLUG",
      response: { ok: false as const, code: "FUNCTION_CREATE_FAILED", message: "INVALID_FUNCTION_SLUG" },
    },
    {
      shape: "真实新契约：code=INVALID_FUNCTION_SLUG + 中文 message",
      response: { ok: false as const, code: "INVALID_FUNCTION_SLUG", message: "唯一标识需为 2–64 位小写字母或数字，可用单个短横线分隔（例如 layout-review）" },
    },
  ])("INVALID_FUNCTION_SLUG 两种返回形状都映射为可读中文提示，不裸抛内部错误码/英文原文（$shape）", async ({ response }) => {
    vi.mocked(fetchSuperfish)
      .mockResolvedValueOnce({ ok: true as const, data: [], durationMs: 1, ts: "t" } as never)
      .mockResolvedValueOnce(response as never);
    render(<FunctionLibrary client={enhancements()} members={[botSummary]} inspect={vi.fn()} changed={vi.fn()} />);
    await screen.findByText("还没有职能");
    fireEvent.click(screen.getByRole("button", { name: "新建职能" }));
    const dialog = screen.getByRole("dialog", { name: "新建职能" });
    fireEvent.change(dialog.querySelector('input[name="name"]') as HTMLInputElement, { target: { value: "审查" } });
    fireEvent.change(dialog.querySelector('input[name="summary"]') as HTMLInputElement, { target: { value: "用途" } });
    fireEvent.change(dialog.querySelector('textarea[name="body"]') as HTMLTextAreaElement, { target: { value: "正文" } });
    fireEvent.click(screen.getByRole("button", { name: "保存为草稿" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("唯一标识格式不合适");
    expect(alert.textContent).not.toContain("INVALID_FUNCTION_SLUG");
    expect(alert.textContent).not.toContain("FUNCTION_CREATE_FAILED");
  });

  it("R-31：即使传入 recipient 职能库也不再显示跨页挂载横幅与「完成并返回」按钮，保留正常「挂载到伙伴」能力入口", async () => {
    const detail = detailWith(["ink"]);
    vi.mocked(fetchSuperfish).mockImplementation(async (path: string) => {
      if (path === "/functions") return { ok: true as const, data: [brief()], durationMs: 1, ts: "t" } as never;
      return { ok: true as const, data: detail, durationMs: 1, ts: "t" } as never;
    });
    const onReturnToBot = vi.fn();
    const clearRecipient = vi.fn();
    const { container } = render(<FunctionLibrary client={enhancements()} members={[botSummary]} recipient={botSummary} clearRecipient={clearRecipient} onReturnToBot={onReturnToBot} inspect={vi.fn()} changed={vi.fn()} />);
    await screen.findByRole("button", { name: "挂载到伙伴" });
    expect(container.querySelector(".fn-target")).toBeNull();
    expect(screen.queryByRole("button", { name: /完成并返回/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "挂载此职能" })).toBeNull();
    expect(onReturnToBot).not.toHaveBeenCalled();
    expect(clearRecipient).not.toHaveBeenCalled();
  });
});

describe("S03 伙伴空态一键直达（v3-night-pc）", () => {
  it("伙伴「项目会话」空态：保留文案 + 主按钮「前往项目会话分配伙伴」→ 关弹窗并导航带 botId 预选", () => {
    const nav = fakeNav();
    const onCloseBot = vi.fn();
    render(<NavigatorProvider value={nav}><Sessions sessions={[]} openSession={vi.fn()} botId="ink" onCloseBot={onCloseBot} /></NavigatorProvider>);
    expect(screen.getByText("还没有参与会话")).toBeTruthy();
    const go = screen.getByRole("button", { name: "前往项目会话分配伙伴" });
    expect(go.className).toContain("sf-btn-primary");
    fireEvent.click(go);
    expect(onCloseBot).toHaveBeenCalledTimes(1);
    expect(nav.navigate).toHaveBeenCalledWith({ type: "project", key: "", view: "sessions", botId: "ink" });
  });

  it("记忆空态：无参与项目给「前往项目绑定会话」直达并在跳转前关闭伙伴弹窗；搜索无结果给「清空搜索」", () => {
    const nav = fakeNav();
    const onCloseBot = vi.fn();
    const data = {
      botId: "ink", longTerm: [], longTermCount: 0, totalCount: 0, countNote: "x", generatedAt: "2026-12-27T00:00:00.000Z",
      projects: [],
    };
    const client: W3PartnerClient = {
      readLongTerm: vi.fn(), saveLongTerm: vi.fn(), getMemoryBuckets: vi.fn(), getMemoryCounts: vi.fn(), addPersonalMemory: vi.fn(),
      removePersonalMemory: vi.fn(), setMemoryAiVisible: vi.fn(), getInjectionReceipt: vi.fn(), getMemoryProvenance: vi.fn(), createPartner: vi.fn(),
    } as unknown as W3PartnerClient;
    render(<NavigatorProvider value={nav}><W3MemoryBucketsView botId="ink" data={data} client={client} reload={vi.fn()} onCloseBot={onCloseBot} /></NavigatorProvider>);
    expect(screen.getByText("还没有自身长期记忆。")).toBeTruthy();
    // 搜索无结果：就地给清空搜索，不让人困在空列表
    const search = screen.getByLabelText("查找当前伙伴的记忆") as HTMLInputElement;
    fireEvent.change(search, { target: { value: "不存在的关键词" } });
    expect(screen.getByText("没有匹配的长期记忆。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "清空搜索" }));
    expect(search.value).toBe("");
    expect(screen.getByText("还没有自身长期记忆。")).toBeTruthy();
    // 无参与项目：给一键直达
    fireEvent.click(screen.getByRole("button", { name: /^项目经历\s+\d+$/ }));
    expect(screen.getByText("暂未参与项目")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "前往项目绑定会话" }));
    expect(onCloseBot).toHaveBeenCalledTimes(1);
    expect(nav.navigate).toHaveBeenCalledWith({ type: "project", key: "", view: "sessions", botId: "ink" });
  });
});
