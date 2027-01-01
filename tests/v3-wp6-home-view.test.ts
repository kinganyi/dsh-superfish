// @vitest-environment jsdom
/**
 * Sample 3A front-end suite (jsdom, createElement only — no JSX tags in .test.ts):
 * HomeView hero/portrait/inbox/long-chat/manage-modal/habit proposal + CompanionOrb + SelfPortrait.
 * Fakes `globalThis.fetch` with a stateful in-memory backend matching SAMPLE-3-API-CONTRACT.md.
 */
import { cleanup, fireEvent, render, screen, waitFor, within, act } from "@testing-library/react";
import { createElement, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HomeView } from "../src/client/agent/home/HomeView.tsx";
import {
  SelfPortrait,
  PortraitDirectionShowcase,
} from "../src/client/agent/home/portrait/SelfPortrait.tsx";
import { CompanionOrb } from "../src/client/agent/overlay/CompanionOrb.tsx";
import { registerHomeOverlay } from "../src/client/agent/overlay/registerHomeOverlay.ts";
import type { HabitProposalPayload, InboxItem } from "../src/client/agent/types.ts";

const FORBIDDEN_SLOGAN = "管理一切上下文和真相的插件";

/** Ancestor that would make feedback unreachable; tests never remove inert/aria-hidden. */
function blockedAncestor(node: HTMLElement): string | null {
  for (let cur: Element | null = node; cur && cur !== document.documentElement; cur = cur.parentElement) {
    if (cur.hasAttribute("inert")) return `[inert] on <${cur.tagName.toLowerCase()}>`;
    if (cur.getAttribute("aria-hidden") === "true") return `[aria-hidden=true] on <${cur.tagName.toLowerCase()}>`;
    if (cur.hasAttribute("hidden")) return `[hidden] on <${cur.tagName.toLowerCase()}>`;
    if (cur instanceof HTMLElement && (cur.style.display === "none" || cur.style.visibility === "hidden")) {
      return `inline hidden style on <${cur.tagName.toLowerCase()}>`;
    }
  }
  return null;
}

function envelope(data: unknown, status = 200): { status: number; body: string; ok: boolean } {
  return {
    status,
    ok: status >= 200 && status < 300,
    body: JSON.stringify(
      status >= 200 && status < 300
        ? { ok: true, data, error: null }
        : { ok: false, data: null, error: { code: "MOCK_ERROR", message: String((data as { message?: string })?.message ?? "mock error") } },
    ),
  };
}

function makeInboxSeed(): InboxItem[] {
  return [
    {
      id: "g1",
      kind: "grant",
      title: "她想新建海报文案文件",
      summaryText: "想在项目言纹目录新建 海报文案.md",
      sourceLabel: "第 3 集宣传工具申请",
      grantDetail: {
        actionHumanText: "她想在项目『言纹』目录里新建文件 海报文案.md，大小约 2KB",
        reasonText: "给第 3 集写宣传文案",
        impactText: "只在言纹项目目录新增 1 个文本文件，不修改已有文件",
        targetName: "言纹",
        targetDesc: "漫剧项目目录",
      },
    },
    {
      id: "g2",
      kind: "grant",
      title: "她想查询远端工作站状态",
      summaryText: "读取工作站进程状态（只读）",
      sourceLabel: "运行环境检查",
      grantDetail: {
        actionHumanText: "她想读取一次远端工作站的运行状态（只读，不改文件）",
        reasonText: "确认第 3 集渲染队列是否卡住",
        impactText: "仅读取一次状态，不写入任何文件",
      },
    },
    { id: "a1", kind: "artifact", title: "第 3 集分镜表 v2", summaryText: "老白交付了新版分镜表", sourceLabel: "分镜师老白" },
    { id: "a2", kind: "artifact", title: "海报初稿 v1", summaryText: "海报初稿待验收", sourceLabel: "阿蓝" },
    { id: "m1", kind: "memory", title: "偏好：文案先短后长", summaryText: "候选记忆提案", sourceLabel: "自我反思" },
    { id: "m2", kind: "memory", title: "记忆：片尾字幕样式", summaryText: "候选记忆提案", sourceLabel: "自我反思" },
    { id: "m3", kind: "memory", title: "书房草稿待准入", summaryText: "装修报价笔记草稿", sourceLabel: "目录整理" },
    { id: "q1", kind: "question", title: "第 3 集片尾字幕用哪句？", summaryText: "需要你定一句片尾文案", sourceLabel: "编剧阿纸" },
  ];
}

