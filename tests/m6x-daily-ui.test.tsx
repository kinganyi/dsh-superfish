// @vitest-environment jsdom
/**
 * m6x · p1-daily-ui（IN-2026-12-31-026「直连旗舰宿主会话」）定向回归。
 *
 * 锁定真实契约（宿主 self-daily-session-routes.ts 四个端点）：
 * 1. GET /home/daily-session 只读探测；无会话只显示显式「开启日常会话」按钮 → POST /open 带 requestId；
 *    不自动创建、不任意选最近会话、双击/重试幂等。
 * 2. GET /home/daily-session/messages?sessionId= 首屏与 after 增量：lastSeq、工具计数、去重、手动刷新、
 *    适度轮询；停用/切目标清理旧状态，迟到响应与迟到发送回执绝不覆盖新目标。
 * 3. 只有用户显式发送才 POST /send（sessionId,text,requestId）；只认 admitted:true 且目标/请求匹配；
 *    成功标「已入队」不清他人的稿、不伪造回复；失败保稿、同文重试复用 requestId、成功后再发换新 id。
 * 4. 完整会话只传当前目标 hostSessionId；「管理她」显式打开单一独立 ManageSelfModal，离开关闭。
 * 5. 互动舞台保留 786:1178 三段视频；聚焦/问候/发送/真实新回复触发对应反应，超时回待机。
 * 6. 统一主题与组件：所有 CSS 字号 ≥15px，消息区只用现有 she 变量；成功提示自动消失、失败提示保留。
 */
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { createElement, useState, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DailyHome } from "../src/client/home/DailyHome.tsx";
import { SheHomePage } from "../src/client/home/index.ts";
import {
  HOME_COPY,
  HOME_REACTION_TIMEOUT_MS,
  HOME_SUCCESS_NOTICE_MS,
  createHomeReactionState,
  transitionHomeReaction,
} from "../src/client/home/homeModel.ts";
import { useDailySession } from "../src/client/home/useDailySession.ts";
import { SHE_HOME_CSS } from "../src/client/home/homeStyles.ts";
import {
  DAILY_REQUEST_ID_RE,
  fetchDailyMessages,
  fetchDailySession,
  openDailySession,
  sendDailyMessage,
} from "../src/client/home/dailySessionApi.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";

const NOW = "2026-12-31T12:00:00.000Z";

type AnyRecord = Record<string, any>;

const TARGET = { hostSessionId: "session-1", title: "超级肥鱼 · 日常", botId: "bot-flag" };
const TARGET2 = { hostSessionId: "session-2", title: "超级肥鱼 · 日常", botId: "bot-flag" };

interface Call {
  readonly url: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly method: string;
  readonly body: any;
  readonly headers: any;
  readonly cache: unknown;
  readonly signal: AbortSignal | null;
}

interface ServerState {
  session: { hostSessionId: string; title: string; botId: string } | null;
  messages: AnyRecord[];
  lastSeq?: number;
  failSession?: { status: number; code: string; message: string } | null;
  failMessages?: { status: number; code: string; message: string } | null;
  onRequest?: (call: Call, state: ServerState) => Response | Promise<Response> | undefined;
  onOpen?: (body: AnyRecord, state: ServerState, call: Call) => Response | Promise<Response> | undefined;
  onSend?: (body: AnyRecord, state: ServerState, call: Call) => Response | Promise<Response> | undefined;
  messageHook?: (sessionId: string, after: number | null, limit: number, all: AnyRecord[]) => AnyRecord[];
}

function envelope(data: unknown, status = 200): Response {
  const payload = { ok: status < 400, data, error: null, meta: { durationMs: 1, ts: NOW } };
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  } as unknown as Response;
}

function failEnvelope(status: number, code: string, message: string): Response {
  const payload = { ok: false, data: null, error: { code, message }, meta: { durationMs: 1, ts: NOW } };
  return {
    ok: false,
    status,
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  } as unknown as Response;
}

function installServer(initial: Partial<ServerState> = {}) {
  const state: ServerState = { session: null, messages: [], ...initial };
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = String(input);
    const rel = raw.replace(/^\/superfish\/api/, "");
    const qIndex = rel.indexOf("?");
    const path = (qIndex >= 0 ? rel.slice(0, qIndex) : rel).replace(/^\/v3/, "");
    const query = new URLSearchParams(qIndex >= 0 ? rel.slice(qIndex + 1) : "");
    const method = (init?.method ?? "GET").toUpperCase();
    let body: any = null;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const call: Call = {
      url: raw,
      path,
      query,
      method,
      body,
      headers: init?.headers ?? null,
      cache: (init as { cache?: unknown } | undefined)?.cache,
      signal: init?.signal ?? null,
    };
    calls.push(call);
    const override = state.onRequest?.(call, state);
    if (override) return await override;
    if (method === "GET" && path === "/home/daily-session") {
      if (state.failSession) return failEnvelope(state.failSession.status, state.failSession.code, state.failSession.message);
      return envelope({ session: state.session });
    }
    if (method === "GET" && path === "/home/daily-session/messages") {
      if (state.failMessages) return failEnvelope(state.failMessages.status, state.failMessages.code, state.failMessages.message);
      const sessionId = query.get("sessionId") ?? "";
      if (!state.session || state.session.hostSessionId !== sessionId) {
        return failEnvelope(403, "DAILY_SESSION_NOT_FLAGSHIP", "目标会话不是超级肥鱼当前可用的普通会话。");
      }
      const afterRaw = query.get("after");
      const after = afterRaw === null ? null : Number(afterRaw);
      const limit = Number(query.get("limit") ?? "50");
      const all = state.messageHook ? state.messageHook(sessionId, after, limit, state.messages) : state.messages;
      const filtered = after === null ? all.slice(-limit) : all.filter((m) => m.seq > after).slice(0, limit);
      const maxSeq = all.reduce((mx, m) => Math.max(mx, typeof m.seq === "number" ? m.seq : -1), after ?? -1);
      const lastSeq = typeof state.lastSeq === "number" ? Math.max(state.lastSeq, after ?? -1) : maxSeq;
      return envelope({ sessionId, messages: filtered, lastSeq });
    }
    if (method === "POST" && path === "/home/daily-session/open") {
      const custom = state.onOpen?.(body ?? {}, state, call);
      if (custom) return await custom;
      if (!state.session) return failEnvelope(503, "DAILY_SESSION_OPEN_FAILED", "未找到处于启用状态的旗舰伙伴，未创建会话。");
      return envelope({ session: state.session, ...state.session, reused: true, created: false, requestId: body?.requestId });
    }
    if (method === "POST" && path === "/home/daily-session/send") {
      const custom = state.onSend?.(body ?? {}, state, call);
      if (custom) return await custom;
      return envelope({
        admitted: true,
        sessionId: body?.sessionId,
        requestId: body?.requestId,
        message: "已送入超级肥鱼会话",
        deduplicated: false,
      });
    }
    return failEnvelope(404, "UNMOCKED_ROUTE", `unmocked ${method} ${path}`);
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

function msg(seq: number, role: "user" | "assistant", text: string, toolCount?: number): AnyRecord {
  return {
    id: `m-${seq}`,
    seq,
    role,
    text,
    createdAt: `2026-12-31T12:${String(seq).padStart(2, "0")}:00.000Z`,
    ...(toolCount !== undefined ? { toolCount } : {}),
  };
}

function typeIn(container: HTMLElement, text: string): HTMLTextAreaElement {
  const input = within(container).getByTestId("she-home-chat-input") as HTMLTextAreaElement;
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: text } });
  return input;
}

async function waitMessages(container: HTMLElement, count: number): Promise<void> {
  await waitFor(() => {
    expect(within(container).queryAllByTestId("she-home-message").length).toBe(count);
  });
}

async function waitEmptyThread(container: HTMLElement): Promise<void> {
  await waitFor(() => expect(within(container).queryByTestId("she-home-chat-empty")).toBeTruthy());
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 16; i += 1) await Promise.resolve();
  });
}

function PollHarness(props: { readonly pollMs: number }): ReactElement {
  const [replies, setReplies] = useState<string[]>([]);
  const daily = useDailySession({
    active: true,
    pollMs: props.pollMs,
    onNewAssistantReply: (message) => {
      setReplies((prev) => [...prev, `${message.seq}:${message.text}`]);
    },
  });
  return createElement(
    "div",
    null,
    createElement("span", { "data-testid": "poll-session" }, daily.session?.hostSessionId ?? "none"),
    createElement("span", { "data-testid": "poll-count" }, String(daily.messages.length)),
    createElement("span", { "data-testid": "poll-last" }, String(daily.lastSeq ?? "null")),
    createElement("span", { "data-testid": "poll-replies" }, replies.join("|")),
  );
}

