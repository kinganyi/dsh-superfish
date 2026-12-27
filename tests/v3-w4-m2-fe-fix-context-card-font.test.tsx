// @vitest-environment jsdom
/** W4 M2 FE Y5 / Y3 — ContextCard 字号 >=15（有/无 initialData）, message DOM fallback 去噪. */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextCard } from "../src/client/surface-dsh/ContextCard.tsx";
import { readMessageTextFromElement } from "../src/client/native-slots/MessageForwardAction.tsx";

function cardData(): Record<string, unknown> {
  const bot = {
    botId: "bot_me", name: "现场编剧", sessionUid: "sess_me", deviceLabel: "本机", agentLabel: "DSH 原生",
    modelLabel: "deepseek-flash", status: "idle", currentTaskText: "没有任务", runtimeSource: "inherited",
    runtimeSourceLabel: "继承自会话设置", locationHint: "本机",
  };
  const peer = { ...bot, botId: "bot_peer", name: "现场分镜", sessionUid: "sess_peer", currentTaskText: "正在写分镜" };
  return {
    projectKey: "n1-key", projectName: "N1 实证项目", streamId: "stream_1", streamName: "主线一",
    bot, peers: [peer], availableTargets: [], availableStreams: [{ streamId: "stream_1", streamName: "主线一" }],
    sessionTitle: "现场会话",
  };
}

function hasDirectText(el: Element): boolean {
  return Array.from(el.childNodes).some((n) => n.nodeType === 3 && (n.textContent ?? "").trim().length > 0);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("W4 M2 FE Y5 — ContextCard 全量文字 >=15px", () => {
  it("有 initialData 分支：所有带直接文字的元素 style.fontSize >=15，peer 气泡不再复用 sf-steering-bubble", () => {
    render(createElement(ContextCard, { sessionUid: "sess_me", sessionTitle: "现场会话", initialData: cardData() as never }));
    fireEvent.click(screen.getByTestId("peer-status-bot_peer"));
    const bubble = screen.getByTestId("peer-status-bubble");
    expect(bubble.className).not.toContain("sf-steering-bubble");
    expect(parseFloat((bubble as HTMLElement).style.fontSize)).toBeGreaterThanOrEqual(15);

    const root = screen.getByTestId("context-card");
    const offenders: string[] = [];
    for (const el of Array.from(root.querySelectorAll("*"))) {
      if (el.tagName === "STYLE" || el.tagName === "SCRIPT") continue;
      if (!hasDirectText(el)) continue;
      const fs = parseFloat((el as HTMLElement).style.fontSize);
      if (!(fs >= 15)) offenders.push(`${el.tagName}:${(el.textContent ?? "").slice(0, 20)}:${(el as HTMLElement).style.fontSize}`);
    }
    expect(offenders).toEqual([]);
  });

  it("无 initialData 分支：loading 文案 style.fontSize 15（不再继承 13px）", () => {
    vi.stubGlobal("fetch", (() => new Promise(() => {})) as unknown as typeof fetch);
    render(createElement(ContextCard, { sessionUid: "sess_me", sessionTitle: "现场会话" }));
    const loading = screen.getByTestId("context-card-loading");
    expect(parseFloat((loading as HTMLElement).style.fontSize)).toBeGreaterThanOrEqual(15);
    expect(parseFloat((screen.getByTestId("context-card") as HTMLElement).style.fontSize)).toBeGreaterThanOrEqual(15);
  });
});

describe("W4 M2 FE Y3 — 消息 DOM fallback 只取正文（不含时间/按钮字）", () => {
  it("不含 17:05 / 转发 等工具行文字；data-text-interaction-source 优先", () => {
    const host = document.createElement("div");
    host.setAttribute("data-chat-node-key", "node-1");
    host.innerHTML =
      '<div class="message-body"><p>这是真正的正文</p></div>' +
      '<span class="message-time">17:05</span><span class="message-meta">已编辑</span><button type="button">转发</button>';
    document.body.appendChild(host);
    const button = host.querySelector("button")!;
    const text = readMessageTextFromElement(button);
    expect(text).toBe("这是真正的正文");
    expect(text).not.toContain("17:05");
    expect(text).not.toContain("转发");
    host.remove();

    const host2 = document.createElement("div");
    host2.setAttribute("data-message-id", "m1");
    host2.innerHTML = '<div data-text-interaction-source="">源正文</div><span class="meta">噪声</span>';
    document.body.appendChild(host2);
    expect(readMessageTextFromElement(host2.querySelector(".meta"))).toBe("源正文");
    host2.remove();
  });
});
