// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LongTermEditor } from "../src/client/stage-n1/partner-bot/LongTermEditor.tsx";
import { PartnerBotPage } from "../src/client/stage-n1/partner-bot/index.tsx";
import { FunctionLibrary, sanitizeFunctionSlug, suggestFunctionSlug } from "../src/client/stage-n1/partner-bot/FunctionLibrary.tsx";
import { MemoryBucketsSection } from "../src/client/stage-n1/partner-bot/memory-buckets.tsx";
import ProjectFollowPage from "../src/client/stage-n1/project-follow/index.tsx";
import { BindSessions } from "../src/client/stage-n1/project-follow/panels.tsx";
import { partnerStyles } from "../src/client/stage-n1/partner-bot/styles.ts";
import { galleryStyle } from "../src/client/stage-n1/partner-bot/galleryStyle.ts";
import { controls } from "../src/client/styles/controls.ts";
import { fetchSuperfish, type FunctionBriefDto, type FunctionDetailDto } from "../src/client/api.ts";
import type { BotPageApiClient, N1BotDetail, N1ProjectSummary, N1SessionBinding } from "../src/shared/stage-n1-contracts.ts";
import type { BotEnhancementsClient, N1BotFunctionDraft } from "../src/shared/n1-bot-overview-contract.ts";
import type { W3PartnerClient, W3PartnerMemoryItem } from "../src/client/stage-n1/partner-bot/w3-partner-client.ts";
import { NavigatorProvider, type SuperfishNavigator } from "../src/client/platform/navigator.ts";

vi.mock("../src/client/api.ts", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../src/client/api.ts")>();
  return { ...mod, fetchSuperfish: vi.fn() };
});

afterEach(cleanup);
beforeEach(() => {
  vi.mocked(fetchSuperfish).mockReset();
});

const NOW = "2026-12-28T00:00:00.000Z";

function memItem(entryId: string, title: string, body: string): W3PartnerMemoryItem {
  return {
    entryId,
    title,
    excerpt: body.slice(0, 60),
    kind: "fact",
    kindLabel: "事实",
    updatedAt: "2026-12-27T00:00:00.000Z",
    pinned: false,
    aiVisible: true,
    sourceCount: 0,
  };
}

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

function enhancementsClient(): BotEnhancementsClient {
  return {
    getBotMemoryBuckets: vi.fn(async (botId: string) => ({
      botId, longTerm: [], projectShared: [], projectPersonal: [], personalMemoryModelSupported: false,
      personalMemoryModelNote: "", truncated: false, countNote: "",
    })),
    listBotFunctions: vi.fn(async (botId: string) => ({ botId, avoidText: "", functions: [] })),
    listAvailableFunctions: vi.fn(async () => []),
    mountBotFunction: vi.fn(async (botId: string, functionId: string) => ({ botId, functionId })),
    unmountBotFunction: vi.fn(async (botId: string, functionId: string) => ({ botId, functionId })),
    exportFunctionMarkdown: vi.fn(async (functionId: string) => ({ functionId, name: "封面审校", markdown: "" })),
    importFunctionDraft: vi.fn(async (): Promise<N1BotFunctionDraft> => ({
      functionId: "fn-new", revisionId: "rev-1", name: "新职能", slug: "new-fn", summary: "用途", level: "L2",
      status: "draft", revision: 1, revisionStatus: "draft", acceptance: [], liveRevision: null, liveRevisionId: null, functionStatus: "draft",
    })),
    publishFunctionRevision: vi.fn(async (input: { functionId: string; revision: number; confirmed: boolean }) => ({
      functionId: input.functionId, name: "", level: "L2", status: "published", revision: input.revision,
      revisionId: "rev-1", revisionStatus: "published", acceptance: [], verified: true,
    })),
  };
}

function w3Client(): W3PartnerClient {
  return {
    getMemoryBuckets: vi.fn(async (botId: string) => ({ botId, longTerm: [], longTermCount: 0, projects: [], totalCount: 0, countNote: "", generatedAt: NOW })),
    getMemoryCounts: vi.fn(async () => []),
    addPersonalMemory: vi.fn(),
    removePersonalMemory: vi.fn(),
    setMemoryAiVisible: vi.fn(),
    getInjectionReceipt: vi.fn(),
    getMemoryProvenance: vi.fn(),
    createPartner: vi.fn(),
  } as unknown as W3PartnerClient;
}