beforeEach(() => {
  clearSuperfishCache();
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  class ObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
    takeRecords(): [] { return []; }
  }
  vi.stubGlobal("ResizeObserver", ObserverStub);
  vi.stubGlobal("IntersectionObserver", ObserverStub);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0, y: 0, top: 0, left: 0, right: 140, bottom: 40, width: 140, height: 40,
    toJSON: () => ({}),
  } as DOMRect);
});

afterEach(() => {
  cleanup();
  clearSuperfishCache();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ── 1. API 层：四个真实端点回执校验 ─────────────────────────────────────────────
describe("dailySessionApi：四端点回执校验与真实传输", () => {
  it("send 只认 admitted:true 且 sessionId/requestId 匹配；请求体走 jsonRequestInit", async () => {
    const server = installServer({
      session: TARGET,
      onSend: (body) => {
        if (body.text === "拒绝") {
          return envelope({ admitted: false, sessionId: body.sessionId, requestId: body.requestId, message: "宿主拒绝接收该消息" });
        }
        if (body.text === "会话不符") {
          return envelope({ admitted: true, sessionId: "other-session", requestId: body.requestId, message: "已送入" });
        }
        if (body.text === "请求不符") {
          return envelope({ admitted: true, sessionId: body.sessionId, requestId: "req-other", message: "已送入" });
        }
        return envelope({
          admitted: true,
          sessionId: body.sessionId,
          requestId: body.requestId,
          message: "已送入超级肥鱼会话",
          deduplicated: body.text === "重复",
        });
      },
    });
    const okRes = await sendDailyMessage({ sessionId: "session-1", text: "  你好  ", requestId: "req-1" });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.data.admitted).toBe(true);
      expect(okRes.data.requestId).toBe("req-1");
      expect(okRes.data.sessionId).toBe("session-1");
    }
    const sent = server.calls.find((c) => c.path === "/home/daily-session/send")!;
    expect(sent.method).toBe("POST");
    expect(sent.body).toEqual({ sessionId: "session-1", text: "你好", requestId: "req-1" });
    expect(String(sent.headers?.["content-type"] ?? "")).toContain("application/json");
    expect(sent.cache).toBe("no-store");

    const rejected = await sendDailyMessage({ sessionId: "session-1", text: "拒绝", requestId: "req-2" });
    expect(rejected.ok).toBe(false);
    const wrongSession = await sendDailyMessage({ sessionId: "session-1", text: "会话不符", requestId: "req-3" });
    expect(wrongSession.ok).toBe(false);
    if (!wrongSession.ok) {
      expect(wrongSession.code).toBe("DAILY_SESSION_NOT_ADMITTED");
      expect(wrongSession.message).toContain("不匹配");
    }
    const wrongRequest = await sendDailyMessage({ sessionId: "session-1", text: "请求不符", requestId: "req-4" });
    expect(wrongRequest.ok).toBe(false);
    const dedupe = await sendDailyMessage({ sessionId: "session-1", text: "重复", requestId: "req-1" });
    expect(dedupe.ok).toBe(true);
    if (dedupe.ok) expect(dedupe.data.deduplicated).toBe(true);

    // 非法 requestId 本地拒绝，不发出请求
    const before = server.calls.length;
    const invalid = await sendDailyMessage({ sessionId: "session-1", text: "hi", requestId: "含 空格" });
    expect(invalid.ok).toBe(false);
    expect(server.calls.length).toBe(before);
  });

  it("messages 构造 after/limit、归一去重并拒绝回显不匹配；session/open 严格校验载荷", async () => {
    const server = installServer({ session: TARGET, messages: [] });
    server.state.onRequest = (call) => {
      if (call.path === "/home/daily-session/messages" && call.query.get("sessionId") === "session-1") {
        return envelope({
          sessionId: "session-1",
          messages: [
            msg(7, "assistant", "后一条", 2),
            msg(6, "user", "前一条"),
            msg(7, "assistant", "后一条", 2),
          ],
          lastSeq: 9,
        });
      }
      if (call.path === "/home/daily-session/messages" && call.query.get("sessionId") === "session-other") {
        return envelope({ sessionId: "session-1", messages: [], lastSeq: 1 });
      }
      if (call.path === "/home/daily-session" && call.query.get("probe") === "bad") {
        return envelope({});
      }
      if (call.method === "POST" && call.path === "/home/daily-session/open") {
        const b = call.body as AnyRecord;
        return envelope({
          session: TARGET,
          ...TARGET,
          reused: false,
          created: true,
          requestId: b.requestId === "open-wrong" ? "open-other" : b.requestId,
        });
      }
      return undefined;
    };
    const page = await fetchDailyMessages({ sessionId: "session-1", after: 5, limit: 20 });
    expect(page.ok).toBe(true);
    if (page.ok) {
      expect(page.data.sessionId).toBe("session-1");
      expect(page.data.lastSeq).toBe(9);
      expect(page.data.messages.map((m) => m.seq)).toEqual([6, 7]);
      expect(page.data.messages[1]!.toolCount).toBe(2);
    }
    const call = server.calls.find((c) => c.path === "/home/daily-session/messages")!;
    expect(call.query.get("sessionId")).toBe("session-1");
    expect(call.query.get("after")).toBe("5");
    expect(call.query.get("limit")).toBe("20");

    const mismatch = await fetchDailyMessages({ sessionId: "session-other" });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.code).toBe("DAILY_SESSION_TARGET_MISMATCH");

    const bad = await fetchDailySession();
    // 当前 onRequest 对 GET /home/daily-session 放行默认处理 → 正常返回 TARGET；改坏载荷验证拒绝
    expect(bad.ok).toBe(true);
    server.state.onRequest = (call) => (call.path === "/home/daily-session" ? envelope({}) : undefined);
    const badPayload = await fetchDailySession();
    expect(badPayload.ok).toBe(false);
    if (!badPayload.ok) expect(badPayload.code).toBe("DAILY_SESSION_BAD_PAYLOAD");

    server.state.onRequest = (call) => {
      if (call.method === "POST" && call.path === "/home/daily-session/open") {
        const b = call.body as AnyRecord;
        return envelope({
          session: TARGET,
          ...TARGET,
          reused: false,
          created: true,
          requestId: b.requestId === "open-wrong" ? "open-other" : b.requestId,
        });
      }
      return undefined;
    };
    const opened = await openDailySession({ requestId: "open-1" });
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      expect(opened.data.session.hostSessionId).toBe("session-1");
      expect(opened.data.created).toBe(true);
    }
    const openCall = server.calls.find((c) => c.path === "/home/daily-session/open")!;
    expect(openCall.body).toEqual({ requestId: "open-1" });
    const wrongOpen = await openDailySession({ requestId: "open-wrong" });
    expect(wrongOpen.ok).toBe(false);
    if (!wrongOpen.ok) expect(wrongOpen.code).toBe("DAILY_SESSION_REQUEST_MISMATCH");
  });

  it("openDailySession 严格要求响应 requestId 非空且等于本次请求：缺字段/空串/纯空白/非字符串/null/不匹配全部失败", async () => {
    const server = installServer({ session: TARGET });
    const cases: Array<{ label: string; omit?: boolean; value?: unknown; code: string }> = [
      { label: "缺 requestId 字段", omit: true, code: "DAILY_SESSION_BAD_PAYLOAD" },
      { label: "空字符串 requestId", value: "", code: "DAILY_SESSION_BAD_PAYLOAD" },
      { label: "纯空白 requestId", value: "   ", code: "DAILY_SESSION_BAD_PAYLOAD" },
      { label: "数字 requestId", value: 123, code: "DAILY_SESSION_BAD_PAYLOAD" },
      { label: "null requestId", value: null, code: "DAILY_SESSION_BAD_PAYLOAD" },
      { label: "requestId 不匹配", value: "daily-open-someone-else", code: "DAILY_SESSION_REQUEST_MISMATCH" },
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i]!;
      // 每例独立切换 onOpen 响应，请求体仍传合法 requestId
      server.state.onRequest = (call) => {
        if (call.method === "POST" && call.path === "/home/daily-session/open") {
          const payload: AnyRecord = { session: TARGET, ...TARGET, reused: false, created: true };
          if (!c.omit) payload.requestId = c.value;
          return envelope(payload);
        }
        return undefined;
      };
      const requestId = `daily-open-api-case-${i}`;
      const res = await openDailySession({ requestId });
      expect(res.ok, c.label).toBe(false);
      if (!res.ok) {
        expect(res.code, c.label).toBe(c.code);
        expect(res.message.length, c.label).toBeGreaterThan(0);
        expect("session" in (res as AnyRecord), c.label).toBe(false);
        expect("data" in (res as AnyRecord), c.label).toBe(false);
      }
    }

    // 正向对照：非空且完全等于本次 requestId 才放行
    server.state.onRequest = (call) => {
      if (call.method === "POST" && call.path === "/home/daily-session/open") {
        return envelope({ session: TARGET, ...TARGET, reused: false, created: true, requestId: call.body.requestId });
      }
      return undefined;
    };
    const okRes = await openDailySession({ requestId: "daily-open-api-valid" });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) expect(okRes.data.session.hostSessionId).toBe(TARGET.hostSessionId);
  });

  it("UI 集成：open 回执缺 requestId 或不匹配时如实报错、不设置会话目标、不拉 messages，重试复用同一 requestId 且最终可成功", async () => {
    let step = 0;
    const server = installServer({
      session: null,
      onOpen: (body, state) => {
        step += 1;
        if (step === 1) {
          // 缺 requestId 字段：即便带上了有效 session 也绝不采用
          return envelope({ session: TARGET, ...TARGET, reused: false, created: true });
        }
        if (step === 2) {
          // requestId 不匹配：同样绝不采用
          return envelope({ session: TARGET, ...TARGET, reused: false, created: true, requestId: "open-req-not-mine" });
        }
        state.session = TARGET;
        return envelope({ session: TARGET, ...TARGET, reused: false, created: true, requestId: body.requestId });
      },
    });
    const view = render(createElement(DailyHome, { isActive: true }));
    await waitFor(() => expect(within(view.container).queryByTestId("she-home-open-daily")).toBeTruthy());

    for (const expectedStep of [1, 2]) {
      fireEvent.click(within(view.container).getByTestId("she-home-open-daily"));
      await waitFor(() => expect(step).toBe(expectedStep));
      await waitFor(() => {
        const notice = within(view.container).getByTestId("she-home-chat-notice");
        expect(notice.getAttribute("role")).toBe("alert");
        expect(notice.textContent).toContain(HOME_COPY.openDailyFailedPrefix);
      });
      // 未设置会话目标：仍显示显式开启按钮，无消息流，绝不拉取 messages
      expect(within(view.container).queryByTestId("she-home-open-daily")).toBeTruthy();
      expect(within(view.container).queryByTestId("she-home-messages")).toBeNull();
      expect(within(view.container).getByTestId("she-home-status").textContent).toBe(HOME_COPY.statusNoSession);
      expect(server.calls.some((c) => c.path === "/home/daily-session/messages")).toBe(false);
      expect(server.calls.some((c) => c.path === "/home/daily-session/send")).toBe(false);
    }

    // 第三次响应合规（requestId 匹配）：复用同一个 open requestId 后成功建立目标
    fireEvent.click(within(view.container).getByTestId("she-home-open-daily"));
    await waitFor(() => expect(within(view.container).queryByTestId("she-home-open-daily")).toBeNull());
    await waitFor(() => expect(within(view.container).getByTestId("she-home-status").textContent).toBe(HOME_COPY.statusIdle));
    const openCalls = server.calls.filter((c) => c.path === "/home/daily-session/open" && c.method === "POST");
    expect(openCalls).toHaveLength(3);
    expect(openCalls[1]!.body.requestId).toBe(openCalls[0]!.body.requestId);
    expect(openCalls[2]!.body.requestId).toBe(openCalls[0]!.body.requestId);
    const msgCall = server.calls.find((c) => c.path === "/home/daily-session/messages");
    expect(msgCall?.query.get("sessionId")).toBe(TARGET.hostSessionId);
  });

  it("HTTP 失败保留宿主真实原因并区分主动取消", async () => {
    const server = installServer({
      session: TARGET,
      onSend: () => failEnvelope(502, "DAILY_SESSION_SEND_FAILED", "宿主会话服务暂不可用，消息未投递。"),
    });
    const failed = await sendDailyMessage({ sessionId: "session-1", text: "你好", requestId: "req-9" });
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.code).toBe("DAILY_SESSION_SEND_FAILED");
      expect(failed.message).toBe("宿主会话服务暂不可用，消息未投递。");
      expect(failed.aborted).toBe(false);
    }
    // 真实 fetch 在 signal 已取消时拒绝；测试替身显式模拟该行为
    server.state.onRequest = (call) => {
      if (call.signal?.aborted) {
        return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
      }
      return undefined;
    };
    const controller = new AbortController();
    controller.abort();
    const aborted = await fetchDailySession({ signal: controller.signal });
    expect(aborted.ok).toBe(false);
    if (!aborted.ok) expect(aborted.aborted).toBe(true);
  });
});