interface MockBackend {
  calls: Array<{ url: string; method: string; body: Record<string, unknown> | null }>;
  inbox: InboxItem[];
  portableMessages: Array<Record<string, unknown>>;
  chatReplies: Array<Record<string, unknown>>;
  statusOverrides: Record<string, unknown>;
}

function installFetchMock(backend: MockBackend): void {
  const impl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        body = null;
      }
    }
    backend.calls.push({ url, method, body });
    const path = url.split("?")[0] ?? url;

    // Legacy companion endpoints (mounted only inside 管理她 sub-panels) — clean offline envelopes.
    if (url.includes("/superfish/api/companion/")) {
      if (url.includes("/owner/requests")) {
        return reply({ pendingCount: 0, items: [] });
      }
      return {
        status: 503,
        ok: false,
        json: async () => ({ ok: false, data: null, error: { code: "PREVIEW_OFFLINE", message: "preview offline" } }),
      } as unknown as Response;
    }

    if (path.endsWith("/home/overview") && method === "GET") {
      const counts = {
        artifact: backend.inbox.filter((i) => i.kind === "artifact").length,
        grant: backend.inbox.filter((i) => i.kind === "grant").length,
        memory: backend.inbox.filter((i) => i.kind === "memory").length,
        question: backend.inbox.filter((i) => i.kind === "question").length,
      };
      return reply({
        personaVersion: "v3",
        onlineLabel: "在线",
        capabilitySummary: { mounted: 14, needConfirm: 2 },
        bodies: [
          { key: "home", label: "主页长驻会话", statusText: "在线", online: true },
          { key: "orb", label: "随身球/浮窗", statusText: "在线", online: true },
          { key: "side_tab", label: "右栏「她」Tab", statusText: "在线", online: true },
          { key: "external", label: "外部桌宠桥", statusText: "未开启", online: false },
        ],
        greeting: "我是超级肥鱼。今天想先看成果，还是跟我聊聊？",
        inboxCounts: counts,
        pinnedProjects: [
          { projectKey: "yanwen", title: "言纹 · 第 3 集", pendingCount: 2, latestArtifactName: "第3集分镜表v2.md", krHint: "kr-poster" },
          { projectKey: "superfish", title: "SuperFish 研发", pendingCount: 1, latestArtifactName: "验收报告.md" },
          { projectKey: "zhuangxiu", title: "家庭装修", pendingCount: 0, latestArtifactName: "报价表.xlsx" },
          { projectKey: "codex", title: "Codex 协作", pendingCount: 0, latestArtifactName: "说明.md" },
        ],
        portraitAssetMap: {},
      });
    }

    if (path.endsWith("/home/inbox") && method === "GET") {
      const u = new URL(url, "http://localhost");
      const kind = u.searchParams.get("kind") ?? "all";
      const items = kind === "all" ? backend.inbox : backend.inbox.filter((i) => i.kind === kind);
      const counts = {
        artifact: backend.inbox.filter((i) => i.kind === "artifact").length,
        grant: backend.inbox.filter((i) => i.kind === "grant").length,
        memory: backend.inbox.filter((i) => i.kind === "memory").length,
        question: backend.inbox.filter((i) => i.kind === "question").length,
      };
      return reply({ items, counts });
    }

    if (path.endsWith("/home/inbox/decide") && method === "POST") {
      const id = String(body?.["itemId"] ?? "");
      backend.inbox = backend.inbox.filter((i) => i.id !== id);
      const action = body?.["action"];
      const counts = {
        artifact: backend.inbox.filter((i) => i.kind === "artifact").length,
        grant: backend.inbox.filter((i) => i.kind === "grant").length,
        memory: backend.inbox.filter((i) => i.kind === "memory").length,
        question: backend.inbox.filter((i) => i.kind === "question").length,
      };
      return reply({
        decided: true,
        removedId: id,
        counts,
        feedbackText: action === "deny" ? "已拒绝这次请求" : "已允许，她正在继续",
      });
    }

    if (path.endsWith("/home/chat") && method === "POST") {
      const next = backend.chatReplies.shift() ?? {
        turnId: "t-default",
        messages: [{ id: `m-${backend.calls.length}`, role: "assistant", text: "本地演示回复" }],
        tempSessionCount: 0,
      };
      return reply(next);
    }

    if (path.endsWith("/home/chat/inline-decide") && method === "POST") {
      return reply({ decided: true, status: "executed", statusLabel: "已允许 · 已执行" });
    }

    if (path.endsWith("/home/producers/reflect") && method === "POST") {
      const quote = String(body?.["quote"] ?? "");
      return reply({
        proposalId: "prop-1",
        kind: "proposed",
        habitText: "派活前先给 3 行摘要",
        evidenceQuote: quote,
        status: "proposed",
        createdAt: new Date().toISOString(),
      });
    }

    if (path.endsWith("/home/producers/decide") && method === "POST") {
      const action = String(body?.["action"] ?? "");
      return reply({
        proposalId: String(body?.["proposalId"] ?? ""),
        status: action === "reject" ? "rejected" : "active",
        habitText: typeof body?.["editedText"] === "string" ? body["editedText"] : "派活前先给 3 行摘要",
      });
    }

    if (path.endsWith("/home/companion-bubble") && method === "GET") {
      return reply({
        messages: backend.portableMessages,
        settings: { keepMainChatClean: true, recordToMemory: true },
        unreadCount: 0,
      });
    }

    if (path.endsWith("/home/companion-bubble/send") && method === "POST") {
      const userText = String(body?.["message"] ?? "");
      backend.portableMessages.push({ id: `srv-u-${String(backend.portableMessages.length)}`, role: "user", text: userText });
      const answer = `海报设计师阿蓝正在做第 3 集海报（针对：${userText.slice(0, 10)}）。`;
      backend.portableMessages.push({
        id: `srv-a-${String(backend.portableMessages.length)}`,
        role: "assistant",
        text: answer,
        source: { sourceLabel: "言纹 · 第 3 集推进组", jumpUrl: "https://example.local/source/poster" },
      });
      return reply({
        answer,
        source: { sourceLabel: "言纹 · 第 3 集推进组", jumpUrl: "https://example.local/source/poster" },
        sourceLink: "https://example.local/source/poster",
      });
    }

    if (path.endsWith("/home/companion-bubble/settings") && method === "POST") {
      return reply({ ok: true, settings: body });
    }

    if (path.endsWith("/home/portable-history") && method === "GET") {
      const u = new URL(url, "http://localhost");
      const q = (u.searchParams.get("q") ?? "").toLowerCase();
      const items = q ? backend.portableMessages.filter((m) => String(m["text"]).toLowerCase().includes(q)) : backend.portableMessages;
      return reply({ items });
    }

    if (path.endsWith("/home/portable-history/merge-to-main") && method === "POST") {
      return reply({ merged: true, message: "已并入主页上下文" });
    }

    return reply({});
  });

  function reply(data: unknown): Response {
    const r = envelope(data);
    return {
      status: r.status,
      ok: r.ok,
      json: async () => JSON.parse(r.body) as unknown,
    } as unknown as Response;
  }

  vi.stubGlobal("fetch", impl);
}