function brief(overrides: Partial<FunctionBriefDto> = {}): FunctionBriefDto {
  return {
    functionId: "fn-cover", slug: "cover-review", name: "封面审校", summary: "检查封面可读性", level: "L2",
    status: "published", revision: 3, failureStreak: 0, stepCount: 0, caseCount: 0,
    mountedBotCount: 1, totalMountedEver: 1, unmountCount: 0, executionCount: 0, successCount: 0, updatedAt: NOW,
    ...overrides,
  };
}

function detailWith(revisions: FunctionDetailDto["revisions"] = []): FunctionDetailDto {
  return {
    functionId: "fn-cover", slug: "cover-review", name: "封面审校", summary: "检查封面可读性", level: "L2",
    status: "published", revision: 3, currentRevisionId: "rev-1", covers: [], doesNotCover: [],
    skillRef: null, originRoleKey: null, ownerBotId: null, failureStreak: 0, blockedReason: null,
    body: "检查对比度。", steps: [], cases: [], mountedBots: [], revisions, updatedAt: NOW,
  };
}

function okData<T>(data: T) {
  return { ok: true as const, data, durationMs: 1, ts: NOW };
}

/** 按路径分派真实形状的 fetchSuperfish mock：列表 / 详情 / POST 互不串台。 */
function mockFunctionsFetch(list: readonly FunctionBriefDto[], options: { detail?: FunctionDetailDto; post?: unknown } = {}) {
  const detail = options.detail ?? detailWith([]);
  vi.mocked(fetchSuperfish).mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === "/functions" && init?.method === "POST") {
      return (options.post ?? { ok: false as const, code: "INVALID_FUNCTION_SLUG", message: "唯一标识需为 2–64 位小写字母或数字，可用单个短横线分隔（例如 layout-review）" }) as never;
    }
    if (path === "/functions") return okData(list) as never;
    if (path.startsWith("/functions/")) return okData(detail) as never;
    return okData([]) as never;
  });
  return vi.mocked(fetchSuperfish);
}