// ── 2. 只读进入 / 显式开启 ───────────────────────────────────────────────────────
describe("进入日常与显式开启会话", () => {
  it("进入日常只做只读探测；无会话只显示显式开启按钮，不自动 POST、不挑最近会话、不恢复审批", async () => {
    const gates: Array<ReturnType<typeof deferred<Response>>> = [];
    const server = installServer({
      session: null,
      onOpen: (_body, state) => {
        state.session = TARGET;
        const gate = deferred<Response>();
        gates.push(gate);
        return gate.promise;
      },
    });
    const view = render(createElement(SheHomePage, {}));
    await waitFor(() => expect(within(view.container).queryByTestId("she-home-open-daily")).toBeTruthy());
    expect(server.calls.some((c) => c.method === "GET" && c.path === "/home/daily-session")).toBe(true);
    expect(within(view.container).getByTestId("she-home-status").textContent).toBe(HOME_COPY.statusNoSession);
    expect(within(view.container).queryByTestId("she-home-pending")).toBeNull();
    expect(within(view.container).queryByTestId("she-home-pending-card")).toBeNull();
    expect(server.calls.some((c) => c.method === "POST")).toBe(false);
    expect(server.calls.some((c) => c.path === "/home/daily-session/messages")).toBe(false);
    expect(server.calls.some((c) => c.path === "/evolution/inbox")).toBe(false);

    const openBtn = within(view.container).getByTestId("she-home-open-daily");
    fireEvent.click(openBtn);
    fireEvent.click(openBtn);
    await waitFor(() => expect(gates.length).toBe(1));
    await waitFor(() => expect((within(view.container).getByTestId("she-home-open-daily") as HTMLButtonElement).disabled).toBe(true));
    const openCalls = server.calls.filter((c) => c.path === "/home/daily-session/open" && c.method === "POST");
    expect(openCalls.length).toBe(1);
    const body = openCalls[0]!.body;
    expect(Object.keys(body).sort()).toEqual(["requestId"]);
    expect(DAILY_REQUEST_ID_RE.test(body.requestId)).toBe(true);

    gates[0]!.resolve(envelope({
      session: TARGET,
      ...TARGET,
      reused: false,
      created: true,
      requestId: body.requestId,
    }));
    await waitFor(() => expect(server.calls.some((c) => c.path === "/home/daily-session/messages")).toBe(true));
    await waitFor(() => expect(within(view.container).getByTestId("she-home-status").textContent).toBe(HOME_COPY.statusIdle));
    await waitFor(() => expect(within(view.container).queryByTestId("she-home-open-daily")).toBeNull());
    const notice = within(view.container).getByTestId("she-home-chat-notice");
    expect(notice.textContent).toBe(HOME_COPY.openDailyDoneNotice);
    expect(notice.getAttribute("role")).toBe("status");
    const msgCall = server.calls.find((c) => c.path === "/home/daily-session/messages")!;
    expect(msgCall.query.get("sessionId")).toBe(TARGET.hostSessionId);
    expect(msgCall.query.get("after")).toBeNull();
    expect(msgCall.query.get("limit")).toBe("50");
  });

  it("开启失败如实报错、保持无会话；重试复用同一 requestId", async () => {
    let attempts = 0;
    const gates: Array<{ gate: ReturnType<typeof deferred<Response>>; body: AnyRecord }> = [];
    const server = installServer({
      session: null,
      onOpen: (body, state) => {
        attempts += 1;
        if (attempts === 1) {
          return failEnvelope(502, "DAILY_SESSION_OPEN_FAILED", "创建超级肥鱼会话失败，请稍后重试");
        }
        state.session = TARGET;
        const gate = deferred<Response>();
        gates.push({ gate, body });
        return gate.promise;
      },
    });
    const view = render(createElement(DailyHome, { isActive: true }));
    await waitFor(() => expect(within(view.container).queryByTestId("she-home-open-daily")).toBeTruthy());
    fireEvent.click(within(view.container).getByTestId("she-home-open-daily"));
    await waitFor(() => {
      const notice = within(view.container).getByTestId("she-home-chat-notice");
      expect(notice.getAttribute("role")).toBe("alert");
      expect(notice.textContent).toBe(`${HOME_COPY.openDailyFailedPrefix}：创建超级肥鱼会话失败，请稍后重试`);
    });
    expect(within(view.container).queryByTestId("she-home-open-daily")).toBeTruthy();
    expect(within(view.container).queryByTestId("she-home-messages")).toBeNull();

    fireEvent.click(within(view.container).getByTestId("she-home-open-daily"));
    await waitFor(() => expect(gates.length).toBe(1));
    const openCalls = server.calls.filter((c) => c.path === "/home/daily-session/open");
    expect(openCalls.length).toBe(2);
    expect(openCalls[1]!.body.requestId).toBe(openCalls[0]!.body.requestId);
    gates[0]!.gate.resolve(envelope({
      session: TARGET,
      ...TARGET,
      reused: false,
      created: true,
      requestId: gates[0]!.body.requestId,
    }));
    await waitFor(() => expect(server.calls.some((c) => c.path === "/home/daily-session/messages")).toBe(true));
    await waitFor(() => expect(within(view.container).queryByTestId("she-home-open-daily")).toBeNull());
  });
});

