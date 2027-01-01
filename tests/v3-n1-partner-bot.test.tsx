// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PartnerBotPage } from "../src/client/stage-n1/partner-bot/index.tsx";
import type { BotPageApiClient, N1BotDetail } from "../src/shared/stage-n1-contracts.ts";
import type { BotEnhancementsClient, N1BotMemoryBuckets } from "../src/shared/n1-bot-overview-contract.ts";

function sample(): N1BotDetail[] {
  return [{
    botId: "ink", name: "云杉", tagline: "文字编辑", bio: "整理访谈，核对引文。", avatarUrl: "/portrait.png",
    skills: [
      { skillId: "edit", title: "采访整理", version: "v2.1.4", enabled: true, summary: "保留原话中的语气。" },
      { skillId: "audit", title: "勘误", version: "v1.0.3", enabled: false, summary: "检查日期与姓名。" },
    ],
    longTermMemories: [{
      id: "personal", projectId: null, scopeLabel: "自己", kindLabel: "偏好", pinned: true,
      body: "访谈稿用第一人称。", updatedAt: "2026-10-04T10:20:00.000Z",
    }],
    projectMemories: [{
      id: "public", projectId: "book", scopeLabel: "夏日特刊", kindLabel: "约定", pinned: false,
      body: "照片由受访者挑选。", updatedAt: "2026-11-01T18:20:00.000Z",
    }],
    activeSessions: [
      { projectId: "book", projectName: "夏日特刊", sessionUid: "local-001", hostSessionId: "native-983",
        sessionTitle: "采访初稿", roleTitle: "主笔", status: "active" },
      { projectId: null, projectName: null, sessionUid: "local-002", hostSessionId: null,
        sessionTitle: "校对合订本", roleTitle: "校对", status: "idle" },
    ],
  }, {
    botId: "lens", name: "小岚", tagline: "UX 研究", bio: "记录用户对原型的反馈。", avatarUrl: null,
    skills: [], longTermMemories: [], projectMemories: [], activeSessions: [],
  }];
}

type TestBotClient = BotPageApiClient & { bots: N1BotDetail[] };

function bucketItem(memory: N1BotDetail["longTermMemories"][number]): N1BotMemoryBuckets["longTerm"][number] {
  return {
    entryId: memory.id,
    title: memory.scopeLabel || memory.kindLabel,
    excerpt: memory.body,
    kind: "fact",
    kindLabel: memory.kindLabel,
    updatedAt: memory.updatedAt,
    pinned: memory.pinned,
  };
}

function makeEnhancements(bots: N1BotDetail[]): BotEnhancementsClient {
  return {
    getBotMemoryBuckets: vi.fn(async (botId: string) => {
      const bot = bots.find(item => item.botId === botId);
      if (!bot) throw new Error("missing partner");
      const snapshot = structuredClone(bot);
      const groups = new Map<string, { projectId: string; projectName: string; items: ReturnType<typeof bucketItem>[] }>();
      for (const memory of snapshot.projectMemories) {
        const projectId = memory.projectId ?? "unknown";
        let group = groups.get(projectId);
        if (!group) {
          group = { projectId, projectName: memory.scopeLabel || projectId, items: [] };
          groups.set(projectId, group);
        }
        group.items.push(bucketItem(memory));
      }
      return {
        botId,
        longTerm: snapshot.longTermMemories.map(bucketItem),
        projectShared: [...groups.values()],
        projectPersonal: [],
        personalMemoryModelSupported: false,
        personalMemoryModelNote: "当前记忆库尚未区分项目内个人记忆与全员共享记忆，项目内记忆统一归入上方共享记忆展示",
        truncated: false,
        countNote: "统计口径：测试夹具按活跃项目汇总。",
      };
    }),
    listBotFunctions: vi.fn(async (botId: string) => ({ botId, avoidText: "", functions: [] })),
    listAvailableFunctions: vi.fn(async () => []),
    mountBotFunction: vi.fn(async (botId: string, functionId: string) => ({ botId, functionId })),
    unmountBotFunction: vi.fn(async (botId: string, functionId: string) => ({ botId, functionId })),
    exportFunctionMarkdown: vi.fn(async (functionId: string) => ({ functionId, name: "", markdown: "" })),
    importFunctionDraft: vi.fn(async () => ({
      functionId: "", revisionId: "", name: "", slug: "", summary: "", level: "", status: "draft",
      revision: 1, revisionStatus: null, acceptance: [], liveRevision: null, liveRevisionId: null, functionStatus: "draft",
    })),
    publishFunctionRevision: vi.fn(async (input: { functionId: string; revision: number; confirmed: boolean }) => ({
      functionId: input.functionId, name: "", level: "", status: "published", revision: input.revision,
      revisionId: "", revisionStatus: "published", acceptance: [], verified: true,
    })),
  };
}