describe("R-1 UI：LongTermEditor 并发内容修改（MEMORY_NOT_CURRENT）恢复闭环", () => {
  it("旧 id 409 MEMORY_NOT_CURRENT → 链解析最新版 → 保留草稿 → 基于最新版重试写到最新 entryId", async () => {
    const readLongTerm = vi.fn()
      .mockResolvedValueOnce({ title: "标题", body: "最初的正文", updatedAt: "v1" })
      .mockResolvedValue({ title: "标题", body: "别人刚保存的新正文 v2", updatedAt: "v2" });
    const resolveCurrentLongTerm = vi.fn(async () => ({
      ...memItem("mem-2", "标题", "别人刚保存的新正文 v2"),
      body: "别人刚保存的新正文 v2",
      updatedAt: "v2",
    }));
    const saveLongTerm = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("这条长期记忆已变化或不属于当前伙伴，请刷新后重试。"), { code: "MEMORY_NOT_CURRENT", status: 409 }))
      .mockResolvedValue(memItem("mem-3", "标题", "我的补充：草稿正文"));
    const client = {
      readLongTerm, resolveCurrentLongTerm, saveLongTerm,
      getMemoryBuckets: vi.fn(), getMemoryCounts: vi.fn(), addPersonalMemory: vi.fn(), removePersonalMemory: vi.fn(),
      setMemoryAiVisible: vi.fn(), getInjectionReceipt: vi.fn(), getMemoryProvenance: vi.fn(), createPartner: vi.fn(),
    } as unknown as W3PartnerClient;
    const saved = vi.fn(async () => undefined);
    render(<LongTermEditor client={client} botId="ink" memoryId="mem-1" close={vi.fn()} saved={saved} />);
    const body = await screen.findByDisplayValue("最初的正文") as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "我的补充：草稿正文" } });
    fireEvent.click(screen.getByRole("button", { name: "保存记忆" }));

    // 冲突恢复框必须出现，且用户草稿未被覆盖
    await screen.findByText("这条记忆刚有新版本，已保留你的修改，点击重试将基于最新版本保存");
    expect((screen.getByLabelText("要记住的内容") as HTMLTextAreaElement).value).toBe("我的补充：草稿正文");
    expect(resolveCurrentLongTerm).toHaveBeenCalledWith("ink", "mem-1");
    expect(readLongTerm).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "查看当前最新版本" }));
    expect(screen.getByText("别人刚保存的新正文 v2")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "基于最新版重试保存" }));
    await waitFor(() => expect(saveLongTerm).toHaveBeenCalledTimes(2));
    // 重试必须打到最新 entryId（mem-2）并用最新 updatedAt，而不是旧 activeId mem-1
    expect(saveLongTerm.mock.calls[1]).toEqual([
      "ink",
      { title: "标题", body: "我的补充：草稿正文", updatedAt: "v2" },
      "mem-2",
    ]);
    await waitFor(() => expect(saved).toHaveBeenCalledWith({ item: expect.objectContaining({ entryId: "mem-3" }), keepOpen: false }));
  });

  it("冲突后点「放弃我的改动，载入最新版」会把 activeId 切到最新 entryId，后续保存不再打旧 id", async () => {
    const readLongTerm = vi.fn(async (_botId: string, memoryId: string) => memoryId === "mem-1"
      ? { title: "标题", body: "最初的正文", updatedAt: "v1" }
      : { title: "标题", body: "别人刚保存的新正文 v2", updatedAt: "v2" });
    const resolveCurrentLongTerm = vi.fn(async () => ({
      ...memItem("mem-2", "标题", "别人刚保存的新正文 v2"),
      body: "别人刚保存的新正文 v2",
      updatedAt: "v2",
    }));
    const saveLongTerm = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("这条长期记忆已变化或不属于当前伙伴，请刷新后重试。"), { code: "MEMORY_NOT_CURRENT", status: 409 }))
      .mockResolvedValue(memItem("mem-3", "标题", "在新版基础上继续改"));
    const client = {
      readLongTerm, resolveCurrentLongTerm, saveLongTerm,
      getMemoryBuckets: vi.fn(), getMemoryCounts: vi.fn(), addPersonalMemory: vi.fn(), removePersonalMemory: vi.fn(),
      setMemoryAiVisible: vi.fn(), getInjectionReceipt: vi.fn(), getMemoryProvenance: vi.fn(), createPartner: vi.fn(),
    } as unknown as W3PartnerClient;
    const saved = vi.fn(async () => undefined);
    render(<LongTermEditor client={client} botId="ink" memoryId="mem-1" close={vi.fn()} saved={saved} />);
    const body = await screen.findByDisplayValue("最初的正文") as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "我的草稿" } });
    fireEvent.click(screen.getByRole("button", { name: "保存记忆" }));
    await screen.findByText("这条记忆刚有新版本，已保留你的修改，点击重试将基于最新版本保存");

    fireEvent.click(screen.getByRole("button", { name: "放弃我的改动，载入最新版" }));
    await screen.findByDisplayValue("别人刚保存的新正文 v2");
    expect(readLongTerm).toHaveBeenLastCalledWith("ink", "mem-2");

    const fresh = screen.getByDisplayValue("别人刚保存的新正文 v2") as HTMLTextAreaElement;
    fireEvent.change(fresh, { target: { value: "在新版基础上继续改" } });
    fireEvent.click(screen.getByRole("button", { name: "保存记忆" }));
    await waitFor(() => expect(saveLongTerm).toHaveBeenCalledTimes(2));
    expect(saveLongTerm.mock.calls[1]).toEqual([
      "ink",
      { title: "标题", body: "在新版基础上继续改", updatedAt: "v2" },
      "mem-2",
    ]);
  });

  it("Y-2：冲突重试遇非冲突网络失败时保留冲突入口，重试仍用最新基线", async () => {
    const readLongTerm = vi.fn(async (_botId: string, memoryId: string) => memoryId === "mem-1"
      ? { title: "标题", body: "最初的正文", updatedAt: "v1" }
      : { title: "标题", body: "别人刚保存的新正文 v2", updatedAt: "v2" });
    const resolveCurrentLongTerm = vi.fn(async () => ({
      ...memItem("mem-2", "标题", "别人刚保存的新正文 v2"),
      body: "别人刚保存的新正文 v2",
      updatedAt: "v2",
    }));
    const saveLongTerm = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("这条长期记忆已变化或不属于当前伙伴，请刷新后重试。"), { code: "MEMORY_NOT_CURRENT", status: 409 }))
      .mockRejectedValueOnce(new Error("无法连接服务，请检查网络后重试"))
      .mockResolvedValue(memItem("mem-3", "标题", "网络恢复后保存成功"));
    const client = {
      readLongTerm, resolveCurrentLongTerm, saveLongTerm,
      getMemoryBuckets: vi.fn(), getMemoryCounts: vi.fn(), addPersonalMemory: vi.fn(), removePersonalMemory: vi.fn(),
      setMemoryAiVisible: vi.fn(), getInjectionReceipt: vi.fn(), getMemoryProvenance: vi.fn(), createPartner: vi.fn(),
    } as unknown as W3PartnerClient;
    render(<LongTermEditor client={client} botId="ink" memoryId="mem-1" close={vi.fn()} saved={vi.fn(async () => undefined)} />);
    const body = await screen.findByDisplayValue("最初的正文") as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "我的草稿正文" } });
    fireEvent.click(screen.getByRole("button", { name: "保存记忆" }));
    await screen.findByText("这条记忆刚有新版本，已保留你的修改，点击重试将基于最新版本保存");

    fireEvent.click(screen.getByRole("button", { name: "基于最新版重试保存" }));
    await screen.findByText("无法连接服务，请检查网络后重试");
    // 冲突入口仍在，用户可继续重试
    expect(screen.getByRole("button", { name: "基于最新版重试保存" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "基于最新版重试保存" }));
    await waitFor(() => expect(saveLongTerm).toHaveBeenCalledTimes(3));
    expect(saveLongTerm.mock.calls[2]).toEqual([
      "ink",
      { title: "标题", body: "我的草稿正文", updatedAt: "v2" },
      "mem-2",
    ]);
  });
});