// ── 3. 首屏 / 增量 / 刷新 / 轮询 ─────────────────────────────────────────────────
describe("消息读取：首屏、after 增量、lastSeq、工具计数、去重、刷新与轮询", () => {
  it("首屏渲染真实消息与工具计数；手动刷新带 after=lastSeq 增量，重复消息去重", async () => {
    const initial = [msg(1, "user", "第一条"), msg(2, "assistant", "第二条", 3)];
    const server = installServer({ session: TARGET, messages: initial, lastSeq: 2 });
    const view = render(createElement(DailyHome, { isActive: true }));
    await waitMessages(view.container, 2);
    const firstCall = server.calls.find((c) => c.path === "/home/daily-session/messages")!;
    expect(firstCall.query.get("sessionId")).toBe("session-1");
    expect(firstCall.query.get("after")).toBeNull();
    const bubbles = within(view.container).getAllByTestId("she-home-message");
    expect(bubbles[0]!.getAttribute("data-role")).toBe("user");
    expect(bubbles[0]!.textContent).toContain("第一条");
    expect(bubbles[0]!.textContent).toContain(HOME_COPY.messageUserLabel);
    expect(bubbles[1]!.getAttribute("data-role")).toBe("assistant");
    expect(bubbles[1]!.textContent).toContain("第二条");
    expect(bubbles[1]!.getAttribute("data-tool-count")).toBe("3");
    expect(within(bubbles[1]!).getByTestId("she-home-tool-count").textContent).toBe("调用工具 3 次");
    expect(bubbles[1]!.textContent).toContain(HOME_COPY.messageAssistantLabel);

    // 服务端追加消息；增量窗口故意重叠带回 seq2 与重复 seq3，验证客户端按 seq+id 去重
    server.state.messages = [...initial, msg(3, "assistant", "新来的", 0), msg(3, "assistant", "新来的", 0)];
    server.state.lastSeq = 5;
    fireEvent.click(within(view.container).getByTestId("she-home-refresh"));
    await waitMessages(view.container, 3);
    const refreshCalls = server.calls.filter((c) => c.path === "/home/daily-session/messages");
    expect(refreshCalls.length).toBe(2);
    expect(refreshCalls[1]!.query.get("after")).toBe("2");
    expect(within(view.container).getAllByTestId("she-home-message").map((el) => el.getAttribute("data-seq")))
      .toEqual(["1", "2", "3"]);
    await waitFor(() => expect(within(view.container).getByTestId("she-home-chat-notice").textContent).toBe(HOME_COPY.refreshedNotice));

    // 下一次增量从新的 lastSeq=5 继续
    fireEvent.click(within(view.container).getByTestId("she-home-refresh"));
    await waitFor(() => expect(server.calls.filter((c) => c.path === "/home/daily-session/messages").length).toBe(3));
    expect(server.calls.filter((c) => c.path === "/home/daily-session/messages")[2]!.query.get("after")).toBe("5");
  });

  it("手动刷新失败保留旧消息并如实报错；恢复后清除告警", async () => {
    const server = installServer({ session: TARGET, messages: [msg(1, "user", "旧消息")], lastSeq: 1 });
    const view = render(createElement(DailyHome, { isActive: true }));
    await waitMessages(view.container, 1);
    server.state.failMessages = {
      status: 503,
      code: "DAILY_SESSION_READ_UNAVAILABLE",
      message: "暂时无法读取该会话的历史消息，请稍后重试。",
    };
    fireEvent.click(within(view.container).getByTestId("she-home-refresh"));
    await waitFor(() => {
      const notice = within(view.container).getByTestId("she-home-chat-notice");
      expect(notice.getAttribute("role")).toBe("alert");
      expect(notice.textContent).toBe(`${HOME_COPY.refreshFailedPrefix}：暂时无法读取该会话的历史消息，请稍后重试。`);
    });
    expect(within(view.container).getAllByTestId("she-home-message").length).toBe(1);
    expect(within(view.container).getByTestId("she-home-sync-warning").textContent).toBe(HOME_COPY.pollWarning);
    server.state.failMessages = null;
    fireEvent.click(within(view.container).getByTestId("she-home-refresh"));
    await waitFor(() => expect(within(view.container).getByTestId("she-home-chat-notice").textContent).toBe(HOME_COPY.refreshedNotice));
    expect(within(view.container).queryByTestId("she-home-sync-warning")).toBeNull();
  });

  it("轮询按 after=lastSeq 增量拉取；真实新助手回复触发回调，初始历史不误触发，卸载后停止", async () => {
    const server = installServer({ session: TARGET, messages: [msg(1, "user", "开场")] });
    const view = render(createElement(PollHarness, { pollMs: 25 }));
    await waitFor(() => expect(within(view.container).getByTestId("poll-count").textContent).toBe("1"));
    await waitFor(() => expect(server.calls.filter((c) => c.path === "/home/daily-session/messages").length).toBeGreaterThanOrEqual(2), { timeout: 3000 });
    expect(within(view.container).getByTestId("poll-replies").textContent).toBe("");
    const pollCalls = server.calls.filter((c) => c.path === "/home/daily-session/messages").slice(1);
    expect(pollCalls.every((c) => c.query.get("after") === "1")).toBe(true);
    expect(server.calls.some((c) => c.method === "POST")).toBe(false);

    server.state.messages = [msg(1, "user", "开场"), msg(2, "assistant", "真实新回复")];
    await waitFor(() => expect(within(view.container).getByTestId("poll-replies").textContent).toBe("2:真实新回复"), { timeout: 3000 });
    expect(within(view.container).getByTestId("poll-count").textContent).toBe("2");
    expect(within(view.container).getByTestId("poll-last").textContent).toBe("2");
    expect(server.calls.some((c) => c.method === "POST")).toBe(false);

    view.unmount();
    await new Promise((resolve) => setTimeout(resolve, 40));
    const callsAtUnmount = server.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 140));
    expect(server.calls.length).toBe(callsAtUnmount);
  });
});

