// @vitest-environment jsdom
/**
 * S5 · 「日常总控」主场诚实红线验收（m6x-home 同步版，直连旗舰会话）。
 *
 * 日常已移除审批/提案入口，改为直连旗舰普通会话的真实对话主区 + 等比立绘舞台：
 * - 发送只走 POST /send（sessionId,text,requestId）：未拿到匹配的 admitted:true 前绝不显示入队成功；
 * - 失败 / 回执不匹配如实报错并保留草稿；成功只标「已入队」，绝不伪造她的回复；
 * - 「完整会话（含旧记录）」只传当前目标 hostSessionId：延迟 Promise 未 resolve 前不显示已打开；
 *   reject / {ok:false} / 无回调如实报错并保留草稿；同步 void 只显示「已请求打开会话」；
 * - 复制草稿真实调用剪贴板，成功/失败分别提示；
 * - 输入触发倾听反应，绝不渲染编造的模型回复；
 * - focus chat 保留聚焦输入框；旧 focus inbox 重定向到「她的进化」；不请求 /evolution/inbox。
 */
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOME_COPY, SheHomePage } from "../src/client/home/index.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";

const TARGET = { hostSessionId: "session-soul-1", title: "超级肥鱼 · 日常", botId: "bot-flag" };

function makeInbox(over: Record<string, unknown> = {}): any {
  return {
    ready: [],
    brewing: [],
    highRiskApprovals: [],
    metrics: {
      readyCount: 0, brewingCount: 0, adoptedTotal: 0, editAdoptedTotal: 0,
      rejectedTotal: 0, signalsDistilled: 0, activeCases: 0,
    },
    recentSignals: [],
    signalsTotal: 0,
    signalsTotalDistilled: 0,
    analysisOverview: { recentBatches: [] },
    maxReadyPerScope: 5,
    ...over,
  };
}

function envelope(data: unknown, status = 200): Response {
  const payload = { ok: status < 400, data, error: null, meta: { durationMs: 1, ts: "2026-12-31T09:00:00.000Z" } };
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(payload), json: async () => payload } as unknown as Response;
}

function failEnvelope(status: number, code: string, message: string): Response {
  const payload = { ok: false, data: null, error: { code, message }, meta: { durationMs: 1, ts: "2026-12-31T09:00:00.000Z" } };
  return { ok: false, status, text: async () => JSON.stringify(payload), json: async () => payload } as unknown as Response;
}

interface Call {
  readonly path: string;
  readonly method: string;
  readonly body: any;
}

interface DailyOptions {
  readonly session?: typeof TARGET | null;
  readonly messages?: ReadonlyArray<Record<string, unknown>>;
  readonly onSend?: (body: any) => Response | Promise<Response>;
}

function installServer(inbox: any, daily: DailyOptions = {}) {
  const state = {
    session: daily.session === undefined ? TARGET : daily.session,
    messages: daily.messages ?? [],
  };
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = String(input);
    const rel = raw.replace(/^\/superfish\/api/, "");
    const qIndex = rel.indexOf("?");
    const path = qIndex >= 0 ? rel.slice(0, qIndex) : rel;
    const query = new URLSearchParams(qIndex >= 0 ? rel.slice(qIndex + 1) : "");
    const method = (init?.method ?? "GET").toUpperCase();
    let body: any = null;
    if (typeof init?.body === "string") {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    calls.push({ path, method, body });
    if (method === "POST" && path === "/home/daily-session/send") {
      if (daily.onSend) return await daily.onSend(body);
      return envelope({ admitted: true, sessionId: body.sessionId, requestId: body.requestId, message: "已送入超级肥鱼会话", deduplicated: false });
    }
    if (method === "POST" && path === "/home/daily-session/open") {
      return envelope({ session: TARGET, ...TARGET, reused: false, created: true, requestId: body.requestId });
    }
    if (method !== "GET") return failEnvelope(404, "UNMOCKED_ROUTE", `unmocked POST ${path}`);
    if (path === "/home/daily-session") return envelope({ session: state.session });
    if (path === "/home/daily-session/messages") {
      const sessionId = query.get("sessionId") ?? "";
      const afterRaw = query.get("after");
      const after = afterRaw === null ? null : Number(afterRaw);
      const all = state.messages;
      const messages = after === null ? all : all.filter((m) => Number(m.seq) > after);
      const maxSeq = all.reduce((mx, m) => Math.max(mx, Number(m.seq) || 0), after ?? -1);
      return envelope({ sessionId, messages, lastSeq: maxSeq });
    }
    if (path === "/evolution/inbox") return envelope(inbox);
    if (path === "/overview") return envelope({ counts: { pendingDecisions: 0, readyDecisions: 0, memories: 0 } });
    return envelope({});
  });
  vi.stubGlobal("fetch", fn);
  return { fn, calls, state };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  clearSuperfishCache();
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  clearSuperfishCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function typeDraft(container: HTMLElement, text: string): HTMLElement {
  const input = within(container).getByTestId("she-home-chat-input");
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: text } });
  return input;
}