const proj: N1ProjectSummary = {
  id: "p1", name: "当前项目", description: "", rootPaths: [], archived: false, updatedAt: NOW, sessionCount: 0,
  outcomeCounts: { review: 0, pending: 0, running: 0, blocked: 0, done: 0 }, goalContent: "目标", goalVersion: 1,
} as unknown as N1ProjectSummary;

function sess(sessionUid: string, name: string, botId: string): N1SessionBinding {
  return {
    sessionUid, name, botName: "旧伙伴", hostSessionId: "host-" + sessionUid, botId, roleTitle: "制作",
    status: "idle", roleKey: "worker", locationGroup: "local", deviceId: null, executorKind: "dsh",
    executorModel: "对话一号", shareRule: "confirm_each", membershipId: "m-" + sessionUid,
  } as unknown as N1SessionBinding;
}

const botOptions = [
  { botId: "bot-old", name: "旧伙伴", description: null, avatarUrl: null },
  { botId: "bot-new", name: "新伙伴", description: null, avatarUrl: null },
  { botId: "bot-third", name: "第三伙伴", description: null, avatarUrl: null },
];

function makeProjectClient(sessions: N1SessionBinding[]) {
  const catalog = [{ group: "local", deviceId: null, label: "本设备", online: true,
    executors: [{ kind: "dsh", label: "原生", models: ["对话一号"], available: true }] }];
  return {
    listProjects: vi.fn(async () => [proj]),
    getProject: vi.fn(async () => proj),
    listProjectSessions: vi.fn(async () => sessions),
    getProjectSettings: vi.fn(async () => ({ managerSessionUid: null, maxNudgeRounds: 2 })),
    listOutcomes: vi.fn(async () => []),
    listBots: vi.fn(async () => botOptions),
    listCandidateSessions: vi.fn(async () => [{ hostSessionId: "cand-1", title: "可绑定会话甲", cwd: "I:/demo" }]),
    getExecutorCatalog: vi.fn(async () => catalog),
    saveProjectGoal: vi.fn(), saveProjectSettings: vi.fn(),
    updateProjectSession: vi.fn(), bindProjectSessions: vi.fn(async () => []), unbindProjectSession: vi.fn(),
  };
}