// ── 4. 发送：显式、入队、幂等、保稿、切换不串发 ───────────────────────────────────
describe("发送：显式触发、只认匹配的 admitted:true、幂等重试与保稿", () => {
  it("发送由用户显式触发；成功标已入队并清稿，不伪造回复；真实新回复触发问候反应", async () => {
    const gates: Array<{ gate: ReturnType<typeof deferred<Response>>; body: AnyRecord }> = [];
    const server = installServer({
      session: TARGET,
      messages: [msg(1, "user", "开场"), msg(2, "assistant", "在的", 1)],
      lastSeq: 2,
      onSend: (body) => {
        const gate = deferred<Response>();
        gates.push({ gate, body });
        return gate.promise;
      },
    });
    const view = render(createElement(DailyHome, { isActive: true }));
    await waitMessages(view.container, 2);
    typeIn(view.container, "帮我理一下清单");
    fireEvent.click(within(view.container).getByTestId("she-home-chat-submit"));
    await waitFor(() => expect(gates.length).toBe(1));
    const sendCall = server.calls.find((c) => c.path === "/home/daily-session/send")!;
    expect(sendCall.method).toBe("POST");
    expect(sendCall.body).toMatchObject({ sessionId: "session-1", text: "帮我理一下清单" });
    expect(DAILY_REQUEST_ID_RE.test(sendCall.body.requestId)).toBe(true);
    expect(within(view.container).getByTestId("she-home-send-pending").textContent).toBe(HOME_COPY.sendPending);
    expect((within(view.container).getByTestId("she-home-chat-submit") as HTMLButtonElement).disabled).toBe(true);
    // 发送进行中：没有任何伪造的助手消息
    expect(within(view.container).queryAllByTestId("she-home-message").length).toBe(2);

    gates[0]!.gate.resolve(envelope({
      admitted: true,
      sessionId: "session-1",
      requestId: gates[0]!.body.requestId,
      message: "已送入超级肥鱼会话",
      deduplicated: false,
    }));
    await waitFor(() => expect(within(view.container).queryByTestId("she-home-enqueued")).toBeTruthy());
    const notice = within(view.container).getByTestId("she-home-chat-notice");
    expect(notice.textContent).toBe(HOME_COPY.sentNotice);
    expect(notice.getAttribute("role")).toBe("status");
    expect((within(view.container).getByTestId("she-home-chat-input") as HTMLTextAreaElement).value).toBe("");
    const enqueued = within(view.container).getByTestId("she-home-enqueued");
    expect(enqueued.textContent).toContain("帮我理一下清单");
    expect(enqueued.textContent).toContain(HOME_COPY.enqueuedLabel);
    expect(within(view.container).queryAllByTestId("she-home-message").length).toBe(2);

    // 服务端真实落库并带回她的真实新回复 → 本地「已入队」被真实消息替代，舞台触发真实新回复反应
    server.state.messages = [
      msg(1, "user", "开场"),
      msg(2, "assistant", "在的", 1),
      msg(3, "user", "帮我理一下清单"),
      msg(4, "assistant", "清单已经整理好了"),
    ];
    server.state.lastSeq = 4;
    fireEvent.click(within(view.container).getByTestId("she-home-refresh"));
    await waitMessages(view.container, 4);
    expect(within(view.container).queryByTestId("she-home-enqueued")).toBeNull();
    expect(within(view.container).getByText("清单已经整理好了")).toBeTruthy();
    await waitFor(() => expect(within(view.container).getByTestId("she-home-stage").getAttribute("data-stage-state")).toBe("greeting"));
  });

  it("失败保稿、重试复用同一 requestId、成功后再发同文换新 id；双击只发一次", async () => {
    const gates: Array<{ gate: ReturnType<typeof deferred<Response>>; body: AnyRecord }> = [];
    const server = installServer({
      session: TARGET,
      messages: [],
      lastSeq: -1,
      onSend: (body) => {
        const gate = deferred<Response>();
        gates.push({ gate, body });
        return gate.promise;
      },
    });
    const view = render(createElement(DailyHome, { isActive: true }));
    await waitEmptyThread(view.container);
    typeIn(view.container, "重试这句话");
    const submit = within(view.container).getByTestId("she-home-chat-submit");
    fireEvent.click(submit);
    fireEvent.click(submit);
    await waitFor(() => expect(gates.length).toBe(1));
    expect(server.calls.filter((c) => c.path === "/home/daily-session/send").length).toBe(1);

    gates[0]!.gate.resolve(failEnvelope(502, "DAILY_SESSION_SEND_FAILED", "宿主会话服务暂不可用，消息未投递。"));
    await waitFor(() => {
      const notice = within(view.container).getByTestId("she-home-chat-notice");
      expect(notice.getAttribute("role")).toBe("alert");
      expect(notice.textContent).toBe(`${HOME_COPY.sendFailedPrefix}：宿主会话服务暂不可用，消息未投递。`);
    });
    expect((within(view.container).getByTestId("she-home-chat-input") as HTMLTextAreaElement).value).toBe("重试这句话");
    expect(within(view.container).queryByTestId("she-home-enqueued")).toBeNull();

    fireEvent.click(within(view.container).getByTestId("she-home-chat-submit"));
    await waitFor(() => expect(gates.length).toBe(2));
    expect(gates[1]!.body.requestId).toBe(gates[0]!.body.requestId);
    expect(gates[1]!.body.text).toBe("重试这句话");
    gates[1]!.gate.resolve(envelope({
      admitted: true,
      sessionId: "session-1",
      requestId: gates[1]!.body.requestId,
      message: "已送入",
      deduplicated: false,
    }));
    await waitFor(() => expect(within(view.container).queryByTestId("she-home-enqueued")).toBeTruthy());
    await waitFor(() => expect((within(view.container).getByTestId("she-home-chat-input") as HTMLTextAreaElement).value).toBe(""));

    // 成功之后再次发送相同文本：必须使用新的 requestId（不能被宿主幂等表当成旧请求）
    typeIn(view.container, "重试这句话");
    fireEvent.click(within(view.container).getByTestId("she-home-chat-submit"));
    await waitFor(() => expect(gates.length).toBe(3));
    expect(gates[2]!.body.requestId).not.toBe(gates[0]!.body.requestId);
    gates[2]!.gate.resolve(envelope({
      admitted: true,
      sessionId: "session-1",
      requestId: gates[2]!.body.requestId,
      message: "已送入",
      deduplicated: false,
    }));
    await waitFor(() => expect(within(view.container).queryAllByTestId("she-home-enqueued").length).toBe(2));
  });

  it("admitted:true 但回执与目标/请求不匹配时按失败处理，不标入队、不伪造回复", async () => {
    installServer({
      session: TARGET,
      messages: [],
      lastSeq: -1,
      onSend: (body) => envelope({
        admitted: true,
        sessionId: "session-other",
        requestId: body.requestId,
        message: "已送入超级肥鱼会话",
      }),
    });
    const view = render(createElement(DailyHome, { isActive: true }));
    await waitEmptyThread(view.container);
    typeIn(view.container, "不能被假回执骗过");
    fireEvent.click(within(view.container).getByTestId("she-home-chat-submit"));
    await waitFor(() => {
      const notice = within(view.container).getByTestId("she-home-chat-notice");
      expect(notice.getAttribute("role")).toBe("alert");
      expect(notice.textContent).toContain(HOME_COPY.sendFailedPrefix);
      expect(notice.textContent).toContain("不匹配");
    });
    expect(within(view.container).queryByTestId("she-home-enqueued")).toBeNull();
    expect((within(view.container).getByTestId("she-home-chat-input") as HTMLTextAreaElement).value).toBe("不能被假回执骗过");
    expect(within(view.container).queryAllByTestId("she-home-message").length).toBe(0);
  });

  it("发送途中输入新稿不被清空；旧稿如实标入队", async () => {
    const gates: Array<{ gate: ReturnType<typeof deferred<Response>>; body: AnyRecord }> = [];
    installServer({
      session: TARGET,
      messages: [],
      lastSeq: -1,
      onSend: (body) => {
        const gate = deferred<Response>();
        gates.push({ gate, body });
        return gate.promise;
      },
    });
    const view = render(createElement(DailyHome, { isActive: true }));
    await waitEmptyThread(view.container);
    typeIn(view.container, "第一版稿件");
    fireEvent.click(within(view.container).getByTestId("she-home-chat-submit"));
    await waitFor(() => expect(gates.length).toBe(1));
    fireEvent.change(within(view.container).getByTestId("she-home-chat-input"), {
      target: { value: "发送途中新写的稿件" },
    });
    gates[0]!.gate.resolve(envelope({
      admitted: true,
      sessionId: "session-1",
      requestId: gates[0]!.body.requestId,
      message: "已送入",
      deduplicated: false,
    }));
    await waitFor(() => expect(within(view.container).queryByTestId("she-home-enqueued")).toBeTruthy());
    expect((within(view.container).getByTestId("she-home-chat-input") as HTMLTextAreaElement).value).toBe("发送途中新写的稿件");
    expect(within(view.container).getByTestId("she-home-enqueued").textContent).toContain("第一版稿件");
  });

  it("输入法组合中的 Enter 与 Shift+Enter 不发送；聚焦触发倾听、发送触发反应", async () => {
    const server = installServer({ session: TARGET, messages: [], lastSeq: -1 });
    const view = render(createElement(DailyHome, { isActive: true }));
    await waitEmptyThread(view.container);
    const input = typeIn(view.container, "输入法草稿");
    // 输入触发倾听（既有行为）
    expect(within(view.container).getByTestId("she-home-stage").getAttribute("data-stage-state")).toBe("listening");

    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.compositionEnd(input);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(server.calls.some((c) => c.path === "/home/daily-session/send")).toBe(false);
    expect((within(view.container).getByTestId("she-home-chat-input") as HTMLTextAreaElement).value).toBe("输入法草稿");

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(server.calls.some((c) => c.path === "/home/daily-session/send" && c.method === "POST")).toBe(true));
    const sent = server.calls.find((c) => c.path === "/home/daily-session/send")!;
    expect(sent.body.text).toBe("输入法草稿");
    expect(sent.body.sessionId).toBe("session-1");
  });

  it("发送中停用并切到新会话：旧回执不标到新会话，新发送只投新 sessionId", async () => {
    const gates: Array<{ gate: ReturnType<typeof deferred<Response>>; body: AnyRecord }> = [];
    const server = installServer({
      session: TARGET,
      messages: [msg(1, "user", "S1的历史")],
      lastSeq: 1,
      onSend: (body) => {
        const gate = deferred<Response>();
        gates.push({ gate, body });
        return gate.promise;
      },
    });
    const view = render(createElement(DailyHome, { isActive: true }));
    await waitMessages(view.container, 1);
    typeIn(view.container, "给S1的");
    fireEvent.click(within(view.container).getByTestId("she-home-chat-submit"));
    await waitFor(() => expect(gates.length).toBe(1));

    view.rerender(createElement(DailyHome, { isActive: false }));
    gates[0]!.gate.resolve(envelope({
      admitted: true,
      sessionId: "session-1",
      requestId: gates[0]!.body.requestId,
      message: "已送入",
      deduplicated: false,
    }));
    await flushMicrotasks();

    server.state.session = TARGET2;
    server.state.messages = [msg(10, "user", "S2的历史"), msg(11, "assistant", "S2的回复")];
    server.state.lastSeq = 11;
    view.rerender(createElement(DailyHome, { isActive: true }));
    await waitFor(() => expect(within(view.container).getByText("S2的回复")).toBeTruthy());
    expect(within(view.container).queryByText("S1的历史")).toBeNull();
    expect(within(view.container).queryByTestId("she-home-enqueued")).toBeNull();
    expect(within(view.container).queryByTestId("she-home-chat-notice")).toBeNull();
    expect(server.calls.some((c) => c.path === "/home/daily-session/send" && c.body.sessionId === "session-2")).toBe(false);

    typeIn(view.container, "给S2的");
    fireEvent.click(within(view.container).getByTestId("she-home-chat-submit"));
    await waitFor(() => expect(gates.length).toBe(2));
    expect(gates[1]!.body.sessionId).toBe("session-2");
    expect(gates[1]!.body.text).toBe("给S2的");
    gates[1]!.gate.resolve(envelope({
      admitted: true,
      sessionId: "session-2",
      requestId: gates[1]!.body.requestId,
      message: "已送入",
      deduplicated: false,
    }));
    await waitFor(() => expect(within(view.container).queryByTestId("she-home-enqueued")).toBeTruthy());
  });

  it("停用/再启用期间迟到的消息响应被代次拒绝，不覆盖新目标", async () => {
    const firstMessagesGate = deferred<Response>();
    let intercepted = false;
    const server = installServer({
      session: TARGET,
      messages: [msg(1, "user", "S1旧消息")],
      lastSeq: 1,
      onRequest: (call) => {
        if (!intercepted && call.method === "GET" && call.path === "/home/daily-session/messages") {
          intercepted = true;
          return firstMessagesGate.promise;
        }
        return undefined;
      },
    });
    const view = render(createElement(DailyHome, { isActive: true }));
    await waitFor(() => expect(server.calls.some((c) => c.path === "/home/daily-session/messages")).toBe(true));

    view.rerender(createElement(DailyHome, { isActive: false }));
    server.state.session = TARGET2;
    server.state.messages = [msg(10, "user", "S2的历史"), msg(11, "assistant", "S2的回复")];
    server.state.lastSeq = 11;
    view.rerender(createElement(DailyHome, { isActive: true }));
    await waitFor(() => expect(within(view.container).getByText("S2的回复")).toBeTruthy());

    firstMessagesGate.resolve(envelope({
      sessionId: "session-1",
      messages: [msg(1, "user", "S1旧消息")],
      lastSeq: 1,
    }));
    await flushMicrotasks();
    expect(within(view.container).getByText("S2的回复")).toBeTruthy();
    expect(within(view.container).queryByText("S1旧消息")).toBeNull();
  });
});