async function waitReady(container: HTMLElement): Promise<void> {
  await waitFor(() => expect(within(container).getByTestId("she-home-status").getAttribute("data-session-phase")).toBe("ready"));
  await waitFor(() => expect(within(container).queryByTestId("she-home-chat-empty")).toBeTruthy());
}

describe("发送与会话跳转诚实红线", () => {
  it("shows nothing success-like before the admitted receipt resolves; only then 已送入她的会话队列", async () => {
    const gate = deferred<Response>();
    const server = installServer(makeInbox(), { onSend: () => gate.promise });
    const view = render(createElement(SheHomePage, {}));
    await waitReady(view.container);
    typeDraft(view.container, "今天先推进哪件事？");
    fireEvent.click(within(view.container).getByTestId("she-home-chat-submit"));
    await waitFor(() => expect(server.calls.some((c) => c.path === "/home/daily-session/send")).toBe(true));
    const sendCall = server.calls.find((c) => c.path === "/home/daily-session/send")!;
    expect(sendCall.body).toMatchObject({ sessionId: "session-soul-1", text: "今天先推进哪件事？" });
    expect(within(view.container).getByTestId("she-home-send-pending").textContent).toBe(HOME_COPY.sendPending);
    expect(within(view.container).queryByTestId("she-home-chat-notice")).toBeNull();
    expect(within(view.container).queryByTestId("she-home-enqueued")).toBeNull();
    gate.resolve(envelope({
      admitted: true,
      sessionId: sendCall.body.sessionId,
      requestId: sendCall.body.requestId,
      message: "已送入超级肥鱼会话",
      deduplicated: false,
    }));
    await waitFor(() => expect(within(view.container).getByTestId("she-home-chat-notice").textContent).toBe(HOME_COPY.sentNotice));
    expect(within(view.container).getByTestId("she-home-chat-notice").getAttribute("role")).toBe("status");
    expect(within(view.container).getByTestId("she-home-enqueued").textContent).toContain("今天先推进哪件事？");
    expect((within(view.container).getByTestId("she-home-chat-input") as HTMLTextAreaElement).value).toBe("");
    // 入队不等于她的回复：没有任何助手消息
    expect(within(view.container).queryAllByTestId("she-home-message").length).toBe(0);
  });

  it("rejects → role=alert with the real reason and never claims the message was queued; draft kept", async () => {
    installServer(makeInbox(), {
      onSend: () => failEnvelope(502, "DAILY_SESSION_SEND_FAILED", "未能自动定位她的会话"),
    });
    const view = render(createElement(SheHomePage, {}));
    await waitReady(view.container);
    typeDraft(view.container, "草稿仍在");
    fireEvent.click(within(view.container).getByTestId("she-home-chat-submit"));
    await waitFor(() => {
      const notice = within(view.container).getByTestId("she-home-chat-notice");
      expect(notice.getAttribute("role")).toBe("alert");
      expect(notice.textContent).toBe(`${HOME_COPY.sendFailedPrefix}：未能自动定位她的会话`);
      expect(notice.textContent).not.toContain(HOME_COPY.sentNotice);
    });
    expect((within(view.container).getByTestId("she-home-chat-input") as HTMLTextAreaElement).value).toBe("草稿仍在");
    expect(within(view.container).queryByTestId("she-home-enqueued")).toBeNull();
  });

  it("a resolved admitted receipt that mismatches target/request is treated as failure; draft kept", async () => {
    installServer(makeInbox(), {
      onSend: (body) => envelope({
        admitted: true,
        sessionId: "other-session",
        requestId: body.requestId,
        message: "已送入超级肥鱼会话",
      }),
    });
    const view = render(createElement(SheHomePage, {}));
    await waitReady(view.container);
    typeDraft(view.container, "继续聊");
    fireEvent.click(within(view.container).getByTestId("she-home-chat-submit"));
    await waitFor(() => {
      const notice = within(view.container).getByTestId("she-home-chat-notice");
      expect(notice.getAttribute("role")).toBe("alert");
      expect(notice.textContent).toContain(HOME_COPY.sendFailedPrefix);
      expect(notice.textContent).toContain("不匹配");
      expect(notice.textContent).not.toContain(HOME_COPY.sentNotice);
    });
    expect((within(view.container).getByTestId("she-home-chat-input") as HTMLTextAreaElement).value).toBe("继续聊");
    expect(within(view.container).queryByTestId("she-home-enqueued")).toBeNull();
  });

  it("sync void full-session callback only reports 「已请求打开会话」 with the same target and legacy onOpenSession is honoured", async () => {
    installServer(makeInbox());
    const onOpenSession = vi.fn();
    const view = render(createElement(SheHomePage, { onOpenSession }));
    await waitReady(view.container);
    fireEvent.click(within(view.container).getByTestId("she-home-open-session"));
    expect(onOpenSession).toHaveBeenCalledWith("session-soul-1");
    expect(within(view.container).getByTestId("she-home-chat-notice").textContent).toBe(HOME_COPY.chatRequestedNotice);
    expect(within(view.container).getByTestId("she-home-chat-notice").getAttribute("role")).toBe("status");
  });

  it("without any openSession callback shows the honest fallback for full session and keeps 复制这句话 working (success + failure)", async () => {
    installServer(makeInbox());
    const view = render(createElement(SheHomePage, {}));
    await waitReady(view.container);
    typeDraft(view.container, "帮我理一下发布清单");
    fireEvent.click(within(view.container).getByTestId("she-home-open-session"));
    const notice = within(view.container).getByTestId("she-home-chat-notice");
    expect(notice.textContent).toBe(HOME_COPY.chatUnavailableNotice);
    expect(notice.textContent).toContain("从左侧会话列表找到超级肥鱼");
    expect(notice.getAttribute("role")).toBe("alert");
    expect(notice.textContent).not.toContain(HOME_COPY.chatOpenedNotice);
    expect((within(view.container).getByTestId("she-home-chat-input") as HTMLTextAreaElement).value).toBe("帮我理一下发布清单");

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    fireEvent.click(within(view.container).getByTestId("she-home-copy-draft"));
    await waitFor(() => expect(within(view.container).getByTestId("she-home-copy-notice").textContent).toBe(HOME_COPY.copiedNotice));
    expect(writeText).toHaveBeenCalledWith("帮我理一下发布清单");
    writeText.mockRejectedValueOnce(new Error("denied"));
    fireEvent.click(within(view.container).getByTestId("she-home-copy-draft"));
    await waitFor(() => {
      const copyNotice = within(view.container).getByTestId("she-home-copy-notice");
      expect(copyNotice.textContent).toBe(HOME_COPY.copyFailedNotice);
      expect(copyNotice.getAttribute("role")).toBe("alert");
    });
  });

  it("typing triggers the listening reaction and never renders a fabricated model reply", async () => {
    installServer(makeInbox());
    const view = render(createElement(SheHomePage, {}));
    await waitReady(view.container);
    const input = typeDraft(view.container, "帮我理一下今晚的发布清单");
    await waitFor(() => {
      expect(within(view.container).getByTestId("she-home-stage").getAttribute("data-stage-state")).toBe("listening");
      expect(within(view.container).getByTestId("she-home-stage-bubble").textContent).toContain("我在听，你慢慢说");
    });
    expect(within(view.container).getByTestId("she-home-stage-bubble").textContent).toContain("固定界面文案");
    expect((input as HTMLTextAreaElement).value).toBe("帮我理一下今晚的发布清单");
    expect(within(view.container).queryByTestId("she-home-reply")).toBeNull();
    expect(within(view.container).queryAllByTestId("she-home-message").length).toBe(0);
  });

  it("admitted receipt with runStage=unconfirmed is a warning, never green success; consumed stage is confirmed", async () => {
    let stage: "unconfirmed" | "consumed" = "unconfirmed";
    installServer(makeInbox(), {
      onSend: (body) => envelope({
        admitted: true,
        sessionId: body.sessionId,
        requestId: body.requestId,
        message: "已送入超级肥鱼会话",
        runStage: stage,
        runConfirmed: stage === "consumed",
        deduplicated: false,
      }),
    });
    const view = render(createElement(SheHomePage, {}));
    await waitReady(view.container);
    typeDraft(view.container, "先只确认入队");
    fireEvent.click(within(view.container).getByTestId("she-home-chat-submit"));
    await waitFor(() => {
      const notice = within(view.container).getByTestId("she-home-chat-notice");
      expect(notice.getAttribute("role")).toBe("alert");
      expect(notice.textContent).toBe("已进入她的会话队列，但尚未确认她开始处理。");
      expect(notice.textContent).not.toContain(HOME_COPY.sentNotice);
    });
    const enqueued = within(view.container).getByTestId("she-home-enqueued");
    expect(enqueued.textContent).toContain("尚未确认她开始处理");
    expect(enqueued.textContent).not.toContain(HOME_COPY.enqueuedLabel);
    expect(within(view.container).queryAllByTestId("she-home-message").length).toBe(0);

    stage = "consumed";
    typeDraft(view.container, "已确认开跑的一句");
    fireEvent.click(within(view.container).getByTestId("she-home-chat-submit"));
    await waitFor(() => {
      const notice = within(view.container).getByTestId("she-home-chat-notice");
      expect(notice.getAttribute("role")).toBe("status");
      expect(notice.textContent).toBe("已送入她的会话队列，已确认她开始处理。");
    });
    // 即使已确认开始处理，也不伪造助手回复
    expect(within(view.container).queryAllByTestId("she-home-message").length).toBe(0);
  });
});