let backend: MockBackend;

beforeEach(() => {
  backend = {
    calls: [],
    inbox: makeInboxSeed(),
    portableMessages: [],
    chatReplies: [],
    statusOverrides: {},
  };
  installFetchMock(backend);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Sample 3A HomeView & SelfPortrait", () => {
  it("1) hero has one h1, exact greeting, no forbidden slogan, no KPI table; portrait fallback chain & placeholder", async () => {
    const { container } = render(createElement(HomeView));

    // Initial synchronous render already satisfies hero invariants (fallback greeting).
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(container.textContent).toContain("我是超级肥鱼。今天想先看成果，还是跟我聊聊？");
    expect(container.textContent).not.toContain(FORBIDDEN_SLOGAN);
    expect(container.querySelector("table")).toBeNull();

    await waitFor(() => expect(container.querySelector("[data-testid='persona-version']")?.textContent).toBe("v3"));
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(container.textContent).not.toContain(FORBIDDEN_SLOGAN);
    expect(screen.getByTestId("one-self-bodies").textContent).toContain("这些都是同一个她在不同地方的窗口");
    expect(screen.getByTestId("one-self-bodies").textContent).toContain("外部桌宠桥");
    expect(screen.getByTestId("one-self-bodies").textContent).toContain("未开启");
    // 3 pinned cards horizontally, 4th only in expanded 全部项目
    expect(screen.getByTestId("pinned-project-yanwen")).toBeTruthy();
    expect(screen.queryByTestId("pinned-project-codex")).toBeNull();
    fireEvent.click(screen.getByTestId("toggle-all-projects"));
    expect(screen.getByTestId("all-projects-list").textContent).toContain("Codex 协作");

    // SelfPortrait fallback chain (scoped to each rendered container)
    const p1 = render(createElement(SelfPortrait, { assetMap: { "full:calm": "/assets/full-calm.png" }, pose: "bust", mood: "happy" }));
    const root1 = within(p1.container).getByTestId("self-portrait");
    expect(root1.getAttribute("data-portrait-source")).toBe("asset");
    expect(root1.getAttribute("data-asset-key")).toBe("full:calm");
    expect(root1.getAttribute("data-resolved-mood")).toBe("calm");
    expect(within(p1.container).getByAltText("超级肥鱼立绘").getAttribute("src")).toBe("/assets/full-calm.png");
    p1.unmount();

    const p2 = render(createElement(SelfPortrait, { assetMap: { "bust:calm": "/assets/bust-calm.png", "full:calm": "/assets/full-calm.png" }, pose: "bust", mood: "proud" }));
    expect(within(p2.container).getByTestId("self-portrait").getAttribute("data-asset-key")).toBe("bust:calm");
    p2.unmount();

    const p3 = render(createElement(SelfPortrait, { assetMap: {}, mood: "alert" }));
    const root3 = within(p3.container).getByTestId("self-portrait");
    expect(root3.getAttribute("data-portrait-source")).toBe("placeholder");
    expect(root3.textContent).toContain("超级肥鱼 · 立绘占位");
    expect(within(p3.container).getByTestId("self-portrait-alert-badge").textContent).toBe("!");
    p3.unmount();
  });

  it("2) PortraitDirectionShowcase switches pose/mood/background and shows owner-art note", () => {
    render(createElement(PortraitDirectionShowcase, { assetMap: {} }));
    expect(screen.getByText("立绘由你亲绘定稿后自动接入，当前为占位预览")).toBeTruthy();
    fireEvent.click(screen.getByTestId("showcase-pose-bust"));
    expect(screen.getByTestId("self-portrait").getAttribute("data-pose")).toBe("bust");
    fireEvent.click(screen.getByTestId("showcase-mood-happy"));
    expect(screen.getByTestId("self-portrait").getAttribute("data-mood")).toBe("happy");
    fireEvent.click(screen.getByTestId("showcase-mood-alert"));
    expect(screen.getByTestId("self-portrait-alert-badge")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "深色书房" }));
    expect(screen.getByTestId("showcase-stage").getAttribute("data-bg-mode")).toBe("dark");
    fireEvent.click(screen.getByRole("button", { name: "浅色纸质" }));
    expect(screen.getByTestId("showcase-stage").getAttribute("data-bg-mode")).toBe("paper");
  });

  it("3) Inbox chips counts, inline human grant card (no JSON / no permanent grant), allow_once removes item & 2->1 + feedback", async () => {
    render(createElement(HomeView));
    // 现行主页分栏默认停在「对话」；待办收件箱在「待办」分栏内（HomeView.tsx place）。
    fireEvent.click(screen.getByRole("button", { name: /^待办/ }));

    await waitFor(() => expect(screen.getByTestId("inbox-count-grant").textContent).toBe("2"));
    expect(screen.getByTestId("inbox-count-all").textContent).toBe("8");
    expect(screen.getByTestId("inbox-count-artifact").textContent).toBe("2");
    expect(screen.getByTestId("inbox-count-memory").textContent).toBe("3");
    expect(screen.getByTestId("inbox-count-question").textContent).toBe("1");

    // Filter chip interaction
    fireEvent.click(screen.getByTestId("inbox-chip-grant"));
    expect(screen.queryByTestId("inbox-item-a1")).toBeNull();
    expect(screen.getByTestId("inbox-item-g1")).toBeTruthy();
    fireEvent.click(screen.getByTestId("inbox-chip-all"));
    expect(screen.getByTestId("inbox-item-a1")).toBeTruthy();

    // Expand grant item inline
    fireEvent.click(screen.getByTestId("inbox-row-g1"));
    const card = await screen.findByTestId("grant-card-g1");
    expect(card.textContent).toContain("海报文案.md");
    expect(card.textContent).toContain("给第 3 集写宣传文案");
    expect(card.textContent).toContain("不修改已有文件");
    expect(card.textContent).not.toContain("永久允许");
    expect(card.textContent).not.toMatch(/\{\s*"/);

    expect(screen.getByRole("button", { name: "允许这一次" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "本会话内同类都允许" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "拒绝" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /永久/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "允许这一次" }));

    await waitFor(() => {
      expect(screen.queryByTestId("inbox-item-g1")).toBeNull();
    });
    expect(screen.getByTestId("inbox-count-grant").textContent).toBe("1");
    // 迁移同步 getByText 为异步 findByText：Feedback 注册懒挂载 .sf-feedback-stack 后再 portal（Feedback.tsx）。
    // HomeView 自带真实 FeedbackLayer（HomeView.tsx:898），成功提示在 .sf-feedback[data-tone=ok] 中且浮在 home-view 文档流之外。
    const noticeText = await screen.findByText("已允许，她正在继续");
    const noticeCard = noticeText.closest(".sf-feedback") as HTMLElement;
    expect(noticeCard).toBeTruthy();
    expect(noticeCard.getAttribute("data-tone")).toBe("ok");
    expect(noticeText.closest('[role="status"]')).toBeTruthy();
    expect(noticeCard.closest(".sf-feedback-stack")).toBeTruthy();
    expect(document.body.contains(noticeCard)).toBe(true);
    expect(screen.getByTestId("home-view").contains(noticeCard)).toBe(false);
    expect(document.querySelector('[data-testid="home-feedback"]')).toBeNull();
    expect(document.querySelector(".sf-feedback-banner")).toBeNull();
    expect(document.querySelector('.sf-feedback[data-tone="danger"]')).toBeNull();
    expect(blockedAncestor(noticeCard)).toBeNull();
    const decideCall = backend.calls.find((c) => c.url.endsWith("/home/inbox/decide"));
    expect(decideCall?.method).toBe("POST");
    expect(decideCall?.body).toEqual({ itemId: "g1", action: "allow_once" });
    // g2 still present and untouched
    expect(screen.getByTestId("inbox-item-g2")).toBeTruthy();
  });

  it("4) Home long chat: 2 turns with inline grant decided in-place, prior messages kept, temp session count 0", async () => {
    backend.chatReplies.push(
      {
        turnId: "turn-1",
        messages: [{ id: "am-1", role: "assistant", text: "第一轮回答：第 3 集海报文案方向已经列好。", demoModeLabel: "样板本地演示流（非外部模型调用）" }],
        inlineGrantCard: {
          cardId: "ic-1",
          requestId: "req-ic-1",
          title: "写入海报文案文件",
          actionHumanText: "在项目言纹目录新建 海报文案.md",
        },
        tempSessionCount: 0,
      },
      {
        turnId: "turn-2",
        messages: [{ id: "am-2", role: "assistant", text: "第二轮回答：已按你批准的结果继续整理。" }],
        tempSessionCount: 0,
      },
    );

    render(createElement(HomeView));
    const input = screen.getByTestId("home-chat-input");

    // Paste an image attachment chip + text
    const fakeFile = new File(["binary-image-bytes"], "海报参考图.png", { type: "image/png" });
    fireEvent.paste(input, {
      clipboardData: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => fakeFile }],
        files: [fakeFile],
        getData: () => "",
      },
    });
    expect(screen.getByTestId("home-chat-attachments").textContent).toContain("海报参考图.png");
    fireEvent.change(input, { target: { value: "先帮我想一下第 3 集海报文案" } });
    fireEvent.click(screen.getByTestId("home-chat-send"));

    await screen.findByText("第一轮回答：第 3 集海报文案方向已经列好。");
    expect(screen.getByText("样板本地演示流（非外部模型调用）")).toBeTruthy();

    // Inline grant card appears in flow; allow it in place
    const allowBtn = await screen.findByRole("button", { name: "允许" });
    fireEvent.click(allowBtn);

    await waitFor(() => {
      expect(screen.getByText("已允许 · 已执行")).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: "允许" })).toBeNull();
    expect(screen.getByText("第一轮回答：第 3 集海报文案方向已经列好。")).toBeTruthy();

    // Turn 2 without inline grant
    fireEvent.change(input, { target: { value: "继续第 2 步吧" } });
    fireEvent.click(screen.getByTestId("home-chat-send"));

    await screen.findByText("第二轮回答：已按你批准的结果继续整理。");
    // Prior messages and inline grant result all still in DOM
    expect(screen.getByText("先帮我想一下第 3 集海报文案")).toBeTruthy();
    expect(screen.getByText("第一轮回答：第 3 集海报文案方向已经列好。")).toBeTruthy();
    expect(screen.getByText("继续第 2 步吧")).toBeTruthy();
    expect(screen.getByText("已允许 · 已执行")).toBeTruthy();
    // 现行状态胶囊在 0 临时会话时显示在线状态，临时会话数由 data-temp-sessions 真实承载。
    const tempStatus = screen.getByTestId("temp-session-status");
    expect(tempStatus.getAttribute("data-temp-sessions")).toBe("0");
    expect(tempStatus.textContent).toBe("在线");

    const inlineCall = backend.calls.find((c) => c.url.endsWith("/home/chat/inline-decide"));
    expect(inlineCall).toBeTruthy();
    expect(inlineCall?.body?.["action"]).toBe("allow");
  });

  it("5) 管理她 wide modal switches all 7 legacy panels with matching active titles", async () => {
    render(createElement(HomeView));
    fireEvent.click(screen.getByTestId("open-manage-self"));

    const dialog = await screen.findByRole("dialog");
    const nav = within(dialog).getByTestId("manage-self-nav");
    const labels = [
      "核心记忆",
      "自我修订",
      "自主心跳",
      "品味与偏好",
      "能力配置",
      "模型与运行位置",
      "高级诊断与日志",
    ];
    for (const label of labels) {
      expect(within(nav).getByRole("button", { name: label })).toBeTruthy();
    }

    for (const label of labels) {
      fireEvent.click(within(nav).getByRole("button", { name: label }));
      expect(within(dialog).getByTestId("manage-self-active-title").textContent).toBe(label);
      const panel = within(dialog).getByTestId("manage-self-panel");
      expect(panel.textContent?.length ?? 0).toBeGreaterThan(label.length + 20);
    }

    // Close via dialog close button -> background restored
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByTestId("open-manage-self")).toBeTruthy();
  });

  it("6) Habit proposal card stays proposed after 120s fake timers, then explicit human click decides", async () => {
    const initialProposal: HabitProposalPayload = {
      proposalId: "prop-habit-1",
      kind: "proposed",
      habitText: "派活前先给 3 行摘要",
      evidenceQuote: "以后我给你派活都先给我一个 3 行摘要",
      status: "proposed",
      createdAt: "2026-12-25T00:00:00.000Z",
    };

    render(createElement(HomeView, { initialProposal }));
    expect(screen.getByTestId("habit-proposal-card").textContent).toContain("她想养成的习惯：派活前先给 3 行摘要");
    expect(screen.getByTestId("habit-proposal-badge").textContent).toBe("proposed");
    expect(screen.getByTestId("habit-evidence-quote").textContent).toContain(initialProposal.evidenceQuote);

    vi.useFakeTimers();
    act(() => {
      vi.advanceTimersByTime(120000);
    });
    expect(screen.getByTestId("habit-proposal-card").getAttribute("data-proposal-status")).toBe("proposed");
    expect(screen.getByTestId("habit-proposal-badge").textContent).toBe("proposed");
    vi.useRealTimers();

    // Explicit human click works (edit-adopt path)
    fireEvent.click(screen.getByTestId("habit-edit-adopt"));
    fireEvent.change(screen.getByTestId("habit-edit-input"), { target: { value: "派活前先给 5 行摘要" } });
    fireEvent.click(screen.getByTestId("habit-edit-confirm"));
    await waitFor(() => {
      expect(screen.getByTestId("habit-proposal-card").getAttribute("data-proposal-status")).toBe("active");
    });
    const calls = backend.calls.filter((c) => c.url.endsWith("/home/producers/decide"));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toMatchObject({ proposalId: "prop-habit-1", action: "edit_adopt", editedText: "派活前先给 5 行摘要" });
  });

  it("7) CompanionOrb: 48px golden-whale ball, 360x480 bubble, source link, reopen continuity, drawer settings default checked & merge", async () => {
    const onOpenSource = vi.fn();
    const { container } = render(createElement(CompanionOrb, { initialUnreadCount: 3, onOpenSource }));

    const orb = screen.getByTestId("companion-orb");
    expect(orb.getAttribute("aria-label")).toBe("随身超级肥鱼");
    expect(orb.style.width).toBe("48px");
    expect(orb.style.height).toBe("48px");
    // Only ONE numeric badge
    expect(container.querySelectorAll("[data-testid='companion-orb-badge']").length).toBe(1);

    fireEvent.click(orb);
    const bubble = await screen.findByTestId("companion-bubble");
    expect(bubble.style.width).toBe("360px");
    expect(bubble.style.height).toBe("480px");
    expect(bubble.getAttribute("data-width")).toBe("360");
    expect(bubble.getAttribute("data-height")).toBe("480");

    fireEvent.change(screen.getByTestId("companion-bubble-input"), {
      target: { value: "刚才第 3 集那张海报谁在做？" },
    });
    fireEvent.click(screen.getByTestId("companion-bubble-send"));

    await screen.findByText(/海报设计师阿蓝正在做/);
    const links = screen.getAllByText("查看来源");
    expect(links.length).toBeGreaterThanOrEqual(1);
    expect(links[0]?.tagName).toBe("A");
    fireEvent.click(links[0]!);
    expect(onOpenSource).toHaveBeenCalledTimes(1);

    // Close and reopen -> persisted portable stream keeps context
    fireEvent.click(screen.getByTestId("companion-bubble-close"));
    expect(screen.queryByTestId("companion-bubble")).toBeNull();
    fireEvent.click(screen.getByTestId("companion-orb"));
    await waitFor(() => {
      expect(screen.getAllByText("刚才第 3 集那张海报谁在做？").length).toBe(1);
    });
    expect(screen.getAllByText(/海报设计师阿蓝正在做/).length).toBe(1);

    // Open 随身聊天记录 drawer -> two switches default checked, search and merge
    fireEvent.click(screen.getByTestId("companion-bubble-history-btn"));
    await screen.findByTestId("portable-history-drawer");
    const s1 = screen.getByTestId("companion-setting-keep-main-clean") as HTMLInputElement;
    const s2 = screen.getByTestId("companion-setting-record-memory") as HTMLInputElement;
    expect(s1.checked).toBe(true);
    expect(s2.checked).toBe(true);

    fireEvent.click(s1);
    expect(s1.checked).toBe(false);
    await waitFor(() => {
      expect(backend.calls.some((c) => c.url.endsWith("/home/companion-bubble/settings") && c.body?.["keepMainChatClean"] === false)).toBe(true);
    });

    fireEvent.change(screen.getByTestId("portable-history-search"), { target: { value: "海报" } });
    await waitFor(() => {
      expect(backend.calls.some((c) => c.url.includes("/home/portable-history?q=") && decodeURIComponent(c.url).includes("海报"))).toBe(true);
    });
    expect(screen.getByTestId("portable-history-list").textContent).toContain("海报");

    fireEvent.click(screen.getByTestId("portable-merge-to-main"));
    await screen.findByText("已并入主页上下文");
    expect(backend.calls.some((c) => c.url.endsWith("/home/portable-history/merge-to-main") && c.method === "POST")).toBe(true);
  });

  it("8) registerHomeOverlay registers shell.overlay + right sidebar 她 tab, swallows slot errors, idempotent disposer", () => {
    const injected: string[] = [];
    const registeredOpts: Array<Record<string, unknown>> = [];
    const tabTypes: Array<Record<string, unknown>> = [];
    const ctx = {
      slots: {
        inject(name: string, factory: () => unknown) {
          injected.push(name);
          const inner = factory() as (() => void) | undefined;
          if (typeof inner === "function") inner();
          return () => {};
        },
        register(opts: Record<string, unknown>) {
          registeredOpts.push(opts);
          return () => {};
        },
      },
      sidebarRightTabs: {
        register(def: Record<string, unknown>) {
          tabTypes.push(def);
          return () => {};
        },
      },
    };
    const dispose = registerHomeOverlay(ctx);
    expect(typeof dispose).toBe("function");
    expect(injected).toContain("shell.overlay");
    expect(injected).toContain("sidebar.right.pane.tab");
    expect(registeredOpts.some((o) => o["name"] === "shell.overlay")).toBe(true);
    expect(tabTypes.some((t) => t["title"] && (t["title"] as () => string)() === "她")).toBe(true);
    dispose();
    dispose(); // second call safe
    // Failure inside register must not escape slots.inject factory
    const badCtx = {
      slots: {
        inject(_name: string, factory: () => unknown) {
          const fn = factory() as (() => void);
          expect(typeof fn).toBe("function");
          expect(() => fn()).not.toThrow();
          return () => {};
        },
        register() {
          throw new Error("slot seat not declared");
        },
      },
    };
    expect(() => registerHomeOverlay(badCtx)()).not.toThrow();
    expect(() => registerHomeOverlay({})()).not.toThrow();
  });

  it("9) SelfPortrait falls back on broken image load error; HomeView embeds orb & portrait preview toggles", async () => {
    const p = render(createElement(SelfPortrait, {
      assetMap: { "bust:happy": "https://example.invalid/broken.png", "bust:calm": "/ok/bust-calm.png" },
      pose: "bust",
      mood: "happy",
    }));
    const img = within(p.container).getByAltText("超级肥鱼立绘") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("https://example.invalid/broken.png");
    fireEvent.error(img);
    await waitFor(() => {
      expect(within(p.container).getByAltText("超级肥鱼立绘").getAttribute("src")).toBe("/ok/bust-calm.png");
    });
    p.unmount();

    render(createElement(HomeView));
    fireEvent.click(screen.getByTestId("toggle-orb-preview"));
    const previewSection = await screen.findByTestId("home-orb-preview-section");
    expect(within(previewSection).getByTestId("companion-orb")).toBeTruthy();
    fireEvent.click(screen.getByTestId("toggle-orb-preview"));
    expect(screen.queryByTestId("home-orb-preview-section")).toBeNull();

    fireEvent.click(screen.getByTestId("toggle-portrait-showcase"));
    expect(await screen.findByTestId("portrait-direction-showcase")).toBeTruthy();
    fireEvent.click(screen.getByTestId("toggle-portrait-showcase"));
    expect(screen.queryByTestId("portrait-direction-showcase")).toBeNull();
  });
});
