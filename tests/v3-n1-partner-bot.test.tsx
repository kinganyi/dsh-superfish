// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PartnerBotPage } from "../src/client/stage-n1/partner-bot/index.tsx";
import type { BotPageApiClient, N1BotDetail } from "../src/shared/stage-n1-contracts.ts";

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

function fake(bots = sample()) {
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
  } satisfies BotPageApiClient;
}

const directory = () => within(screen.getByRole("complementary", { name: "伙伴名录" }));
const profile = () => within(screen.getByRole("region", { name: "它是谁" }));
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const search = (value: string) => fireEvent.change(screen.getByRole("searchbox"), { target: { value } });
const pick = (name: RegExp) => fireEvent.click(directory().getByRole("button", { name }));
const shared = () => fireEvent.click(screen.getByRole("tab", { name: /项目共享记忆/ }));

async function mount(client = fake()) {
  const openSession = vi.fn();
  const view = render(<PartnerBotPage client={client} openSession={openSession} />);
  await screen.findByText("整理访谈，核对引文。");
  return { client, openSession, ...view };
}

afterEach(cleanup);

describe("伙伴页 · 名录和资料", () => {
  it("按名字和定位过滤名录，保留服务端计数，空结果可清除", async () => {
    const { client } = await mount();
    expect(directory().getByText("职能 2 · 记忆 2")).toBeTruthy();
    expect(directory().getByRole("button", { pressed: true }).textContent).toContain("云杉");
    search("  ux ");
    expect(directory().queryByText("云杉")).toBeNull();
    expect(directory().getByText("小岚")).toBeTruthy();
    await screen.findByText("记录用户对原型的反馈。");
    search("杉");
    expect(directory().queryByText("小岚")).toBeNull();
    search("无匹配");
    expect(directory().getByText("没有匹配的伙伴")).toBeTruthy();
    click("清空搜索");
    expect(directory().getAllByRole("button")).toHaveLength(2);
    expect(client.listBotSummaries).toHaveBeenCalledTimes(1);
  });

  it("切换伙伴重取详情，缺少职能、记忆和会话时不沿用别人的内容", async () => {
    const { client } = await mount();
    pick(/小岚/);
    await screen.findByText("记录用户对原型的反馈。");
    expect(client.getBotDetail.mock.calls).toEqual([["ink"], ["lens"]]);
    expect(screen.queryByText("采访整理")).toBeNull();
    expect(screen.getByText(/还没有为这位伙伴添加职能/)).toBeTruthy();
    expect(screen.getByText(/还没有长期记忆/)).toBeTruthy();
    expect(screen.getByText(/还没有参与会话/)).toBeTruthy();
    shared();
    expect(screen.getByText(/目前没有项目共享记忆/)).toBeTruthy();
    expect(profile().queryByRole("img")).toBeNull();
  });

  it("后到的旧详情不能覆盖当前伙伴", async () => {
    const slow = Promise.withResolvers<N1BotDetail>();
    const client = fake();
    client.getBotDetail.mockReturnValueOnce(slow.promise);
    render(<PartnerBotPage client={client} openSession={vi.fn()} />);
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
    rerender(<PartnerBotPage client={fake(replacement)} openSession={openSession} />);
    await screen.findByText("整理访谈，核对引文。");
    await act(async () => { pending.resolve(sample()[0]); });
    expect(profile().getByText("松林")).toBeTruthy();
    expect(client.listBotSummaries).toHaveBeenCalledTimes(1);
    expect(button("编辑资料").hasAttribute("disabled")).toBe(false);
  });

  it("详情编号不匹配不展示其他伙伴数据，重新读取能恢复", async () => {
    const client = fake();
    client.getBotDetail.mockResolvedValueOnce(sample()[1]);
    render(<PartnerBotPage client={client} openSession={vi.fn()} />);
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
    click("遗忘");
    expect(document.activeElement).toBe(button("取消"));
    fireEvent.keyDown(button("取消"), { key: "Escape" });
    expect(document.activeElement).toBe(button("遗忘"));
    expect(client.forgetBotMemory).not.toHaveBeenCalled();
    expect(client.updateBotProfile).not.toHaveBeenCalled();
  });

  it("名字可直接编辑，空名禁存，改名后名录和详情均刷新", async () => {
    const { client } = await mount();
    search("云杉");
    fireEvent.click(profile().getByText("云杉"));
    fireEvent.change(screen.getByLabelText("名字"), { target: { value: "  " } });
    expect(button("保存").hasAttribute("disabled")).toBe(true);
    fireEvent.change(screen.getByLabelText("名字"), { target: { value: "  阿青 " } });
    fireEvent.change(screen.getByLabelText("简介"), { target: { value: "负责审稿。" } });
    click("保存");
    await screen.findByText("资料已保存");
    expect(client.updateBotProfile.mock.calls).toEqual([["ink", { name: "阿青", bio: "负责审稿。" }]]);
    expect(await directory().findByText("阿青")).toBeTruthy();
    expect(profile().getByText("负责审稿。")).toBeTruthy();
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
    render(<PartnerBotPage client={client} openSession={vi.fn()} />);
    await screen.findByText("还没有伙伴");
    expect(client.getBotDetail).not.toHaveBeenCalled();
    expect(screen.queryByText("编辑资料")).toBeNull();
  });

  it("名录和详情失败都能独立重试，不把错误堆栈展示给用户", async () => {
    const client = fake();
    client.listBotSummaries.mockRejectedValueOnce(new Error("network error"));
    client.getBotDetail.mockRejectedValueOnce(new Error("bad response"));
    render(<PartnerBotPage client={client} openSession={vi.fn()} />);
    await screen.findByText("无法读取伙伴名录");
    expect(screen.queryByText(/network error/)).toBeNull();
    click("重试");
    await screen.findByText("无法读取伙伴详情");
    click("重试");
    await screen.findByText("整理访谈，核对引文。");
    expect(client.listBotSummaries).toHaveBeenCalledTimes(2);
    expect(client.getBotDetail).toHaveBeenCalledTimes(2);
  });

  it("头像不可用时回退到名字首字", async () => {
    await mount();
    const image = profile().getByAltText("云杉的头像");
    expect(image.getAttribute("src")).toBe("/portrait.png");
    fireEvent.error(image);
    expect(profile().getByText("云")).toBeTruthy();
    expect(profile().queryByRole("img")).toBeNull();
  });
});