describe("O-3 / S0A O-6 项目会话绑定入口真实组件集成", () => {
  it("O-3：0 会话项目 + 延迟 listBots → 未就绪先显示加载占位不挂绑定表单，加载完成后预选目标伙伴并带 botId 绑定", async () => {
    const client = makeProjectClient([]);
    let releaseBots!: () => void;
    const gate = new Promise<void>((resolve) => { releaseBots = resolve; });
    client.listBots.mockImplementation(async () => { await gate; return botOptions; });
    render(<ProjectFollowPage client={client as never} navTarget={{ key: "", view: "sessions", botId: "bot-new", seq: 1 }} />);
    await screen.findByRole("heading", { name: "绑定现有会话" }, { timeout: 10000 });
    // bots 未到：不提前挂载 BindSessions，先显示伙伴加载占位（绝不让用户未带 botId 盲绑）
    await screen.findByText("正在读取伙伴…");
    expect(screen.queryByLabelText("统一指派伙伴")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();

    await act(async () => { releaseBots(); });
    const select = await screen.findByLabelText("统一指派伙伴", undefined, { timeout: 10000 }) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("bot-new"), { timeout: 5000 });
    // 挂载后初始即按已到达的 bots 预选；无需用户再操作
    expect(screen.getByText(/已为你预选伙伴，勾选要绑定给它的会话后点「绑定所选会话」生效/)).toBeTruthy();
    const bindButton = screen.getByRole("button", { name: "绑定所选会话" }) as HTMLButtonElement;
    fireEvent.click(screen.getByRole("checkbox"));
    expect(bindButton.disabled).toBe(false);
    fireEvent.click(bindButton);
    await waitFor(() => expect(client.bindProjectSessions).toHaveBeenCalledWith("p1", { hostSessionIds: ["cand-1"], botId: "bot-new" }));
  });

  it("S0A O-6：已有 2 个会话且带 initialBotId 时不打开 SessionEditor 覆盖旧伙伴，而是强制绑定面板；绑定只走 bindProjectSessions 且 updateProjectSession 0 次", async () => {
    const sessions = [sess("s1", "统筹间", "bot-old"), sess("s2", "校样间", "bot-old")];
    const client = makeProjectClient(sessions);
    render(<ProjectFollowPage client={client as never} navTarget={{ key: "", view: "sessions", botId: "bot-new", seq: 1 }} />);
    const select = await screen.findByLabelText("统一指派伙伴", undefined, { timeout: 10000 }) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("bot-new"), { timeout: 5000 });
    // 必须显示「绑定现有会话」面板，而不是把既有会话的伙伴改成 bot-new 的编辑器
    expect(screen.getByRole("heading", { name: "绑定现有会话" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "保存会话设置" })).toBeNull();
    expect(screen.queryByLabelText("伙伴 BOT")).toBeNull();
    expect(screen.getByText(/已为你预选伙伴/)).toBeTruthy();

    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "绑定所选会话" }));
    await waitFor(() => expect(client.bindProjectSessions).toHaveBeenCalledWith("p1", { hostSessionIds: ["cand-1"], botId: "bot-new" }));
    expect(client.updateProjectSession).not.toHaveBeenCalled();
    expect(client.bindProjectSessions).toHaveBeenCalledTimes(1);
  });

  it("用户手动改选其它伙伴后 bots 再次更新，prev || initialBotId 不覆盖手选", async () => {
    const client = makeProjectClient([]);
    const base = {
      client: client as never,
      data: { project: proj, sessions: [] } as never,
      patch: vi.fn(),
      busy: false,
      run: (work: () => Promise<void>) => { void work(); },
      close: vi.fn(),
      initialBotId: "bot-new",
      botsPending: false,
    };
    const view = render(<BindSessions {...base} bots={botOptions.slice(0, 2)} />);
    const select = await screen.findByLabelText("统一指派伙伴", undefined, { timeout: 10000 }) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("bot-new"));
    fireEvent.change(select, { target: { value: "bot-old" } });
    expect(select.value).toBe("bot-old");
    view.rerender(<BindSessions {...base} bots={[...botOptions]} />);
    await waitFor(() => expect(Array.from(select.options).some((o) => o.value === "bot-third")).toBe(true));
    expect(select.value).toBe("bot-old");
  });
});

