// @vitest-environment jsdom
/**
 * 「转到会话」纯函数、原生风弹窗、官方草稿缝（receiver 保留）与原生槽位链路测试。
 * IN-2026-12-28-013 / 014
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildSessionForwardDraftText,
  filterForwardSessionTargets,
} from "../src/client/forward/sessionForwardModel.ts";
import { createHostDraftWriter, setActiveHostDraftWriter } from "../src/client/forward/hostDraftWriter.ts";
import { SessionForwardDialog } from "../src/client/forward/SessionForwardDialog.tsx";
import { AssistantMessageForwardAction } from "../src/client/native-slots/MessageForwardAction.tsx";
import { SelectionForwardSlot } from "../src/client/native-slots/SelectionForwardSlot.tsx";

const SESSIONS = [
  { sessionId: "sess-self", sessionUid: "u_self", host: "dsh", title: "当前会话自己", status: "active", lastSeenAt: "2026-12-28T05:00:00.000Z" },
  { sessionId: "sess-recent", sessionUid: "u_recent", host: "dsh", title: "最近的写作会话", botName: "超级肥鱼", cwd: "I:\\work\\novel", status: "active", lastSeenAt: "2026-12-28T04:00:00.000Z" },
  { sessionId: "sess-older", sessionUid: "u_older", host: "dsh", title: "昨天的代码会话", botName: "研发伙伴", cwd: "I:\\work\\code", status: "idle", lastSeenAt: "2026-12-27T10:00:00.000Z" },
  { sessionId: "sess-closed", sessionUid: "u_closed", host: "dsh", title: "已关闭会话", status: "closed", closedAt: "2026-12-28T01:00:00.000Z", lastSeenAt: "2026-12-28T04:30:00.000Z" },
  { sessionId: "sess-sub", sessionUid: "u_sub", host: "subagent", title: "子代理任务会话", status: "active", lastSeenAt: "2026-12-28T04:40:00.000Z" },
];

afterEach(() => {
  cleanup();
  setActiveHostDraftWriter(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mockSessionsFetch(rows: unknown = SESSIONS, okFlag = true) {
  return vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/sessions")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: okFlag, data: okFlag ? rows : undefined, error: okFlag ? null : { code: "ERR" } }),
      };
    }
    return { ok: false, status: 404, json: async () => ({ ok: false, error: { code: "NOT_FOUND" } }) };
  });
}

describe("filterForwardSessionTargets / buildSessionForwardDraftText（纯函数）", () => {
  it("只保留真实根 DSH 活跃会话：排除子代理、已关闭、自身；按最近活跃倒序，支持关键词与 limit", () => {
    const r1 = filterForwardSessionTargets(SESSIONS, { currentHostSessionId: "sess-self" });
    expect(r1.items.map((x) => x.sessionId)).toEqual(["sess-recent", "sess-older"]);
    expect(r1.totalMatched).toBe(2);

    const search = filterForwardSessionTargets(SESSIONS, { currentHostSessionId: "sess-self", query: "CODE" });
    expect(search.items.map((x) => x.sessionId)).toEqual(["sess-older"]);

    const limited = filterForwardSessionTargets(SESSIONS, { currentHostSessionId: "sess-self", limit: 1 });
    expect(limited.items.length).toBe(1);
    expect(limited.totalMatched).toBe(2);
  });

  it("草稿文本包含附言、来源与完整正文（绝不截断）", () => {
    const longBody = "甲".repeat(500);
    const out = buildSessionForwardDraftText({ text: longBody, sourceLabel: "当前会话选段", note: "请接着这个改" });
    expect(out).toContain("请接着这个改");
    expect(out).toContain("当前会话选段");
    expect(out).toContain(longBody);
  });
});

describe("SessionForwardDialog（只转到会话、真草稿缝、诚实结果）", () => {
  it("无「发给伙伴」、无下拉 select；正确加载 /sessions 信封、过滤与搜索，字号全部 >=15px", async () => {
    vi.stubGlobal("fetch", mockSessionsFetch());
    render(createElement(SessionForwardDialog, {
      open: true, selectedText: "一段正文", sourceLabel: "当前会话选段", currentHostSessionId: "sess-self", onClose: vi.fn(),
    }));
    expect(screen.queryByText("发给伙伴")).toBeNull();
    expect(document.querySelectorAll('[data-testid="session-forward-body"] select').length).toBe(0);

    await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBe(2));
    fireEvent.change(screen.getByTestId("session-forward-search"), { target: { value: "写作" } });
    expect(screen.getAllByTestId("session-forward-item").length).toBe(1);

    // 内联 fontSize 全部 >= 15
    for (const el of Array.from(document.querySelectorAll('[data-testid="session-forward-body"] *'))) {
      const st = (el as HTMLElement).style.fontSize;
      if (st) expect(Number.parseFloat(st)).toBeGreaterThanOrEqual(15);
    }
  });

  it("防假成功：HTTP 200 但 body.ok=false 时显示读取失败与重试，不当成空列表成功", async () => {
    vi.stubGlobal("fetch", mockSessionsFetch(SESSIONS, false));
    render(createElement(SessionForwardDialog, {
      open: true, selectedText: "正文", sourceLabel: "来源", onClose: vi.fn(),
    }));
    await waitFor(() => expect(screen.getByTestId("session-forward-retry")).toBeTruthy());
  });

  it("放入草稿成功：调用官方草稿 writer（传完整全文而非预览）、不调用旧 /forward、成功后自动关闭弹窗", async () => {
    vi.stubGlobal("fetch", mockSessionsFetch());
    const longText = "正文段落。".repeat(200);
    const writer = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "已放入目标输入框草稿，未发送，确认后再发" }));
    const onClose = vi.fn();
    const onDone = vi.fn();
    render(createElement(SessionForwardDialog, {
      open: true, selectedText: longText, sourceLabel: "当前会话选段", currentHostSessionId: "sess-self",
      hostDraftWriter: writer, onClose, onDone,
    }));
    await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBe(2));
    fireEvent.click(screen.getAllByTestId("session-forward-item")[1]!);
    fireEvent.change(screen.getByTestId("session-forward-note"), { target: { value: "请参考这段" } });
    fireEvent.click(screen.getByTestId("session-forward-draft"));

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(writer).toHaveBeenCalledTimes(1);
    const [targetId, sentText] = writer.mock.calls[0]!;
    expect(targetId).toBe("sess-older");
    expect(sentText).toContain("请参考这段");
    expect(sentText).toContain(longText);
    // 验证没有走 /forward POST 写死草稿表
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const callsToForward = fetchMock.mock.calls.filter((c) => String(c[0]).includes("/forward"));
    expect(callsToForward.length).toBe(0);
  });

  it("放入草稿失败（preserved/blocked）：弹窗保持打开、如实显示错误、不触发关闭", async () => {
    vi.stubGlobal("fetch", mockSessionsFetch());
    const writer = vi.fn(async () => ({ ok: false as const, message: "目标会话正在提交消息，输入框暂不可写入" }));
    const onClose = vi.fn();
    render(createElement(SessionForwardDialog, {
      open: true, selectedText: "内容", sourceLabel: "来源", hostDraftWriter: writer, onClose,
    }));
    await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByTestId("session-forward-item")[0]!);
    fireEvent.click(screen.getByTestId("session-forward-draft"));
    await waitFor(() => expect(screen.getByTestId("session-forward-error").textContent).toContain("目标会话正在提交消息"));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("R-29：不再提供「复制文本」；底部只有「发送到对话框」与「直接发送」，「直接发送」真实调用 /w24-forward/deliver", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchWithDeliver = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, init });
      if (url.includes("/sessions")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, data: SESSIONS }) };
      }
      if (url.includes("/w24-forward/deliver")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, data: { status: "queued" } }) };
      }
      return { ok: false, status: 404, json: async () => ({ ok: false, error: { code: "NOT_FOUND" } }) };
    });
    vi.stubGlobal("fetch", fetchWithDeliver);
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const onClose = vi.fn();
    render(createElement(SessionForwardDialog, {
      open: true, selectedText: "直接发送原文全文", sourceLabel: "当前会话", currentHostSessionId: "sess-self", onClose,
    }));
    await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByTestId("session-forward-item")[0]!);
    expect(screen.queryByTestId("session-forward-copy")).toBeNull();
    expect(screen.queryByText("复制文本")).toBeNull();
    const draftBtn = screen.getByTestId("session-forward-draft") as HTMLButtonElement;
    const sendBtn = screen.getByTestId("session-forward-send") as HTMLButtonElement;
    expect(draftBtn.textContent).toBe("发送到对话框");
    expect(sendBtn.textContent).toBe("直接发送");

    fireEvent.change(screen.getByTestId("session-forward-note"), { target: { value: "请一并查看" } });
    fireEvent.click(sendBtn);
    await waitFor(() => expect(screen.getByTestId("session-forward-success").textContent).toContain("已发送到目标会话"));
    const deliver = calls.find((c) => c.url.includes("/w24-forward/deliver"));
    expect(deliver).toBeTruthy();
    expect(deliver!.init?.method).toBe("POST");
    const body = JSON.parse(String(deliver!.init?.body)) as Record<string, unknown>;
    expect(body.kind).toBe("to_session");
    expect(body.targetSessionUid).toBe("u_recent");
    expect(body.immediateSend).toBe(true);
    expect(String(body.text)).toContain("直接发送原文全文");
    expect(String(body.text)).toContain("请一并查看");
    expect(writeText).not.toHaveBeenCalled();
    // 测试内没有可用的宿主跳转 opener：如实留在弹窗显示成功状态，不误报已关闭/已切换。
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("createHostDraftWriter（官方草稿缝 this 接收者保留验证）", () => {
  function makeDraftCtx(draftResult: unknown, retainThrows = false) {
    const order: string[] = [];
    const appliedOptions: unknown[] = [];
    const inputObj = {
      shellFor(_binding: unknown) {
        return { apply: (opts: unknown) => { order.push("draft"); appliedOptions.push(opts); return draftResult; } };
      },
      requestDraftInitialization(this: { shellFor: (b: unknown) => { apply: (o: unknown) => unknown } }, binding: unknown, opts: unknown) {
        return this.shellFor(binding).apply(opts);
      },
    };
    const release = vi.fn(() => { order.push("release"); });
    // ready never resolves on purpose: draft init must NOT block on history stream open!
    const retain = vi.fn(() => {
      if (retainThrows) throw new Error('retain "host-target-1": unknown session');
      order.push("retain");
      return { binding: { sessionId: "host-target-1" }, ready: new Promise(() => {}), release };
    });
    const openSession = vi.fn(() => { order.push("openSession"); });
    const ctx = {
      get(name: string) {
        if (name === "sessions") return { retain };
        if (name === "conversation") return { input: inputObj };
        if (name === "uiWorkspace") return { openSession };
        return undefined;
      },
    };
    return { ctx, retain, release, openSession, order, appliedOptions };
  }

  it("不等 history ready、保留 this 接收者、带 conversation facet、applied 后先 openSession 再 release", async () => {
    const { ctx, retain, release, openSession, order, appliedOptions } = makeDraftCtx("applied");
    const writer = createHostDraftWriter(ctx)!;
    const res = await writer("host-target-1", "草稿全文");
    expect(res.ok).toBe(true);
    expect(retain).toHaveBeenCalledWith("host-target-1", { source: "controllerOperation", facets: { conversation: true } });
    expect(appliedOptions).toEqual([{ prompt: "草稿全文", whenDraftExists: "append" }]);
    expect(openSession).toHaveBeenCalledWith("host-target-1");
    expect(release).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["retain", "draft", "openSession", "release"]);
  });

  it.each(["blocked", "preserved", undefined])("返回 %s（非 applied）时不报成功、不跳转、仍释放引用", async (retVal) => {
    const { ctx, openSession, release } = makeDraftCtx(retVal);
    const writer = createHostDraftWriter(ctx)!;
    const res = await writer("host-target-1", "草稿全文");
    expect(res.ok).toBe(false);
    expect(openSession).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("retain 抛 unknown session 时如实失败不外抛、不跳转", async () => {
    const { ctx, openSession } = makeDraftCtx("applied", true);
    const writer = createHostDraftWriter(ctx)!;
    const res = await writer("host-target-1", "草稿全文");
    expect(res.ok).toBe(false);
    expect(openSession).not.toHaveBeenCalled();
  });
});

describe("原生槽位「像官方」链路：不请求旧 context-card、按钮对齐官方样式", () => {
  it("MessageForwardAction 为官方图标按钮（无方框边框、aria-label 转发消息），点开转到会话且不请求 context-card", async () => {
    const fetchMock = mockSessionsFetch();
    vi.stubGlobal("fetch", fetchMock);
    render(createElement(AssistantMessageForwardAction, {
      messageId: "m1", sessionId: "sess-self",
      useChat: () => "整条助手回复原文",
    }));
    const btn = screen.getByTestId("message-forward-assistant-button") as HTMLButtonElement;
    expect(btn.getAttribute("aria-label")).toBe("转发消息");
    expect(btn.title).toBe("转发消息");
    expect(btn.className).toContain("sf-msg-fwd-action");
    expect(btn.style.border).not.toContain("1px solid");
    fireEvent.click(btn);
    await waitFor(() => expect(screen.getByTestId("session-forward-source-card").textContent).toContain("整条助手回复原文"));
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes("context-card"))).toBe(false);
    expect(urls.some((u) => u.includes("/sessions"))).toBe(true);
  });

  it("SelectionForwardSlot 打开转到会话后关闭时清理选区一次", async () => {
    vi.stubGlobal("fetch", mockSessionsFetch());
    const clearSelection = vi.fn();
    const dismiss = vi.fn();
    setActiveHostDraftWriter(async () => ({ ok: true, via: "host", message: "ok" }));
    render(createElement(SelectionForwardSlot, {
      readText: () => "划选出来的这一段", clearSelection, dismiss, sessionId: "sess-self",
    }));
    fireEvent.click(screen.getByTestId("selection-forward-slot-button"));
    await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByTestId("session-forward-item")[0]!);
    fireEvent.click(screen.getByTestId("session-forward-draft"));
    await waitFor(() => expect(screen.queryByTestId("session-forward-body")).toBeNull());
    expect(clearSelection).toHaveBeenCalledTimes(1);
    expect(dismiss).toHaveBeenCalledTimes(1);
  });
});
