// @vitest-environment jsdom
/**
 * R-53 regression suite — "ready to chat out of the box" One Self defaults + Star-side onboarding guide.
 *
 * Covers:
 * 1. identity page is clean (no capability grids, no raw onboarding buttons)
 * 2. real replies carry no demo label, only a real demo turn does
 * 3. reopening restores saved chat history
 * 4. full-history POST responses never duplicate bubbles
 * 5. late initial history never overwrites a locally started conversation
 * 6. chat POST timeout is model-friendly (>= 120s), 20s pending is not aborted
 * 7. model context summary injects projects + aiVisible memories, never private rows, tolerates failures
 * 8. guide dialog: two real cards, single-dialog exclusivity with wizard / ingest
 * 9. guide trigger mounts in the shell header left of Star; all new font sizes >= 15px
 * 10. HomeView ignores a stale `onboarding` prop; sincere empty-state hint at 15px
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HomeView, HOME_CHAT_TIMEOUT_MS } from "../src/client/agent/home/HomeView.tsx";
import { OneSelfHomeProduction } from "../src/client/agent/home/OneSelfHomeProduction.tsx";
import {
  GUIDE_TASK_GROUPS,
  ONBOARDING_GUIDE_CSS,
  OnboardingGuideEntry,
} from "../src/client/onboarding/OnboardingGuideEntry.tsx";
import { StageN1Shell } from "../src/client/stage-n1/shell/index.tsx";
import { shellStyles } from "../src/client/stage-n1/shell/shellStyles.ts";
import { createStageN1Clients } from "../src/client/stage-n1/api-client.ts";
import {
  buildOneSelfContextSummary,
  createWave2OneSelfModelPort,
} from "../src/host/adapters/wave2-production-ports.ts";

function okEnvelope(data: unknown): Response {
  return {
    status: 200,
    ok: true,
    json: async () => ({ ok: true, data, error: null }),
  } as unknown as Response;
}

const PROD_OVERVIEW = {
  personaVersion: "v3",
  onlineLabel: "在线",
  capabilitySummary: { mounted: 14, needConfirm: 2 },
  bodies: [
    { key: "home", label: "主页长驻会话", statusText: "在线", online: true },
    { key: "orb", label: "随身球/浮窗", statusText: "在线", online: true },
  ],
  greeting: "我是超级肥鱼。今天想先看成果，还是跟我聊聊？",
  inboxCounts: { artifact: 0, grant: 0, memory: 0, question: 0 },
  pinnedProjects: [],
  portraitAssetMap: {},
};

const EMPTY_COUNTS = { artifact: 0, grant: 0, memory: 0, question: 0 };

type FetchHandler = (
  url: string,
  method: string,
  init?: RequestInit,
  body?: Record<string, unknown> | null,
) => Promise<Response> | Response | undefined;

function stubFetch(handler: FetchHandler): void {
  const impl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : String((input as { url?: string }).url ?? input);
    const method = (init?.method ?? "GET").toUpperCase();
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        body = null;
      }
    }
    const out = await handler(url, method, init, body);
    return out ?? okEnvelope({});
  });
  vi.stubGlobal("fetch", impl);
}

interface HomeMockOptions {
  readonly messages?: readonly unknown[];
  readonly turns?: readonly unknown[];
  readonly onGetChat?: () => Promise<Response> | Response;
  readonly onPost?: (
    body: Record<string, unknown> | null,
    init?: RequestInit,
  ) => Promise<Response> | Response;
}

function homeHandler(options: HomeMockOptions): FetchHandler {
  return (url, method, init, body) => {
    const path = url.split("?")[0] ?? url;
    if (path.endsWith("/home/overview") && method === "GET") return okEnvelope(PROD_OVERVIEW);
    if (path.endsWith("/home/inbox") && method === "GET") return okEnvelope({ items: [], counts: EMPTY_COUNTS });
    if (path.endsWith("/home/chat") && method === "GET") {
      if (options.onGetChat) return options.onGetChat();
      return okEnvelope({
        messages: options.messages ?? [],
        turns: options.turns ?? [],
        demoModeLabel: "主页对话",
      });
    }
    if (path.endsWith("/home/chat") && method === "POST" && options.onPost) {
      return options.onPost(body, init);
    }
    return undefined;
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("R-53 ready-to-chat One Self home", () => {
  it("1) identity page keeps persona/online only: no capability grids, no raw onboarding entry", async () => {
    stubFetch(homeHandler({ messages: [], turns: [] }));
    render(createElement(OneSelfHomeProduction, {}));
    expect(screen.getByRole("button", { name: "对话" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "身份与状态" }));
    expect(screen.queryByText("挂载能力")).toBeNull();
    expect(screen.queryByText("需确认能力")).toBeNull();
    expect(screen.queryByTestId("onboarding-production-entry")).toBeNull();
    expect(screen.queryByRole("button", { name: "一键初始化" })).toBeNull();
    expect(screen.queryByRole("button", { name: "目录初建" })).toBeNull();
    expect(screen.getByText("人格与品味版本")).toBeTruthy();
    expect(screen.getByText("在线状态")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("persona-version").textContent).toBe("v3"));
  });

  it("2) real replies carry no demo label; only a real demo turn shows it", async () => {
    const replies: Array<Record<string, unknown>> = [
      {
        turnId: "t1",
        turns: [{ turnId: "t1", demoModeLabel: "主页对话" }],
        messages: [
          { messageId: "m-u1", turnId: "t1", role: "user", kind: "text", text: "你好" },
          { messageId: "m-a1", turnId: "t1", role: "assistant", kind: "text", text: "你好，我在。" },
        ],
      },
      {
        turnId: "t2",
        turns: [{ turnId: "t2", demoModeLabel: "样板本地演示流（非外部模型调用）" }],
        messages: [
          { messageId: "m-u2", turnId: "t2", role: "user", kind: "text", text: "再试一条" },
          { messageId: "m-a2", turnId: "t2", role: "assistant", kind: "text", text: "这是样板演示的回复。" },
        ],
      },
    ];
    stubFetch(homeHandler({
      messages: [],
      turns: [],
      onPost: () => okEnvelope(replies.shift() ?? {}),
    }));
    render(createElement(HomeView, { apiBase: "/superfish/api/v3" }));
    const input = screen.getByTestId("home-chat-input");
    fireEvent.change(input, { target: { value: "你好" } });
    fireEvent.click(screen.getByTestId("home-chat-send"));
    await screen.findByText("你好，我在。");
    expect(screen.queryByText("样板本地演示流（非外部模型调用）")).toBeNull();

    fireEvent.change(input, { target: { value: "再试一条" } });
    await waitFor(() => expect((screen.getByTestId("home-chat-send") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("home-chat-send"));
    await screen.findByText("这是样板演示的回复。");
    expect(screen.getByText("样板本地演示流（非外部模型调用）")).toBeTruthy();
  });

  it("3) closing and reopening restores the saved chat history (4 messages, each exactly once)", async () => {
    const messages = [
      { messageId: "m1", turnId: "t1", role: "user", kind: "text", text: "第一问" },
      { messageId: "m2", turnId: "t1", role: "assistant", kind: "text", text: "第一答" },
      { messageId: "m3", turnId: "t2", role: "user", kind: "text", text: "第二问" },
      { messageId: "m4", turnId: "t2", role: "assistant", kind: "text", text: "第二答" },
    ];
    const turns = [
      { turnId: "t1", demoModeLabel: "主页对话" },
      { turnId: "t2", demoModeLabel: "主页对话" },
    ];
    stubFetch(homeHandler({ messages, turns }));

    const first = render(createElement(HomeView, { apiBase: "/superfish/api/v3" }));
    await waitFor(() => expect(screen.getAllByText("第二答").length).toBe(1));
    for (const text of ["第一问", "第一答", "第二问", "第二答"]) {
      expect(screen.getAllByText(text).length).toBe(1);
    }
    first.unmount();

    render(createElement(HomeView, { apiBase: "/superfish/api/v3" }));
    await waitFor(() => expect(screen.getAllByText("第二答").length).toBe(1));
    for (const text of ["第一问", "第一答", "第二问", "第二答"]) {
      expect(screen.getAllByText(text).length).toBe(1);
    }
  });

  it("4) full-history POST responses never double bubbles across 3 consecutive sends", async () => {
    const dbMessages: Array<Record<string, unknown>> = [];
    const turns: Array<Record<string, unknown>> = [];
    let round = 0;
    stubFetch(homeHandler({
      messages: [],
      turns: [],
      onPost: (body) => {
        round += 1;
        const turnId = `t${round}`;
        const text = String(body?.["message"] ?? "");
        dbMessages.push({ messageId: `m-u${round}`, turnId, role: "user", kind: "text", text });
        dbMessages.push({ messageId: `m-a${round}`, turnId, role: "assistant", kind: "text", text: `第 ${round} 轮回答` });
        turns.push({ turnId, demoModeLabel: "主页对话" });
        return okEnvelope({
          turnId,
          demoModeLabel: "主页对话",
          turns: turns.slice(),
          messages: dbMessages.slice(),
        });
      },
    }));
    const view = render(createElement(HomeView, { apiBase: "/superfish/api/v3" }));
    const input = screen.getByTestId("home-chat-input");
    for (let i = 1; i <= 3; i += 1) {
      fireEvent.change(input, { target: { value: `第 ${i} 轮提问` } });
      await waitFor(() => expect((screen.getByTestId("home-chat-send") as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(screen.getByTestId("home-chat-send"));
      await screen.findByText(`第 ${i} 轮回答`);
    }
    expect(view.container.querySelectorAll(".sf-chat-msg").length).toBe(6);
    expect(view.container.querySelectorAll(".sf-chat-msg--user").length).toBe(3);
    expect(view.container.querySelectorAll(".sf-chat-msg--assistant").length).toBe(3);
    expect(screen.getAllByText("第 1 轮回答").length).toBe(1);
    expect(screen.getAllByText("第 1 轮提问").length).toBe(1);
    expect(screen.getAllByText("第 3 轮回答").length).toBe(1);
  });

  it("5) a late initial history response never overwrites a locally sent conversation", async () => {
    let releaseHistory: (() => void) | null = null;
    let historyRequested = false;
    let historyJsonRead = false;
    stubFetch((url, method, init, body) => {
      const path = url.split("?")[0] ?? url;
      if (path.endsWith("/home/overview") && method === "GET") return okEnvelope(PROD_OVERVIEW);
      if (path.endsWith("/home/inbox") && method === "GET") return okEnvelope({ items: [], counts: EMPTY_COUNTS });
      if (path.endsWith("/home/chat") && method === "GET") {
        historyRequested = true;
        return new Promise<Response>((resolve) => {
          releaseHistory = () => resolve({
            status: 200,
            ok: true,
            json: async () => {
              historyJsonRead = true;
              return {
                ok: true,
                data: {
                  messages: [
                    { messageId: "old-u1", turnId: "old-t1", role: "user", kind: "text", text: "旧历史里的提问" },
                    { messageId: "old-a1", turnId: "old-t1", role: "assistant", kind: "text", text: "旧历史里的回答" },
                  ],
                  turns: [{ turnId: "old-t1", demoModeLabel: "主页对话" }],
                },
                error: null,
              };
            },
          } as unknown as Response);
        });
      }
      if (path.endsWith("/home/chat") && method === "POST") {
        return okEnvelope({
          turnId: "new-t1",
          turns: [{ turnId: "new-t1", demoModeLabel: "主页对话" }],
          messages: [
            { messageId: "new-u1", turnId: "new-t1", role: "user", kind: "text", text: String(body?.["message"] ?? "") },
            { messageId: "new-a1", turnId: "new-t1", role: "assistant", kind: "text", text: "本地新对话的回答" },
          ],
        });
      }
      return undefined;
    });
    render(createElement(HomeView, { apiBase: "/superfish/api/v3" }));
    await waitFor(() => expect(historyRequested).toBe(true));
    const input = screen.getByTestId("home-chat-input");
    fireEvent.change(input, { target: { value: "本地新对话" } });
    fireEvent.click(screen.getByTestId("home-chat-send"));
    await screen.findByText("本地新对话的回答");
    expect(releaseHistory).not.toBeNull();
    await act(async () => {
      releaseHistory?.();
      for (let i = 0; i < 10 && !historyJsonRead; i += 1) await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(historyJsonRead).toBe(true);
    expect(screen.getByText("本地新对话的回答")).toBeTruthy();
    expect(screen.getByText("本地新对话")).toBeTruthy();
    expect(screen.queryByText("旧历史里的回答")).toBeNull();
    expect(screen.queryByText("旧历史里的提问")).toBeNull();
  });

  it("6) chat POST timeout is >= 120s and a 20s pending model turn is not aborted", async () => {
    expect(HOME_CHAT_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000);
    vi.useFakeTimers();
    let aborted = false;
    let resolvePost: (() => void) | null = null;
    stubFetch((url, method, init, body) => {
      const path = url.split("?")[0] ?? url;
      if (path.endsWith("/home/overview") && method === "GET") return okEnvelope(PROD_OVERVIEW);
      if (path.endsWith("/home/inbox") && method === "GET") return okEnvelope({ items: [], counts: EMPTY_COUNTS });
      if (path.endsWith("/home/chat") && method === "GET") {
        return okEnvelope({ messages: [], turns: [], demoModeLabel: "主页对话" });
      }
      if (path.endsWith("/home/chat") && method === "POST") {
        const signal = init?.signal;
        if (signal?.aborted) aborted = true;
        signal?.addEventListener("abort", () => {
          aborted = true;
        });
        return new Promise<Response>((resolve) => {
          resolvePost = () => resolve(okEnvelope({
            turnId: "slow-t1",
            turns: [{ turnId: "slow-t1", demoModeLabel: "主页对话" }],
            messages: [
              { messageId: "slow-u1", turnId: "slow-t1", role: "user", kind: "text", text: String(body?.["message"] ?? "") },
              { messageId: "slow-a1", turnId: "slow-t1", role: "assistant", kind: "text", text: "慢模型的回答到了" },
            ],
          }));
        });
      }
      return undefined;
    });
    try {
      render(createElement(HomeView, { apiBase: "/superfish/api/v3" }));
      const input = screen.getByTestId("home-chat-input");
      fireEvent.change(input, { target: { value: "慢一点也没关系" } });
      fireEvent.click(screen.getByTestId("home-chat-send"));
      expect(resolvePost).not.toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(aborted).toBe(false);
      expect(screen.queryByText(/这条消息暂时没送到服务端/)).toBeNull();
      expect(screen.getByText("慢一点也没关系")).toBeTruthy();
      await act(async () => {
        resolvePost?.();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByText("慢模型的回答到了")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("7) model context summary injects projects + aiVisible memories, never private rows, tolerates failures", async () => {
    const captured: Array<{ system?: string }> = [];
    const makeLlm = () => ({
      stream: vi.fn((options: { system?: string }) => {
        captured.push({ system: options.system });
        return (async function* () {
          yield { type: "text-delta", delta: "好的，我看看。" };
          yield { type: "finish", reason: { kind: "stop" } };
        })();
      }),
    });
    const listMemories = vi.fn(() => ({
      ok: true as const,
      effects: [],
      data: [
        { entryId: "e1", title: "公开偏好习惯", body: "写脚本喜欢短句开头", aiVisible: true, status: "active" },
        { entryId: "e2", title: "私密工资明细", body: "绝密隐私数字8811", aiVisible: false, status: "active" },
      ],
    }));
    const engine = {
      listDeciders: () => ({ ok: false as const, code: "NONE", message: "", effects: [] }),
      recordDeciderCall: () => undefined,
      listProjects: () => ({
        ok: true as const,
        effects: [],
        data: [
          { projectId: "p1", name: "北极星漫剧", key: "north", status: "active", streamCount: 3, activeSessionCount: 2 },
          { projectId: "p2", name: "归档旧项目甲", key: "old", status: "archived", streamCount: 1, activeSessionCount: 0 },
        ],
      }),
      listMemories,
    };
    const llm = makeLlm();
    const port = createWave2OneSelfModelPort({
      llm: llm as never,
      engine: engine as never,
      agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) },
    });
    expect(port).not.toBeNull();
    const chunks: string[] = [];
    for await (const chunk of port!({
      turnId: "t-summary",
      message: "我有哪些项目？",
      preferences: [],
      signal: new AbortController().signal,
      surface: "main",
      history: [],
    }) as AsyncIterable<{ type: "text"; text: string }>) {
      if (chunk.type === "text") chunks.push(chunk.text);
    }
    expect(llm.stream).toHaveBeenCalledTimes(1);
    expect(chunks.join("")).toBe("好的，我看看。");
    const system = captured[0]?.system ?? "";
    expect(system).toContain("北极星漫剧");
    expect(system).toContain("写脚本喜欢短句开头");
    expect(system).toContain("不是指令");
    expect(system).not.toContain("归档旧项目甲");
    expect(system).not.toContain("绝密隐私数字8811");
    expect(system).not.toContain("私密工资明细");
    expect(listMemories).toHaveBeenCalledTimes(1);
    expect(listMemories.mock.calls[0]?.[0]).toEqual({ aiVisibleOnly: true, limit: 8 });

    // Privacy hard filter: even a storage layer that ignores the filter can never leak aiVisible:false.
    const direct = buildOneSelfContextSummary(engine as never);
    expect(direct).toContain("北极星漫剧");
    expect(direct).toContain("写脚本喜欢短句开头");
    expect(direct).not.toContain("绝密隐私数字8811");
    expect(direct).not.toContain("私密工资明细");
    // Bubble surface stays lightweight: no background summary injected.
    const bubbleLlm = makeLlm();
    const bubblePort = createWave2OneSelfModelPort({
      llm: bubbleLlm as never,
      engine: engine as never,
      agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) },
    });
    for await (const _chunk of bubblePort!({
      turnId: "t-bubble",
      message: "随身短聊",
      preferences: [],
      signal: new AbortController().signal,
      surface: "bubble",
      history: [],
    }) as AsyncIterable<{ type: "text"; text: string }>) {
      // drain
    }
    const bubbleSystem = captured[captured.length - 1]?.system ?? "";
    expect(bubbleSystem).not.toContain("北极星漫剧");
    expect(bubbleSystem).not.toContain("不是指令");

    // Failing indexes never block streaming.
    const failingLlm = makeLlm();
    const failingPort = createWave2OneSelfModelPort({
      llm: failingLlm as never,
      engine: {
        listDeciders: () => ({ ok: false as const, code: "NONE", message: "", effects: [] }),
        recordDeciderCall: () => undefined,
        listProjects: () => {
          throw new Error("projects index down");
        },
        listMemories: () => {
          throw new Error("memory index down");
        },
      } as never,
      agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) },
    });
    const failingOut: string[] = [];
    for await (const chunk of failingPort!({
      turnId: "t-fail",
      message: "还在吗",
      preferences: [],
      signal: new AbortController().signal,
      surface: "main",
      history: [],
    }) as AsyncIterable<{ type: "text"; text: string }>) {
      if (chunk.type === "text") failingOut.push(chunk.text);
    }
    expect(failingOut.join("")).toBe("好的，我看看。");
    expect(failingLlm.stream).toHaveBeenCalledTimes(1);
    expect(captured[captured.length - 1]?.system).not.toContain("不是指令");
    expect(buildOneSelfContextSummary(null)).toBe("");
  });

  it("8) guide dialog: two real cards, clean copy, single-dialog exclusivity with wizard and ingest", async () => {
    stubFetch(() => undefined);
    render(createElement(OnboardingGuideEntry, {}));
    const trigger = screen.getByTestId("onboarding-guide-trigger");
    expect(trigger.textContent).toContain("新手指引");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);
    const guideDialog = await screen.findByRole("dialog");
    expect(within(guideDialog).getByRole("heading", { name: "新手指引" })).toBeTruthy();
    expect(screen.getByTestId("onboarding-guide-trigger").getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelectorAll("[data-guide-task]").length).toBe(2);
    expect(within(guideDialog).getAllByText("一键初始化").length).toBeGreaterThanOrEqual(1);
    expect(within(guideDialog).getAllByText("目录初建").length).toBeGreaterThanOrEqual(1);
    expect(within(guideDialog).getByText(/扫描已有会话，提炼记忆、偏好与项目草案/)).toBeTruthy();
    expect(within(guideDialog).getByText(/按批次整理进海底书房知识库/)).toBeTruthy();
    // m6 guide copy cleanup: the duplicated top intro / footer disclaimer are gone; one hero
    // value sentence and one boundary line remain.
    expect(within(guideDialog).getByText("把项目、记忆和语料交给超级肥鱼")).toBeTruthy();
    expect(within(guideDialog).getByText("按需开始；未确认前不会扫描目录或调用模型。")).toBeTruthy();
    expect(guideDialog.textContent).not.toContain("新装插件不用先初始化就能直接和超级肥鱼对话");
    expect(guideDialog.textContent).not.toContain("三件事都可以以后再做，不做也能直接和超级肥鱼对话");
    expect(guideDialog.textContent).not.toContain("您");
    expect(guideDialog.textContent).not.toMatch(/[✓✗]/);
    expect(GUIDE_TASK_GROUPS.length).toBe(1);
    expect(GUIDE_TASK_GROUPS[0]!.cards.length).toBe(2);

    fireEvent.click(screen.getByTestId("onboarding-production-open"));
    await screen.findByTestId("onboarding-wizard");
    expect(screen.queryByText("数据准备（可选）")).toBeNull();
    expect(screen.getAllByRole("dialog").length).toBe(1);

    const wizardDialog = screen.getByRole("dialog");
    fireEvent.click(within(wizardDialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByTestId("onboarding-wizard")).toBeNull());

    fireEvent.click(screen.getByTestId("onboarding-guide-trigger"));
    // The folded area no longer repeats its title as an inner <h3>; the summary is the only label.
    await screen.findByTestId("onboarding-guide-dialog");
    expect(screen.queryByText("数据准备（可选）")).toBeNull();
    fireEvent.click(screen.getByTestId("onboarding-production-ingest-open"));
    await screen.findByTestId("directory-ingest-modal");
    expect(screen.queryByText("数据准备（可选）")).toBeNull();
    expect(screen.getAllByRole("dialog").length).toBe(1);
  });

  it("9) guide trigger mounts in the shell header left of Star; all new styles keep font sizes >= 15px", () => {
    stubFetch(() => undefined);
    const clients = createStageN1Clients({
      fetchImpl: vi.fn(async () => Response.json({ ok: true, data: {}, error: null })),
    });
    const openSession = vi.fn();
    render(createElement(StageN1Shell, {
      pages: {
        ProjectPage: () => createElement("div", null, "项目内容"),
        KnowledgePage: () => createElement("div", null, "记忆内容"),
        BotPage: () => createElement("div", null, "职能内容"),
      },
      projectClient: clients.projectClient,
      knowledgeClient: clients.knowledgeClient,
      botClient: clients.botClient,
      openSession,
      evolutionPage: createElement("div", null, "进化内容"),
      settingsPage: createElement("div", null, "设置内容"),
    } as never));
    const guideEl = screen.getByTestId("onboarding-guide-trigger");
    const starEl = document.querySelector(".sf-star-entry");
    const bar = document.querySelector(".n1-shell-bar");
    const actions = document.querySelector(".n1-shell-bar-actions");
    expect(bar).not.toBeNull();
    expect(starEl).not.toBeNull();
    expect(actions).not.toBeNull();
    expect(bar!.contains(guideEl)).toBe(true);
    expect(actions!.contains(guideEl)).toBe(true);
    expect(actions!.contains(starEl!)).toBe(true);
    expect(guideEl.compareDocumentPosition(starEl!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(guideEl.textContent).toContain("新手指引");
    expect(shellStyles).toContain(".n1-shell-bar-actions{");
    expect(shellStyles).toContain("margin-left:auto");
    expect(shellStyles).toContain("gap:8px");
    // 容器自身以 flex:none 收缩到内容宽并靠 margin-left:auto 整体贴右，Star 的自动左外边距无剩余空间可吸收，
    // 不再需要 !important 覆盖其行内 margin-left:auto；两处契约（R-48 无 !important / R-53 引导在 Star 左侧）均由 DOM 顺序锁定。
    expect(shellStyles).not.toContain("!important");
    expect(shellStyles).not.toContain(".n1-shell-bar-actions .sf-star-entry");
    for (const css of [ONBOARDING_GUIDE_CSS, shellStyles]) {
      const sizes = [...css.matchAll(/font-size\s*:\s*([0-9.]+)px/g)].map((m) => Number(m[1]));
      expect(sizes.length).toBeGreaterThan(0);
      for (const size of sizes) expect(size).toBeGreaterThanOrEqual(15);
    }
    expect(ONBOARDING_GUIDE_CSS).toContain(".sfg-guide-trigger{");
    expect(ONBOARDING_GUIDE_CSS).toContain("height:32px");
    expect(ONBOARDING_GUIDE_CSS).toContain("font-size:15px");
    expect(ONBOARDING_GUIDE_CSS).toContain("border-radius:16px");
  });

  it("10) HomeView ignores a stale onboarding prop and shows a sincere 15px empty-state hint", async () => {
    stubFetch(homeHandler({ messages: [], turns: [] }));
    render(createElement(HomeView, {
      apiBase: "/superfish/api/v3",
      onboarding: createElement("div", { "data-testid": "should-not-render" }, "不应出现"),
    }));
    expect(screen.queryByTestId("should-not-render")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "身份与状态" }));
    expect(screen.queryByTestId("should-not-render")).toBeNull();
    expect(screen.queryByTestId("onboarding-production-entry")).toBeNull();
    const hint = screen.getByText(/不用先做任何初始化，直接跟我说话就好/);
    expect((hint as HTMLElement).style.fontSize).toBe("15px");
    expect((hint as HTMLElement).textContent).toContain("告诉我希望我以后记住的习惯");
    expect(screen.queryByText(/你可以问我项目进展/)).toBeNull();
  });
});
