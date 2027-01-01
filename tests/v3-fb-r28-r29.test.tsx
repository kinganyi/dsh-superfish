// @vitest-environment jsdom
/**
 * R-28 / R-29（IN-2026-12-28-048 第 2、3 条）回归：
 * - R-28：目标会话下拉是挂在 document.body 的 portal 浮层（data-sf-portal-root），
 *   展开/搜索不改弹窗面板高度、不被 .sf-dialog-body 滚动容器裁剪；space below 不足时向上翻转且不越出视口/不盖住弹窗头部；
 *   点选浮层选项不会触发外层弹窗 onClose；Escape 只收下拉。
 * - R-29：底部只有「直接发送」（次级 sf-btn）与「发送到对话框」（唯一 sf-btn-primary），无「复制文本」；
 *   「直接发送」真实 POST /w24-forward/deliver（immediateSend、真实 sessionUid、与草稿同源的完整文本+附言），
 *   queued/delivered 才成功并尝试跳目标会话；失败留在弹窗 role=alert，不关闭、不丢输入、不假报成功。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionForwardDialog } from "../src/client/forward/SessionForwardDialog.tsx";
import { buildSessionForwardDraftText } from "../src/client/forward/sessionForwardModel.ts";
import { createHostDraftWriter, setActiveHostDraftWriter } from "../src/client/forward/hostDraftWriter.ts";

const ROWS = [
  { sessionId: "sess-self", sessionUid: "uid-self", host: "dsh", title: "源会话", status: "active" },
  {
    sessionId: "sess-target-a", sessionUid: "uid-target-a", host: "dsh", title: "目标会话甲", botName: "编剧伙伴",
    projectId: "proj-1", projectKey: "yanwen", status: "active", lastSeenAt: "2026-12-28T10:00:00.000Z",
  },
  {
    sessionId: "sess-target-b", sessionUid: "uid-target-b", host: "dsh", title: "目标会话乙", botName: "分镜伙伴",
    projectId: null, status: "idle", lastSeenAt: "2026-12-28T09:00:00.000Z",
  },
];

const SELF_ID = "sess-self";

interface CapturedCall {
  readonly url: string;
  readonly method: string;
  readonly body: Record<string, unknown> | null;
}

type DeliverResult = { readonly ok: boolean; readonly status: number; readonly json: () => Promise<unknown> };

function installFetch(deliver?: () => DeliverResult | Promise<DeliverResult>): { calls: CapturedCall[]; fetchMock: ReturnType<typeof vi.fn> } {
  const calls: CapturedCall[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        body = null;
      }
    }
    calls.push({ url, method, body });
    if (url.endsWith("/sessions")) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: ROWS }) };
    }
    if (url.includes("/w24-forward/deliver")) {
      if (deliver) return await deliver();
      return { ok: true, status: 200, json: async () => ({ ok: true, data: { status: "queued" } }) };
    }
    return { ok: false, status: 404, json: async () => ({ ok: false, error: { code: "NOT_FOUND", message: "不存在" } }) };
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

function makeHostCtx() {
  const state = {
    draft: [] as Array<{ binding: unknown; prompt: string }>,
    opened: [] as string[],
  };
  const binding = { sessionId: "sess-target-a" };
  const ctx = {
    get(name: string) {
      if (name === "sessions") {
        return {
          retain: () => ({ binding, release: () => {} }),
          binding: () => binding,
        };
      }
      if (name === "conversation") {
        return {
          input: {
            requestDraftInitialization: (b: unknown, options: { prompt: string }) => {
              state.draft.push({ binding: b, prompt: options.prompt });
              return "applied";
            },
          },
        };
      }
      if (name === "uiWorkspace") {
        return { openSession: (id: string) => { state.opened.push(id); } };
      }
      return undefined;
    },
  };
  return { ctx, state };
}

function deliverCalls(calls: readonly CapturedCall[]): CapturedCall[] {
  return calls.filter((call) => call.url.includes("/w24-forward/deliver"));
}

afterEach(() => {
  cleanup();
  setActiveHostDraftWriter(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("R-28 下拉浮层脱离弹窗文档流、不被裁剪、不误关弹窗", () => {
  it("下拉 portal 挂到 document.body（data-sf-portal-root），展开不改变弹窗面板高度/结构，选项可点选且 onClose 不被调用", async () => {
    installFetch();
    const onClose = vi.fn();
    render(createElement(SessionForwardDialog, {
      open: true,
      selectedText: "要转发的完整原文",
      sourceLabel: "当前会话选段",
      currentHostSessionId: SELF_ID,
      onClose,
    }));
    await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBe(2));

    const panel = screen.getByTestId("session-forward-dialog");
    const dialogBody = screen.getByTestId("session-forward-body");
    const trigger = screen.getByTestId("session-forward-trigger") as HTMLButtonElement;
    const dropdown = screen.getByTestId("session-forward-dropdown");
    const overlayId = panel.closest(".sf-dialog-portal-root")?.getAttribute("data-sf-overlay-id") ?? "";
    expect(overlayId).toBeTruthy();

    // 收起时：下拉已经不在弹窗 body 文档流中，带 portal 豁免标记，初始 hidden。
    expect(dropdown.hasAttribute("hidden")).toBe(true);
    expect(dropdown.hasAttribute("data-sf-portal-root")).toBe(true);
    expect(dropdown.getAttribute("data-sf-portal-kind")).toBe("forward-dropdown");
    expect(dropdown.getAttribute("data-sf-overlay-id")).toBe(overlayId);
    expect(dropdown.parentElement).toBe(document.body);
    expect(dialogBody.contains(dropdown)).toBe(false);
    expect(dialogBody.querySelector('[data-testid="session-forward-dropdown"]')).toBeNull();
    expect(dialogBody.querySelector('[role="listbox"]')).toBeNull();
    expect(document.querySelectorAll('[data-testid="session-forward-dropdown"]').length).toBe(1);

    const heightBefore = panel.style.height;
    const maxHeightBefore = panel.style.maxHeight;
    expect(heightBefore).toBe("");

    // 触发框靠近视口底部：下方不足 200px，自动向上翻转。
    const rect = {
      left: 200, top: 700, bottom: 736, right: 560, width: 360, height: 36, x: 200, y: 700, toJSON: () => ({}),
    } as DOMRect;
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(rect);

    fireEvent.click(trigger);
    expect(dropdown.hasAttribute("hidden")).toBe(false);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("session-forward-search")).toBeTruthy();
    expect(screen.getByRole("listbox", { name: "目标会话" })).toBeTruthy();

    // 展开后弹窗 body 仍不含下拉/列表，面板高度与 max-height 未变化。
    expect(dialogBody.contains(dropdown)).toBe(false);
    expect(dialogBody.querySelector('[role="listbox"]')).toBeNull();
    expect(document.querySelectorAll('[data-testid="session-forward-dropdown"]').length).toBe(1);
    expect(panel.style.height).toBe(heightBefore);
    expect(panel.style.maxHeight).toBe(maxHeightBefore);
    expect(panel.style.height).toBe("");

    // 固定定位、向上翻转、完整的视口安全区约束（不越界，且不超过触发框上方到弹窗头部底部的空间）。
    expect(dropdown.style.position).toBe("fixed");
    expect(dropdown.getAttribute("data-placement")).toBe("up");
    expect(dropdown.style.top).toBe("");
    expect(dropdown.style.bottom).not.toBe("");
    const maxH = Number.parseFloat(dropdown.style.maxHeight);
    expect(maxH).toBeGreaterThan(0);
    expect(maxH).toBeLessThanOrEqual(336);
    expect(maxH).toBeLessThanOrEqual(700 - 6 - 8);
    const leftPx = Number.parseFloat(dropdown.style.left);
    const widthPx = Number.parseFloat(dropdown.style.width);
    expect(leftPx).toBeGreaterThanOrEqual(8);
    expect(leftPx + widthPx).toBeLessThanOrEqual(window.innerWidth - 8);
    expect(dropdown.style.zIndex).not.toBe("");
    expect(dropdown.style.background).toContain("var(--sf-surface");

    // 在浮层内按下并点选另一个会话：下拉收起、回填触发框、外层弹窗保持打开（onClose 不被调用）。
    const optionB = document.querySelector('[data-testid="session-forward-item"][data-session-id="sess-target-b"]') as HTMLButtonElement;
    expect(optionB).toBeTruthy();
    fireEvent.mouseDown(optionB);
    fireEvent.click(optionB);
    expect(dropdown.hasAttribute("hidden")).toBe(true);
    expect(trigger.textContent).toContain("目标会话乙");
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId("session-forward-dialog")).toBeTruthy();

    // 再次展开后 Escape 只收下拉，不关闭弹窗。
    fireEvent.click(trigger);
    await waitFor(() => expect(dropdown.hasAttribute("hidden")).toBe(false));
    const search = screen.getByTestId("session-forward-search");
    await waitFor(() => expect(document.activeElement).toBe(search));
    fireEvent.keyDown(search, { key: "Escape" });
    await waitFor(() => expect(dropdown.hasAttribute("hidden")).toBe(true));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId("session-forward-dialog")).toBeTruthy();
  });

  it("下方空间充足时向下展开（top = 触发框底部 + 间距），浮层最大高度不超过下方剩余空间", async () => {
    installFetch();
    render(createElement(SessionForwardDialog, {
      open: true,
      selectedText: "内容",
      sourceLabel: "来源",
      currentHostSessionId: SELF_ID,
      onClose: vi.fn(),
    }));
    await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBe(2));
    const trigger = screen.getByTestId("session-forward-trigger") as HTMLButtonElement;
    const dropdown = screen.getByTestId("session-forward-dropdown");
    const rect = {
      left: 120, top: 100, bottom: 136, right: 480, width: 360, height: 36, x: 120, y: 100, toJSON: () => ({}),
    } as DOMRect;
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(rect);
    fireEvent.click(trigger);
    expect(dropdown.getAttribute("data-placement")).toBe("down");
    expect(dropdown.style.bottom).toBe("");
    expect(Number.parseFloat(dropdown.style.top)).toBe(136 + 6);
    expect(dropdown.style.width).toBe("360px");
    expect(dropdown.style.left).toBe("120px");
    const maxH = Number.parseFloat(dropdown.style.maxHeight);
    expect(maxH).toBeGreaterThan(0);
    expect(maxH).toBeLessThanOrEqual(window.innerHeight - 136 - 6 - 8);
  });
});

describe("R-29 底部两按钮与真实直接发送", () => {
  it("底部只有「直接发送」与「发送到对话框」两个动作按钮，无「复制文本」，唯一实心主按钮是「发送到对话框」", async () => {
    installFetch();
    render(createElement(SessionForwardDialog, {
      open: true,
      selectedText: "内容",
      sourceLabel: "来源",
      currentHostSessionId: SELF_ID,
      onClose: vi.fn(),
    }));
    await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBe(2));
    const foot = document.querySelector(".sf-dialog-foot") as HTMLElement;
    expect(foot).toBeTruthy();
    const footButtons = Array.from(foot.querySelectorAll("button"));
    expect(footButtons.map((btn) => (btn.textContent ?? "").trim())).toEqual(["直接发送", "发送到对话框"]);
    expect(screen.queryByTestId("session-forward-copy")).toBeNull();
    expect(screen.queryByText("复制文本")).toBeNull();
    expect(document.body.textContent ?? "").not.toContain("复制文本");
    expect(document.querySelector('[data-testid="session-forward-status"]')).toBeNull();

    const primaryButtons = Array.from(document.querySelectorAll('[data-testid="session-forward-dialog"] .sf-btn-primary'));
    expect(primaryButtons.length).toBe(1);
    expect((primaryButtons[0]!.textContent ?? "").trim()).toBe("发送到对话框");

    const sendBtn = screen.getByTestId("session-forward-send") as HTMLButtonElement;
    const draftBtn = screen.getByTestId("session-forward-draft") as HTMLButtonElement;
    expect(sendBtn.className).toContain("sf-btn");
    expect(sendBtn.className).not.toContain("sf-btn-primary");
    expect(draftBtn.className).toContain("sf-btn");
    expect(draftBtn.className).toContain("sf-btn-primary");
    expect(sendBtn.parentElement).toBe(draftBtn.parentElement);
    expect(sendBtn.parentElement!.style.gap).toBe("8px");
    expect(sendBtn.nextElementSibling).toBe(draftBtn);
  });

  it("「直接发送」POST /w24-forward/deliver：kind=to_session、真实 sessionUid、immediateSend、与草稿同源文本+附言；成功后跳目标会话且不写草稿", async () => {
    let releaseDeliver: ((result: DeliverResult) => void) | null = null;
    const deliverPromise = new Promise<DeliverResult>((resolve) => { releaseDeliver = resolve; });
    const { calls } = installFetch(() => deliverPromise);
    const { ctx, state: hostState } = makeHostCtx();
    const writer = createHostDraftWriter(ctx)!;
    expect(writer).toBeTruthy();
    const onClose = vi.fn();
    const onDone = vi.fn();
    render(createElement(SessionForwardDialog, {
      open: true,
      selectedText: "直接发送的完整原文",
      sourceLabel: "当前会话选段",
      currentHostSessionId: SELF_ID,
      hostDraftWriter: writer,
      onClose,
      onDone,
    }));
    await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBe(2));
    fireEvent.click(screen.getAllByTestId("session-forward-item")[0]!);
    const sendBtn = screen.getByTestId("session-forward-send") as HTMLButtonElement;
    const draftBtn = screen.getByTestId("session-forward-draft") as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);
    expect(draftBtn.disabled).toBe(false);

    fireEvent.change(screen.getByTestId("session-forward-note"), { target: { value: "  请重点看第二段  " } });
    fireEvent.click(sendBtn);

    await waitFor(() => expect(deliverCalls(calls).length).toBe(1));
    // 发送中：两个按钮都被禁用，防重复提交。
    expect((screen.getByTestId("session-forward-send") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("session-forward-draft") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("session-forward-clear") as HTMLButtonElement).disabled).toBe(true);

    const deliver = deliverCalls(calls)[0]!;
    expect(deliver.method).toBe("POST");
    expect(deliver.url.endsWith("/w24-forward/deliver")).toBe(true);
    const body = deliver.body!;
    expect(body.kind).toBe("to_session");
    expect(body.targetSessionUid).toBe("uid-target-a");
    expect(body.targetSessionUid).not.toBe("sess-target-a");
    expect(body.immediateSend).toBe(true);
    expect(body.sourceLabel).toBe("当前会话选段");
    expect(body.note).toBe("请重点看第二段");
    expect(typeof body.requestId).toBe("string");
    expect(String(body.requestId).startsWith("fwd_")).toBe(true);
    const expectedText = buildSessionForwardDraftText({
      text: "直接发送的完整原文",
      sourceLabel: "当前会话选段",
      note: "  请重点看第二段  ",
    });
    expect(body.text).toBe(expectedText);
    expect(String(body.text)).toContain("直接发送的完整原文");
    expect(String(body.text)).toContain("请重点看第二段");
    expect(String(body.text).split("请重点看第二段").length - 1).toBe(1);

    // 宿主尚未回执时不提前关窗/跳转。
    expect(onClose).not.toHaveBeenCalled();
    expect(hostState.opened).toEqual([]);
    expect(hostState.draft).toEqual([]);

    releaseDeliver!({ ok: true, status: 200, json: async () => ({ ok: true, data: { status: "queued", requestId: body.requestId } }) });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onDone).toHaveBeenCalledTimes(1);
    // 直接发送没有走草稿 writer；成功后用宿主官方 openSession 切到目标会话（用 host sessionId）。
    expect(hostState.draft).toEqual([]);
    expect(hostState.opened).toEqual(["sess-target-a"]);
  });

  it("「发送到对话框」仍只走真实草稿 writer，不调用 /w24-forward/deliver；两按钮正文同源", async () => {
    const { calls } = installFetch();
    const writer = vi.fn(async (_id: string, _text: string) => ({
      ok: true as const, via: "host" as const, message: "已放入目标输入框草稿，未发送，确认后再发",
    }));
    const onClose = vi.fn();
    render(createElement(SessionForwardDialog, {
      open: true,
      selectedText: "发送到对话框的原文",
      sourceLabel: "当前会话选段",
      currentHostSessionId: SELF_ID,
      hostDraftWriter: writer,
      onClose,
    }));
    await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBe(2));
    fireEvent.click(screen.getAllByTestId("session-forward-item")[0]!);
    fireEvent.change(screen.getByTestId("session-forward-note"), { target: { value: " 附言同步 " } });
    fireEvent.click(screen.getByTestId("session-forward-draft"));
    await waitFor(() => expect(writer).toHaveBeenCalledTimes(1));
    expect(writer.mock.calls[0]![0]).toBe("sess-target-a");
    const expectedText = buildSessionForwardDraftText({
      text: "发送到对话框的原文",
      sourceLabel: "当前会话选段",
      note: " 附言同步 ",
    });
    expect(writer.mock.calls[0]![1]).toBe(expectedText);
    expect(deliverCalls(calls).length).toBe(0);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("「直接发送」HTTP 500 / ok:false：保持弹窗、role=alert 显示后端错误、保留输入与目标、不调用 onClose；重试换新 requestId", async () => {
    const { calls } = installFetch(() => ({
      ok: false,
      status: 500,
      json: async () => ({ ok: false, data: null, error: { code: "FORWARD_DELIVERY_FAILED", message: "投递未完成" } }),
    }));
    const writer = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "ok" }));
    const onClose = vi.fn();
    render(createElement(SessionForwardDialog, {
      open: true,
      selectedText: "失败也不能丢的原文",
      sourceLabel: "来源",
      currentHostSessionId: SELF_ID,
      hostDraftWriter: writer,
      onClose,
    }));
    await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBe(2));
    fireEvent.click(screen.getAllByTestId("session-forward-item")[0]!);
    const noteInput = screen.getByTestId("session-forward-note") as HTMLInputElement;
    fireEvent.change(noteInput, { target: { value: "保留的附言" } });
    fireEvent.click(screen.getByTestId("session-forward-send"));

    await waitFor(() => expect(screen.getByTestId("session-forward-error").textContent).toContain("投递未完成"));
    expect(screen.getByRole("alert").textContent).toContain("投递未完成");
    expect(screen.getByTestId("session-forward-dialog")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(noteInput.value).toBe("保留的附言");
    expect(screen.getByTestId("session-forward-trigger").textContent).toContain("目标会话甲");
    expect(screen.queryByTestId("session-forward-success")).toBeNull();
    expect(writer).not.toHaveBeenCalled();
    expect(deliverCalls(calls).length).toBe(1);

    // 失败后允许重试；每次点击生成新的 requestId。
    fireEvent.click(screen.getByTestId("session-forward-send"));
    await waitFor(() => expect(deliverCalls(calls).length).toBe(2));
    const ids = deliverCalls(calls).map((call) => String(call.body!.requestId));
    expect(ids[0]).not.toBe(ids[1]);
    expect(onClose).not.toHaveBeenCalled();

    // 「发送到对话框」仍走草稿 writer，不再调用 /deliver 接口。
    fireEvent.click(screen.getByTestId("session-forward-draft"));
    await waitFor(() => expect(writer).toHaveBeenCalledTimes(1));
    expect(deliverCalls(calls).length).toBe(2);
    expect(writer.mock.calls[0]![0]).toBe("sess-target-a");
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("「直接发送」回执 status=failed / 未知状态 / 网络异常一律不假报成功（保持弹窗 + role=alert）", async () => {
    const scenarios: Array<{ name: string; expected: string; deliver: () => DeliverResult | Promise<DeliverResult> }> = [
      {
        name: "status=failed",
        expected: "投递未完成",
        deliver: () => ({
          ok: true,
          status: 200,
          json: async () => ({ ok: true, data: { status: "failed", message: "投递未完成", error: "FORWARD_DELIVERY_FAILED" } }),
        }),
      },
      {
        name: "未知状态",
        expected: "未确认成功",
        deliver: () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: { status: "started" } }) }),
      },
      {
        name: "网络异常",
        expected: "无法连接服务",
        deliver: () => Promise.reject(new Error("network down")),
      },
    ];

    for (const scenario of scenarios) {
      cleanup();
      vi.unstubAllGlobals();
      const { calls } = installFetch(scenario.deliver);
      const onClose = vi.fn();
      render(createElement(SessionForwardDialog, {
        open: true,
        selectedText: `原文-${scenario.name}`,
        sourceLabel: "来源",
        currentHostSessionId: SELF_ID,
        onClose,
      }));
      await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBe(2));
      fireEvent.click(screen.getAllByTestId("session-forward-item")[0]!);
      fireEvent.click(screen.getByTestId("session-forward-send"));
      await waitFor(() => expect(screen.getByTestId("session-forward-error").textContent).toContain(scenario.expected));
      expect(screen.getByRole("alert").textContent).toContain(scenario.expected);
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByTestId("session-forward-dialog")).toBeTruthy();
      expect(screen.queryByTestId("session-forward-success")).toBeNull();
      expect(deliverCalls(calls).length).toBe(1);
    }
  });

  it("未选中目标或解析中时两个按钮都禁用；底部按钮、下拉浮层与选项文字字号 >=15px", async () => {
    installFetch();
    render(createElement(SessionForwardDialog, {
      open: true,
      selectedText: "字号测试内容",
      sourceLabel: "来源",
      currentHostSessionId: SELF_ID,
      onClose: vi.fn(),
    }));
    await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBe(2));
    const sendBtn = () => screen.getByTestId("session-forward-send") as HTMLButtonElement;
    const draftBtn = () => screen.getByTestId("session-forward-draft") as HTMLButtonElement;
    // 未显式选择目标：两个按钮都禁用，不预选任何人。
    expect(sendBtn().disabled).toBe(true);
    expect(draftBtn().disabled).toBe(true);

    // 显式选择后才可发送。
    fireEvent.click(screen.getAllByTestId("session-forward-item")[0]!);
    expect(sendBtn().disabled).toBe(false);
    expect(draftBtn().disabled).toBe(false);

    // 展开下拉，检查 portal 内 inline 字号与 CSS 字号声明。
    fireEvent.click(screen.getByTestId("session-forward-trigger"));
    const dropdown = screen.getByTestId("session-forward-dropdown");
    const fontCss = document.querySelector('[data-testid="session-forward-body"] style')?.textContent ?? "";
    expect(fontCss).toContain(".sf-native-fwd-dropdown{");
    expect(fontCss).toContain("font-size:15px");
    expect(fontCss).toContain(".sf-native-fwd-item-title{font-size:15px");
    expect(fontCss).toContain(".sf-native-fwd-item-meta{font-size:15px");
    expect(fontCss).toContain(".sf-native-fwd-group-title{padding:6px 10px 4px;font-size:15px");

    const inlineFonts = Array.from(document.querySelectorAll(
      '.sf-dialog-foot button, [data-testid="session-forward-dropdown"], [data-testid="session-forward-dropdown"] input',
    ));
    for (const el of inlineFonts) {
      const size = (el as HTMLElement).style.fontSize;
      if (size) expect(Number.parseFloat(size)).toBeGreaterThanOrEqual(15);
    }

    // 清空目标 → 两个按钮都禁用。
    fireEvent.click(screen.getByTestId("session-forward-clear"));
    expect(sendBtn().disabled).toBe(true);
    expect(draftBtn().disabled).toBe(true);

    // 解析中 → 两个按钮都禁用（新开一个实例检查）。
    cleanup();
    render(createElement(SessionForwardDialog, {
      open: true,
      selectedText: "解析中内容",
      sourceLabel: "来源",
      currentHostSessionId: SELF_ID,
      resolving: true,
      onClose: vi.fn(),
    }));
    await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBe(2));
    expect(screen.getByTestId("session-forward-resolving")).toBeTruthy();
    expect(sendBtn().disabled).toBe(true);
    expect(draftBtn().disabled).toBe(true);
    // 即便显式选了目标，解析中仍保持禁用。
    fireEvent.click(screen.getAllByTestId("session-forward-item")[0]!);
    expect(sendBtn().disabled).toBe(true);
    expect(draftBtn().disabled).toBe(true);
  });
});