// ── 5. 完整会话入口 / 管理她 ─────────────────────────────────────────────────────
describe("完整会话入口与管理她", () => {
  it("完整会话只传当前目标 hostSessionId；失败如实报错；无目标不调用 openSession", async () => {
    const openSessionNoTarget = vi.fn();
    installServer({ session: null });
    const first = render(createElement(DailyHome, { isActive: true, openSession: openSessionNoTarget }));
    await waitFor(() => expect(within(first.container).queryByTestId("she-home-open-daily")).toBeTruthy());
    const fullButton = within(first.container).getByTestId("she-home-open-session");
    expect(fullButton.textContent).toContain("完整会话（含旧记录）");
    fireEvent.click(fullButton);
    expect(openSessionNoTarget).not.toHaveBeenCalled();
    const noTargetNotice = within(first.container).getByTestId("she-home-chat-notice");
    expect(noTargetNotice.getAttribute("role")).toBe("alert");
    expect(noTargetNotice.textContent).toBe(HOME_COPY.chatFullSessionNoTarget);
    first.unmount();

    const gate = deferred<unknown>();
    const openSession = vi.fn(() => gate.promise);
    installServer({ session: TARGET, messages: [], lastSeq: -1 });
    const second = render(createElement(DailyHome, { isActive: true, openSession }));
    await waitEmptyThread(second.container);
    fireEvent.click(within(second.container).getByTestId("she-home-open-session"));
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(openSession).toHaveBeenCalledWith("session-1");
    expect(within(second.container).getByTestId("she-home-chat-pending").textContent).toBe(HOME_COPY.openedPending);
    expect(within(second.container).queryByTestId("she-home-chat-notice")).toBeNull();
    gate.resolve({ ok: true });
    await waitFor(() => expect(within(second.container).getByTestId("she-home-chat-notice").textContent).toBe(HOME_COPY.chatOpenedNotice));
    expect(within(second.container).getByTestId("she-home-chat-notice").getAttribute("role")).toBe("status");

    openSession.mockImplementationOnce(async () => {
      throw new Error("宿主会话不存在或已关闭");
    });
    fireEvent.click(within(second.container).getByTestId("she-home-open-session"));
    await waitFor(() => {
      const notice = within(second.container).getByTestId("she-home-chat-notice");
      expect(notice.getAttribute("role")).toBe("alert");
      expect(notice.textContent).toBe("未能自动打开会话：宿主会话不存在或已关闭。请从左侧会话列表找到超级肥鱼");
      expect(notice.textContent).not.toContain(HOME_COPY.chatOpenedNotice);
    });
  });

  it("DailyHome 内显式「管理她」打开单一独立 ManageSelfModal，离开日常页自动关闭", async () => {
    installServer({ session: TARGET, messages: [], lastSeq: -1 });
    const view = render(createElement(SheHomePage, {}));
    await waitFor(() => expect(within(view.container).getByTestId("she-home-status").getAttribute("data-session-phase")).toBe("ready"));
    expect(document.querySelector('[data-testid="manage-self-nav"]')).toBeNull();
    const manageBtn = within(view.container).getByTestId("she-home-manage");
    expect(manageBtn.textContent).toBe(HOME_COPY.manageSelf);
    fireEvent.click(manageBtn);
    await waitFor(() => expect(document.querySelector('[data-testid="manage-self-nav"]')).toBeTruthy());
    expect(document.querySelectorAll('[data-testid="manage-self-nav"]').length).toBe(1);
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).toBeTruthy();
    expect(dialog!.textContent).toContain("管理她");
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);

    // 离开日常页（切到她的进化）→ 管理她自动关闭
    fireEvent.click(within(view.container).getByTestId("she-tab-growth"));
    await waitFor(() => expect(document.querySelector('[data-testid="manage-self-nav"]')).toBeNull());
    fireEvent.click(within(view.container).getByTestId("she-tab-home"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(document.querySelector('[data-testid="manage-self-nav"]')).toBeNull();
  });
});