describe("O-1 / O-2 / Y-1 职能库 slug 与选中态前端行为", () => {
  it("O-2：sanitize 先截 64 再 trim 尾横线；suggestFunctionSlug 按已有 slug 去重并保证总长/尾字符合规", () => {
    const longRaw = "a".repeat(63) + "-b";
    const cleaned = sanitizeFunctionSlug(longRaw);
    expect(cleaned).toBe("a".repeat(63));
    expect(cleaned.endsWith("-")).toBe(false);
    expect(cleaned).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(suggestFunctionSlug("Layout Review")).toBe("layout-review");
    expect(suggestFunctionSlug("Layout Review", ["layout-review"])).toBe("layout-review-2");
    expect(suggestFunctionSlug("Layout Review", ["layout-review", "layout-review-2"])).toBe("layout-review-3");
    const maxBase = "b".repeat(64);
    const deduped = suggestFunctionSlug(maxBase, [maxBase]);
    expect(deduped.length).toBeLessThanOrEqual(64);
    expect(deduped.endsWith("-")).toBe(false);
    expect(deduped).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
  });

  it("O-2：手改 slug 为 1 位时显式中文报错中止提交，绝不静默替换为自动值", async () => {
    mockFunctionsFetch([brief()]);
    const client = enhancementsClient();
    render(<FunctionLibrary client={client} members={[]} inspect={vi.fn()} changed={vi.fn()} />);
    await screen.findByRole("button", { name: /封面审校/ });
    fireEvent.click(screen.getByRole("button", { name: "新建职能" }));
    const dialog = screen.getByRole("dialog", { name: "新建职能" });
    fireEvent.change(dialog.querySelector('input[name="name"]') as HTMLInputElement, { target: { value: "审查专家" } });
    const slugInput = dialog.querySelector('input[name="slug"]') as HTMLInputElement;
    fireEvent.change(slugInput, { target: { value: "a" } });
    expect(slugInput.value).toBe("a");
    fireEvent.change(dialog.querySelector('input[name="summary"]') as HTMLInputElement, { target: { value: "用途" } });
    fireEvent.change(dialog.querySelector('textarea[name="body"]') as HTMLTextAreaElement, { target: { value: "正文" } });
    fireEvent.click(screen.getByRole("button", { name: "保存为草稿" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("唯一标识需至少 2 位小写字母或数字组成");
    expect(slugInput.value).toBe("a");
    // 从未发起 POST（创建职能被前端校验拦下）
    const postCalls = vi.mocked(fetchSuperfish).mock.calls.filter(([path, init]) => path === "/functions" && (init as RequestInit | undefined)?.method === "POST");
    expect(postCalls).toHaveLength(0);
  });

  it("O-1：自动建议按已有 slug 去重；新建表单对冲突/SQL 报错给出中文兜底，不裸显 SQL", async () => {
    const existing = brief({ slug: "layout-review", name: "Layout Review" });
    mockFunctionsFetch([existing], { post: { ok: false, code: "FUNCTION_SLUG_CONFLICT", message: "唯一标识已被其它职能占用" } });
    render(<FunctionLibrary client={enhancementsClient()} members={[]} inspect={vi.fn()} changed={vi.fn()} />);
    await screen.findByRole("button", { name: /Layout Review/ });
    fireEvent.click(screen.getByRole("button", { name: "新建职能" }));
    const dialog = screen.getByRole("dialog", { name: "新建职能" });
    fireEvent.change(dialog.querySelector('input[name="name"]') as HTMLInputElement, { target: { value: "Layout Review" } });
    const slugInput = dialog.querySelector('input[name="slug"]') as HTMLInputElement;
    expect(slugInput.value).toBe("layout-review-2");
    fireEvent.change(dialog.querySelector('input[name="summary"]') as HTMLInputElement, { target: { value: "用途" } });
    fireEvent.change(dialog.querySelector('textarea[name="body"]') as HTMLTextAreaElement, { target: { value: "正文" } });
    fireEvent.click(screen.getByRole("button", { name: "保存为草稿" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("唯一标识已被其它职能占用");
    expect(alert.textContent).not.toContain("SQLITE");
  });

  it("O-1：真实旧后端返回 ERR_SQLITE_ERROR + UNIQUE 原文时前端转中文兜底，不把 SQL 文本展示给用户", async () => {
    mockFunctionsFetch([brief()], { post: { ok: false, code: "ERR_SQLITE_ERROR", message: "UNIQUE constraint failed: sf_functions.slug" } });
    render(<FunctionLibrary client={enhancementsClient()} members={[]} inspect={vi.fn()} changed={vi.fn()} />);
    await screen.findByRole("button", { name: /封面审校/ });
    fireEvent.click(screen.getByRole("button", { name: "新建职能" }));
    const dialog = screen.getByRole("dialog", { name: "新建职能" });
    fireEvent.change(dialog.querySelector('input[name="name"]') as HTMLInputElement, { target: { value: "Layout Review" } });
    fireEvent.change(dialog.querySelector('input[name="summary"]') as HTMLInputElement, { target: { value: "用途" } });
    fireEvent.change(dialog.querySelector('textarea[name="body"]') as HTMLTextAreaElement, { target: { value: "正文" } });
    fireEvent.click(screen.getByRole("button", { name: "保存为草稿" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("操作未完成，请检查填写内容或稍后重试");
    expect(alert.textContent).not.toMatch(/UNIQUE constraint failed|SQLITE/i);
  });

  it("Y-1：导入草稿后列表尚未含新 id 时显示「正在读取所选职能…」占位，不误显示第一个职能", async () => {
    const client = enhancementsClient();
    mockFunctionsFetch([brief()]);
    render(<FunctionLibrary client={client} members={[]} inspect={vi.fn()} changed={vi.fn()} />);
    await screen.findByRole("button", { name: /封面审校/ });
    fireEvent.click(screen.getByRole("button", { name: "导入职能" }));
    const area = await screen.findByLabelText("粘贴 SKILL.md 或 sffunction@1 JSON") as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: "---\nname: new-fn\n---\n# 新职能" } });
    fireEvent.click(screen.getByRole("button", { name: "导入为草稿" }));
    await screen.findByText("正在读取所选职能…");
    expect(screen.queryByText("封面审校", { selector: "article.fn-read h2" })).toBeNull();
    expect(screen.queryByRole("button", { name: "发布此版" })).toBeNull();
  });
});

describe("O-4 / O-5 / O-6 / Y-3 / Y-4 视觉、cap 挂载与交互回归", () => {
  it("O-4：.n1b-page 内 sf-btn-primary/sf-btn-danger 不再被裸 button reset 洗色，且有显式 token 规则", () => {
    // 静态规则：reset 排除 .sf-btn，且显式补回 primary/danger token 样式，死 CSS 已清
    expect(partnerStyles).toContain("button:not(.sf-btn)");
    expect(partnerStyles).not.toContain(".n1b-page :is(input,textarea,button) {");
    expect(partnerStyles).toContain(".n1b-page .sf-btn-primary { background:var(--sf-btn-primary-bg");
    expect(partnerStyles).toContain(".n1b-page .sf-btn-danger { color:var(--sf-danger");
    expect(partnerStyles).not.toContain("n1e-primary");
    expect(partnerStyles).not.toMatch(/\.n1b-page\s+button\s*\{[^}]*background\s*:\s*none/);

    render(
      <>
        <style>{controls}{partnerStyles}{galleryStyle}</style>
        <div className="n1b-page">
          <button type="button" className="sf-btn sf-btn-primary" data-testid="primary">主按钮</button>
          <button type="button" className="sf-btn sf-btn-danger" data-testid="danger">危险按钮</button>
        </div>
      </>,
    );
    const primary = getComputedStyle(screen.getByTestId("primary"));
    expect(primary.color).toContain("--sf-btn-primary-fg");
    expect(primary.color).not.toBe("inherit");
    const danger = getComputedStyle(screen.getByTestId("danger"));
    expect(danger.color).toContain("--sf-danger");
    expect(danger.color).not.toBe("inherit");
  });

  it("O-5：旧 FunctionLibrary 修订页不再嵌入已退役 FunctionDraftEditor，改为指向伙伴修订工作台；发布 trigger 仍直接落在真实 button 上", () => {
    const libSrc = readFileSync(join(process.cwd(), "src/client/stage-n1/partner-bot/FunctionLibrary.tsx"), "utf8");
    expect(libSrc).not.toContain("FunctionDraftEditor");
    expect(libSrc).toContain('data-testid="fn-revision-moved"');
    // Literal data-sf-cap attributes live directly on the real <button> element inside ConfirmPopover
    const popoverSrc = readFileSync(join(process.cwd(), "src/client/components/ConfirmPopover.tsx"), "utf8");
    expect(/<button[^>]*data-sf-cap="fn\.publish"/.test(popoverSrc)).toBe(true);
    expect(/<button[^>]*data-sf-cap="bot\.writer\.takeover"/.test(popoverSrc)).toBe(true);
  });

  it("O-6：名录卡片「· 草稿」为显式 15px 的 span，且 gallery 样式补 small 15px 双保险", async () => {
    expect(galleryStyle).toContain(".crew-line strong small{font-size:15px");
    mockFunctionsFetch([]);
    render(<PartnerBotPage client={botClient()} openSession={vi.fn()} enhancementsClient={enhancementsClient()} w3Client={w3Client()} />);
    await screen.findByText("云杉");
    fireEvent.click(screen.getByRole("button", { name: "云杉 · 伙伴资料" }));
    await screen.findByText("云杉的简介");
    fireEvent.click(within(screen.getByRole("region", { name: "它是谁" })).getByRole("button", { name: /编辑资料/ }));
    fireEvent.change(screen.getByLabelText("简介"), { target: { value: "草稿中的简介" } });
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    const marker = await screen.findByText(/· 草稿/);
    expect(marker.tagName).toBe("SPAN");
    expect((marker as HTMLElement).style.fontSize).toBe("15px");
    expect((marker as HTMLElement).style.lineHeight).toBe("22px");
  });

  it("Y-3：伙伴档案弹窗开着时点顶栏「职能库」会关闭档案弹窗并真正显示职能库", async () => {
    mockFunctionsFetch([]);
    render(<PartnerBotPage client={botClient()} openSession={vi.fn()} enhancementsClient={enhancementsClient()} w3Client={w3Client()} />);
    await screen.findByText("云杉");
    fireEvent.click(screen.getByRole("button", { name: "云杉 · 伙伴资料" }));
    await screen.findByText("云杉的简介");
    expect(screen.getByRole("dialog", { name: "云杉" })).toBeTruthy();
    // 模态弹窗打开时背景被 aria-hidden/inert，真实用户点击的是 DOM 里的顶栏按钮；这里按 DOM 定位触发同一 onClick。
    const libraryButton = Array.from(document.querySelectorAll("button")).find((button) => button.textContent?.trim() === "职能库");
    expect(libraryButton).toBeTruthy();
    fireEvent.click(libraryButton!);
    await screen.findByRole("button", { name: "新建职能" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "云杉" })).toBeNull());
    expect(screen.queryByText("云杉的简介")).toBeNull();
  });

  it("Y-4：legacy 记忆空态复用「前往项目绑定会话」直达按钮（先关伙伴弹窗再导航带 botId）", async () => {
    const fakeNav: SuperfishNavigator = { navigate: vi.fn(), onNavigate: vi.fn(() => () => {}) };
    const legacy = {
      getBotMemoryBuckets: vi.fn(async (botId: string) => ({
        botId, longTerm: [], projectShared: [], projectPersonal: [], personalMemoryModelSupported: false,
        personalMemoryModelNote: "", truncated: false, countNote: "",
      })),
    };
    const onCloseBot = vi.fn();
    render(<NavigatorProvider value={fakeNav}><MemoryBucketsSection botId="ink" client={legacy as never} onCloseBot={onCloseBot} /></NavigatorProvider>);
    await screen.findByText("还没有自身长期记忆。");
    await screen.findByText("暂未参与项目");
    fireEvent.click(screen.getByRole("button", { name: "前往项目绑定会话" }));
    expect(onCloseBot).toHaveBeenCalledTimes(1);
    expect(fakeNav.navigate).toHaveBeenCalledWith({ type: "project", key: "", view: "sessions", botId: "ink" });
  });
});