function fake(bots = sample()): TestBotClient {
  function find(id: string) {
    const bot = bots.find(bot => bot.botId === id);
    if (!bot) throw new Error("missing partner");
    return bot;
  }
  return {
    listBotSummaries: vi.fn(async () => bots.map(bot => ({
      botId: bot.botId, name: bot.name, tagline: bot.tagline, avatarUrl: bot.avatarUrl,
      skillCount: bot.skills.length, memoryCount: bot.longTermMemories.length + bot.projectMemories.length,
    }))),
    getBotDetail: vi.fn(async (id: string) => structuredClone(find(id))),
    updateBotProfile: vi.fn(async (id: string, changes: { name?: string; bio?: string }) => {
      Object.assign(find(id), changes);
      return structuredClone(find(id));
    }),
    forgetBotMemory: vi.fn(async (id: string, memoryId: string) => {
      const bot = find(id);
      bot.longTermMemories = bot.longTermMemories.filter(entry => entry.id !== memoryId);
      bot.projectMemories = bot.projectMemories.filter(entry => entry.id !== memoryId);
    }),
    bots,
  } satisfies TestBotClient;
}

const directory = () => within(screen.getByRole("region", { name: "伙伴名录" }));
const profile = () => within(screen.getByRole("region", { name: "它是谁" }));
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const search = (value: string) => fireEvent.change(screen.getByRole("searchbox",{name:"搜索伙伴"}), { target: { value } });
function pick(name: RegExp) {
  const close=document.querySelector(".crew-popup .sf-dialog-close");
  if(close) fireEvent.click(close);
  fireEvent.click(directory().getByRole("button",{name:new RegExp(name.source+" · 伙伴资料")}));
}
const photo=()=>within(screen.getByRole("group",{name:"伙伴头像"}));

async function mount(client = fake(), query = '') {
  const openSession = vi.fn();
  const enh = makeEnhancements(client.bots);
  const view = render(<PartnerBotPage client={client} openSession={openSession} enhancementsClient={enh} />);
  await screen.findByText("云杉");
  if(query)search(query);
  pick(/云杉/);
  await screen.findByText("整理访谈，核对引文。");
  return { client, enh, openSession, ...view };
}

afterEach(cleanup);