// ── 6. 互动平台：反应、超时、提示自动消失、主题字号 ──────────────────────────────
describe("互动舞台、提示与统一主题", () => {
  it("问候反应在超时后自动回到待机（超时联动），分段视频仍常驻三层", async () => {
    installServer({ session: null });
    const view = render(createElement(DailyHome, { isActive: true }));
    await waitFor(() => expect(within(view.container).queryByTestId("she-home-open-daily")).toBeTruthy());
    expect(view.container.querySelectorAll("video").length).toBe(3);
    const stage = within(view.container).getByTestId("she-home-stage");
    expect(stage.getAttribute("data-stage-state")).toBe("idle");

    vi.useFakeTimers();
    try {
      // 聚焦输入框 → 倾听反应（在假时钟下建立超时定时器）
      fireEvent.focus(within(view.container).getByTestId("she-home-chat-input"));
      expect(stage.getAttribute("data-stage-state")).toBe("listening");
      expect(within(view.container).getByTestId("she-home-stage-bubble").textContent).toContain("我在听，你慢慢说");
      act(() => {
        vi.advanceTimersByTime(HOME_REACTION_TIMEOUT_MS + 120);
      });
      expect(stage.getAttribute("data-stage-state")).toBe("idle");
      // 冷却结束后问候 → greeting，再超时回 idle
      act(() => {
        vi.advanceTimersByTime(2600);
      });
      fireEvent.click(within(view.container).getByTestId("she-home-greet"));
      expect(stage.getAttribute("data-stage-state")).toBe("greeting");
      act(() => {
        vi.advanceTimersByTime(HOME_REACTION_TIMEOUT_MS + 120);
      });
      expect(stage.getAttribute("data-stage-state")).toBe("idle");
    } finally {
      vi.useRealTimers();
    }
  });

  it("纯函数：focus/send/listen → listening，greet/new-reply → greeting，new-reply 不受冷却阻挡且顺延超时", () => {
    const t0 = 1000;
    const focused = transitionHomeReaction(createHomeReactionState(), { type: "focus" }, t0);
    expect(focused.reaction).toBe("listening");
    expect(focused.expiresAtMs).toBe(t0 + HOME_REACTION_TIMEOUT_MS);
    const timedOut = transitionHomeReaction(focused, { type: "timeout" }, t0 + HOME_REACTION_TIMEOUT_MS + 1);
    expect(timedOut.reaction).toBe("idle");
    // 冷却期内普通问候被忽略
    expect(transitionHomeReaction(timedOut, { type: "greet" }, t0 + HOME_REACTION_TIMEOUT_MS + 100).reaction).toBe("idle");
    // 冷却结束后问候生效
    const greeted = transitionHomeReaction(timedOut, { type: "greet" }, t0 + HOME_REACTION_TIMEOUT_MS + 2600);
    expect(greeted.reaction).toBe("greeting");

    const sending = transitionHomeReaction(createHomeReactionState(), { type: "send" }, 5000);
    expect(sending.reaction).toBe("listening");
    // 新真实回复即使仍在冷却也立刻切到 greeting
    const replied = transitionHomeReaction(sending, { type: "new-reply" }, 5200);
    expect(replied.reaction).toBe("greeting");
    expect(replied.expiresAtMs).toBe(5200 + HOME_REACTION_TIMEOUT_MS);
    // 已在 greeting 时只顺延超时，不重置入场时刻
    const extended = transitionHomeReaction(replied, { type: "new-reply" }, 6000);
    expect(extended.enteredAtMs).toBe(5200);
    expect(extended.expiresAtMs).toBe(6000 + HOME_REACTION_TIMEOUT_MS);
    const ended = transitionHomeReaction(extended, { type: "timeout" }, 6000 + HOME_REACTION_TIMEOUT_MS + 1);
    expect(ended.reaction).toBe("idle");
  });

  it("成功提示自动消失，失败提示保留到下一次操作", async () => {
    const server = installServer({ session: TARGET, messages: [msg(1, "user", "旧消息")], lastSeq: 1 });
    const view = render(createElement(DailyHome, { isActive: true }));
    await waitMessages(view.container, 1);
    vi.useFakeTimers();
    try {
      fireEvent.click(within(view.container).getByTestId("she-home-refresh"));
      await flushMicrotasks();
      expect(within(view.container).getByTestId("she-home-chat-notice").textContent).toBe(HOME_COPY.refreshedNotice);
      act(() => {
        vi.advanceTimersByTime(HOME_SUCCESS_NOTICE_MS + 50);
      });
      expect(within(view.container).queryByTestId("she-home-chat-notice")).toBeNull();

      server.state.failSession = { status: 500, code: "SESSION_READ_FAILED", message: "会话探测暂时失败" };
      fireEvent.click(within(view.container).getByTestId("she-home-refresh"));
      await flushMicrotasks();
      const failed = within(view.container).getByTestId("she-home-chat-notice");
      expect(failed.getAttribute("role")).toBe("alert");
      expect(failed.textContent).toBe(`${HOME_COPY.refreshFailedPrefix}：会话探测暂时失败`);
      act(() => {
        vi.advanceTimersByTime(HOME_SUCCESS_NOTICE_MS * 3);
      });
      expect(within(view.container).getByTestId("she-home-chat-notice").textContent).toBe(`${HOME_COPY.refreshFailedPrefix}：会话探测暂时失败`);
    } finally {
      vi.useRealTimers();
    }
  });

  it("统一主题与字号：SHE_HOME_CSS 全部字号 ≥15px，新消息区只用现有 she 变量，786:1178 等比与窄屏修复不动", () => {
    const sizes = [...SHE_HOME_CSS.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
    expect(sizes.length).toBeGreaterThan(20);
    expect(sizes.every((n) => n >= 15)).toBe(true);
    const mutated = SHE_HOME_CSS.replace(
      ".sf-she-home .she-msg-text {\n  margin: 0;\n  font-size: 16px;",
      ".sf-she-home .she-msg-text {\n  margin: 0;\n  font-size: 12px;",
    );
    expect(mutated).not.toBe(SHE_HOME_CSS);
    const mutatedSizes = [...mutated.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
    expect(mutatedSizes.every((n) => n >= 15)).toBe(false);

    const start = SHE_HOME_CSS.indexOf("/* —— 日常对话真实消息流");
    const end = SHE_HOME_CSS.indexOf("/* —— 立绘舞台");
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const block = SHE_HOME_CSS.slice(start, end);
    expect(block).toContain("var(--she-surface)");
    expect(block).toContain("var(--she-ink)");
    expect(block).toContain("var(--she-sel-soft)");
    expect(/#[0-9a-fA-F]{3,8}\b/.test(block)).toBe(false);
    expect(/rgba?\(/.test(block)).toBe(false);

    expect(SHE_HOME_CSS).toContain("aspect-ratio: 786 / 1178");
    expect(SHE_HOME_CSS).toContain("object-fit: contain");
    expect(SHE_HOME_CSS).toContain("grid-template-rows: minmax(396px, 1.3fr) minmax(120px, 1fr);");
    expect(SHE_HOME_CSS).toContain("min-height: 120px;");
    expect(SHE_HOME_CSS).toContain("margin: 0 auto;");
  });
});

// ── 7. r7 旗舰语义：真实目标身份、刷新漂移不静默换发、运行确认回执 ─────────────────
describe("r7 · 旗舰目标身份与刷新漂移", () => {
  it("页头显示真实目标身份：真实标题与 hostSessionId（不写死「超级肥鱼 · 日常」）", async () => {
    const target = { hostSessionId: "session-flag-9", title: "我的旗舰总控对话", botId: "bot-flag" };
    installServer({ session: target, messages: [], lastSeq: -1 });
    const view = render(createElement(DailyHome, { isActive: true }));
    await waitEmptyThread(view.container);
    const identity = within(view.container).getByTestId("she-home-target");
    expect(identity.getAttribute("data-session-id")).toBe("session-flag-9");
    expect(identity.textContent).toContain("我的旗舰总控对话");
    expect(identity.textContent).toContain("session-flag-9");
  });

  it("刷新发现目标漂移：保持旧目标与旧消息、不静默换发（Enter 也被拦）、只给显式切换按钮；点击后才切到新目标并发送到新目标", async () => {
    const server = installServer({
      session: TARGET,
      messages: [msg(1, "user", "S1的旧消息")],
      lastSeq: 1,
    });
    const view = render(createElement(DailyHome, { isActive: true }));
    await waitMessages(view.container, 1);
    expect(within(view.container).getByTestId("she-home-target").getAttribute("data-session-id")).toBe("session-1");

    // 宿主侧出现更新的旗舰会话：刷新应只提示漂移，绝不静默切换
    server.state.session = { ...TARGET2, title: "新的旗舰会话" };
    server.state.messages = [msg(10, "user", "S2的新消息"), msg(11, "assistant", "S2的回复")];
    server.state.lastSeq = 11;
    fireEvent.click(within(view.container).getByTestId("she-home-refresh"));
    await waitFor(() => expect(within(view.container).queryByTestId("she-home-drift")).toBeTruthy());
    expect(within(view.container).getByTestId("she-home-target").getAttribute("data-session-id")).toBe("session-1");
    expect(within(view.container).getByText("S1的旧消息")).toBeTruthy();
    expect(within(view.container).queryByText("S2的回复")).toBeNull();
    expect(server.calls.some((c) => c.path === "/home/daily-session/messages" && c.query.get("sessionId") === "session-2")).toBe(false);
    expect(within(view.container).getByTestId("she-home-drift").textContent).toContain("新的旗舰会话");
    expect((within(view.container).getByTestId("she-home-chat-submit") as HTMLButtonElement).disabled).toBe(true);

    // 漂移期间按 Enter 也不能把消息发到任意目标（连 session-1 都不发）
    const input = typeIn(view.container, "漂移时想发的话");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      const notice = within(view.container).getByTestId("she-home-chat-notice");
      expect(notice.getAttribute("role")).toBe("alert");
      expect(notice.textContent).toContain("旗舰会话已变化");
    });
    expect(server.calls.some((c) => c.method === "POST" && c.path === "/home/daily-session/send")).toBe(false);
    expect((within(view.container).getByTestId("she-home-chat-input") as HTMLTextAreaElement).value).toBe("漂移时想发的话");

    // 用户显式点击「改用新会话」→ 才切到 session-2 并整屏加载新历史
    fireEvent.click(within(view.container).getByTestId("she-home-switch-drifted"));
    await waitFor(() => expect(within(view.container).getByText("S2的回复")).toBeTruthy(), { timeout: 3000 });
    expect(within(view.container).queryByTestId("she-home-drift")).toBeNull();
    expect(within(view.container).getByTestId("she-home-target").getAttribute("data-session-id")).toBe("session-2");
    expect(within(view.container).queryByText("S1的旧消息")).toBeNull();
    expect(server.calls.some((c) => c.path === "/home/daily-session/messages" && c.query.get("sessionId") === "session-2")).toBe(true);
    expect(server.calls.some((c) => c.method === "POST" && c.path === "/home/daily-session/send")).toBe(false);

    // 切换后发送只投新目标
    const input2 = typeIn(view.container, "给新会话的话");
    fireEvent.change(input2, { target: { value: "给新会话的话" } });
    fireEvent.click(within(view.container).getByTestId("she-home-chat-submit"));
    await waitFor(() => expect(server.calls.some((c) => c.method === "POST" && c.path === "/home/daily-session/send")).toBe(true));
    const sendCall = server.calls.find((c) => c.method === "POST" && c.path === "/home/daily-session/send")!;
    expect(sendCall.body.sessionId).toBe("session-2");
    expect(sendCall.body.text).toBe("给新会话的话");
  });
});

describe("r7 · 发送运行确认与终止错误（界面不假成功）", () => {
  it("runStage=unconfirmed：只给警示（非绿色成功），入队气泡明确「尚未确认她开始处理」；轮询看到带 requestId 的真实 user 消息后升级为已确认", async () => {
    const server = installServer({
      session: TARGET,
      messages: [],
      lastSeq: -1,
      onSend: (body) => envelope({
        admitted: true,
        sessionId: body.sessionId,
        requestId: body.requestId,
        message: "已送入超级肥鱼会话",
        runStage: "unconfirmed",
        runConfirmed: false,
        deduplicated: false,
      }),
    });
    const view = render(createElement(DailyHome, { isActive: true }));
    await waitEmptyThread(view.container);
    const input = typeIn(view.container, "先入队再说");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(within(view.container).queryByTestId("she-home-enqueued")).toBeTruthy());
    const sendCall = server.calls.find((c) => c.method === "POST" && c.path === "/home/daily-session/send")!;

    const notice = within(view.container).getByTestId("she-home-chat-notice");
    expect(notice.getAttribute("role")).toBe("alert");
    expect(notice.textContent).toBe("已进入她的会话队列，但尚未确认她开始处理。");
    expect(notice.textContent).not.toBe(HOME_COPY.sentNotice);
    expect(notice.textContent).not.toContain(HOME_COPY.enqueuedLabel);
    const enqueued = within(view.container).getByTestId("she-home-enqueued");
    expect(enqueued.textContent).toContain("尚未确认她开始处理");
    expect(enqueued.textContent).not.toContain(HOME_COPY.enqueuedLabel);
    expect((within(view.container).getByTestId("she-home-chat-input") as HTMLTextAreaElement).value).toBe("");
    // 没有任何伪造的助手回复
    expect(within(view.container).queryAllByTestId("she-home-message").length).toBe(0);

    // 宿主事件落库：带同一 requestId 的真实 user 消息出现 → 轮询/刷新可消费回执并升级状态
    server.state.messages = [{
      id: "real-u1",
      seq: 1,
      role: "user",
      text: "先入队再说",
      requestId: sendCall.body.requestId,
      createdAt: "2026-12-31T12:30:00.000Z",
    }];
    server.state.lastSeq = 1;
    fireEvent.click(within(view.container).getByTestId("she-home-refresh"));
    await waitMessages(view.container, 1);
    await waitFor(() => {
      const next = within(view.container).getByTestId("she-home-chat-notice");
      expect(next.getAttribute("role")).toBe("status");
      expect(next.textContent).toBe("已确认她开始处理。");
    });
    expect(within(view.container).queryByTestId("she-home-enqueued")).toBeNull();
    expect(within(view.container).getAllByTestId("she-home-message")[0]!.getAttribute("data-role")).toBe("user");
  });

  it("runStage=error：回执如实提示终止错误（含 code/reason），不显示绿色成功；/messages 的 error 条目渲染为 role=error 提示块", async () => {
    const server = installServer({
      session: TARGET,
      messages: [],
      lastSeq: -1,
      onSend: (body) => envelope({
        admitted: true,
        sessionId: body.sessionId,
        requestId: body.requestId,
        message: "已送入超级肥鱼会话",
        runStage: "error",
        runConfirmed: true,
        runCode: "UNKNOWN_MODEL",
        runMessage: "model route missing",
        deduplicated: false,
      }),
    });
    const view = render(createElement(DailyHome, { isActive: true }));
    await waitEmptyThread(view.container);
    const input = typeIn(view.container, "这轮会失败");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      const notice = within(view.container).getByTestId("she-home-chat-notice");
      expect(notice.getAttribute("role")).toBe("alert");
      expect(notice.textContent).toContain("本轮运行未成功");
      expect(notice.textContent).toContain("UNKNOWN_MODEL");
      expect(notice.textContent).toContain("model route missing");
      expect(notice.textContent).not.toBe(HOME_COPY.sentNotice);
    });
    expect(within(view.container).getByTestId("she-home-enqueued").textContent).toContain("本轮运行未成功");

    server.state.messages = [{
      id: "turn-end-2",
      seq: 2,
      role: "error",
      text: "运行未成功（UNKNOWN_MODEL）：model route missing",
      code: "UNKNOWN_MODEL",
      createdAt: "2026-12-31T12:31:00.000Z",
    }];
    server.state.lastSeq = 2;
    fireEvent.click(within(view.container).getByTestId("she-home-refresh"));
    await waitMessages(view.container, 1);
    const bubble = within(view.container).getAllByTestId("she-home-message")[0]!;
    expect(bubble.getAttribute("data-role")).toBe("error");
    expect(bubble.getAttribute("data-code")).toBe("UNKNOWN_MODEL");
    expect(bubble.getAttribute("role")).toBe("alert");
    expect(bubble.textContent).toContain("model route missing");
    expect(bubble.textContent).not.toContain(HOME_COPY.messageAssistantLabel);
  });
});