describe("日常移除审批与深链", () => {
  it("never fetches /evolution/inbox and shows the honest status without approval UI", async () => {
    const server = installServer(
      makeInbox({ ready: [{ proposalId: "p1" }], highRiskApprovals: [{ approvalId: "a1" }] }),
      { session: null },
    );
    const view = render(createElement(SheHomePage, {}));
    expect(within(view.container).queryByTestId("she-home-pending")).toBeNull();
    await waitFor(() => expect(within(view.container).queryByTestId("she-home-open-daily")).toBeTruthy());
    expect(within(view.container).getByTestId("she-home-status").textContent).toBe(HOME_COPY.statusNoSession);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(server.calls.some((c) => c.path === "/evolution/inbox")).toBe(false);
    // 无会话时只有只读探测：不读 messages、不发任何 POST
    expect(server.calls.every((c) => c.method === "GET" && c.path === "/home/daily-session")).toBe(true);
  });

  it("focus chat keeps focusing the textarea", async () => {
    installServer(makeInbox(), { session: null });
    const view = render(createElement(SheHomePage, { navTarget: { subTab: "home", focus: "chat", seq: 21 }, onNavTargetHandled: () => {} }));
    expect(within(view.container).getByTestId("she-tab-home").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(within(view.container).getByTestId("she-home-chat-input"));
  });

  it("legacy focus inbox redirects to 她的进化 (no approval card on daily)", async () => {
    installServer(makeInbox({
      ready: [{
        proposalId: "prop-x", title: "一条真实提案", kind: "lesson", scopeId: "scope_global", riskTier: "low",
        status: "proposed", readyState: "ready",
        storyCard: {
          proposedTitle: "一条真实提案", proposedBody: "正文", originStory: "", evidenceBasis: "",
          impactSummary: "", safetyBadge: "", provenanceKind: "admission", provenanceId: "prop-x",
        },
      }],
    }));
    const onHandled = vi.fn();
    const view = render(createElement(SheHomePage, { navTarget: { subTab: "home", focus: "inbox", seq: 22 }, onNavTargetHandled: onHandled }));
    await waitFor(() => expect(within(view.container).getByTestId("she-tab-growth").getAttribute("aria-selected")).toBe("true"));
    expect(onHandled).toHaveBeenCalledWith(22);
    expect(within(view.container).queryByTestId("she-home-pending")).toBeNull();
  });
});