describe("伙伴页 · 名录和资料", () => {
  it("按名字和定位过滤名录，保留服务端计数，空结果可清除", async () => {
    const { client } = await mount();
    fireEvent.click(document.querySelector(".crew-popup .sf-dialog-close")!);
    expect(directory().getByText("职能 2")).toBeTruthy();
    expect(directory().getByText("记忆 2")).toBeTruthy();
    expect(directory().getByRole("button", { name: "云杉 · 伙伴资料" })).toBeTruthy();
    search("  ux ");
    expect(directory().queryByText("云杉")).toBeNull();
    expect(directory().getByText("小岚")).toBeTruthy();
    expect(client.getBotDetail).toHaveBeenCalledTimes(1);
    search("杉");
    expect(directory().queryByText("小岚")).toBeNull();
    search("无匹配");
    expect(directory().getByText("没有匹配的伙伴")).toBeTruthy();
    click("清空搜索");
    expect(directory().getAllByRole("button",{name:/ · 伙伴资料$/})).toHaveLength(2);
    expect(client.listBotSummaries).toHaveBeenCalledTimes(1);
  });

  it("切换伙伴重取详情，缺少职能、记忆和会话时不沿用别人的内容", async () => {
    const { client } = await mount();
    pick(/小岚/);
    await screen.findByText("记录用户对原型的反馈。");
    expect(client.getBotDetail.mock.calls).toEqual([["ink"], ["lens"]]);
    expect(screen.queryByText("采访整理")).toBeNull();
    click("已挂载职能");await screen.findByText("还没有挂载职能");
    click("项目会话");
    expect(screen.getByText(/还没有参与会话/)).toBeTruthy();
    click("记忆");
    const region = screen.getByRole("region", { name: "伙伴记忆" });
    await waitFor(() => expect(within(region).getByText("还没有自身长期记忆。")).toBeTruthy());
    expect(within(region).queryByText("访谈稿用第一人称。")).toBeNull();
    expect(within(region).queryByText("照片由受访者挑选。")).toBeNull();
    expect(within(region).getByText("还没有参与任何项目，暂无共享记忆。")).toBeTruthy();
    expect(within(region).getByText("当前记忆库尚未区分项目内个人记忆与全员共享记忆，项目内记忆统一归入上方共享记忆展示")).toBeTruthy();
    expect(photo().queryByRole("img")).toBeNull();
  });

  it("后到的旧详情不能覆盖当前伙伴", async () => {
    const slow = Promise.withResolvers<N1BotDetail>();
    const client = fake();
    client.getBotDetail.mockReturnValueOnce(slow.promise);
    render(<PartnerBotPage client={client} openSession={vi.fn()} enhancementsClient={makeEnhancements(client.bots)} />);
    await screen.findByText("云杉");pick(/云杉/);
    await screen.findByText("正在读取伙伴详情…");
    pick(/小岚/);
    await screen.findByText("记录用户对原型的反馈。");
    await act(async () => { slow.resolve(sample()[0]); });
    expect(profile().getByText("小岚")).toBeTruthy();
    expect(screen.queryByText("采访整理")).toBeNull();
  });

  it("切换数据源后，上一份草稿和迟到的保存结果不会覆盖同编号的新资料", async () => {
    const { client, rerender, openSession } = await mount();
    const pending = Promise.withResolvers<N1BotDetail>();
    client.updateBotProfile.mockReturnValueOnce(pending.promise);
    click("编辑资料");
    fireEvent.change(screen.getByLabelText("名字"), { target: { value: "旧名字" } });
    click("保存");
    const replacement = sample();
    replacement[0].name = "松林";
    const nextClient = fake(replacement);
    rerender(<PartnerBotPage client={nextClient} openSession={openSession} enhancementsClient={makeEnhancements(replacement)} />);
    await screen.findByText("整理访谈，核对引文。", undefined, { timeout: 15000 });
    await act(async () => { pending.resolve(sample()[0]); });
    expect(profile().getByText("松林")).toBeTruthy();
    expect(client.listBotSummaries).toHaveBeenCalledTimes(1);
    expect(button("编辑资料").hasAttribute("disabled")).toBe(false);
  });

  it("详情编号不匹配不展示其他伙伴数据，重新读取能恢复", async () => {
    const client = fake();
    client.getBotDetail.mockResolvedValueOnce(sample()[1]);
    render(<PartnerBotPage client={client} openSession={vi.fn()} enhancementsClient={makeEnhancements(client.bots)} />);
    await screen.findByText("云杉");pick(/云杉/);
    await screen.findByText("无法读取伙伴详情");
    expect(screen.queryByText("记录用户对原型的反馈。")).toBeNull();
    click("重试");
    await screen.findByText("整理访谈，核对引文。");
  });

  it("键盘退出编辑和遗忘确认后将焦点还给触发按钮", async () => {
    const { client } = await mount();
    click("编辑资料");
    expect(document.activeElement).toBe(screen.getByLabelText("名字"));
    fireEvent.keyDown(screen.getByLabelText("名字"), { key: "Escape" });
    expect(document.activeElement).toBe(button("编辑资料"));
    click("记忆");
    const memoryArticle = (await screen.findByText("访谈稿用第一人称。")).closest("article") as HTMLElement;
    fireEvent.click(within(memoryArticle).getByRole("button", { name: "遗忘" }));
    expect(document.activeElement).toBe(within(screen.getByRole("group", { name: "确认遗忘" })).getByRole("button", { name: "取消" }));
    fireEvent.keyDown(screen.getByRole("button", { name: "取消" }), { key: "Escape" });
    expect(screen.queryByRole("group", { name: "确认遗忘" })).toBeNull();
    expect(document.activeElement).toBe(within((await screen.findByText("访谈稿用第一人称。")).closest("article") as HTMLElement).getByRole("button", { name: "遗忘" }));
    expect(client.forgetBotMemory).not.toHaveBeenCalled();
    expect(client.updateBotProfile).not.toHaveBeenCalled();
  });

  it("名字可直接编辑，空名禁存，改名后名录和详情均刷新", async () => {
    const { client } = await mount(fake(), "云杉");
    fireEvent.click(profile().getByText("云杉"));
    fireEvent.change(screen.getByLabelText("名字"), { target: { value: "  " } });
    expect(button("保存").hasAttribute("disabled")).toBe(true);
    fireEvent.change(screen.getByLabelText("名字"), { target: { value: "  阿青 " } });
    fireEvent.change(screen.getByLabelText("简介"), { target: { value: "负责审稿。" } });
    click("保存");
    await screen.findByText("资料已保存");
    expect(client.updateBotProfile.mock.calls).toEqual([["ink", { name: "阿青", bio: "负责审稿。" }]]);
    expect(profile().getByText("负责审稿。")).toBeTruthy();
    fireEvent.click(document.querySelector(".crew-popup .sf-dialog-close")!);
    expect(await directory().findByText("阿青")).toBeTruthy();
    expect(client.listBotSummaries).toHaveBeenCalledTimes(2);
    expect(client.getBotDetail).toHaveBeenCalledTimes(2);
  });

  it("保存失败保留草稿；切走不串资料，切回可继续、取消不会写入", async () => {
    const { client } = await mount();
    client.updateBotProfile.mockRejectedValueOnce(new Error("rejected"));
    click("编辑资料");
    fireEvent.change(screen.getByLabelText("简介"), { target: { value: "未提交的简介" } });
    click("保存");
    await screen.findByText(/资料未保存/);
    pick(/小岚/);
    await screen.findByText("记录用户对原型的反馈。");
    expect(screen.queryByDisplayValue("未提交的简介")).toBeNull();
    pick(/云杉/);
    await screen.findByDisplayValue("未提交的简介");
    click("取消");
    expect(profile().getByText("整理访谈，核对引文。")).toBeTruthy();
    expect(client.updateBotProfile).toHaveBeenCalledTimes(1);
  });

  it("真实空名录不发详情请求", async () => {
    const client = fake([]);
    render(<PartnerBotPage client={client} openSession={vi.fn()} enhancementsClient={makeEnhancements(client.bots)} />);
    await screen.findByText("还没有伙伴");
    expect(client.getBotDetail).not.toHaveBeenCalled();
    expect(screen.queryByText("编辑资料")).toBeNull();
  });

  it("名录和详情失败都能独立重试，不把错误堆栈展示给用户", async () => {
    const client = fake();
    client.listBotSummaries.mockRejectedValueOnce(new Error("network error"));
    client.getBotDetail.mockRejectedValueOnce(new Error("bad response"));
    render(<PartnerBotPage client={client} openSession={vi.fn()} enhancementsClient={makeEnhancements(client.bots)} />);
    await screen.findByText("无法读取伙伴名录");
    expect(screen.queryByText(/network error/)).toBeNull();
    click("重试");
    await screen.findByText("云杉");pick(/云杉/);
    await screen.findByText("无法读取伙伴详情");
    click("重试");
    await screen.findByText("整理访谈，核对引文。");
    expect(client.listBotSummaries).toHaveBeenCalledTimes(2);
    expect(client.getBotDetail).toHaveBeenCalledTimes(2);
  });

  it("默认头像使用机器人，不被后端旧头像地址覆盖", async () => {
    await mount();
    const group = screen.getByRole("group", { name: "伙伴头像" });
    const robot = group.querySelector("svg.sf-crew-diver");
    expect(robot).toBeTruthy();
    expect(robot?.querySelector(".sf-crew-gaze")).toBeTruthy();
    expect(robot?.querySelector(".sf-crew-dive")).toBeTruthy();
    expect(photo().queryByRole("img")).toBeNull();
  });
});