describe("伙伴页 · 职能、记忆与会话", () => {
  it("如实呈现服务端职能、版本、启用态和摘要，不提供虚假控制", async () => {
    await mount();
    const skills = within(screen.getByRole("region", { name: "职能" }));
    expect(skills.getAllByRole("article")).toHaveLength(2);
    const first = skills.getAllByRole("article")[0].textContent;
    for (const text of ["采访整理", "v2.1.4", "已启用", "保留原话中的语气。"]) expect(first).toContain(text);
    expect(skills.getByText("未启用")).toBeTruthy();
    expect(skills.queryByRole("switch")).toBeNull();
    expect(skills.queryByRole("button")).toBeNull();
  });

  it("两类记忆隔离显示，类型、项目、更新时间正确，键盘可切换", async () => {
    await mount();
    const own = screen.getByRole("tab", { selected: true });
    expect(own.textContent).toBe("自身长期记忆（1）");
    expect(screen.getByText("已置顶")).toBeTruthy();
    expect(screen.getByText("偏好")).toBeTruthy();
    expect(screen.queryByText("照片由受访者挑选。")).toBeNull();
    fireEvent.keyDown(own, { key: "ArrowRight" });
    const pane = within(screen.getByRole("tabpanel"));
    expect(screen.getByRole("tab", { selected: true }).textContent).toBe("项目共享记忆（1）");
    expect(pane.getByText("约定")).toBeTruthy();
    expect(pane.getByText("夏日特刊")).toBeTruthy();
    expect(pane.getByText("照片由受访者挑选。")).toBeTruthy();
    expect(pane.getByText(/更新于/).getAttribute("datetime")).toBe("2026-11-01T18:20:00.000Z");
    expect(screen.queryByText("访谈稿用第一人称。")).toBeNull();
  });

  it("遗忘先确认影响范围，取消不写，确认后保留当前页签并同步计数", async () => {
    const { client } = await mount();
    shared();
    click("遗忘");
    expect(screen.getByText(/夏日特刊.*其他伙伴/)).toBeTruthy();
    click("取消");
    expect(client.forgetBotMemory).not.toHaveBeenCalled();
    click("遗忘");
    click("确认遗忘");
    await screen.findByText(/目前没有项目共享记忆/);
    expect(client.forgetBotMemory.mock.calls).toEqual([["ink", "public"]]);
    expect(client.getBotDetail.mock.calls).toEqual([["ink"], ["ink"]]);
    expect(screen.getByRole("tab", { selected: true }).textContent).toBe("项目共享记忆（0）");
    expect(await directory().findByText("职能 2 · 记忆 1")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /自身长期/ }));
    expect(screen.getByText("访谈稿用第一人称。")).toBeTruthy();
  });

  it("切换页签清除旧确认，写入失败不谎报遗忘，重试目标正确", async () => {
    const { client } = await mount();
    client.forgetBotMemory.mockRejectedValueOnce(new Error("failed"));
    click("遗忘");
    shared();
    expect(screen.queryByText("确认遗忘")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: /自身长期/ }));
    click("遗忘");
    click("确认遗忘");
    await screen.findByText(/未能遗忘/);
    expect(screen.getByText("访谈稿用第一人称。")).toBeTruthy();
    expect(screen.queryByText("已遗忘这条记忆")).toBeNull();
    click("确认遗忘");
    await screen.findByText(/还没有长期记忆/);
    expect(client.forgetBotMemory.mock.calls).toEqual([["ink", "personal"], ["ink", "personal"]]);
  });

  it("写入等待时防止重复点击，刷新失败只重读不重复写入", async () => {
    const { client } = await mount();
    const pending = Promise.withResolvers<void>();
    const original = client.forgetBotMemory.getMockImplementation()!;
    client.forgetBotMemory.mockImplementationOnce(async (id, memoryId) => { await pending.promise; await original(id, memoryId); });
    client.getBotDetail.mockRejectedValueOnce(new Error("refresh failed"));
    click("遗忘");
    click("确认遗忘");
    expect(button("正在遗忘…").hasAttribute("disabled")).toBe(true);
    expect(directory().getByRole("button", { name: /小岚/ }).hasAttribute("disabled")).toBe(true);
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
    const { openSession } = await mount(fake(bots));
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
    expect(container.textContent).not.toMatch(excluded);
    click("编辑资料");
    shared();
    click("遗忘");
    expect(container.textContent).not.toMatch(excluded);
  });
});