describe("伙伴页 · 职能、记忆与会话", () => {
  it("如实呈现服务端职能、版本、启用态和摘要，不提供虚假控制", async () => {
    await mount();
    click("已挂载职能");
    await screen.findByText("采访整理");
    const skills = within(screen.getByRole("region", { name: "职能" }));
    expect(skills.getAllByRole("article")).toHaveLength(2);
    const first = skills.getAllByRole("article")[0].textContent;
    for (const text of ["采访整理", "v2.1.4", "已启用", "保留原话中的语气。"]) expect(first).toContain(text);
    expect(skills.getByText("未启用")).toBeTruthy();
    expect(skills.queryByRole("switch")).toBeNull();
    expect(skills.queryByRole("button")).toBeNull();
  });

  it("两类记忆分区独立展示，类型、项目、更新时间正确", async () => {
    await mount();
    click("记忆");
    const region = screen.getByRole("region", { name: "伙伴记忆" });
    await within(region).findByText("访谈稿用第一人称。");
    expect(within(region).getByRole("heading", { name: /自身长期记忆/ })).toBeTruthy();
    expect(within(region).getByRole("heading", { name: /参与项目的共享记忆/ })).toBeTruthy();
    const own = within(region).getByText("访谈稿用第一人称。").closest("article") as HTMLElement;
    expect(within(own).getByText("偏好")).toBeTruthy();
    expect(within(own).getByText("已置顶")).toBeTruthy();
    expect(within(own).queryByText("照片由受访者挑选。")).toBeNull();
    expect(own.querySelector("time")?.getAttribute("datetime")).toBe("2026-10-04T10:20:00.000Z");
    const sharedArticle = within(region).getByText("照片由受访者挑选。").closest("article") as HTMLElement;
    expect(within(sharedArticle).getByText("约定")).toBeTruthy();
    expect(within(sharedArticle).getByText("夏日特刊")).toBeTruthy();
    expect(sharedArticle.querySelector("time")?.getAttribute("datetime")).toBe("2026-11-01T18:20:00.000Z");
    expect(within(region).getByText("当前记忆库尚未区分项目内个人记忆与全员共享记忆，项目内记忆统一归入上方共享记忆展示")).toBeTruthy();
    expect(within(region).queryByText("云杉个人项目记忆")).toBeNull();
    expect(within(region).getByText("访谈稿用第一人称。")).toBeTruthy();
  });

  it("遗忘先确认影响范围，取消不写，确认后同步刷新分桶与计数（仅自身记忆可遗忘，项目共享不渲染遗忘按钮）", async () => {
    const { client } = await mount();
    click("记忆");
    const region = screen.getByRole("region", { name: "伙伴记忆" });
    await within(region).findByText("访谈稿用第一人称。");
    const sharedArticle = () => within(region).getByText("照片由受访者挑选。").closest("article") as HTMLElement;
    const ownArticle = () => within(region).getByText("访谈稿用第一人称。").closest("article") as HTMLElement;
    expect(within(sharedArticle()).queryByRole("button", { name: "遗忘" })).toBeNull();
    fireEvent.click(within(ownArticle()).getByRole("button", { name: "遗忘" }));
    expect(screen.getByText(/这位伙伴将不再使用这条记忆/)).toBeTruthy();
    fireEvent.click(within(screen.getByRole("group", { name: "确认遗忘" })).getByRole("button", { name: "取消" }));
    expect(client.forgetBotMemory).not.toHaveBeenCalled();
    fireEvent.click(within(ownArticle()).getByRole("button", { name: "遗忘" }));
    fireEvent.click(screen.getByRole("button", { name: "确认遗忘" }));
    await waitFor(() => expect(within(region).queryByText("访谈稿用第一人称。")).toBeNull());
    expect(client.forgetBotMemory.mock.calls).toEqual([["ink", "personal"]]);
    expect(within(region).getByText("照片由受访者挑选。")).toBeTruthy();
    fireEvent.click(document.querySelector(".crew-popup .sf-dialog-close")!);
    expect(await directory().findByText(/记忆\s*1/)).toBeTruthy();
  });

  it("切换条目清除旧确认，写入失败不谎报遗忘，重试目标正确", async () => {
    const { client } = await mount();
    click("记忆");
    const region = screen.getByRole("region", { name: "伙伴记忆" });
    await within(region).findByText("访谈稿用第一人称。");
    const ownArticle = () => within(region).getByText("访谈稿用第一人称。").closest("article") as HTMLElement;
    const sharedArticle = () => within(region).getByText("照片由受访者挑选。").closest("article") as HTMLElement;
    fireEvent.click(within(ownArticle()).getByRole("button", { name: "遗忘" }));
    expect(within(region).getByText(/这位伙伴将不再使用这条记忆/)).toBeTruthy();
    expect(within(sharedArticle()).queryByRole("button", { name: "遗忘" })).toBeNull();
    fireEvent.click(within(screen.getByRole("group", { name: "确认遗忘" })).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("group", { name: "确认遗忘" })).toBeNull();
    expect(client.forgetBotMemory).not.toHaveBeenCalled();

    client.forgetBotMemory.mockRejectedValueOnce(new Error("failed"));
    fireEvent.click(within(ownArticle()).getByRole("button", { name: "遗忘" }));
    fireEvent.click(screen.getByRole("button", { name: "确认遗忘" }));
    await waitFor(() => expect(within(region).getByRole("alert")).toBeTruthy());
    expect(within(region).getByRole("alert").textContent).toContain("未能遗忘");
    expect(within(region).getByText("访谈稿用第一人称。")).toBeTruthy();
    expect(client.getBotDetail).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("已遗忘这条记忆")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "确认遗忘" }));
    await waitFor(() => expect(within(region).queryByText("访谈稿用第一人称。")).toBeNull());
    expect(client.forgetBotMemory.mock.calls).toEqual([["ink", "personal"], ["ink", "personal"]]);
  });

  it("写入等待时防止重复点击，刷新失败只重读不重复写入", async () => {
    const { client } = await mount();
    click("记忆");
    const region = screen.getByRole("region", { name: "伙伴记忆" });
    await within(region).findByText("访谈稿用第一人称。");
    const pending = Promise.withResolvers<void>();
    const original = client.forgetBotMemory.getMockImplementation()!;
    client.forgetBotMemory.mockImplementationOnce(async (id, memoryId) => { await pending.promise; await original(id, memoryId); });
    client.getBotDetail.mockRejectedValueOnce(new Error("refresh failed"));
    const ownArticle = within(region).getByText("访谈稿用第一人称。").closest("article") as HTMLElement;
    fireEvent.click(within(ownArticle).getByRole("button", { name: "遗忘" }));
    fireEvent.click(screen.getByRole("button", { name: "确认遗忘" }));
    expect(button("正在遗忘…").hasAttribute("disabled")).toBe(true);
    expect(document.querySelector('button[aria-label="小岚 · 伙伴资料"]')?.hasAttribute("disabled")).toBe(true);
    await act(async () => { pending.resolve(); });
    await screen.findByText("详情刷新失败");
    expect(screen.queryByText("访谈稿用第一人称。")).toBeNull();
    click("重试");
    await waitFor(() => expect(screen.queryByText("详情刷新失败")).toBeNull());
    expect(client.forgetBotMemory).toHaveBeenCalledTimes(1);
    expect(client.getBotDetail).toHaveBeenCalledTimes(3);
  });

  it("传原生编号打开对话，无原生编号时禁用且说明原因", async () => {
    const { openSession } = await mount();
    click("项目会话");
    const sessions = within(screen.getByRole("region", { name: "会话" }));
    expect(sessions.getByText("夏日特刊")).toBeTruthy();
    expect(sessions.getByText("采访初稿")).toBeTruthy();
    expect(sessions.getByText("主笔")).toBeTruthy();
    expect(sessions.getByText("运行中")).toBeTruthy();
    const [linked, missing] = sessions.getAllByRole("button", { name: "打开对话" });
    expect(missing.hasAttribute("disabled")).toBe(true);
    expect(sessions.getByText("未关联原生对话")).toBeTruthy();
    fireEvent.click(missing);
    fireEvent.click(linked);
    expect(openSession.mock.calls).toEqual([["native-983"]]);
  });

  it("打开失败可重试，空白编号与缺失编号等价", async () => {
    const bots = sample();
    bots[0].activeSessions[1].hostSessionId = "   ";
    const { openSession } = await mount(fake(bots));click("项目会话");
    openSession.mockImplementationOnce(() => { throw new Error("not open"); });
    const [linked, missing] = screen.getAllByRole("button", { name: "打开对话" });
    expect(missing.hasAttribute("disabled")).toBe(true);
    fireEvent.click(linked);
    await screen.findByText(/未能打开/);
    fireEvent.click(linked);
    expect(screen.queryByText(/未能打开/)).toBeNull();
    expect(openSession.mock.calls).toEqual([["native-983"], ["native-983"]]);
  });

  it("浏览、编辑与确认态不展示编排配置或技术标识", async () => {
    const { container } = await mount();
    const excluded = /工作线|执行模型|推进组|设备|位置选择|岗位任命|sessionUid|Owner|您|local-001|native-983/;
    expect(container.ownerDocument.body.textContent).not.toMatch(excluded);
    click("编辑资料");
    click("记忆");
    await within(screen.getByRole("region", { name: "伙伴记忆" })).findByText("访谈稿用第一人称。");
    const memoryArticle = screen.getByText("访谈稿用第一人称。").closest("article") as HTMLElement;
    fireEvent.click(within(memoryArticle).getByRole("button", { name: "遗忘" }));
    expect(screen.getByRole("group", { name: "确认遗忘" })).toBeTruthy();
    expect(container.ownerDocument.body.textContent).not.toMatch(excluded);
  });
});
